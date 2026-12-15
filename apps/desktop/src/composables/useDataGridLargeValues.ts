import { computed, nextTick, onActivated, onDeactivated, ref, watch, type ComputedRef, type Ref } from "vue";
import * as api from "@/lib/backend/api";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { chunkLegacyLargeValueRequests, fetchLegacyLargeValueRequestChunk, legacyLargeValueRowPredicate, resolveCapturedLegacyLargeValueCells, type LegacyLargeValueContext } from "@/lib/dataGrid/legacyLargeValueExport";
import { useConnectionStore } from "@/stores/connectionStore";
import { buildTableSelectSql } from "@/lib/table/tableSelectSql";
import { DBX_ROWID_COLUMN, postgresTupleLocatorUnsupportedEngine, shouldIncludeSyntheticRowId } from "@/lib/table/tableEditing";
import { isPostgresTupleLocatorRejection, markRowIdLocatorUnsupportedForError, queryResultErrorText, rowIdLocatorTableKey, rowIdLocatorUnsupported, shouldKeepRowIdLocatorDisabled, shouldRetryWithoutRowIdLocator } from "@/lib/table/tableRowIdSupport";
import { queryTimeoutSecsForConnection } from "@/lib/sql/queryTimeout";
import { SnapshotCompletionError } from "@/lib/export/snapshotCompletion";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { materializeLargeValueSnapshot, waitForLargeValueSnapshot } from "@/lib/dataGrid/largeValueSnapshot";
import type { ColumnInfo, ConnectionConfig, DatabaseType, QueryResult } from "@/types/database";
import type { DataGridRuntimeScope } from "@/lib/dataGrid/dataGridRuntime";
import {
  createResultScopedPendingRequests,
  createResultScopedRowCache,
  isTableDataVisiblePreviewColumn,
  largeValueCellKey,
  largeValueCellMap,
  TABLE_DATA_VISIBLE_PREVIEW_CACHE_CONTENT_MAX_BYTES,
  TABLE_DATA_VISIBLE_PREVIEW_CACHE_ROWS,
  TABLE_DATA_VISIBLE_PREVIEW_SIZE,
  tableDataVisiblePreviewContentBytes,
  tableDataVisiblePreviewRowRange,
  type ResultScopedRowCache,
} from "@/lib/dataGrid/dataGridLargeValues";
import { CANVAS_DATA_GRID_ROW_HEIGHT } from "@/lib/dataGrid/canvasDataGridRenderer";
import { createResultKeyLocator } from "@/lib/dataGrid/resultKeyLocator";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";

interface LargeValueRowItem {
  id: number;
  sourceIndex?: number;
  data: CellValue[];
  isNew: boolean;
  isDraft?: boolean;
  isDeleted: boolean;
  isDirtyCol: boolean[];
}

interface LargeValueTableMeta {
  catalog?: string;
  database?: string;
  schema?: string;
  tableName: string;
  tableType?: string;
  columns: ColumnInfo[];
  primaryKeys: string[];
  accessMethod?: string;
}

export interface UseDataGridLargeValuesOptions {
  result: ComputedRef<QueryResult>;
  tableMeta: ComputedRef<LargeValueTableMeta | undefined>;
  databaseType: ComputedRef<DatabaseType | undefined>;
  connectionId: ComputedRef<string | undefined>;
  executionDatabase: ComputedRef<string>;
  resultSourceColumns: ComputedRef<string[]>;
  allColumnTypes: ComputedRef<Array<string | undefined>>;
  renderedGridColumns: ComputedRef<Array<{ actualColIdx: number }>>;
  showTranspose: Ref<boolean>;
  displayRowCount: ComputedRef<number>;
  rowHeight?: ComputedRef<number>;
  gridScrollerElement: () => HTMLElement | null;
  getScrollTop?: () => number;
  displayItemAt: (displayIndex: number) => LargeValueRowItem | undefined;
  getRowItem: (rowId: number) => LargeValueRowItem | undefined;
  tableColumnForGridColumn: (columnIndex: number) => ColumnInfo | undefined;
  formatCell: (value: CellValue, columnIndex?: number, originalBytes?: number, limitDisplay?: boolean, row?: readonly CellValue[]) => string;
  formatCellCached: (value: CellValue, columnIndex?: number, originalBytes?: number, row?: readonly CellValue[]) => string;
  scheduleCanvasDraw: () => void;
  clearCellFormatCache: () => void;
  invalidateResultEstimate: (result: QueryResult) => void;
  connectionIdentifierQuote: (connectionId?: string) => string | undefined;
  getConnectionConfig: (connectionId: string) => ConnectionConfig | undefined;
  includeDatabaseName: ComputedRef<boolean>;
  globalQueryTimeoutSecs: ComputedRef<number>;
  resultLifecycle: { beginOperation: () => number; isCurrent: (operation: number) => boolean };
  largeValueResolutionVersion: Ref<number>;
  runtimeScope: DataGridRuntimeScope;
  uuid: () => string;
  translate: (key: string, params?: Record<string, unknown>) => string;
  translateBackendError: (error: unknown) => string;
  appendDebugLog: (level: "info" | "warn" | "error", message: string, payload?: unknown) => void;
  toast: (message: string, duration?: number) => void;
  cloneRow: (rowId: number, resolved?: Map<number, CellValue>) => void;
  cloneRows: (rowIds: number[], resolved: Map<number, Map<number, CellValue>>) => void;
}

type ResolvedLargeValueCells = Map<number, Map<number, CellValue>>;
export interface LargeValueSnapshotDownloadTarget {
  readonly result: QueryResult;
  readonly rowId: number;
  readonly sourceIndex: number;
  readonly columnIndex: number;
  readonly valueRef: string;
  readonly context: Readonly<NonNullable<QueryResult["large_value_context"]>>;
  readonly connectionId: string | undefined;
  readonly database: string;
  readonly operation: number;
  readonly signal: AbortSignal;
}
const materializedSnapshotBytes = new WeakMap<QueryResult, Map<string, number>>();
type LargeValueCellRequest = {
  rowId: number;
  sourceIndex: number;
  columnIndex: number;
  originalBytes: number;
};
export interface LargeValueExportCell {
  rowId: number;
  sourceIndex: number;
  columnIndex: number;
}

export function useDataGridLargeValues(options: UseDataGridLargeValuesOptions) {
  const pendingLargeValueHydrations = createResultScopedPendingRequests<boolean>();
  const snapshotExecutionIds = new Set<string>();
  let snapshotController = new AbortController();
  const cancelSnapshotReads = () => {
    snapshotController.abort(new Error("LOB reading cancelled locally"));
    snapshotController = new AbortController();
    for (const executionId of snapshotExecutionIds) void api.cancelQuery(executionId).catch(() => {});
    snapshotExecutionIds.clear();
  };
  watch(() => [options.result.value, options.connectionId.value, options.executionDatabase.value], cancelSnapshotReads);
  options.runtimeScope.addCleanup(cancelSnapshotReads);
  const largeValueCellsByKey = computed(() => largeValueCellMap(options.result.value));
  type VisibleLargeValuePreviewRequest = {
    item: LargeValueRowItem;
    sourceIndex: number;
    initialValues: Map<number, { value: CellValue; revision: number }>;
  };
  const visibleLargeValuePreviewCaches = new WeakMap<QueryResult, ResultScopedRowCache<CellValue>>();
  const visibleLargeValuePreviewCellRevisions = new WeakMap<QueryResult, Map<string, number>>();
  const failedVisibleLargeValuePreviewResults = new WeakSet<QueryResult>();
  const visibleLargeValuePreviewVersion = ref(0);
  let visibleLargeValuePreviewTimer = 0;
  let visibleLargeValuePreviewRequestedGeneration = 0;
  let visibleLargeValuePreviewActive = true;
  const visibleLargeValuePreviewExecutionIds = new Map<number, string>();

  function isLargeValuePreview(item: LargeValueRowItem | undefined, columnIndex: number): boolean {
    if (!item || item.isNew || item.isDraft || item.sourceIndex === undefined || item.isDirtyCol[columnIndex]) return false;
    return largeValueCellsByKey.value.has(largeValueCellKey(item.sourceIndex, columnIndex));
  }

  function largeValueOriginalBytes(item: Pick<LargeValueRowItem, "sourceIndex" | "isNew" | "isDraft" | "isDirtyCol"> | undefined, columnIndex: number): number | undefined {
    // Other PostgreSQL preview types still carry an internal estimate, not an exact size.
    const hasKnownByteSize = options.databaseType.value === "mysql" || (options.databaseType.value === "postgres" && options.allColumnTypes.value[columnIndex]?.trim().toLowerCase() === "bytea");
    if (!hasKnownByteSize || !item || item.isNew || item.isDraft || item.sourceIndex === undefined || item.isDirtyCol[columnIndex]) return undefined;
    return largeValueCellsByKey.value.get(largeValueCellKey(item.sourceIndex, columnIndex))?.original_bytes;
  }

  function formatGridItemCell(item: LargeValueRowItem, columnIndex: number, includeSnapshotLabel = true): string {
    if (isPendingDecode(item, columnIndex)) return options.translate("grid.largeValuePendingDecode");
    const preview = visibleLargeValuePreviewValue(item.sourceIndex, columnIndex);
    const text = options.formatCellCached(preview === undefined ? (item.data[columnIndex] ?? null) : preview, columnIndex, largeValueOriginalBytes(item, columnIndex), item.data);
    return includeSnapshotLabel && snapshotReference(item, columnIndex) ? options.translate("grid.largeValueSnapshotPreview", { value: text }) : text;
  }

  function isPendingDecode(item: LargeValueRowItem | undefined, columnIndex: number): boolean {
    return !!item && isLargeValuePreview(item, columnIndex) && largeValueCellsByKey.value.get(largeValueCellKey(item.sourceIndex!, columnIndex))?.pending_decode === true;
  }

  function snapshotReference(item: LargeValueRowItem | undefined, columnIndex: number): string | undefined {
    if (!item || !isLargeValuePreview(item, columnIndex) || item.sourceIndex === undefined) return undefined;
    return largeValueCellsByKey.value.get(largeValueCellKey(item.sourceIndex, columnIndex))?.value_ref;
  }

  function captureSnapshotDownloadTarget(rowId: number, columnIndex: number): LargeValueSnapshotDownloadTarget | undefined {
    const result = options.result.value;
    const item = options.getRowItem(rowId);
    const valueRef = snapshotReference(item, columnIndex);
    const context = result.large_value_context;
    if (!valueRef || !context || item?.sourceIndex === undefined) return undefined;
    return {
      result,
      rowId,
      sourceIndex: item.sourceIndex,
      columnIndex,
      valueRef,
      context: { ...context },
      connectionId: options.connectionId.value,
      database: options.executionDatabase.value,
      operation: options.resultLifecycle.beginOperation(),
      signal: snapshotController.signal,
    };
  }

  function isSnapshotDownloadTargetCurrent(target: LargeValueSnapshotDownloadTarget): boolean {
    if (target.signal.aborted || options.runtimeScope.disposed || !options.resultLifecycle.isCurrent(target.operation) || options.result.value !== target.result || options.connectionId.value !== target.connectionId || options.executionDatabase.value !== target.database) return false;
    const item = options.getRowItem(target.rowId);
    const context = options.result.value.large_value_context;
    return item?.sourceIndex === target.sourceIndex && snapshotReference(item, target.columnIndex) === target.valueRef && !!context && (["connectionId", "database", "clientSessionId", "txnSessionId", "catalog"] as const).every((key) => context[key] === target.context[key]);
  }

  async function downloadSnapshotTarget(target: LargeValueSnapshotDownloadTarget, filePath: string, downloadEncoding?: "binary" | "utf8" | "gbk"): Promise<void> {
    if (!isSnapshotDownloadTargetCurrent(target)) throw new Error("LOB result context changed");
    const executionId = options.uuid();
    snapshotExecutionIds.add(executionId);
    try {
      await waitForLargeValueSnapshot(api.downloadLargeValue({ ...target.context, valueRef: target.valueRef, executionId, downloadEncoding }, filePath, target.signal), target.signal);
      if (!isSnapshotDownloadTargetCurrent(target)) throw new Error("LOB result context changed");
    } finally {
      snapshotExecutionIds.delete(executionId);
    }
  }

  async function downloadSnapshotCell(rowId: number, columnIndex: number, filePath: string, downloadEncoding?: "binary" | "utf8" | "gbk"): Promise<void> {
    const target = captureSnapshotDownloadTarget(rowId, columnIndex);
    if (!target) throw new Error("LOB snapshot is unavailable");
    await downloadSnapshotTarget(target, filePath, downloadEncoding);
  }

  function formatGridItemCellForConfirmation(item: LargeValueRowItem, columnIndex: number): string {
    if (isPendingDecode(item, columnIndex)) return options.translate("grid.largeValuePendingDecode");
    return options.formatCell(item.data[columnIndex], columnIndex, largeValueOriginalBytes(item, columnIndex), false, item.data);
  }

  function requiresOriginalKeys(result = options.result.value): boolean {
    const id = options.connectionId.value;
    return !!result.raw_key_cells?.length || !!result.large_value_cells?.some((cell) => cell.pending_decode) || (!!id && mysqlDataCharsetEnabled(options.getConnectionConfig(id)));
  }

  function largeValueSourceColumnIndex(columnName: string): number {
    const normalized = columnName.toLocaleLowerCase();
    const indexes = options.resultSourceColumns.value.flatMap((column, index) => (column.toLocaleLowerCase() === normalized ? [index] : []));
    if (requiresOriginalKeys() && indexes.length !== 1) return -1;
    return indexes[0] ?? -1;
  }

  function visibleLargeValuePreviewCache(result: QueryResult): ResultScopedRowCache<CellValue> {
    let cache = visibleLargeValuePreviewCaches.get(result);
    if (!cache) {
      cache = createResultScopedRowCache(TABLE_DATA_VISIBLE_PREVIEW_CACHE_ROWS, {
        maxBytes: TABLE_DATA_VISIBLE_PREVIEW_CACHE_CONTENT_MAX_BYTES,
        sizeOf: tableDataVisiblePreviewContentBytes,
      });
      visibleLargeValuePreviewCaches.set(result, cache);
    }
    return cache;
  }

  function visibleLargeValuePreviewCellRevisionKey(sourceIndex: number, columnIndex: number): string {
    return `${sourceIndex}:${columnIndex}`;
  }

  function visibleLargeValuePreviewCellRevision(result: QueryResult, sourceIndex: number, columnIndex: number): number {
    return visibleLargeValuePreviewCellRevisions.get(result)?.get(visibleLargeValuePreviewCellRevisionKey(sourceIndex, columnIndex)) ?? 0;
  }

  function bumpVisibleLargeValuePreviewCellRevision(result: QueryResult, sourceIndex: number, columnIndex: number) {
    let revisions = visibleLargeValuePreviewCellRevisions.get(result);
    if (!revisions) {
      revisions = new Map<string, number>();
      visibleLargeValuePreviewCellRevisions.set(result, revisions);
    }
    const key = visibleLargeValuePreviewCellRevisionKey(sourceIndex, columnIndex);
    revisions.set(key, (revisions.get(key) ?? 0) + 1);
  }

  function invalidateVisibleLargeValuePreviewCell(rowId: number, columnIndex: number) {
    const item = options.getRowItem(rowId);
    const sourceIndex = item?.sourceIndex ?? (rowId >= 0 ? rowId : undefined);
    if (sourceIndex === undefined) return;
    bumpVisibleLargeValuePreviewCellRevision(options.result.value, sourceIndex, columnIndex);
    const cache = visibleLargeValuePreviewCaches.get(options.result.value);
    if (!cache?.has(sourceIndex, columnIndex)) return;
    cache.forget(sourceIndex, columnIndex);
    visibleLargeValuePreviewVersion.value += 1;
    options.scheduleCanvasDraw();
  }

  function visibleLargeValuePreviewValue(sourceIndex: number | undefined, columnIndex: number): CellValue | undefined {
    if (sourceIndex === undefined || !largeValueCellsByKey.value.has(largeValueCellKey(sourceIndex, columnIndex))) return undefined;
    void visibleLargeValuePreviewVersion.value;
    return visibleLargeValuePreviewCaches.get(options.result.value)?.get(sourceIndex, columnIndex);
  }

  function visibleLargeValuePreviewSearchText(sourceIndex: number | undefined, columnIndex: number): string | undefined {
    const preview = visibleLargeValuePreviewValue(sourceIndex, columnIndex);
    if (preview === undefined) return undefined;
    return preview === null ? "" : options.formatCellCached(preview, columnIndex).toLowerCase();
  }

  function visibleLargeValuePreviewColumnIndexes(): number[] {
    const rendered = options.renderedGridColumns.value.map((column) => column.actualColIdx);
    return [...new Set(rendered)].filter((columnIndex) => {
      const dataType = options.tableColumnForGridColumn(columnIndex)?.data_type ?? options.allColumnTypes.value[columnIndex] ?? "";
      return isTableDataVisiblePreviewColumn(options.databaseType.value, dataType);
    });
  }

  function evictVisibleLargeValuePreviews(cache: ResultScopedRowCache<CellValue>, protectedRows: ReadonlySet<number>): boolean {
    return cache.evict(protectedRows).length > 0;
  }

  async function hydrateVisibleLargeValuePreviews(generation: number) {
    const sourceResult = options.result.value;
    const tableMeta = options.tableMeta.value;
    const scroller = options.gridScrollerElement();
    if (
      !visibleLargeValuePreviewActive ||
      generation !== visibleLargeValuePreviewRequestedGeneration ||
      failedVisibleLargeValuePreviewResults.has(sourceResult) ||
      options.showTranspose.value ||
      (options.databaseType.value !== "mysql" && options.databaseType.value !== "postgres") ||
      !options.connectionId.value ||
      !tableMeta?.tableName ||
      tableMeta.primaryKeys.length === 0 ||
      !scroller
    )
      return;

    const scrollTop = options.getScrollTop?.() ?? scroller.scrollTop;
    const range = tableDataVisiblePreviewRowRange(scrollTop, scroller.clientHeight, options.rowHeight?.value ?? CANVAS_DATA_GRID_ROW_HEIGHT, options.displayRowCount.value);
    if (!range) return;
    const cache = visibleLargeValuePreviewCache(sourceResult);
    const activeSourceRows = new Set<number>();
    const requests = new Map<number, VisibleLargeValuePreviewRequest>();
    const targetColumnIndexes = visibleLargeValuePreviewColumnIndexes();
    for (let displayIndex = range.start; displayIndex < range.end; displayIndex++) {
      const item = options.displayItemAt(displayIndex);
      if (!item || item.sourceIndex === undefined || item.isNew || item.isDraft) continue;
      activeSourceRows.add(item.sourceIndex);
      cache.touch(item.sourceIndex);
      const initialValues = new Map<number, { value: CellValue; revision: number }>();
      for (const columnIndex of targetColumnIndexes) {
        if (!isLargeValuePreview(item, columnIndex) || isPendingDecode(item, columnIndex) || cache.has(item.sourceIndex, columnIndex)) continue;
        initialValues.set(columnIndex, {
          value: item.data[columnIndex] ?? null,
          revision: visibleLargeValuePreviewCellRevision(sourceResult, item.sourceIndex, columnIndex),
        });
      }
      if (initialValues.size > 0) requests.set(item.sourceIndex, { item, sourceIndex: item.sourceIndex, initialValues });
    }

    if (requests.size === 0) {
      if (evictVisibleLargeValuePreviews(cache, activeSourceRows)) {
        visibleLargeValuePreviewVersion.value += 1;
        options.scheduleCanvasDraw();
      }
      return;
    }

    const primaryKeyIndexes = tableMeta.primaryKeys.map(largeValueSourceColumnIndex);
    if (primaryKeyIndexes.some((index) => index < 0)) return;
    const requestedColumnIndexes = [...new Set([...requests.values()].flatMap((request) => [...request.initialValues.keys()]))];
    const selectedColumns = [...tableMeta.primaryKeys];
    for (const columnIndex of requestedColumnIndexes) {
      const sourceColumn = options.resultSourceColumns.value[columnIndex];
      if (sourceColumn && !selectedColumns.some((column) => column.toLocaleLowerCase() === sourceColumn.toLocaleLowerCase())) selectedColumns.push(sourceColumn);
    }
    const selectedColumnTypes = selectedColumns.map((column) => tableMeta.columns.find((candidate) => candidate.name.toLocaleLowerCase() === column.toLocaleLowerCase())?.data_type ?? "");
    const originalKeys = requiresOriginalKeys(sourceResult);
    const sourceLocator = createResultKeyLocator(sourceResult, primaryKeyIndexes, originalKeys, options.translate("grid.largeValueOriginalKeyUnavailable"));
    const predicates = await Promise.all([...requests.values()].map((request) => largeValueRowPredicate(request.sourceIndex, primaryKeyIndexes)));
    if (!visibleLargeValuePreviewActive || generation !== visibleLargeValuePreviewRequestedGeneration || options.result.value !== sourceResult) return;
    const locatorTableKey = options.connectionId.value ? rowIdLocatorTableKey(options.connectionId.value, tableMeta.database, tableMeta.schema, tableMeta.catalog, tableMeta.tableName) : undefined;
    const buildPreviewSql = (includeRowId: boolean) =>
      buildTableSelectSql({
        databaseType: options.databaseType.value,
        serverVersion: options.getConnectionConfig(options.connectionId.value!)?.database_info?.productVersion,
        identifierQuote: options.connectionIdentifierQuote(options.connectionId.value),
        database: tableMeta.database,
        schema: tableMeta.schema,
        tableName: tableMeta.tableName,
        tableType: tableMeta.tableType,
        catalog: tableMeta.catalog,
        columns: selectedColumns,
        columnTypes: selectedColumnTypes,
        largeValuePreviewSize: TABLE_DATA_VISIBLE_PREVIEW_SIZE,
        primaryKeys: tableMeta.primaryKeys,
        whereInput: predicates.map((predicate) => `(${predicate})`).join(" OR "),
        limit: requests.size,
        offset: 0,
        includeRowId,
      });
    const sql = await buildPreviewSql(
      shouldIncludeSyntheticRowId(options.databaseType.value, tableMeta.primaryKeys, tableMeta.tableType, tableMeta.accessMethod) &&
        !(options.connectionId.value ? rowIdLocatorUnsupported(options.connectionId.value, locatorTableKey) : false) &&
        !postgresTupleLocatorUnsupportedEngine(useConnectionStore().getConfig(options.connectionId.value)),
    );
    if (!visibleLargeValuePreviewActive || generation !== visibleLargeValuePreviewRequestedGeneration || options.result.value !== sourceResult) return;
    const connectionId = options.connectionId.value;
    if (!connectionId) return;
    const connection = options.getConnectionConfig(connectionId);
    const executionId = options.uuid();
    visibleLargeValuePreviewExecutionIds.set(generation, executionId);
    let results: QueryResult[];
    try {
      const executePreview = (previewSql: string) =>
        api.executeMulti(connectionId, options.executionDatabase.value, previewSql, undefined, executionId, {
          maxRows: requests.size,
          fetchSize: requests.size,
          resultKeyColumns: tableMeta.primaryKeys,
          tableDataPreview: true,
          timeoutSecs: queryTimeoutSecsForConnection(connection, options.globalQueryTimeoutSecs.value),
        });
      try {
        results = await executePreview(sql);
      } catch (error) {
        const errorText = error instanceof Error ? error.message : String(error);
        if (!sql.includes(DBX_ROWID_COLUMN) || !isPostgresTupleLocatorRejection(errorText)) throw error;
        const fallbackResults = await executePreview(await buildPreviewSql(false));
        if (!shouldKeepRowIdLocatorDisabled(fallbackResults[0])) throw error;
        if (options.connectionId.value) markRowIdLocatorUnsupportedForError(options.connectionId.value, locatorTableKey, errorText);
        results = fallbackResults;
      }
      // Engines that reject the tuple locator (PolarDB column-store tables,
      // #15865; Hologres, #15066) fail this preview outright; retry once without
      // it, mirroring the grid's main load fallback, and remember the failure.
      if (shouldRetryWithoutRowIdLocator(sql, results[0])) {
        const failedPreviewResult = results[0];
        const fallbackResults = await executePreview(await buildPreviewSql(false));
        if (shouldKeepRowIdLocatorDisabled(fallbackResults[0]) && options.connectionId.value) {
          markRowIdLocatorUnsupportedForError(options.connectionId.value, locatorTableKey, queryResultErrorText(failedPreviewResult));
          results = fallbackResults;
        }
      }
    } finally {
      if (visibleLargeValuePreviewExecutionIds.get(generation) === executionId) visibleLargeValuePreviewExecutionIds.delete(generation);
    }
    if (!visibleLargeValuePreviewActive || generation !== visibleLargeValuePreviewRequestedGeneration || options.result.value !== sourceResult) return;
    const result = results[0];
    if (!result || result.execution_error) {
      throw new Error(result?.error ? options.translateBackendError(result.error) : String(result?.rows?.[0]?.[0] ?? options.translate("grid.largeValueLoadFailed")));
    }
    const resultColumnIndexes = selectedColumns.map((column) => {
      const normalized = column.toLocaleLowerCase();
      return result.columns.findIndex((resultColumn) => resultColumn.toLocaleLowerCase() === normalized);
    });
    if (resultColumnIndexes.some((index) => index < 0)) throw new Error(options.translate("grid.largeValueColumnUnavailable"));
    const resultPrimaryKeyIndexes = resultColumnIndexes.slice(0, tableMeta.primaryKeys.length);
    const resultLocator = createResultKeyLocator(result, resultPrimaryKeyIndexes, originalKeys, options.translate("grid.largeValueOriginalKeyUnavailable"));
    const valuesByIdentity = new Map<string, { row: CellValue[]; rowIndex: number }>();
    result.rows.forEach((row, rowIndex) => {
      const identity = resultLocator.identity(rowIndex);
      if (valuesByIdentity.has(identity)) throw new Error(options.translate("grid.largeValueOriginalKeyUnavailable"));
      valuesByIdentity.set(identity, { row, rowIndex });
    });
    const resolvedLargeCells = largeValueCellMap(result);
    const currentLargeValueCells = largeValueCellMap(sourceResult);
    let changed = false;
    for (const request of requests.values()) {
      const currentRow = sourceResult.rows[request.sourceIndex];
      if (!currentRow) continue;
      const identity = sourceLocator.identity(request.sourceIndex);
      const resolved = valuesByIdentity.get(identity);
      if (!resolved) continue;
      for (const [columnIndex, initialValue] of request.initialValues) {
        if (!currentLargeValueCells.has(largeValueCellKey(request.sourceIndex, columnIndex)) || currentRow[columnIndex] !== initialValue.value || visibleLargeValuePreviewCellRevision(sourceResult, request.sourceIndex, columnIndex) !== initialValue.revision) continue;
        const sourceColumn = options.resultSourceColumns.value[columnIndex];
        const selectedIndex = selectedColumns.findIndex((column) => column.toLocaleLowerCase() === sourceColumn?.toLocaleLowerCase());
        const resultIndex = resultColumnIndexes[selectedIndex];
        if (resultIndex === undefined || resultIndex < 0) continue;
        if (resolvedLargeCells.get(largeValueCellKey(resolved.rowIndex, resultIndex))?.pending_decode) continue;
        const previewValue = resolved.row[resultIndex] ?? null;
        cache.remember(request.sourceIndex, columnIndex, previewValue);
        changed = true;
      }
    }
    if (evictVisibleLargeValuePreviews(cache, activeSourceRows)) changed = true;
    if (!changed) return;
    visibleLargeValuePreviewVersion.value += 1;
    options.scheduleCanvasDraw();
  }

  async function runVisibleLargeValuePreviewHydration(generation: number) {
    if (!visibleLargeValuePreviewActive || generation !== visibleLargeValuePreviewRequestedGeneration) return;
    const sourceResult = options.result.value;
    try {
      await hydrateVisibleLargeValuePreviews(generation);
    } catch (error) {
      if (options.result.value === sourceResult && generation === visibleLargeValuePreviewRequestedGeneration && !failedVisibleLargeValuePreviewResults.has(sourceResult)) {
        failedVisibleLargeValuePreviewResults.add(sourceResult);
        options.appendDebugLog("warn", "[DBX][DataGrid:visible-large-value-preview] disabled for result", error);
      }
    }
  }

  function cancelVisibleLargeValuePreviewHydrations() {
    for (const [generation, executionId] of visibleLargeValuePreviewExecutionIds) {
      visibleLargeValuePreviewExecutionIds.delete(generation);
      void api.cancelQuery(executionId).catch((error) => options.appendDebugLog("warn", "[DBX][DataGrid:visible-large-value-preview] cancel failed", error));
    }
  }

  function scheduleVisibleLargeValuePreviewHydration(delay = 150) {
    if (!visibleLargeValuePreviewActive) return;
    const generation = ++visibleLargeValuePreviewRequestedGeneration;
    cancelVisibleLargeValuePreviewHydrations();
    window.clearTimeout(visibleLargeValuePreviewTimer);
    visibleLargeValuePreviewTimer = window.setTimeout(() => {
      visibleLargeValuePreviewTimer = 0;
      void runVisibleLargeValuePreviewHydration(generation);
    }, delay);
  }

  function pauseVisibleLargeValuePreviewHydration() {
    visibleLargeValuePreviewActive = false;
    visibleLargeValuePreviewRequestedGeneration += 1;
    cancelVisibleLargeValuePreviewHydrations();
    window.clearTimeout(visibleLargeValuePreviewTimer);
    visibleLargeValuePreviewTimer = 0;
  }

  function resumeVisibleLargeValuePreviewHydration() {
    visibleLargeValuePreviewActive = true;
    scheduleVisibleLargeValuePreviewHydration();
  }

  watch(
    () => [options.result.value, options.result.value.rows.length, options.renderedGridColumns.value.map((column) => column.actualColIdx).join(","), options.showTranspose.value] as const,
    () => {
      nextTick(() => scheduleVisibleLargeValuePreviewHydration());
    },
    { immediate: true },
  );
  onActivated(resumeVisibleLargeValuePreviewHydration);
  onDeactivated(pauseVisibleLargeValuePreviewHydration);
  options.runtimeScope.addCleanup(pauseVisibleLargeValuePreviewHydration);

  function captureLegacyContext(sourceIndexes: number[]): LegacyLargeValueContext {
    const selectedSourceIndexes = new Set(sourceIndexes);
    const connectionId = options.connectionId.value;
    const connection = connectionId ? options.getConnectionConfig(connectionId) : undefined;
    const tableMeta = options.tableMeta.value;
    return {
      databaseType: options.databaseType.value,
      connectionId,
      executionDatabase: options.executionDatabase.value,
      tableMeta: tableMeta ? JSON.parse(JSON.stringify(tableMeta)) : undefined,
      sourceColumns: [...options.resultSourceColumns.value],
      requiresOriginalKeys: requiresOriginalKeys(),
      rawKeyCells: options.result.value.raw_key_cells?.filter((cell) => selectedSourceIndexes.has(cell.row_index)).map((cell) => ({ ...cell })),
      rows: sourceIndexes.reduce<CellValue[][]>((rows, index) => {
        const row = options.result.value.rows[index];
        if (row) rows[index] = JSON.parse(JSON.stringify(row));
        return rows;
      }, []),
      identifierQuote: options.connectionIdentifierQuote(connectionId),
      serverVersion: connection?.database_info?.productVersion,
      includeDatabaseName: options.includeDatabaseName.value,
      includeRowId:
        !!tableMeta &&
        shouldIncludeSyntheticRowId(options.databaseType.value, tableMeta.primaryKeys, tableMeta.tableType, tableMeta.accessMethod) &&
        !(connectionId ? rowIdLocatorUnsupported(connectionId, rowIdLocatorTableKey(connectionId, tableMeta.database, tableMeta.schema, tableMeta.catalog, tableMeta.tableName)) : false) &&
        !postgresTupleLocatorUnsupportedEngine(connection),
      timeoutSecs: queryTimeoutSecsForConnection(connection, options.globalQueryTimeoutSecs.value),
    };
  }

  function chunkLargeValueRequests(requests: LargeValueCellRequest[], databaseType = options.databaseType.value) {
    return chunkLegacyLargeValueRequests(requests, databaseType);
  }

  function largeValueRowPredicate(sourceIndex: number, primaryKeyIndexes: number[], context = captureLegacyContext([sourceIndex])) {
    return legacyLargeValueRowPredicate(context, sourceIndex, primaryKeyIndexes, options);
  }

  function fetchLargeValueRequestChunk(columnIndex: number, requests: LargeValueCellRequest[], primaryKeyIndexes: number[], resolved: ResolvedLargeValueCells, context = captureLegacyContext(requests.map((request) => request.sourceIndex))) {
    return fetchLegacyLargeValueRequestChunk(context, columnIndex, requests, primaryKeyIndexes, resolved, options);
  }

  function captureSourceValues(cells: LargeValueExportCell[]) {
    const metadata = largeValueCellMap(options.result.value);
    const requestsByColumn = new Map<number, LargeValueCellRequest[]>();
    for (const cell of cells) {
      const value = metadata.get(largeValueCellKey(cell.sourceIndex, cell.columnIndex));
      if (!value || value.value_ref) continue;
      const requests = requestsByColumn.get(cell.columnIndex) ?? [];
      if (!requests.some((request) => request.rowId === cell.rowId)) requests.push({ ...cell, originalBytes: value.original_bytes });
      requestsByColumn.set(cell.columnIndex, requests);
    }
    const context = captureLegacyContext(cells.map((cell) => cell.sourceIndex));
    const config = context.connectionId ? options.getConnectionConfig(context.connectionId) : undefined;
    const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
    const requests = [...requestsByColumn.values()].flat();
    return (signal: AbortSignal) =>
      resolveCapturedLegacyLargeValueCells(context, requests, signal, options, () => {
        const current = context.connectionId ? options.getConnectionConfig(context.connectionId) : undefined;
        if (!current || connectionConfigFingerprint(current) !== fingerprint) throw new SnapshotCompletionError("failed", "Export connection changed");
      });
  }

  async function resolveLargeValueCells(rowIds: number[], columnIndexes: number[]): Promise<ResolvedLargeValueCells> {
    const signal = snapshotController.signal;
    const sourceResult = options.result.value;
    const connectionId = options.connectionId.value;
    const executionDatabase = options.executionDatabase.value;
    const operation = options.resultLifecycle.beginOperation();
    const isCurrent = () => !signal.aborted && options.result.value === sourceResult && options.connectionId.value === connectionId && options.executionDatabase.value === executionDatabase && options.resultLifecycle.isCurrent(operation);
    const resolved: ResolvedLargeValueCells = new Map();
    let snapshotBytes = 0;
    const requestedColumns = new Set(columnIndexes);
    const requestsByColumn = new Map<number, LargeValueCellRequest[]>();
    for (const rowId of new Set(rowIds)) {
      const item = options.getRowItem(rowId);
      if (!item || item.sourceIndex === undefined) continue;
      for (const columnIndex of requestedColumns) {
        if (!isLargeValuePreview(item, columnIndex)) continue;
        const metadata = largeValueCellsByKey.value.get(largeValueCellKey(item.sourceIndex, columnIndex));
        if (!metadata) continue;
        if (metadata.value_ref) {
          const context = sourceResult.large_value_context;
          if (!context || context.connectionId !== connectionId || context.database !== executionDatabase) {
            throw new Error("LOB result connection is unavailable; execute the query again");
          }
          const executionId = options.uuid();
          snapshotExecutionIds.add(executionId);
          try {
            const value = await materializeLargeValueSnapshot({ ...context, valueRef: metadata.value_ref, executionId }, isCurrent, signal);
            snapshotBytes += new TextEncoder().encode(value).length;
            if (snapshotBytes > 64 * 1024 * 1024) throw new Error("LOB selection exceeds the 64 MiB view/copy limit; use CSV/JSON export or download individual complete values");
            const rowValues = resolved.get(item.id) ?? new Map<number, CellValue>();
            rowValues.set(columnIndex, value);
            resolved.set(item.id, rowValues);
          } finally {
            snapshotExecutionIds.delete(executionId);
          }
          continue;
        }
        const requests = requestsByColumn.get(columnIndex) ?? [];
        requests.push({ rowId: item.id, sourceIndex: item.sourceIndex, columnIndex, originalBytes: metadata.original_bytes });
        requestsByColumn.set(columnIndex, requests);
      }
    }
    if (requestsByColumn.size === 0) return resolved;
    if (
      (options.databaseType.value !== "mysql" && options.databaseType.value !== "postgres" && options.databaseType.value !== "oracle" && options.databaseType.value !== "db2") ||
      !options.connectionId.value ||
      !options.tableMeta.value?.tableName ||
      options.tableMeta.value.primaryKeys.length === 0
    ) {
      throw new Error(options.translate("grid.largeValueNeedsRowIdentifier"));
    }
    const primaryKeyIndexes = options.tableMeta.value.primaryKeys.map(largeValueSourceColumnIndex);
    if (primaryKeyIndexes.some((index) => index < 0)) throw new Error(options.translate("grid.largeValueNeedsRowIdentifier"));

    for (const [columnIndex, requests] of requestsByColumn) {
      for (const chunk of chunkLargeValueRequests(requests)) {
        await fetchLargeValueRequestChunk(columnIndex, chunk, primaryKeyIndexes, resolved);
        if (!isCurrent()) throw new Error("LOB result context changed");
      }
    }
    return resolved;
  }

  /**
   * Resolve every truncated cell the caller can currently see in one batch and
   * write the full values back into the result. Used by the table-preview
   * "load current page" action; the result-level display cache still applies to
   * cells the user has not chosen to expand.
   */
  async function hydrateLargeValueCells(rowIds: number[], columnIndexes: number[]): Promise<number> {
    const sourceResult = options.result.value;
    const resolved = await resolveLargeValueCells(rowIds, columnIndexes);
    // Same staleness guard as the single-cell path: paginating or refreshing
    // mid-load replaces tab.result, and the row metadata below belongs to the
    // result the batch was resolved for.
    if (options.result.value !== sourceResult) return 0;
    let changed = 0;
    for (const [rowId, values] of resolved) {
      const item = options.getRowItem(rowId);
      if (item?.sourceIndex === undefined) continue;
      for (const [columnIndex, value] of values) {
        sourceResult.rows[item.sourceIndex]![columnIndex] = value;
        const hydrationKey = largeValueCellKey(item.sourceIndex, columnIndex);
        const metadata = largeValueCellsByKey.value.get(hydrationKey);
        if (metadata?.value_ref && typeof value === "string") {
          // Keep the shared 64 MiB view/edit budget aware of batch-hydrated
          // cells so later single-cell loads and save baselines stay bounded.
          const sizes = materializedSnapshotBytes.get(sourceResult) ?? new Map<string, number>();
          sizes.set(hydrationKey, new TextEncoder().encode(value).length);
          materializedSnapshotBytes.set(sourceResult, sizes);
        }
        if (metadata?.value_ref) sourceResult.large_value_refs = [...new Set([...(sourceResult.large_value_refs ?? []), metadata.value_ref])];
        sourceResult.large_value_cells = sourceResult.large_value_cells?.filter((cell) => cell.row_index !== item.sourceIndex || cell.column_index !== columnIndex);
        visibleLargeValuePreviewCaches.get(sourceResult)?.forget(item.sourceIndex, columnIndex);
        changed += 1;
      }
    }
    if (changed > 0) {
      options.largeValueResolutionVersion.value += 1;
      options.clearCellFormatCache();
      options.invalidateResultEstimate(sourceResult);
    }
    return changed;
  }

  function reportLargeValueLoadError(error: unknown) {
    options.toast(options.translate("grid.largeValueLoadFailedWithMessage", { message: options.translateBackendError(error) }), 5000);
  }

  async function cloneRow(rowId: number) {
    try {
      const resolved = await resolveLargeValueCells(
        [rowId],
        options.result.value.columns.map((_, index) => index),
      );
      options.cloneRow(rowId, resolved.get(rowId));
    } catch (error) {
      reportLargeValueLoadError(error);
    }
  }

  async function cloneRows(rowIds: number[]) {
    try {
      const resolved = await resolveLargeValueCells(
        rowIds,
        options.result.value.columns.map((_, index) => index),
      );
      options.cloneRows(rowIds, resolved);
    } catch (error) {
      reportLargeValueLoadError(error);
    }
  }

  async function hydrateLargeValueCell(rowId: number, columnIndex: number): Promise<boolean> {
    const item = options.getRowItem(rowId);
    if (!isLargeValuePreview(item, columnIndex) || item?.sourceIndex === undefined) return true;
    const sourceResult = options.result.value;
    const hydrationKey = largeValueCellKey(item.sourceIndex, columnIndex);
    const valueRef = largeValueCellsByKey.value.get(hydrationKey)?.value_ref;
    const ownsSnapshot = !!valueRef;
    const operation = options.resultLifecycle.beginOperation();
    return pendingLargeValueHydrations.run(hydrationKey, sourceResult, async () => {
      try {
        const resolved = await resolveLargeValueCells([rowId], [columnIndex]);
        if (!options.resultLifecycle.isCurrent(operation) || options.result.value !== sourceResult) return false;
        const value = resolved.get(rowId)?.get(columnIndex);
        if (value === undefined && !resolved.get(rowId)?.has(columnIndex)) return false;
        if (ownsSnapshot && typeof value === "string") {
          const sizes = materializedSnapshotBytes.get(sourceResult) ?? new Map<string, number>();
          const bytes = new TextEncoder().encode(value).length;
          const total = [...sizes.values()].reduce((sum, size) => sum + size, 0) - (sizes.get(hydrationKey) ?? 0) + bytes;
          if (total > 64 * 1024 * 1024) throw new Error("LOB result exceeds the 64 MiB view/edit limit; use CSV/JSON export or download individual complete values");
          sizes.set(hydrationKey, bytes);
          materializedSnapshotBytes.set(sourceResult, sizes);
        }
        // Keep row identity so loading another LOB does not clear pending edits or undo history.
        sourceResult.rows[item.sourceIndex!]![columnIndex] = value ?? null;
        if (valueRef) sourceResult.large_value_refs = [...new Set([...(sourceResult.large_value_refs ?? []), valueRef])];
        visibleLargeValuePreviewCaches.get(sourceResult)?.forget(item.sourceIndex!, columnIndex);
        sourceResult.large_value_cells = sourceResult.large_value_cells?.filter((cell) => cell.row_index !== item.sourceIndex || cell.column_index !== columnIndex);
        options.largeValueResolutionVersion.value += 1;
        options.clearCellFormatCache();
        options.invalidateResultEstimate(sourceResult);
        return true;
      } catch (error) {
        if (options.resultLifecycle.isCurrent(operation) && options.result.value === sourceResult) reportLargeValueLoadError(error);
        return false;
      }
    });
  }

  /**
   * Rollback statements are built from the baseline rows, so a changed or deleted
   * cell that still holds a truncated server preview (no `value_ref`, e.g.
   * PostgreSQL json/text) must be replaced with its full value first. Otherwise
   * the recorded rollback SQL carries the `...`-suffixed preview (issue #12964).
   */
  async function preparePreviewSaveBaseline(changes: { dirtyRows: ReadonlyMap<number, ReadonlyMap<number, CellValue>>; deletedRows: ReadonlySet<number> }, signal: AbortSignal): Promise<void> {
    const source = options.result.value;
    const cells = (source.large_value_cells ?? []).filter((cell) => !cell.value_ref && (changes.deletedRows.has(cell.row_index) || changes.dirtyRows.get(cell.row_index)?.has(cell.column_index)));
    if (!cells.length) return;
    const connectionId = options.connectionId.value;
    const database = options.executionDatabase.value;
    const tableMeta = options.tableMeta.value;
    if (!connectionId || !tableMeta?.tableName || tableMeta.primaryKeys.length === 0) throw new Error(options.translate("grid.largeValueNeedsRowIdentifier"));
    const primaryKeyIndexes = tableMeta.primaryKeys.map(largeValueSourceColumnIndex);
    if (primaryKeyIndexes.some((index) => index < 0)) throw new Error(options.translate("grid.largeValueNeedsRowIdentifier"));
    const operation = options.resultLifecycle.beginOperation();
    const isCurrent = () => !signal.aborted && options.result.value === source && options.connectionId.value === connectionId && options.executionDatabase.value === database && options.resultLifecycle.isCurrent(operation);
    const requestsByColumn = new Map<number, LargeValueCellRequest[]>();
    for (const cell of cells) {
      const requests = requestsByColumn.get(cell.column_index) ?? [];
      // Keyed by source index: this map never leaves the function.
      requests.push({ rowId: cell.row_index, sourceIndex: cell.row_index, columnIndex: cell.column_index, originalBytes: cell.original_bytes });
      requestsByColumn.set(cell.column_index, requests);
    }
    const resolved: ResolvedLargeValueCells = new Map();
    for (const [columnIndex, requests] of requestsByColumn) {
      for (const chunk of chunkLargeValueRequests(requests)) {
        await fetchLargeValueRequestChunk(columnIndex, chunk, primaryKeyIndexes, resolved);
        if (!isCurrent()) throw new Error("LOB result context changed");
      }
    }
    // Preserve row identity so the editor keeps pending edits, deletes and undo history.
    for (const [sourceIndex, values] of resolved) {
      const row = source.rows[sourceIndex];
      if (!row) throw new Error(options.translate("grid.largeValueRowUnavailable"));
      for (const [columnIndex, value] of values) {
        row[columnIndex] = value;
        visibleLargeValuePreviewCaches.get(source)?.forget(sourceIndex, columnIndex);
      }
    }
    const resolvedKeys = new Set(cells.map((cell) => largeValueCellKey(cell.row_index, cell.column_index)));
    source.large_value_cells = source.large_value_cells?.filter((cell) => !resolvedKeys.has(largeValueCellKey(cell.row_index, cell.column_index)));
    options.largeValueResolutionVersion.value += 1;
    options.clearCellFormatCache();
    options.invalidateResultEstimate(source);
  }

  async function prepareSaveBaseline(changes: { dirtyRows: ReadonlyMap<number, ReadonlyMap<number, CellValue>>; deletedRows: ReadonlySet<number> }): Promise<void> {
    const snapshotSignal = snapshotController.signal;
    await preparePreviewSaveBaseline(changes, snapshotSignal);
    const source = options.result.value;
    const cells = (source.large_value_cells ?? []).filter((cell) => cell.value_ref && (changes.deletedRows.has(cell.row_index) || changes.dirtyRows.get(cell.row_index)?.has(cell.column_index)));
    const context = source.large_value_context;
    const connectionId = options.connectionId.value;
    const database = options.executionDatabase.value;
    if ((cells.length || source.large_value_refs?.length) && (!context || context.connectionId !== connectionId || context.database !== database)) throw new Error("LOB result connection is unavailable; execute the query again");
    if (!cells.length) return;
    if (!context) throw new Error("LOB result connection is unavailable; execute the query again");
    const operation = options.resultLifecycle.beginOperation();
    const isCurrent = () => !snapshotSignal.aborted && options.result.value === source && options.connectionId.value === connectionId && options.executionDatabase.value === database && options.resultLifecycle.isCurrent(operation);
    const executionId = options.uuid();
    snapshotExecutionIds.add(executionId);
    try {
      const sizes = new Map(materializedSnapshotBytes.get(source));
      const rows = source.rows.map((row) => [...row]);
      for (const cell of cells) {
        const value = await materializeLargeValueSnapshot({ ...context, valueRef: cell.value_ref!, executionId }, isCurrent, snapshotSignal);
        if (!rows[cell.row_index] || cell.column_index >= rows[cell.row_index]!.length) throw new Error("LOB result column is unavailable");
        sizes.set(largeValueCellKey(cell.row_index, cell.column_index), new TextEncoder().encode(value).length);
        if ([...sizes.values()].reduce((sum, size) => sum + size, 0) > 64 * 1024 * 1024) throw new Error("LOB save baseline exceeds the 64 MiB view/edit limit; reload and edit a smaller selection");
        rows[cell.row_index]![cell.column_index] = value;
      }
      if (!isCurrent()) throw new Error("LOB result context changed");
      // Other consumers can hydrate another cell while these requests await.
      // Merge only the requested baselines into the latest rows and budget.
      const mergedSizes = new Map(materializedSnapshotBytes.get(source));
      for (const cell of cells) {
        if (!source.rows[cell.row_index] || cell.column_index >= source.rows[cell.row_index]!.length) throw new Error("LOB result column is unavailable");
        const key = largeValueCellKey(cell.row_index, cell.column_index);
        mergedSizes.set(key, sizes.get(key)!);
      }
      if ([...mergedSizes.values()].reduce((sum, size) => sum + size, 0) > 64 * 1024 * 1024) throw new Error("LOB save baseline exceeds the 64 MiB view/edit limit; reload and edit a smaller selection");
      source.large_value_refs = [...new Set([...(source.large_value_refs ?? []), ...cells.map((cell) => cell.value_ref!)])];
      const resolved = new Set(cells.map((cell) => largeValueCellKey(cell.row_index, cell.column_index)));
      // Preserve row identity so the editor keeps pending edits, deletes and undo history.
      for (const cell of cells) source.rows[cell.row_index]![cell.column_index] = rows[cell.row_index]![cell.column_index];
      source.large_value_cells = source.large_value_cells?.filter((cell) => !resolved.has(largeValueCellKey(cell.row_index, cell.column_index)));
      materializedSnapshotBytes.set(source, mergedSizes);
      options.largeValueResolutionVersion.value += 1;
      options.clearCellFormatCache();
      options.invalidateResultEstimate(source);
    } finally {
      snapshotExecutionIds.delete(executionId);
    }
  }

  return {
    captureSourceValues,
    isPendingDecode,
    snapshotReference,
    captureSnapshotDownloadTarget,
    isSnapshotDownloadTargetCurrent,
    downloadSnapshotTarget,
    downloadSnapshotCell,
    isLargeValuePreview,
    largeValueOriginalBytes,
    formatGridItemCell,
    formatGridItemCellForConfirmation,
    visibleLargeValuePreviewSearchText,
    resolveLargeValueCells,
    hydrateLargeValueCells,
    hydrateLargeValueCell,
    prepareSaveBaseline,
    invalidateVisibleLargeValuePreviewCell,
    scheduleVisibleLargeValuePreviewHydration,
    reportLargeValueLoadError,
    cloneRow,
    cloneRows,
  };
}
