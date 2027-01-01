import { toRaw } from "vue";
import type { QueryResult, QueryResultRun, QueryTab, ResultPayload, LegacyResultSort } from "@/types/database";
import { captureResultPayload } from "./resultPayload";

export interface TabResultSnapshot extends ResultPayload, LegacyResultSort {
  activeResultIndex?: number;
  resultEditorFingerprint?: string;
  resultRuns?: QueryResultRun[];
  activeResultRunId?: string;
  resultViewGeneration?: string;
  resultPageSql?: string;
  resultPageLimit?: number;
  resultPageOffset?: number;
  resultExecutedPageLimit?: number;
  resultExecutedPageOffset?: number;
  resultCountSql?: string;
  resultTotalRowCount?: number;
  cachedAt: number;
}

// Adding a QueryResult field requires either copying it in snapshotMetadata
// or explicitly excluding it from both runtime caches and portable archives.
type ExcludedResultField =
  | "session_id"
  | "mysql_source_session_token"
  | "mysqlSourceClientSessionId"
  | "manual_transaction_session_id"
  | "sourceExecutionId"
  | "appended_from_row_count"
  | "manual_transaction_proven_read_only"
  | "manual_transaction_no_statement"
  | "manual_transaction_session_ended"
  | "auto_commit_open_transaction"
  | "auto_commit_explicit_transaction_rolled_back"
  | "auto_commit_session_autocommit_rolled_back"
  | "large_value_context"
  | "large_value_refs"
  | "legacy_export_source"
  | "elasticsearch_raw_body"
  | "messages"
  | "error"
  | "server_message";

export type SnapshotMetadata = Omit<QueryResult, "rows" | ExcludedResultField>;

function clonePlain<T>(value: T): T {
  const raw = toRaw(value);
  if (typeof structuredClone === "function") return structuredClone(raw);
  try {
    return JSON.parse(JSON.stringify(raw)) as T;
  } catch {
    return raw;
  }
}

function cloneLocalColumnFilters(filters: QueryResult["local_column_filters"]): QueryResult["local_column_filters"] {
  return filters ? Object.fromEntries(Object.entries(filters).map(([columnIndex, values]) => [columnIndex, [...values]])) : undefined;
}

export function snapshotMetadata(result: SnapshotMetadata): SnapshotMetadata {
  return {
    columns: [...result.columns],
    neo4j_node_cells: result.neo4j_node_cells ? clonePlain(result.neo4j_node_cells) : undefined,
    graph_data: result.graph_data ? clonePlain(result.graph_data) : undefined,
    hidden_column_indexes: result.hidden_column_indexes?.slice(),
    oracleRowIdProjection: result.oracleRowIdProjection ? { ...result.oracleRowIdProjection } : undefined,
    local_hidden_column_keys: result.local_hidden_column_keys?.slice(),
    local_sort: result.local_sort ? { ...result.local_sort, order: result.local_sort.order.slice() } : undefined,
    column_sortables: result.column_sortables?.slice(),
    total_is_exact: result.total_is_exact,
    execution_error: result.execution_error,
    statement_index: result.statement_index,
    column_types: result.column_types ? [...result.column_types] : undefined,
    local_column_filters: cloneLocalColumnFilters(result.local_column_filters),
    spatial_columns: result.spatial_columns?.map((entry) => ({ column_index: entry.column_index, srid: entry.srid })),
    spatial_values: result.spatial_values?.map((row) => [...row]),
    large_value_cells: result.large_value_cells?.map((cell) => ({ ...cell })),
    raw_key_cells: result.raw_key_cells?.map((cell) => ({ ...cell })),
    raw_blob_cells: result.raw_blob_cells?.map((cell) => ({ ...cell })),
    mongo_documents: result.mongo_documents ? clonePlain(result.mongo_documents) : undefined,
    mongo_copy_documents: result.mongo_copy_documents ? clonePlain(result.mongo_copy_documents) : undefined,
    redis_console_output: result.redis_console_output,
    affected_rows: result.affected_rows,
    execution_time_ms: result.execution_time_ms,
    server_execute_time_us: result.server_execute_time_us,
    client_request_wait_ms: result.client_request_wait_ms,
    query_timings_ms: result.query_timings_ms ? { ...result.query_timings_ms } : undefined,
    client_prepare_ms: result.client_prepare_ms,
    client_result_ms: result.client_result_ms,
    timing_page_count: result.timing_page_count,
    truncated: result.truncated,
    has_more: result.has_more,
    page_has_more: result.page_has_more,
    changes_data: result.changes_data,
    sqlPage: result.sqlPage ? { ...result.sqlPage } : undefined,
    executedStatement: result.executedStatement,
    sourceLabel: result.sourceLabel,
    sourceLabelKind: result.sourceLabelKind,
    sourceQualifier: result.sourceQualifier,
    sourceName: result.sourceName,
    sourceStatement: result.sourceStatement,
    sourcePreamble: result.sourcePreamble,
    sourceExecutionTarget: result.sourceExecutionTarget ? { ...result.sourceExecutionTarget } : undefined,
    batchExecutionTarget: result.batchExecutionTarget ? { ...result.batchExecutionTarget } : undefined,
    sourceStatementAmbiguous: result.sourceStatementAmbiguous,
    parameterMarkerLine: result.parameterMarkerLine,
    sourceFrom: result.sourceFrom,
    sourceTo: result.sourceTo,
  } satisfies Record<keyof SnapshotMetadata, unknown>;
}

function stripResultRunSessionIds(resultRuns: QueryTab["resultRuns"], copy: (result: QueryResult) => QueryResult): QueryTab["resultRuns"] {
  return resultRuns?.map((run) => ({
    ...run,
    result: run.result && copy(run.result),
    results: run.results?.map(copy),
    resultLocalSortOriginalRows: run.resultLocalSortOriginalRows?.map((row) => [...row]),
    resultLocalSortOriginalLargeValueCells: run.resultLocalSortOriginalLargeValueCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalRawKeyCells: run.resultLocalSortOriginalRawKeyCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalMongoDocuments: run.resultLocalSortOriginalMongoDocuments ? clonePlain(run.resultLocalSortOriginalMongoDocuments) : undefined,
    resultLocalSortOriginalMongoCopyDocuments: run.resultLocalSortOriginalMongoCopyDocuments ? clonePlain(run.resultLocalSortOriginalMongoCopyDocuments) : undefined,
    resultSessionId: undefined,
    resultClientSessionId: undefined,
  }));
}

export function resultStats(snapshot: TabResultSnapshot): { rowCount: number; columnCount: number } {
  const activeRun = snapshot.resultRuns?.find((run) => run.id === snapshot.activeResultRunId) ?? snapshot.resultRuns?.[0];
  const result = snapshot.result ?? snapshot.results?.[snapshot.activeResultIndex ?? 0] ?? snapshot.results?.[0] ?? activeRun?.result ?? activeRun?.results?.[activeRun.activeResultIndex ?? 0] ?? activeRun?.results?.[0];
  return {
    rowCount: result?.rows.length ?? 0,
    columnCount: result?.columns.length ?? 0,
  };
}

export function buildTabResultSnapshot(tab: QueryTab): TabResultSnapshot | undefined {
  if (!tab.result && !tab.results && !tab.resultRuns?.length) return undefined;
  const copies = new Map<QueryResult, QueryResult>();
  function copy(result: QueryResult): QueryResult {
    const raw = toRaw(result);
    const existing = copies.get(raw);
    if (existing) return existing;
    const value = { ...snapshotMetadata(raw), rows: raw.rows.map((row) => [...row]), session_id: undefined };
    copies.set(raw, value);
    return value;
  }
  return {
    result: tab.result && copy(tab.result),
    results: tab.results?.map(copy),
    ...snapshotView(tab),
    resultLocalSortOriginalRows: tab.resultLocalSortOriginalRows?.map((row) => [...row]),
    resultLocalSortOriginalLargeValueCells: tab.resultLocalSortOriginalLargeValueCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalRawKeyCells: tab.resultLocalSortOriginalRawKeyCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalMongoDocuments: tab.resultLocalSortOriginalMongoDocuments ? clonePlain(tab.resultLocalSortOriginalMongoDocuments) : undefined,
    resultLocalSortOriginalMongoCopyDocuments: tab.resultLocalSortOriginalMongoCopyDocuments ? clonePlain(tab.resultLocalSortOriginalMongoCopyDocuments) : undefined,
    resultRuns: stripResultRunSessionIds(tab.resultRuns, copy),
    activeResultRunId: tab.activeResultRunId,
    queryAnalysis: tab.queryAnalysis ? clonePlain(tab.queryAnalysis) : undefined,
    querySourceColumns: tab.querySourceColumns ? [...tab.querySourceColumns] : undefined,
    queryWriteTargets: tab.queryWriteTargets?.map((target) => ({ ...target, sourceColumns: [...target.sourceColumns] })),
    resultColumnComments: tab.resultColumnComments ? clonePlain(tab.resultColumnComments) : undefined,
    resultColumnTypeLabels: tab.resultColumnTypeLabels ? clonePlain(tab.resultColumnTypeLabels) : undefined,
    queryDisplaySourceColumns: tab.queryDisplaySourceColumns ? [...tab.queryDisplaySourceColumns] : undefined,
    queryEditabilityReason: tab.queryEditabilityReason,
    mongoEditTarget: tab.mongoEditTarget ? clonePlain(tab.mongoEditTarget) : undefined,
    tableMeta: tab.tableMeta ? clonePlain(tab.tableMeta) : undefined,
    cachedAt: Date.now(),
  };
}

function snapshotView(tab: QueryTab | QueryResultRun) {
  return {
    activeResultIndex: tab.activeResultIndex,
    resultEditorFingerprint: tab.resultEditorFingerprint,
    resultViewGeneration: tab.resultViewGeneration,
    resultPageSql: tab.resultPageSql,
    resultPageLimit: tab.resultPageLimit,
    resultPageOffset: tab.resultPageOffset,
    resultExecutedPageLimit: tab.resultExecutedPageLimit,
    resultExecutedPageOffset: tab.resultExecutedPageOffset,
    resultCountSql: tab.resultCountSql,
    resultTotalRowCount: tab.resultTotalRowCount,
  };
}

// A pending run write is coalesced before encoding. Keep the payload references
// until the codec takes ownership instead of cloning all rows for a discarded write.
export function buildRunSnapshot(run: QueryResultRun): TabResultSnapshot {
  return {
    ...captureResultPayload(run),
    ...snapshotView(run),
    resultRuns: [run],
    activeResultRunId: run.id,
    cachedAt: Date.now(),
  };
}
