import { DBX_ROWID_COLUMN } from "@/lib/table/tableEditing";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import type { QueryResult } from "@/types/database";

/**
 * Session memory of tables/connections that rejected the synthetic row-id locator.
 *
 * Keyless PostgreSQL-family tables are opened with a `tableoid`/`ctid`/`xmin`
 * locator projection (see buildTableSelectSql). PostgreSQL-compatible engines
 * without system-column support — Hologres' query translation layer rejects
 * `tableoid` (issue #12647) — fail every such table open with a db error.
 * On the first failure the grid retries once without the locator; a successful
 * retry remembers the rejection so later opens skip the locator entirely
 * (keyless tables stay read-only there). Engines that also reject the
 * fallback restore the flag so the user sees the real server error again.
 *
 * The rejection is remembered per table when the failing table is known:
 * on PolarDB the restriction is per access method, so one `polar_duckdb`
 * column-store table rejecting the locator must not strip it from the heap
 * tables on the same connection (#15865). A mark without a table key stays
 * connection-wide for flows that cannot attribute the failure to one table.
 */
const rowIdLocatorUnsupportedEntries = new Set<string>();

/** Stable identity of one table for locator-support memory. */
export function rowIdLocatorTableKey(connectionId: string, database: string | undefined, schema: string | undefined, catalog: string | undefined, tableName: string): string {
  return JSON.stringify([connectionId, database ?? null, schema || "public", catalog ?? null, tableName]);
}

export function rowIdLocatorUnsupported(connectionId: string, tableKey?: string): boolean {
  if (rowIdLocatorUnsupportedEntries.has(connectionId)) return true;
  return !!tableKey && rowIdLocatorUnsupportedEntries.has(tableKey);
}

export function markRowIdLocatorUnsupported(connectionId: string, tableKey?: string): void {
  rowIdLocatorUnsupportedEntries.add(tableKey ?? connectionId);
}

export function markRowIdLocatorSupported(connectionId: string, tableKey?: string): void {
  rowIdLocatorUnsupportedEntries.delete(tableKey ?? connectionId);
}

export function resetRowIdLocatorStateForTests(): void {
  rowIdLocatorUnsupportedEntries.clear();
}

/** A failed data load whose SQL carried the locator is the retry trigger. */
export function shouldRetryWithoutRowIdLocator(sql: string, result: QueryResult | undefined | null): boolean {
  // The connection capability may have been updated by another tab while this
  // locator query was already in flight. The SQL itself is the authoritative
  // record of what was sent; every failed locator-bearing request still needs
  // its own fallback.
  return sql.includes(DBX_ROWID_COLUMN) && !!result && isQueryExecutionErrorResult(result);
}

/**
 * Match engine-wide query-translation rejections of PostgreSQL tuple-locator
 * system columns (Hologres HQE/PQE, #12647 / #15066). Unlike per-table storage
 * rejections (PolarDB polar_duckdb, Crunchy Lake), every table on the
 * connection lacks these system columns.
 */
export function isConnectionWidePostgresTupleLocatorRejection(message: string): boolean {
  return /\bvariable (?:tableoid|ctid|xmin)\b[^\r\n]*can(?:'t|not) be found in query translation/i.test(message);
}

/** Match explicit PostgreSQL-compatible engine errors, excluding transport failures. */
export function isPostgresTupleLocatorRejection(message: string): boolean {
  return /\b(?:system column ["']?(?:tableoid|ctid|xmin)["']? is not supported|cannot retrieve a system column in this context|transparent decompression only supports tableoid system column)\b/i.test(message) || isConnectionWidePostgresTupleLocatorRejection(message);
}

/** Extract server error text carried on a failed QueryResult for failure-scope checks. */
export function queryResultErrorText(result: QueryResult | undefined | null): string {
  if (!result) return "";
  const parts: string[] = [];
  if (result.error?.detail) parts.push(result.error.detail);
  const firstCell = result.rows?.[0]?.[0];
  if (typeof firstCell === "string" && firstCell) parts.push(firstCell);
  return parts.join("\n");
}

/**
 * Remember a confirmed tuple-locator rejection at the appropriate scope:
 * engine-wide query-translation failures (Hologres) disable the locator across
 * the connection, while storage-specific rejections stay per table (#15865).
 */
export function markRowIdLocatorUnsupportedForError(connectionId: string, tableKey?: string, errorMessage?: string): void {
  if (errorMessage && isConnectionWidePostgresTupleLocatorRejection(errorMessage)) {
    markRowIdLocatorUnsupported(connectionId);
    return;
  }
  markRowIdLocatorUnsupported(connectionId, tableKey);
}

/** Only a successful fallback keeps the flag; a failed one shows the real error. */
export function shouldKeepRowIdLocatorDisabled(result: QueryResult | undefined | null): boolean {
  return !!result && !isQueryExecutionErrorResult(result);
}
