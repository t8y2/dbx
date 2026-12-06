import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { DBX_ROWID_COLUMN } from "@/lib/table/tableEditing";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import type { ConnectionConfig, QueryResult } from "@/types/database";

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
 * The connection revision, liveness stream, and config fingerprint bind marks
 * to the current connection, including a drain from another window.
 */
type RowIdLocatorIdentity = { revision: number; backendRevision: number | undefined; fingerprint: string };
export type RowIdLocatorScope = Readonly<RowIdLocatorIdentity & { connectionId: string; isCurrent: () => boolean }>;
const rowIdLocatorUnsupportedEntries = new Map<string, RowIdLocatorIdentity & { tableKeys: Set<string | undefined> }>();

interface RowIdLocatorConnectionState {
  getConfig: (id: string) => ConnectionConfig | undefined;
  connectionStateRevision: (id: string) => number;
  rowIdLocatorRevision?: (id: string) => number | null;
}

export function captureRowIdLocatorScope(store: RowIdLocatorConnectionState, connectionId: string | undefined): RowIdLocatorScope | undefined {
  if (!connectionId) return undefined;
  const config = store.getConfig(connectionId);
  if (!config) {
    rowIdLocatorUnsupportedEntries.delete(connectionId);
    return undefined;
  }
  const revision = store.connectionStateRevision(connectionId);
  const backendRevision = store.rowIdLocatorRevision?.(connectionId);
  if (backendRevision === null) return undefined;
  const fingerprint = connectionConfigFingerprint(config);
  const previous = rowIdLocatorUnsupportedEntries.get(connectionId);
  if (previous && (previous.revision !== revision || previous.backendRevision !== backendRevision || previous.fingerprint !== fingerprint)) rowIdLocatorUnsupportedEntries.delete(connectionId);
  return {
    connectionId,
    revision,
    backendRevision,
    fingerprint,
    isCurrent: () => {
      if (store.connectionStateRevision(connectionId) !== revision || store.rowIdLocatorRevision?.(connectionId) !== backendRevision) return false;
      const current = store.getConfig(connectionId);
      return !!current && connectionConfigFingerprint(current) === fingerprint;
    },
  };
}

/** Stable identity of one table for locator-support memory. */
export function rowIdLocatorTableKey(connectionId: string, database: string | undefined, schema: string | undefined, catalog: string | undefined, tableName: string): string {
  return JSON.stringify([connectionId, database ?? null, schema || "public", catalog ?? null, tableName]);
}

function locatorEntry(scope: RowIdLocatorScope) {
  const entry = rowIdLocatorUnsupportedEntries.get(scope.connectionId);
  return entry?.revision === scope.revision && entry.backendRevision === scope.backendRevision && entry.fingerprint === scope.fingerprint ? entry : undefined;
}

export function rowIdLocatorUnsupported(scope: RowIdLocatorScope | undefined, tableKey?: string): boolean {
  if (!scope) return false;
  const entry = locatorEntry(scope);
  return !!entry && (entry.tableKeys.has(undefined) || entry.tableKeys.has(tableKey)) && scope.isCurrent();
}

export function markRowIdLocatorUnsupported(scope: RowIdLocatorScope | undefined, tableKey?: string): void {
  if (!scope?.isCurrent()) return;
  const entry = locatorEntry(scope);
  if (entry) entry.tableKeys.add(tableKey);
  else rowIdLocatorUnsupportedEntries.set(scope.connectionId, { revision: scope.revision, backendRevision: scope.backendRevision, fingerprint: scope.fingerprint, tableKeys: new Set([tableKey]) });
}

export function markRowIdLocatorSupported(scope: RowIdLocatorScope | undefined, tableKey?: string): void {
  if (scope?.isCurrent()) locatorEntry(scope)?.tableKeys.delete(tableKey);
}

export function resetRowIdLocatorStateForTests(): void {
  rowIdLocatorUnsupportedEntries.clear();
}

export function shouldRetryWithoutRowIdLocator(sql: string, result: QueryResult | undefined | null): boolean {
  return sql.includes(DBX_ROWID_COLUMN) && isPostgresTupleLocatorRejectionResult(result);
}

export function isPostgresTupleLocatorRejectionResult(result: QueryResult | undefined | null): boolean {
  return !!result && isQueryExecutionErrorResult(result) && isPostgresTupleLocatorRejection(result.error?.detail ?? String(result.rows[0]?.[0] ?? ""));
}

/** Match explicit PostgreSQL-compatible engine errors, excluding transport failures. */
export function isPostgresTupleLocatorRejection(message: string): boolean {
  return /\bsystem column ["']?(?:tableoid|ctid|xmin)["']? is not supported\b/i.test(message) || /\bvariable (?:tableoid|ctid|xmin)\b[^\r\n]*can't be found in query translation\b/i.test(message) || /\binvalid attnum:\s*-3\b/i.test(message); // Greenplum reports xmin by its system attribute number.
}

/** Only a successful fallback keeps the flag; a failed one shows the real error. */
export function shouldKeepRowIdLocatorDisabled(result: QueryResult | undefined | null): boolean {
  return !!result && !isQueryExecutionErrorResult(result);
}
