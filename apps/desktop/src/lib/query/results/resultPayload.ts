import { markRaw, toRaw } from "vue";
import type { QueryResult, QueryTab, ResultPayload } from "@/types/database";
import { extractNeo4jNodeCells } from "@/lib/neo4j/neo4jNodeResult";

export function captureResultPayload(owner: ResultPayload): ResultPayload {
  return {
    result: owner.result,
    results: owner.results,
    tableMeta: owner.tableMeta,
    queryAnalysis: owner.queryAnalysis,
    querySourceColumns: owner.querySourceColumns,
    queryWriteTargets: owner.queryWriteTargets,
    resultColumnComments: owner.resultColumnComments,
    resultColumnTypeLabels: owner.resultColumnTypeLabels,
    queryDisplaySourceColumns: owner.queryDisplaySourceColumns,
    queryEditabilityReason: owner.queryEditabilityReason,
    mongoEditTarget: owner.mongoEditTarget,
  } satisfies Record<keyof ResultPayload, unknown>;
}

// A page may be published through several result owners. Only wire rows can
// contain envelopes. Derived rows already carry the extracted cell metadata.
const normalizedRows = new WeakSet<QueryResult["rows"]>();

export function markQueryResultRowsRaw(result: QueryResult): QueryResult {
  if (!normalizedRows.has(toRaw(result.rows))) {
    extractNeo4jNodeCells(result, true);
  }
  return markNormalizedRowsRaw(result);
}

export function markNormalizedRowsRaw(result: QueryResult): QueryResult {
  normalizedRows.add(toRaw(result.rows));
  markRaw(result.rows);
  if (result.local_sort) markRaw(result.local_sort.order);
  if (result.neo4j_node_cells) markRaw(result.neo4j_node_cells);
  if (result.large_value_cells) markRaw(result.large_value_cells);
  if (result.raw_key_cells) markRaw(result.raw_key_cells);
  if (result.raw_blob_cells) markRaw(result.raw_blob_cells);
  if (result.mongo_documents) markRaw(result.mongo_documents);
  if (result.mongo_copy_documents) markRaw(result.mongo_copy_documents);
  return result;
}

export function markQueryResultsRowsRaw(results: QueryResult[]): QueryResult[] {
  for (const result of results) markQueryResultRowsRaw(result);
  return results;
}

export function markQueryResultRunsRowsRaw(resultRuns: NonNullable<QueryTab["resultRuns"]>): NonNullable<QueryTab["resultRuns"]> {
  for (const run of resultRuns) {
    if (run.result) markQueryResultRowsRaw(run.result);
    if (run.results) markQueryResultsRowsRaw(run.results);
    if (run.resultLocalSortOriginalRows) markRaw(run.resultLocalSortOriginalRows);
    if (run.resultLocalSortOriginalLargeValueCells) markRaw(run.resultLocalSortOriginalLargeValueCells);
    if (run.resultLocalSortOriginalRawKeyCells) markRaw(run.resultLocalSortOriginalRawKeyCells);
    if (run.resultLocalSortOriginalMongoDocuments) markRaw(run.resultLocalSortOriginalMongoDocuments);
    if (run.resultLocalSortOriginalMongoCopyDocuments) markRaw(run.resultLocalSortOriginalMongoCopyDocuments);
  }
  return resultRuns;
}

/** Drop heavyweight fields even when a deactivated DataGrid still retains the result object. */
export function releaseResultObjectPayload(result: QueryResult): void {
  result.columns = [];
  result.rows = [];
  result.local_sort = undefined;
  result.graph_data = undefined;
  result.column_types = undefined;
  result.column_sortables = undefined;
  result.spatial_columns = undefined;
  result.spatial_values = undefined;
  result.hidden_column_indexes = undefined;
  result.oracleRowIdProjection = undefined;
  result.local_column_filters = undefined;
  result.local_hidden_column_keys = undefined;
  result.mongo_documents = undefined;
  result.neo4j_node_cells = undefined;
  result.mongo_copy_documents = undefined;
  result.large_value_cells = undefined;
  result.raw_key_cells = undefined;
  result.raw_blob_cells = undefined;
  result.elasticsearch_raw_body = undefined;
  result.redis_console_output = undefined;
  result.messages = undefined;
  result.error = undefined;
  result.sourceLabel = undefined;
  result.sourceLabelKind = undefined;
  result.sourceQualifier = undefined;
  result.sourceName = undefined;
  result.sourceStatement = undefined;
  result.sourcePreamble = undefined;
}

export function assignDisplayedResult(tab: QueryTab, result: QueryResult) {
  tab.result = markQueryResultRowsRaw(result);
  if (tab.results?.length) {
    const activeIndex = tab.activeResultIndex ?? 0;
    if (activeIndex >= 0 && activeIndex < tab.results.length) {
      tab.results[activeIndex] = tab.result;
    }
  }
}

export function releaseTabResultObjectPayloads(tab: QueryTab) {
  const results = new Set<QueryResult>();
  if (tab.result) results.add(tab.result);
  for (const result of tab.results ?? []) results.add(result);
  for (const run of tab.resultRuns ?? []) {
    if (run.result) results.add(run.result);
    for (const result of run.results ?? []) results.add(result);
  }
  for (const result of results) releaseResultObjectPayload(result);
}
