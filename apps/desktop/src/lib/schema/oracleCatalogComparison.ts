import type { QueryResult } from "@/types/database";

export type OracleCatalogKind = "synonyms" | "grants";
export const ORACLE_COMPARE_LIMIT = 2000;
export interface CatalogDifference {
  label: string;
  source?: string;
  target?: string;
}
type Entries = Map<string, { label: string; detail: string }>;

export function oracleCatalogQuery(owner: string, kind: OracleCatalogKind, scope: "DBA" | "ALL" = "ALL") {
  if (!owner.trim() || owner.includes("\0")) throw new Error("Missing Oracle owner");
  const literal = "'" + owner.replaceAll("'", "''") + "'";
  // Both native and JDBC connections must read the selected owner rather than
  // the current account's USER_TAB_PRIVS_MADE / USER_TAB_PRIVS_RECD.
  const ownerColumn = scope === "DBA" ? "p.OWNER" : "p.TABLE_SCHEMA";
  const catalog =
    kind === "synonyms"
      ? `SELECT s.OWNER DBX_OWNER, s.SYNONYM_NAME DBX_NAME, s.TABLE_OWNER DBX_TARGET_OWNER, s.TABLE_NAME DBX_TARGET, s.DB_LINK DBX_LINK
 FROM SYS.${scope}_SYNONYMS s WHERE s.OWNER = ${literal}`
      : `SELECT ${ownerColumn} DBX_OWNER,p.TABLE_NAME DBX_NAME,p.GRANTOR DBX_GRANTOR,p.GRANTEE DBX_GRANTEE,p.PRIVILEGE DBX_PRIVILEGE,p.GRANTABLE DBX_GRANTABLE,p.HIERARCHY DBX_HIERARCHY
 FROM SYS.${scope}_TAB_PRIVS p
 JOIN SYS.${scope}_TABLES t ON t.OWNER=${ownerColumn} AND t.TABLE_NAME=p.TABLE_NAME
 WHERE ${ownerColumn} = ${literal}`;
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

function catalogAccessDenied(reason: unknown): boolean {
  if (reason instanceof Error) return catalogAccessDenied(reason.message);
  if (typeof reason === "string") return /\bORA-(?:00942|01031)\b/i.test(reason);
  if (!reason || typeof reason !== "object") return false;
  const error = reason as { detail?: string; message?: string; diagnostics?: { adapterCode?: string; vendorCode?: number } };
  return [error.detail, error.message, error.diagnostics?.adapterCode].some((value) => typeof value === "string" && /\bORA-(?:00942|01031)\b/i.test(value)) || [942, 1031].includes(Number(error.diagnostics?.vendorCode));
}

export async function loadOracleCatalog(owner: string, kind: OracleCatalogKind, query: (sql: string) => Promise<CatalogSnapshot | undefined>) {
  // Only fall back on dictionary access errors. Never retry a cancelled,
  // truncated or malformed result as a smaller, apparently equal catalog.
  for (const scope of ["DBA", "ALL"] as const) {
    let result: CatalogSnapshot | undefined;
    try {
      result = await query(oracleCatalogQuery(owner, kind, scope));
    } catch (error) {
      if (scope === "DBA" && catalogAccessDenied(error)) continue;
      throw error;
    }
    if (!result) return;
    if (scope === "DBA" && catalogAccessDenied(result.error)) continue;
    const entries = readOracleCatalog(result, owner, kind);
    if (entries) return { entries, limited: scope === "ALL" };
    return;
  }
}
