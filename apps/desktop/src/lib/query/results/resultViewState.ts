import type { QueryResult, QueryTab, ResultViewState } from "@/types/database";
import { uuid } from "@/lib/common/utils";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { clearLegacySortBaseline } from "./resultOrder";

export function captureResultViewState(owner: ResultViewState): ResultViewState {
  return {
    resultOutput: owner.resultOutput,
    resultBaseSql: owner.resultBaseSql,
    resultEditorFingerprint: owner.resultEditorFingerprint,
    resultSortedSql: owner.resultSortedSql,
    resultSortColumn: owner.resultSortColumn,
    resultSortColumnIndex: owner.resultSortColumnIndex,
    resultSortDirection: owner.resultSortDirection,
    resultSortMode: owner.resultSortMode,
    orderByInput: owner.orderByInput,
    structuredOrderByInput: owner.structuredOrderByInput,
    resultPageSql: owner.resultPageSql,
    resultPageLimit: owner.resultPageLimit,
    resultPageOffset: owner.resultPageOffset,
    resultExecutedPageLimit: owner.resultExecutedPageLimit,
    resultExecutedPageOffset: owner.resultExecutedPageOffset,
    resultQueryResultMaxRowsOverride: owner.resultQueryResultMaxRowsOverride,
    resultCountSql: owner.resultCountSql,
    resultTotalRowCount: owner.resultTotalRowCount,
    resultTotalRowCountLoading: owner.resultTotalRowCountLoading,
    activeResultIndex: owner.activeResultIndex,
    resultGridRevision: owner.resultGridRevision,
    resultViewGeneration: owner.resultViewGeneration,
    resultColumnWidthRevision: owner.resultColumnWidthRevision,
    resultLocalSortOriginalRows: owner.resultLocalSortOriginalRows,
    resultLocalSortOriginalLargeValueCells: owner.resultLocalSortOriginalLargeValueCells,
    resultLocalSortOriginalRawKeyCells: owner.resultLocalSortOriginalRawKeyCells,
    resultLocalSortOriginalMongoDocuments: owner.resultLocalSortOriginalMongoDocuments,
    resultLocalSortOriginalMongoCopyDocuments: owner.resultLocalSortOriginalMongoCopyDocuments,
  } satisfies Record<keyof ResultViewState, unknown>;
}

export function clearResultNavigationState(tab: QueryTab) {
  tab.resultOutput = undefined;
  tab.resultSortedSql = undefined;
  tab.resultSortColumn = undefined;
  tab.resultSortColumnIndex = undefined;
  tab.resultSortDirection = undefined;
  tab.resultSortMode = undefined;
  clearLegacySortBaseline(tab);
  tab.orderByInput = undefined;
  tab.structuredOrderByInput = undefined;
  tab.resultPageSql = undefined;
  tab.resultPageLimit = undefined;
  tab.resultPageOffset = undefined;
  tab.resultExecutedPageLimit = undefined;
  tab.resultExecutedPageOffset = undefined;
  tab.resultQueryResultMaxRowsOverride = undefined;
  tab.resultCountSql = undefined;
  tab.resultTotalRowCount = undefined;
  tab.resultTotalRowCountLoading = false;
  tab.resultSessionId = undefined;
  tab.resultClientSessionId = undefined;
}

// 本地排序会重置按行号定位的视口快照，但同一批行上的列值条件仍有效。
// 只标记本次重排的行数组和前后两代，重新查询或翻页时不能沿用条件。
const localSortTransitions = new WeakMap<QueryResult["rows"], { previous: string | undefined; current: string }>();

export function isLocalSortTransition(rows: QueryResult["rows"], previous?: string, current?: string) {
  const transition = localSortTransitions.get(rows);
  return !!transition && transition.previous === previous && transition.current === current;
}

export type ResultPublicationOrigin = "execute" | "refresh" | "page" | "sort" | "local-sort" | "append" | "disk-restore";

/**
 * Single writer of `resultViewGeneration`, the logical-result identity used by
 * the tab-switch view snapshot cache (`dataGridViewStateCache.ts`).
 *
 * New value by default, so a path that forgets to classify itself still fails
 * safe (the old view snapshot stops matching) instead of replaying a stale
 * viewport. `append` extends the current dataset; `disk-restore` inherits, so
 * an evicted-then-restored payload keeps its captured view. No other code path
 * may assign the token directly.
 */
export function publishResultGeneration(tab: QueryTab, origin: ResultPublicationOrigin) {
  if (origin === "disk-restore") return;
  if (origin === "append") {
    tab.resultViewGeneration ??= uuid();
    return;
  }
  const previous = tab.resultViewGeneration;
  tab.resultViewGeneration = uuid();
  if (origin === "local-sort" && tab.result) localSortTransitions.set(tab.result.rows, { previous, current: tab.resultViewGeneration });
  if (origin === "refresh" && tab.mode === "query" && tab.result && !isQueryExecutionErrorResult(tab.result)) {
    tab.resultColumnWidthRevision = tab.resultViewGeneration;
  }
}

export function applyLocalSortView(tab: QueryTab) {
  const sort = tab.result?.local_sort;
  tab.resultSortColumn = sort?.column;
  tab.resultSortColumnIndex = sort?.columnIndex;
  tab.resultSortDirection = sort?.direction;
  tab.resultSortMode = sort ? "local" : undefined;
  tab.resultSortedSql = undefined;
}
