import type { QueryResult } from "@/types/database";

export type OracleCatalogKind = "synonyms" | "grants";
export const ORACLE_COMPARE_LIMIT = 2000;
export interface CatalogDifference {
  label: string;
  source?: string;
  target?: string;
}
type Entries = Map<string, { label: string; detail: string }>;

export function oracleCatalogQuery(owner: string, kind: OracleCatalogKind) {
  if (!owner.trim() || owner.includes("\0")) throw new Error("Missing Oracle owner");
  const literal = "'" + owner.replaceAll("'", "''") + "'";
  // Both native and JDBC connections must read the selected owner rather than
  // the current account's USER_TAB_PRIVS_MADE / USER_TAB_PRIVS_RECD.
  const catalog =
    kind === "synonyms"
      ? `SELECT s.OWNER DBX_OWNER, s.SYNONYM_NAME DBX_NAME, s.TABLE_OWNER DBX_TARGET_OWNER, s.TABLE_NAME DBX_TARGET, s.DB_LINK DBX_LINK
 FROM SYS.ALL_SYNONYMS s WHERE s.OWNER = ${literal}`
      : `SELECT p.TABLE_SCHEMA DBX_OWNER,p.TABLE_NAME DBX_NAME,p.GRANTOR DBX_GRANTOR,p.GRANTEE DBX_GRANTEE,p.PRIVILEGE DBX_PRIVILEGE,p.GRANTABLE DBX_GRANTABLE,p.HIERARCHY DBX_HIERARCHY
 FROM SYS.ALL_TAB_PRIVS p
 JOIN SYS.ALL_TABLES t ON t.OWNER=p.TABLE_SCHEMA AND t.TABLE_NAME=p.TABLE_NAME
 WHERE p.TABLE_SCHEMA = ${literal}`;
  // The owner row distinguishes an empty visible catalog from a missing owner.
  // Compute the count before applying the Oracle 11g row bound so silent driver
  // truncation cannot turn a partial response into a false difference.
  return `SELECT * FROM (
 SELECT u.USERNAME DBX_SCOPE,c.*,COUNT(c.DBX_NAME) OVER() DBX_TOTAL
 FROM SYS.ALL_USERS u LEFT JOIN (${catalog}) c ON c.DBX_OWNER=u.USERNAME
 WHERE u.USERNAME = ${literal}
 ) WHERE ROWNUM <= ${ORACLE_COMPARE_LIMIT + 1}`;
}
export type CatalogSnapshot = Pick<QueryResult, "columns" | "rows" | "execution_error" | "error" | "has_more" | "page_has_more" | "truncated">;
function quoted(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}
export function readOracleCatalog(result: CatalogSnapshot, scope: string, kind: OracleCatalogKind): Entries | undefined {
  if (result.execution_error || result.error || result.has_more || result.page_has_more || result.truncated || !result.rows.length || result.rows.length > ORACLE_COMPARE_LIMIT) return;
  const names = result.columns.map((name) => name.toUpperCase());
  const required = ["DBX_SCOPE", "DBX_NAME", "DBX_OWNER", "DBX_TOTAL", ...(kind === "synonyms" ? ["DBX_TARGET_OWNER", "DBX_TARGET", "DBX_LINK"] : ["DBX_GRANTOR", "DBX_GRANTEE", "DBX_PRIVILEGE", "DBX_GRANTABLE", "DBX_HIERARCHY"])];
  if (new Set(names).size !== names.length || !required.every((key) => names.includes(key))) return;
  const entries: Entries = new Map();
  for (const row of result.rows) {
    if (row.length !== names.length) return;
    const at = (key: string) => row[names.indexOf("DBX_" + key)];
    const str = (key: string) => {
      const x = at(key);
      return typeof x === "string" ? x : "";
    };
    if (str("SCOPE") !== scope) return;
    const total = at("TOTAL");
    if ((total === 0 || total === "0") && result.rows.length === 1 && at("NAME") === null && at("OWNER") === null) return entries;
    if (String(total) !== String(result.rows.length) || str("OWNER") !== scope || !str("NAME")) return;
    const name = str("NAME");
    let key: string, label: string, detail: string;
    if (kind === "synonyms") {
      if (!str("TARGET") || (at("TARGET_OWNER") !== null && !str("TARGET_OWNER")) || (at("LINK") !== null && !str("LINK"))) return;
      key = name;
      label = quoted(name);
      detail = (str("TARGET_OWNER") ? quoted(str("TARGET_OWNER")) + "." : "") + quoted(str("TARGET")) + (str("LINK") ? "@" + quoted(str("LINK")) : "");
    } else {
      const grantee = str("GRANTEE"),
        privilege = str("PRIVILEGE"),
        grantor = str("GRANTOR");
      if (!grantee || !privilege || !grantor || !["YES", "NO"].includes(str("GRANTABLE")) || !["YES", "NO"].includes(str("HIERARCHY"))) return;
      key = JSON.stringify([name, grantee, privilege, grantor]);
      label = quoted(name) + " · " + privilege + " → " + quoted(grantee);
      detail = "GRANTOR=" + quoted(grantor) + " · GRANTABLE=" + str("GRANTABLE") + " · HIERARCHY=" + str("HIERARCHY");
    }
    if (entries.has(key)) return;
    entries.set(key, { label, detail });
  }
  return entries;
}
export function oracleCatalogDifferences(source: Entries, target: Entries) {
  const rows: CatalogDifference[] = [];
  for (const key of new Set([...source.keys(), ...target.keys()])) {
    const left = source.get(key),
      right = target.get(key);
    if (left?.detail === right?.detail) continue;
    rows.push({ label: left?.label ?? right!.label, source: left?.detail, target: right?.detail });
  }
  return rows.sort((a, b) => a.label.localeCompare(b.label));
}
