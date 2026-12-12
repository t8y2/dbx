export const DEFAULT_QUERY_RESULT_MAX_ROWS = 100_000;
export const MAX_QUERY_RESULT_MAX_ROWS = 2_147_483_647;

export function normalizeQueryResultMaxRows(value: unknown, fallback = DEFAULT_QUERY_RESULT_MAX_ROWS): number {
  const normalizedFallback = Number.isFinite(fallback) ? Math.min(Math.max(1, Math.floor(fallback)), MAX_QUERY_RESULT_MAX_ROWS) : DEFAULT_QUERY_RESULT_MAX_ROWS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return normalizedFallback;
  return Math.min(Math.max(1, Math.floor(parsed)), MAX_QUERY_RESULT_MAX_ROWS);
}

export function effectiveQueryResultMaxRows(enabled: boolean | undefined, value: unknown): number | undefined {
  return enabled !== false ? normalizeQueryResultMaxRows(value) : undefined;
}

export function continuousQueryResultMaxRows(enabled: boolean | undefined, value: unknown): number {
  return effectiveQueryResultMaxRows(enabled, value) ?? MAX_QUERY_RESULT_MAX_ROWS;
}

export function agentProtocolQueryResultMaxRows(maxRows: number | undefined): number {
  return maxRows ?? MAX_QUERY_RESULT_MAX_ROWS;
}

/**
 * Resolves the effective query-result row cap, honoring an explicit per-query
 * override only when the user confirmed raising an enabled global cap.
 */
export function resolveQueryResultMaxRows(enabled: boolean | undefined, value: unknown, override?: unknown): number | undefined {
  const configured = effectiveQueryResultMaxRows(enabled, value);
  if (configured === undefined) return undefined;
  if (override === undefined || override === null) return configured;
  const parsedOverride = Number(override);
  if (!Number.isFinite(parsedOverride) || parsedOverride < 1) return configured;
  return Math.max(configured, normalizeQueryResultMaxRows(parsedOverride));
}

export function effectiveDataGridPageSize(pageSize: number, maxRows: number | undefined): number {
  return maxRows === undefined ? pageSize : Math.min(pageSize, maxRows);
}

/**
 * Caps a single page's requested row limit against an enabled row cap while
 * leaving discrete server-side SQL offsets unclamped (#16521).
 */
export function capSinglePagePaginationLimit<T extends { limit: number; offset: number }>(pagination: T, maxRows: number | undefined): T {
  if (maxRows === undefined || pagination.limit <= maxRows) return pagination;
  return { ...pagination, limit: maxRows };
}

export function limitQueryPagination<T extends { limit: number; offset: number }>(pagination: T, maxRows: number | undefined): T {
  if (maxRows === undefined) return pagination;
  const requestedOffset = Math.max(0, pagination.offset);
  const offset = requestedOffset < maxRows ? requestedOffset : Math.floor((maxRows - 1) / pagination.limit) * pagination.limit;
  const remaining = maxRows - offset;
  return { ...pagination, limit: Math.min(pagination.limit, remaining), offset };
}

export function queryResultLimitReached(offset: number | undefined, rowCount: number, maxRows: number | undefined): boolean {
  return maxRows !== undefined && Math.max(0, offset ?? 0) + rowCount >= maxRows;
}

export function capQueryResultTotal(total: number, maxRows: number | undefined): number {
  return maxRows === undefined ? total : Math.min(total, maxRows);
}

export interface DiscreteQueryPaginationCapOptions {
  isResultsContext: boolean;
  maxRows: number | undefined;
  hasServerSqlPagination: boolean;
  hasExplicitPaginationTotal?: boolean;
}

/**
 * Discrete server-side SQL pages (e.g. `LIMIT`/`OFFSET`, `OFFSET FETCH`,
 * `ROWNUM`) fetch at most one page of rows per request, so `queryResultMaxRows`
 * must not cap discrete page offsets or total pages — matching table-data tabs.
 * Unpaginated responses, infinite-scroll appends, and cumulative Agent cursor
 * sessions stay bounded by the configured row cap.
 */
export function resolveDiscreteQueryPaginationMaxRows(options: DiscreteQueryPaginationCapOptions): number | undefined {
  if (!options.isResultsContext || options.maxRows === undefined) return undefined;
  if (options.hasServerSqlPagination || options.hasExplicitPaginationTotal) return undefined;
  return options.maxRows;
}
