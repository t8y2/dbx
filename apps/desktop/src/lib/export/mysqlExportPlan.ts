import type { QueryResultExportRequest } from "@/lib/backend/tauri";
import type { QueryResult } from "@/types/database";

export const MYSQL_EXPORT_LIMIT = "LIMIT 18446744073709551615";

export interface MysqlExportPlan {
  original: string;
  optimized: string;
  offset: number;
  probes: number;
  originalReads: number;
  optimizedReads: number;
}

// Only accept one simple, filtered derived table. No nested expressions,
// comments, session state, ordering or limits whose meaning could change.
export function mysqlDerivedTableCandidate(sql: string) {
  if (sql.length > 64000 || !/^\s*select\s/i.test(sql)) return;
  const text = sql.trimEnd().replace(/;$/, "");
  // Mask literals and identifiers without changing UTF-16 offsets. Decline
  // ambiguous escaping instead of guessing the connection's SQL mode.
  if (/[\\;@#?"]|--|\/\*|\*\//.test(text)) return;
  const tokens = text.replace(/'[^']*'|`[^`]+`/g, (value) => "x".repeat(value.length));
  // Permit simple deterministic projection functions common in exported
  // view definitions. Keep the right-side predicate free of function calls.
  if (/['`]/.test(tokens)) return;
  const from = tokens.search(/\bfrom\b/i);
  if (from < 0) return;
  const projection = tokens.slice(0, from).replace(/[\s,](?:substring_index|ifnull|coalesce|concat|date_format)\s*\([^()]*\)/gi, (value) => value[0] + "x".repeat(value.length - 1));
  const masked = projection + tokens.slice(from);
  if (/\b(?:limit|offset|fetch|group|having|distinct|union|intersect|except|into|for|lock|procedure|window|over|order|sql_calc_found_rows|lateral|current_timestamp|current_time|current_date|localtime|localtimestamp|utc_timestamp|utc_date|utc_time)\b/i.test(masked)) return;
  if (masked.match(/\bselect\b/gi)?.length !== 2 || masked.match(/\bjoin\b/gi)?.length !== 1 || masked.match(/[()]/g)?.length !== 2) return;
  const join = /\bleft\s+(?:outer\s+)?join\s*\(\s*select\s/i.exec(masked);
  const close = masked.indexOf(")");
  if (!join || !/\bfrom\b[^,]+\bwhere\s+\S/i.test(masked.slice(join.index, close)) || !/^\)\s*(?:as\s+)?[\w$]+\s+on\s+/i.test(masked.slice(close))) return;
  const offset = text.slice(0, close).trimEnd().length;
  return { original: sql, optimized: sql.slice(0, offset) + " " + MYSQL_EXPORT_LIMIT + sql.slice(offset), offset };
}

type Explain = Pick<QueryResult, "columns" | "rows" | "truncated" | "execution_error" | "has_more" | "mysql_source_session_token" | "auto_commit_open_transaction">;

function steps(result: Explain, sourceToken: string) {
  if (result.mysql_source_session_token !== sourceToken || result.auto_commit_open_transaction) return [];
  if (result.execution_error || result.truncated || result.has_more) return [];
  const columns = result.columns.map((name) => name.toLowerCase());
  return result.rows.map((row) => {
    const get = (name: string) => row[columns.indexOf(name)];
    return { kind: get("select_type"), name: get("table"), access: get("type"), key: get("key"), rows: Number(get("rows")), filtered: Number(get("filtered")) };
  });
}

// Both plans must show the same outer scan. Compare estimated right-side
// row visits, including the one-time read to build the temporary index.
// These estimates do not include disk spills or imply a wall-clock speedup.
export async function recommendMysqlExport(request: QueryResultExportRequest, explain: (statement: string) => Promise<Explain>): Promise<MysqlExportPlan | undefined> {
  if (
    request.databaseType !== "mysql" ||
    !["csv", "xlsx"].includes(request.format) ||
    request.txnSessionId ||
    request.setupSql?.length ||
    request.useAgentCursor ||
    !request.sourceClientSessionId?.trim() ||
    !request.sourceClientSessionToken?.trim() ||
    request.rowLimit != null ||
    request.catalog ||
    request.sql.trim() !== request.queryBaseSql.trim()
  )
    return;
  const candidate = mysqlDerivedTableCandidate(request.sql);
  if (!candidate) return;
  try {
    const prefix = "EXPLAIN FORMAT=TRADITIONAL ";
    const before = steps(await explain(prefix + candidate.original), request.sourceClientSessionToken);
    const [outer, right] = before;
    if (before.length !== 2 || !outer || !right || !outer.name || !right.name || outer.kind !== "SIMPLE" || right.kind !== "SIMPLE" || right.access !== "ref") return;
    if (!(outer.filtered > 0 && outer.filtered <= 100 && outer.rows > 0 && right.rows > 0)) return;
    const probes = Math.ceil((outer.rows * outer.filtered) / 100);
    const originalReads = probes * right.rows;
    if (!Number.isSafeInteger(originalReads) || probes < 1000 || originalReads < 1000000) return;
    const after = steps(await explain(prefix + candidate.optimized), request.sourceClientSessionToken);
    const [left, temp, source] = after;
    if (after.length !== 3 || !left || !temp || !source || left.kind !== "PRIMARY" || left.name !== outer.name || left.rows !== outer.rows || left.filtered !== outer.filtered || left.access !== outer.access) return;
    if (source.kind !== "DERIVED" || source.name !== right.name || temp.kind !== "PRIMARY" || temp.access !== "ref" || !/^<auto_key\d+>$/.test(String(temp.key))) return;
    if (!(source.rows > 0 && source.filtered > 0 && source.filtered <= 100 && temp.rows > 0)) return;
    const optimizedReads = source.rows + probes * temp.rows;
    // Avoid large temporary tables and marginal changes unless the original
    // per-key fan-out drops substantially.
    if (!Number.isSafeInteger(optimizedReads) || (source.rows * source.filtered) / 100 > 1000000 || optimizedReads >= originalReads || temp.rows * 4 > right.rows) return;
    return { ...candidate, probes, originalReads, optimizedReads };
  } catch {
    // Unsupported EXPLAIN formats, timeouts and denied permissions must
    // never prevent a normal export.
    return;
  }
}
