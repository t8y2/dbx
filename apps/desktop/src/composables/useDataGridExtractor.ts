import { computed, type ComputedRef, type Ref } from "vue";
import { getActivePinia } from "pinia";
import { useI18n } from "vue-i18n";
import * as api from "@/lib/backend/api";
import { useToast } from "@/composables/useToast";
import { useSettingsStore } from "@/stores/settingsStore";
import { dedupeColumnIndexes, type CellSelectionMatrix, type SelectionData } from "@/lib/dataGrid/gridSelection";
import {
  DATA_GRID_COPY_EXTRACTOR_DESCRIPTORS,
  DATA_GRID_EXTRACTOR_CONTRACT_VERSION,
  DATA_GRID_EXTRACTOR_PREVIEW_MAX_ROWS,
  DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
  extractorUnavailableForDatabase,
  normalizeDataGridExtractorOptions,
  resolveDataGridCopyPreference,
  type DataGridCopyExtractorId,
  type DataGridCopyPreference,
  type DataGridExtractPreview,
  type DataGridExtractRequest,
  type DataGridExtractResult,
  type DataGridExtractorOptions,
  type DataGridExtractWarningCode,
  type DataGridValueFormat,
  type DataGridSmartSingleColumnFormat,
} from "@/lib/dataGrid/dataGridCopyExtractor";
import type { DataGridTableMeta } from "@/lib/dataGrid/dataGridSql";
import { binaryCellClipboardText } from "@/lib/dataGrid/binaryCellDownload";
import { formatError } from "@/lib/backend/errorUtils";
import { parseJsonPreservingLargeNumbers, stringifyJsonPreservingLargeNumbers } from "@/lib/common/safeJsonFormat";
import { tableMetaWithoutOptionalDatabaseQualifier } from "@/lib/table/tableSelectSql";
import { coversAllLoadedRows, isPartiallyLoadedCopy, partialLoadCopyHintKey, type PartialLoadCopyInfo } from "@/lib/dataGrid/copyPartialLoadHint";
import { isTemporalColumnType } from "@/lib/dataGrid/columnFormatter";
import type { TransposedMarkdownLabels } from "@/lib/dataGrid/transposedMarkdown";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { DatabaseType, QueryResult } from "@/types/database";

interface ExtractorRowItem {
  id: number;
  data: SelectionData["rows"][number];
  isDraft?: boolean;
  sourceIndex?: number;
}

interface ExtractorRequestSource {
  rowIds: number[];
  sourceColumnIndexes: number[];
  columnTypes: Array<string | undefined>;
  normalizeValues: boolean;
  keepUnsafeJsonText: boolean;
  presentBinaryText: boolean;
  valueFormat: DataGridValueFormat;
  formatNumbers: "inherit" | "native" | "display";
  rawRows: unknown[][];
}

interface ResolvedDataGridExtraction {
  initialRequest: DataGridExtractRequest;
  request: DataGridExtractRequest;
  result: DataGridExtractResult;
}

const NUMERIC_COLUMN_TYPES = new Set(["int", "integer", "smallint", "bigint", "tinyint", "mediumint", "decimal", "numeric", "number", "float", "double", "real", "serial", "smallserial", "bigserial", "money", "smallmoney", "dec", "fixed"]);

interface UseDataGridExtractorOptions {
  allowExtractor?: (extractor: DataGridCopyExtractorId) => boolean;
  columns: ComputedRef<string[]>;
  displayItems: ComputedRef<ExtractorRowItem[]>;
  allColumns: ComputedRef<string[]>;
  allDisplayItems: ComputedRef<ExtractorRowItem[]>;
  allSourceColumns: ComputedRef<Array<string | undefined> | undefined>;
  visibleColumnIndexes: ComputedRef<number[]>;
  columnTypes: ComputedRef<Array<string | undefined> | undefined>;
  allColumnTypes?: ComputedRef<Array<string | undefined> | undefined>;
  columnComments?: ComputedRef<Array<string | undefined> | undefined>;
  allColumnComments?: ComputedRef<Array<string | undefined> | undefined>;
  extractorOptions?: ComputedRef<DataGridExtractorOptions>;
  smartSingleColumnFormat?: ComputedRef<DataGridSmartSingleColumnFormat>;
  databaseType: ComputedRef<DatabaseType | undefined>;
  identifierQuote?: ComputedRef<string | undefined>;
  tableMeta: ComputedRef<DataGridTableMeta | undefined>;
  database?: ComputedRef<string | undefined>;
  /** Editor setting "Include database name in generated SQL". When false, SQL extractors omit optional schema/database qualifiers. */
  includeDatabaseName?: ComputedRef<boolean>;
  hasCellSelection: ComputedRef<boolean>;
  selectedCells: ComputedRef<SelectionData>;
  selectedCellMatrix: ComputedRef<CellSelectionMatrix | null>;
  hasRowSelection: ComputedRef<boolean>;
  hasColumnSelection: ComputedRef<boolean>;
  selectedRowIds: Ref<Set<number>> | ComputedRef<Set<number>>;
  resolveSourceValues?: (rowIds: number[], sourceColumnIndexes: number[]) => Promise<Map<number, Map<number, unknown>>>;
  contextCell: ComputedRef<{ rowId: number; rowIndex: number; col: number } | null> | Ref<{ rowId: number; rowIndex: number; col: number } | null>;
  contextSelectionIsSynthetic: ComputedRef<boolean> | Ref<boolean>;
  copyText: (text: string, gridCopy?: { rows: readonly (readonly unknown[])[]; header?: readonly unknown[] }, richHtml?: string) => Promise<boolean>;
  onCopied?: (result: DataGridExtractResult) => void;
  displayValue?: (value: CellValue, columnIndex: number) => string;
  editValue?: (value: CellValue, columnIndex: number) => string;
  hasColumnFormatter?: (columnIndex: number) => boolean;
  hasBinaryColumnFormatter?: (columnIndex: number) => boolean;
  applyColumnFormattersOnExport?: ComputedRef<boolean>;
  externalCellValue?: (value: unknown, columnIndex: number) => unknown;
  /** Present when the grid cannot guarantee the whole result set is loaded; drives the partial-copy hint. */
  partialLoadInfo?: ComputedRef<PartialLoadCopyInfo | null>;
  spatialColumns?: ComputedRef<QueryResult["spatial_columns"] | undefined>;
  spatialValues?: ComputedRef<QueryResult["spatial_values"] | undefined>;
  canCopySqlInsert: (request: DataGridExtractRequest) => boolean;
  buildMongoInsert: (extractorOptions: DataGridExtractorOptions, rowLimit?: number) => Promise<string | undefined>;
  /** Snapshot rows synchronously before the context menu clears its right-click target. */
  captureMongoUpdateRows?: () => unknown;
  buildMongoUpdate?: (request: DataGridExtractRequest, rowLimit?: number, capturedRows?: unknown) => Promise<string | undefined>;
  canBuildMongoUpdate?: (request: DataGridExtractRequest) => boolean;
}

interface TransposedMarkdownExport {
  labels: TransposedMarkdownLabels;
  fieldOrder: readonly number[];
}

// File exports can contain multiple complete INSERT statements. Split only
// when the shared clipboard extractor rejects a batch, keeping ordinary merged
// INSERTs intact and reusing the same hydrated selection throughout.
async function extractInsertFile(request: DataGridExtractRequest, incompleteMessage: string): Promise<DataGridExtractResult> {
  const parts: string[] = [];
  async function extractRange(start: number, end: number): Promise<DataGridExtractResult> {
    const batch = start === 0 && end === request.rows.length ? request : { ...request, rows: request.rows.slice(start, end), spatialValues: request.spatialValues?.slice(start, end) };
    try {
      const result = await api.extractDataGridSelection(batch);
      if (!result.text || result.rowCount !== batch.rows.length) throw new Error(incompleteMessage);
      parts.push(result.text);
      return result;
    } catch (error) {
      if (end - start <= 1 || !error || typeof error !== "object" || !("code" in error) || error.code !== "output-too-large") throw error;
      const middle = start + Math.floor((end - start) / 2);
      const first = await extractRange(start, middle);
      await extractRange(middle, end);
      return first;
    }
  }

  const result = await extractRange(0, request.rows.length);
  return parts.length === 1 ? result : { ...result, text: parts.join("\n"), rowCount: request.rows.length };
}

export function useDataGridExtractor(options: UseDataGridExtractorOptions) {
  const { t } = useI18n();
  const { toast } = useToast();
  const hasUnsupportedDiscreteSelection = computed(() => options.hasCellSelection.value && options.selectedCellMatrix.value === null);
  const requestSources = new WeakMap<DataGridExtractRequest, ExtractorRequestSource>();

  function normalizeCellValue(value: unknown, columnType: string | undefined, keepUnsafeJsonText: boolean): unknown {
    if (typeof value !== "string" || columnType?.trim().toLowerCase() !== "json") return value;
    try {
      const parsed = JSON.parse(value);
      // SQL literals must keep numbers JavaScript would round (e.g. 64-bit ids above 2^53), so send the original text.
      if (keepUnsafeJsonText && stringifyJsonPreservingLargeNumbers(parseJsonPreservingLargeNumbers(value)) !== JSON.stringify(parsed)) return value;
      return parsed;
    } catch {
      return value;
    }
  }

  function isOracleTemporal(columnType: string | undefined): boolean {
    const dbType = options.databaseType.value;
    return (dbType === "oracle" || dbType === "oceanbase-oracle") && isTemporalColumnType(columnType);
  }

  function isNumericColumnType(columnType: string | undefined): boolean {
    const tokens = columnType?.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const first = tokens[0];
    return !!first && (NUMERIC_COLUMN_TYPES.has(first) || /^(?:int|uint|float)\d+$/.test(first));
  }

  function shouldApplyColumnFormatter(columnIndex: number): boolean {
    if (!options.hasColumnFormatter?.(columnIndex)) return false;
    if (options.applyColumnFormattersOnExport?.value !== undefined) {
      return options.applyColumnFormattersOnExport.value;
    }
    return getActivePinia() ? useSettingsStore().editorSettings.applyColumnFormattersOnExport : true;
  }

  // 除 SQL 外的剪贴板展示格式都可把文本型 MySQL VARBINARY 从 `0x<hex>` 还原为原始字符串，
  // 并把 Oracle temporal 单元格及配置了列格式化的单元格渲染为与网格一致的显示文本；SQL 必须继续持有 hex / 原始时间值
  // （display 格式化会丢时区与高精度小数秒）才能保证 round-trip；rawRows 则始终保存原值，供 DBX 内部网格回粘使用。
  function extractorCellValue(value: unknown, columnType: string | undefined, normalizeValues: boolean, keepUnsafeJsonText: boolean, presentBinaryText: boolean, columnIndex: number, sourceIndex?: number, valueFormat: DataGridValueFormat = "legacy"): unknown {
    if (valueFormat === "display" || valueFormat === "edit") {
      const external = options.externalCellValue?.(value, columnIndex);
      if ((external === undefined ? value : external) === null || (external === undefined ? value : external) === undefined) return null;
      const callbackIndex = sourceIndex ?? columnIndex;
      return valueFormat === "display" ? (options.displayValue?.(value as CellValue, callbackIndex) ?? value) : (options.editValue?.(value as CellValue, callbackIndex) ?? value);
    }
    if (valueFormat === "native") {
      const normalized = normalizeValues ? normalizeCellValue(value, columnType, keepUnsafeJsonText) : value;
      const external = options.externalCellValue?.(normalized, columnIndex);
      return external === undefined ? normalized : external;
    }
    const resolvedSourceIndex = sourceIndex ?? columnIndex;
    if (presentBinaryText && value !== null && value !== undefined && options.hasBinaryColumnFormatter?.(resolvedSourceIndex) && shouldApplyColumnFormatter(resolvedSourceIndex)) {
      return options.displayValue?.(value as CellValue, resolvedSourceIndex) ?? value;
    }
    if (presentBinaryText) {
      const text = binaryCellClipboardText(value, columnType, options.databaseType.value);
      if (text !== null) return text;
    }
    const normalized = normalizeValues ? normalizeCellValue(value, columnType, keepUnsafeJsonText) : value;
    const externalValue = options.externalCellValue?.(normalized, columnIndex);
    const resolvedValue = externalValue === undefined ? normalized : externalValue;
    const shouldFormat = isOracleTemporal(columnType) || shouldApplyColumnFormatter(resolvedSourceIndex);
    if (presentBinaryText && resolvedValue !== null && resolvedValue !== undefined && options.displayValue && shouldFormat) {
      return options.displayValue(resolvedValue as CellValue, resolvedSourceIndex);
    }
    return resolvedValue;
  }

  function selectionData(): SelectionData | null {
    if (options.hasRowSelection.value && options.selectedRowIds.value.size > 0) {
      const rows = options.displayItems.value.filter((item) => options.selectedRowIds.value.has(item.id) && !item.isDraft).map((item) => item.data);
      return rows.length > 0 ? { columns: options.columns.value, rows } : null;
    }
    return options.hasCellSelection.value ? options.selectedCells.value : null;
  }

  function hasContextPredicateTarget(extractor: DataGridCopyExtractorId): boolean {
    return (extractor === "sql-select" || extractor === "where-clause") && (options.contextCell.value?.col ?? -1) >= 0;
  }

  function buildRequest(extractor: DataGridCopyExtractorId, extractorOptions: DataGridExtractorOptions = options.extractorOptions?.value ?? DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, fullResult?: QueryResult, transposedMarkdown?: TransposedMarkdownExport): DataGridExtractRequest | null {
    const visibleIndexes = options.visibleColumnIndexes.value;
    const sourceNames = options.allSourceColumns.value;
    const fullColumns = options.allColumns.value;
    const fullItemsById = new Map(options.allDisplayItems.value.map((item) => [item.id, item]));
    let sourceRows: unknown[][] = [];
    let sourceRowIds: number[] = [];
    let sourceItems: ExtractorRowItem[] = [];
    let selectedSourceIndexes: number[] = [];
    let selectionKind: DataGridExtractRequest["selectionKind"] = "cells";

    const matrix = options.selectedCellMatrix.value;
    const isMultiCellSelection = !!matrix && (matrix.rowIndexes.length > 1 || matrix.columnIndexes.length > 1);
    const contextCell = options.contextCell.value;
    // A right-click sets contextCell.col to the clicked column (≥ 0); the test
    // harness and non-right-click paths leave it at -1.
    const hasRightClickContext = !!contextCell && options.contextSelectionIsSynthetic.value;
    // SQL predicates generated from the context menu must describe the cell the
    // user right-clicked, even when an existing row selection remains active
    // underneath that menu. But when the right-click lands inside an existing
    // *multi-cell* selection (matrix has more than one row/column and the
    // selection wasn't just synthesized by this right-click), the predicate
    // must cover the whole selection, not collapse to the single cell the
    // mouse happened to land on — otherwise copying a 2+ cell selection as
    // SQL SELECT/WHERE silently drops every cell but the last one clicked.
    const contextCellIsInsideMultiCellSelection = isMultiCellSelection && !options.contextSelectionIsSynthetic.value;
    const contextPredicateCell = hasContextPredicateTarget(extractor) && !contextCellIsInsideMultiCellSelection ? contextCell : null;
    // When the user already has a single-cell selection and right-clicks the same
    // cell, contextSelectionIsSynthetic is false but we still have a valid context
    // cell. For INSERT/UPDATE extractors, we include all visible non-PK columns
    // so the "has writable column" check doesn't fail when the selected cell
    // happens to be the primary key. sql-select intentionally keeps using only
    // the selected cell via the matrix branch below.
    const hasNonSyntheticContextCell = !!options.contextCell.value && options.contextCell.value.col >= 0 && !options.contextSelectionIsSynthetic.value && !!matrix && !isMultiCellSelection;
    // INSERT and UPDATE need the complete record to retain key columns and
    // writable values. Other extractors should respect the actual cell range
    // that a right-click creates, just like keyboard copy does.
    const requiresFullRowContext = extractor === "sql-inserts" || extractor === "sql-deletes" || extractor === "sql-deletes-inserts" || (extractor === "sql-updates" && options.databaseType.value !== "mongodb");

    if (fullResult) {
      sourceRows = fullResult.rows;
      selectedSourceIndexes = dedupeColumnIndexes(visibleIndexes).filter((index) => index < fullColumns.length);
      selectionKind = "rows";
    } else if (contextPredicateCell) {
      const item = fullItemsById.get(contextPredicateCell.rowId);
      const sourceIndex = visibleIndexes[contextPredicateCell.col];
      if (item && !item.isDraft && sourceIndex !== undefined) {
        sourceRows = [item.data];
        sourceRowIds = [item.id];
        sourceItems = [item];
        selectedSourceIndexes = [sourceIndex];
      }
    } else if (options.hasRowSelection.value && options.selectedRowIds.value.size > 0) {
      const items = options.displayItems.value.filter((item) => options.selectedRowIds.value.has(item.id) && !item.isDraft);
      sourceRows = items.map((item) => (fullItemsById.get(item.id) ?? item).data);
      sourceRowIds = items.map((item) => item.id);
      sourceItems = items.map((item) => fullItemsById.get(item.id) ?? item);
      selectedSourceIndexes = dedupeColumnIndexes(visibleIndexes).filter((index) => index < fullColumns.length);
      selectionKind = "rows";
    } else if (matrix && (isMultiCellSelection || (extractor === "sql-updates" && options.hasColumnSelection.value))) {
      const items = matrix.rowIndexes.map((rowIndex) => options.displayItems.value[rowIndex]).filter((item): item is ExtractorRowItem => !!item && !item.isDraft);
      sourceRows = items.map((item) => (fullItemsById.get(item.id) ?? item).data);
      sourceRowIds = items.map((item) => item.id);
      sourceItems = items.map((item) => fullItemsById.get(item.id) ?? item);
      selectedSourceIndexes = dedupeColumnIndexes(matrix.columnIndexes.map((index) => visibleIndexes[index] ?? index)).filter((index) => index < fullColumns.length);
      if (options.hasColumnSelection.value) selectionKind = "columns";
    } else if (requiresFullRowContext && (hasRightClickContext || hasNonSyntheticContextCell) && options.contextCell.value) {
      // SQL INSERT/DELETE/UPDATE needs the full row so that right-clicking a selected
      // primary-key cell still includes writable columns.
      const item = fullItemsById.get(options.contextCell.value.rowId);
      if (item && !item.isDraft) {
        sourceRows = [item.data];
        sourceRowIds = [item.id];
        sourceItems = [item];
        selectedSourceIndexes = dedupeColumnIndexes(visibleIndexes).filter((index) => index < fullColumns.length);
        selectionKind = "rows";
      }
    } else if (matrix) {
      // Single-cell matrix without a context cell — still honor the explicit selection.
      const items = matrix.rowIndexes.map((rowIndex) => options.displayItems.value[rowIndex]).filter((item): item is ExtractorRowItem => !!item && !item.isDraft);
      sourceRows = items.map((item) => (fullItemsById.get(item.id) ?? item).data);
      sourceRowIds = items.map((item) => item.id);
      sourceItems = items.map((item) => fullItemsById.get(item.id) ?? item);
      selectedSourceIndexes = dedupeColumnIndexes(matrix.columnIndexes.map((index) => visibleIndexes[index] ?? index)).filter((index) => index < fullColumns.length);
      if (options.hasColumnSelection.value) selectionKind = "columns";
    }

    if (sourceRows.length === 0 || selectedSourceIndexes.length === 0) return null;
    const requiredSourceIndexes = [...selectedSourceIndexes];
    if (extractor === "sql-select" && selectionKind === "rows") {
      const primaryKeys = options.tableMeta.value?.primaryKeys ?? [];
      const identityIndexes = primaryKeys.map((primaryKey) => fullColumns.findIndex((displayName, index) => normalizeName(sourceNames?.[index] ?? displayName) === normalizeName(primaryKey)));
      const hasCompleteIdentity = primaryKeys.length > 0 && identityIndexes.every((index) => index >= 0) && sourceRows.every((row) => identityIndexes.every((index) => row[index] !== null && row[index] !== undefined));
      selectedSourceIndexes = hasCompleteIdentity ? identityIndexes : [...fullColumns.keys()];
      requiredSourceIndexes.splice(0, requiredSourceIndexes.length, ...selectedSourceIndexes);
    } else if (extractor === "sql-updates" || extractor === "sql-deletes" || extractor === "sql-deletes-inserts") {
      for (const primaryKey of options.tableMeta.value?.primaryKeys ?? []) {
        const primaryKeyIndex = fullColumns.findIndex((displayName, index) => normalizeName(sourceNames?.[index] ?? displayName) === normalizeName(primaryKey));
        if (primaryKeyIndex >= 0 && !requiredSourceIndexes.includes(primaryKeyIndex)) requiredSourceIndexes.push(primaryKeyIndex);
      }
    }
    const compactIndexBySource = new Map(requiredSourceIndexes.map((sourceIndex, compactIndex) => [sourceIndex, compactIndex]));
    const columnTypesBySource = new Map(visibleIndexes.map((sourceIndex, visibleIndex) => [sourceIndex, options.columnTypes.value?.[visibleIndex]]));
    const columnType = (sourceIndex: number) => fullResult?.column_types?.[sourceIndex] ?? options.allColumnTypes?.value?.[sourceIndex] ?? columnTypesBySource.get(sourceIndex);
    const columns = requiredSourceIndexes.map((sourceIndex, compactIndex) => {
      const description = options.allColumnComments?.value?.[sourceIndex] ?? options.columnComments?.value?.[visibleIndexes.indexOf(sourceIndex)];
      return {
        displayName: fullColumns[sourceIndex],
        // Query results without source metadata still expose their database column
        // names as display names. Keep the request mapping aligned with the
        // availability check so SQL SELECT can use that safe fallback.
        sourceName: sourceNames?.[sourceIndex] ?? fullColumns[sourceIndex],
        sourceIndex: compactIndex,
        dataType: columnType(sourceIndex),
        ...(description !== undefined ? { description } : {}),
      };
    });
    const descriptor = DATA_GRID_COPY_EXTRACTOR_DESCRIPTORS[extractor];
    // The grid supplies visible fields in display order. Keep the source matrix in
    // place so hydration, value formatting and input limits use the original axes.
    const layout = extractor === "markdown" && !fullResult && selectionKind === "rows" ? transposedMarkdown : undefined;
    const selectedColumnIndexes = (layout?.fieldOrder ?? selectedSourceIndexes).map((sourceIndex) => compactIndexBySource.get(sourceIndex)).filter((index): index is number => index !== undefined);
    const columnTypes = requiredSourceIndexes.map(columnType);
    const normalizeValues = descriptor.category === "json" || descriptor.category === "sql";
    const keepUnsafeJsonText = descriptor.category === "sql";
    const presentBinaryText = descriptor.category !== "sql";
    const rawRows = sourceRows.map((row) => requiredSourceIndexes.map((sourceIndex) => row[sourceIndex]));
    const effectiveValueFormat = descriptor.category === "sql" ? "native" : extractorOptions.valueFormat === "default" ? (extractor === "dbunit" || extractor === "php" ? "native" : "legacy") : extractorOptions.valueFormat;
    const rows = rawRows.map((row) =>
      row.map((value, index) => {
        const formatNumbers = ["csv", "csv-with-headers", "dsv", "tsv", "tsv-with-headers"].includes(extractor) ? extractorOptions.dsv.formatNumbers : "inherit";
        const cellFormat = formatNumbers !== "inherit" && isNumericColumnType(columnTypes[index]) ? formatNumbers : effectiveValueFormat;
        return extractorCellValue(value, columnTypes[index], normalizeValues, keepUnsafeJsonText, presentBinaryText, index, requiredSourceIndexes[index], cellFormat);
      }),
    );
    // 「包含数据库名称」：复制/导出 SQL 时，提取器自身的勾选框与编辑器全局设置
    // （`generateSqlIncludeDatabaseName`）任一开启都保留库名/模式名；后者还会影响
    // 保存 SQL、侧栏导出等其它路径，因此这里取“或”，不覆盖全局偏好。
    const extractorOptionValues = normalizeDataGridExtractorOptions(extractorOptions);
    const effectiveTableMeta = options.tableMeta.value
      ? {
          ...options.tableMeta.value,
          database: options.tableMeta.value.database ?? options.database?.value,
        }
      : undefined;
    const tableMeta =
      descriptor.category === "sql"
        ? tableMetaWithoutOptionalDatabaseQualifier(
            compactTableMeta(
              effectiveTableMeta,
              columns.map((column) => column.sourceName ?? column.displayName),
            ),
            options.databaseType.value,
            options.includeDatabaseName?.value === true || extractorOptionValues.sql.includeDatabaseName === true,
          )
        : undefined;
    const spatialColumns = (fullResult ? fullResult.spatial_columns : options.spatialColumns?.value)?.flatMap((column) => {
      const compactIndex = compactIndexBySource.get(column.column_index);
      return compactIndex === undefined ? [] : [{ column_index: compactIndex, srid: column.srid }];
    });
    const allSpatialValues = fullResult ? fullResult.spatial_values : options.spatialValues?.value;
    const spatialValues = allSpatialValues?.length
      ? sourceRows.map((_, rowIndex) => {
          const rowIdx = sourceItems[rowIndex]?.sourceIndex ?? rowIndex;
          return requiredSourceIndexes.map((sourceIndex) => allSpatialValues[rowIdx]?.[sourceIndex] ?? null);
        })
      : undefined;
    const request: DataGridExtractRequest = {
      version: DATA_GRID_EXTRACTOR_CONTRACT_VERSION,
      extractor,
      databaseType: descriptor.category === "sql" || extractor === "php" ? options.databaseType.value : undefined,
      identifierQuote: descriptor.category === "sql" ? options.identifierQuote?.value : undefined,
      tableMeta,
      sourceTableName: options.tableMeta.value?.tableName,
      columns,
      selectedColumnIndexes,
      rows,
      selectionKind,
      ...(layout && { transposedMarkdown: layout.labels }),
      // For dialects whose tableMeta keeps the schema qualifier regardless of
      // the flag (DATABASE_SCHEMA_QUALIFIED_TYPES), the backend strips every
      // namespace prefix when include_database_name=false, which would regress
      // the default output to a bare table name; keep the flag aligned with
      // the qualified tableMeta we intentionally preserved.
      options: tableMeta && (tableMeta.schema !== undefined || tableMeta.database !== undefined) ? { ...extractorOptionValues, sql: { ...extractorOptionValues.sql, includeDatabaseName: true } } : extractorOptionValues,
      spatialColumns: spatialColumns?.length ? spatialColumns : undefined,
      spatialValues: spatialValues?.length ? spatialValues : undefined,
    };
    requestSources.set(request, {
      rowIds: sourceRowIds,
      sourceColumnIndexes: requiredSourceIndexes,
      columnTypes,
      normalizeValues,
      keepUnsafeJsonText,
      presentBinaryText,
      valueFormat: effectiveValueFormat,
      formatNumbers: ["csv", "csv-with-headers", "dsv", "tsv", "tsv-with-headers"].includes(extractor) ? extractorOptions.dsv.formatNumbers : "inherit",
      rawRows,
    });
    return request;
  }

  async function resolveRequestSourceValues(request: DataGridExtractRequest, rowLimit?: number): Promise<DataGridExtractRequest> {
    const source = requestSources.get(request);
    if (!source) {
      if (rowLimit === undefined) return request;
      return {
        ...request,
        rows: request.rows.slice(0, rowLimit),
        spatialValues: request.spatialValues?.slice(0, rowLimit),
      };
    }

    const limitedSource: ExtractorRequestSource =
      rowLimit === undefined
        ? source
        : {
            ...source,
            rowIds: source.rowIds.slice(0, rowLimit),
            rawRows: source.rawRows.slice(0, rowLimit),
          };
    if (!options.resolveSourceValues) {
      if (rowLimit === undefined) return request;
      const limitedRequest = {
        ...request,
        rows: request.rows.slice(0, rowLimit),
        spatialValues: request.spatialValues?.slice(0, rowLimit),
      };
      requestSources.set(limitedRequest, limitedSource);
      return limitedRequest;
    }

    const overlays = await options.resolveSourceValues(limitedSource.rowIds, limitedSource.sourceColumnIndexes);
    const rawRows = limitedSource.rawRows.map((row, rowIndex) => {
      const values = overlays.get(limitedSource.rowIds[rowIndex]!);
      if (!values) return row;
      return row.map((value, compactIndex) => {
        const sourceIndex = limitedSource.sourceColumnIndexes[compactIndex];
        return sourceIndex !== undefined && values.has(sourceIndex) ? values.get(sourceIndex) : value;
      });
    });
    const rows = rawRows.map((row) =>
      row.map((value, index) => {
        const cellFormat = limitedSource.formatNumbers !== "inherit" && isNumericColumnType(limitedSource.columnTypes[index]) ? limitedSource.formatNumbers : limitedSource.valueFormat;
        return extractorCellValue(value, limitedSource.columnTypes[index], limitedSource.normalizeValues, limitedSource.keepUnsafeJsonText, limitedSource.presentBinaryText, index, limitedSource.sourceColumnIndexes[index], cellFormat);
      }),
    );
    const resolvedRequest = {
      ...request,
      rows,
      spatialValues: rowLimit === undefined ? request.spatialValues : request.spatialValues?.slice(0, rowLimit),
    };
    requestSources.set(resolvedRequest, { ...limitedSource, rawRows });
    return resolvedRequest;
  }

  function canBuildSqlUpdateRequest(): boolean {
    const request = buildRequest("sql-updates");
    const primaryKeys = request?.tableMeta?.primaryKeys ?? [];
    if (!request || primaryKeys.length === 0) return false;
    const primaryKeyNames = new Set(primaryKeys.map(normalizeName));
    const hasWritableColumn = request.selectedColumnIndexes.some((index) => {
      const column = request.columns[index];
      if (!column) return false;
      const sourceName = column.sourceName ?? column.displayName;
      return !primaryKeyNames.has(normalizeName(sourceName)) && (!request.options.sql.skipGeneratedColumns || !isAutoGeneratedColumn(sourceName, request.tableMeta)) && (!request.options.sql.skipComputedColumns || !isComputedColumn(sourceName, request.tableMeta));
    });
    if (!hasWritableColumn) return false;
    return primaryKeys.every((primaryKey) => {
      const column = request.columns.find((candidate) => normalizeName(candidate.sourceName ?? candidate.displayName) === normalizeName(primaryKey));
      return !!column && request.rows.every((row) => row[column.sourceIndex] !== null && row[column.sourceIndex] !== undefined);
    });
  }

  function canCopyWithExtractor(extractor: DataGridCopyExtractorId, extractorOptions: DataGridExtractorOptions = options.extractorOptions?.value ?? DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS): boolean {
    if (options.allowExtractor?.(extractor) === false) return false;
    const contextPredicateTarget = hasContextPredicateTarget(extractor);
    if (hasUnsupportedDiscreteSelection.value && !contextPredicateTarget) return false;
    if (!options.hasRowSelection.value && !options.hasCellSelection.value && !options.contextCell.value) return false;
    if (extractorUnavailableForDatabase(extractor, options.databaseType.value)) return false;
    if (extractor === "sql-inserts") {
      const request = buildRequest(extractor, extractorOptions);
      return request !== null && options.canCopySqlInsert(request);
    }
    if (extractor === "sql-deletes-inserts") {
      const request = buildRequest(extractor, extractorOptions);
      const primaryKeys = request?.tableMeta?.primaryKeys ?? [];
      if (!request || primaryKeys.length === 0 || !options.canCopySqlInsert(request)) return false;
      return primaryKeys.every((primaryKey) => {
        const column = request.columns.find((candidate) => normalizeName(candidate.sourceName ?? candidate.displayName) === normalizeName(primaryKey));
        return !!column && request.rows.every((row) => row[column.sourceIndex] !== null && row[column.sourceIndex] !== undefined);
      });
    }
    if (extractor === "sql-deletes") {
      const request = buildRequest(extractor, extractorOptions);
      const primaryKeys = request?.tableMeta?.primaryKeys ?? [];
      if (!request || primaryKeys.length === 0) return false;
      return primaryKeys.every((primaryKey) => {
        const column = request.columns.find((candidate) => normalizeName(candidate.sourceName ?? candidate.displayName) === normalizeName(primaryKey));
        return !!column && request.rows.every((row) => row[column.sourceIndex] !== null && row[column.sourceIndex] !== undefined);
      });
    }
    if (extractor === "sql-updates") {
      // Mongo has a dedicated updateOne path that doesn't need SQL primary keys.
      if (options.databaseType.value === "mongodb") {
        const request = buildRequest(extractor, extractorOptions);
        return request !== null && (options.canBuildMongoUpdate?.(request) ?? false);
      }
      return canBuildSqlUpdateRequest();
    }
    if (extractor === "sql-select") {
      const matrix = options.selectedCellMatrix.value;
      if (contextPredicateTarget) {
        // The context-menu target is validated by buildRequest below.
      } else if (options.hasRowSelection.value) {
        if (options.selectedRowIds.value.size !== 1) return false;
      } else if (!matrix && (!options.contextCell.value || !options.contextSelectionIsSynthetic.value)) {
        return false;
      }
      const request = buildRequest(extractor, extractorOptions);
      // A genuine multi-cell selection is allowed to span multiple rows/columns
      // (same-row columns AND together, same-column rows OR together — see
      // write_sql_select), but row-checkbox selection still targets exactly one
      // row: there's no well-defined single predicate for multiple whole rows.
      if (!request?.tableMeta?.tableName.trim() || request.rows.length === 0) return false;
      if (request.selectionKind === "columns") return false;
      if (request.selectionKind === "rows" && request.rows.length !== 1) return false;
      if (request.selectionKind === "cells" && request.selectedColumnIndexes.length === 0) return false;
      return request.columns.length > 0 && request.columns.every((column) => !!(column.sourceName ?? column.displayName)?.trim());
    }
    if (extractor === "where-clause" && contextPredicateTarget) {
      // A whole-column selection (selected via the column header) fills the
      // matrix with every loaded row, which is a different affordance from a
      // genuine multi-cell range selection. Right-clicking inside it must not
      // silently OR a predicate across every loaded row — sql-select already
      // guards this via the "columns" selectionKind check above.
      const request = buildRequest(extractor, extractorOptions);
      return request !== null && request.selectionKind !== "columns";
    }
    if (extractor === "raw") {
      const request = buildRequest(extractor, extractorOptions);
      return request !== null && request.rows.length > 0 && request.selectedColumnIndexes.length === 1;
    }
    return selectionData() !== null;
  }

  function resolveCopyPreference(preference: DataGridCopyPreference, extractorOptions: DataGridExtractorOptions, singleColumnFormat = options.smartSingleColumnFormat?.value ?? "default"): DataGridCopyExtractorId | null {
    const request = buildRequest("raw", extractorOptions);
    if (!request) return null;
    const columnCount = request.selectedColumnIndexes.length;
    if (preference === "smart" && columnCount === 1 && singleColumnFormat !== "default" && canCopyWithExtractor(singleColumnFormat, extractorOptions)) return singleColumnFormat;
    return resolveDataGridCopyPreference(preference, request.rows.length * columnCount);
  }

  async function resolveMongoExtractorResult(extractor: DataGridCopyExtractorId, request: DataGridExtractRequest, rowLimit?: number, capturedMongoUpdateRows?: unknown) {
    if (options.databaseType.value !== "mongodb") return undefined;
    if (extractor !== "sql-inserts" && extractor !== "sql-updates") return undefined;
    const text = extractor === "sql-inserts" ? ((await options.buildMongoInsert(request.options, rowLimit)) ?? "") : ((await options.buildMongoUpdate?.(request, rowLimit, capturedMongoUpdateRows)) ?? "");
    return { text, mimeType: "application/javascript", fileExtension: "js", rowCount: rowLimit ?? request.rows.length, columnCount: request.selectedColumnIndexes.length, warnings: undefined, omittedColumns: undefined };
  }

  async function extractWithExtractor(
    extractor: DataGridCopyExtractorId,
    extractorOptions: DataGridExtractorOptions = options.extractorOptions?.value ?? DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
    maxRows?: number,
    fullResult?: QueryResult,
    transposedMarkdown?: TransposedMarkdownExport,
    destination: "clipboard" | "file" = "clipboard",
  ): Promise<ResolvedDataGridExtraction | null> {
    if (options.allowExtractor?.(extractor) === false) return null;
    const initialRequest = buildRequest(extractor, extractorOptions, fullResult, transposedMarkdown);
    if (!initialRequest) return null;
    const capturedMongoUpdateRows = extractor === "sql-updates" && options.databaseType.value === "mongodb" ? options.captureMongoUpdateRows?.() : undefined;
    const rowLimit = maxRows === undefined ? undefined : Math.min(initialRequest.rows.length, maxRows);
    const request = fullResult ? initialRequest : await resolveRequestSourceValues(initialRequest, rowLimit);
    const mongoResult = await resolveMongoExtractorResult(extractor, request, rowLimit, capturedMongoUpdateRows);
    const result = mongoResult ?? (destination === "file" && extractor === "sql-inserts" ? await extractInsertFile(request, t("grid.exportDatabaseIncomplete")) : await api.extractDataGridSelection(request));
    if (!result.text && !extractorAllowsEmptyOutput(extractor)) return null;
    return { initialRequest, request, result };
  }

  async function copyWithExtractor(extractor: DataGridCopyExtractorId, extractorOptions: DataGridExtractorOptions = options.extractorOptions?.value ?? DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, isSessionValid?: () => boolean): Promise<boolean> {
    if (isSessionValid && !isSessionValid()) return false;
    if (hasUnsupportedDiscreteSelection.value && !hasContextPredicateTarget(extractor)) {
      toast(t("grid.copyExtractorUnsupportedSelection"), 5000);
      return false;
    }
    if (!canCopyWithExtractor(extractor, extractorOptions)) return false;
    try {
      const extraction = await extractWithExtractor(extractor, extractorOptions);
      if (!extraction || (isSessionValid && !isSessionValid())) return false;
      const { request, result } = extraction;
      // Derive the grid paste-back payload from the effective request schema so
      // hidden support columns, row headers, NULLs, tabs, and newlines keep the
      // same shape and values as the rendered raw text or TSV.
      const isGridTabularCopy = extractor === "raw" || extractor === "tsv" || extractor === "tsv-with-headers";
      const gridCopy = isGridTabularCopy
        ? (() => {
            const includeRowHeader = extractor !== "raw" && request.options.dsv.includeRowHeader;
            const rawRows = requestSources.get(request)?.rawRows ?? request.rows;
            const rows = rawRows.map((row, rowIndex) => {
              const selectedRow = request.selectedColumnIndexes.map((index) => row[index]);
              return includeRowHeader ? [rowIndex + 1, ...selectedRow] : selectedRow;
            });
            const selectedHeaders = request.selectedColumnIndexes.map((index) => request.columns[index]?.displayName ?? "");
            const header = extractor === "tsv-with-headers" ? (includeRowHeader ? ["#", ...selectedHeaders] : selectedHeaders) : undefined;
            return { rows, header };
          })()
        : undefined;
      if (isSessionValid && !isSessionValid()) return false;
      const copied = await options.copyText(result.text, gridCopy, extractor === "html" ? result.text : undefined);
      if (!copied) return false;
      options.onCopied?.(result);
      showWarnings(result.warnings, result.omittedColumns);
      const partialLoadInfo = options.partialLoadInfo?.value;
      // The hint counts the rows the grid holds, so it only describes copies of
      // those rows. A copy of two checked rows, a cell range or one right-clicked
      // cell reports its own rows on the clipboard; claiming "copied the {loaded}
      // loaded rows" there is wrong (#15602).
      if (partialLoadInfo && isPartiallyLoadedCopy(partialLoadInfo) && coversAllLoadedRows(partialLoadInfo, request.rows.length)) {
        toast(t(partialLoadCopyHintKey(partialLoadInfo), { loaded: partialLoadInfo.loadedRows, total: partialLoadInfo.totalRows ?? undefined }), 5000);
      }
      return true;
    } catch (error: unknown) {
      toast(t("grid.copyFailed", { message: formatError(error) }), 5000);
      return false;
    }
  }

  async function previewWithExtractor(extractor: DataGridCopyExtractorId, extractorOptions: DataGridExtractorOptions): Promise<DataGridExtractPreview> {
    if (hasUnsupportedDiscreteSelection.value && !hasContextPredicateTarget(extractor)) throw new Error(t("grid.copyExtractorUnsupportedSelection"));
    const extraction = await extractWithExtractor(extractor, extractorOptions, DATA_GRID_EXTRACTOR_PREVIEW_MAX_ROWS);
    if (!extraction) throw new Error(t("grid.copyExtractorEmptySelection"));
    const { initialRequest, result } = extraction;
    const sourceRowCount = initialRequest.rows.length;
    return { ...result, sourceRowCount, truncated: sourceRowCount > result.rowCount };
  }

  async function copyWithPreference(preference: DataGridCopyPreference, extractorOptions: DataGridExtractorOptions = options.extractorOptions?.value ?? DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, isSessionValid?: () => boolean): Promise<boolean> {
    if (isSessionValid && !isSessionValid()) return false;
    if (hasUnsupportedDiscreteSelection.value) {
      toast(t("grid.copyExtractorUnsupportedSelection"), 5000);
      return false;
    }
    const extractor = resolveCopyPreference(preference, extractorOptions);
    return extractor ? copyWithExtractor(extractor, extractorOptions, isSessionValid) : false;
  }

  async function previewWithPreference(preference: DataGridCopyPreference, extractorOptions: DataGridExtractorOptions, singleColumnFormat?: DataGridSmartSingleColumnFormat): Promise<DataGridExtractPreview> {
    if (hasUnsupportedDiscreteSelection.value) throw new Error(t("grid.copyExtractorUnsupportedSelection"));
    const extractor = resolveCopyPreference(preference, extractorOptions, singleColumnFormat);
    if (!extractor) throw new Error(t("grid.copyExtractorEmptySelection"));
    return previewWithExtractor(extractor, extractorOptions);
  }

  function showWarnings(warnings: Array<{ code: DataGridExtractWarningCode; message: string }> | undefined, omittedColumns: string[] | undefined) {
    if (!warnings?.length) return;
    for (const warning of warnings) {
      const message = warning.code === "omitted-columns" ? t("grid.copyExtractorWarningOmittedColumns", { columns: omittedColumns?.join(", ") || "-" }) : warning.code === "php-date-not-iso" ? t("grid.copyExtractorWarningPhpDateNotIso") : t("grid.copyExtractorWarningDuplicateJsonColumns");
      toast(message, 5000);
    }
  }

  return { extractWithExtractor, copyWithExtractor, copyWithPreference, previewWithExtractor, previewWithPreference, canCopyWithExtractor };
}

function extractorAllowsEmptyOutput(extractor: DataGridCopyExtractorId): boolean {
  return DATA_GRID_COPY_EXTRACTOR_DESCRIPTORS[extractor].category === "raw" || DATA_GRID_COPY_EXTRACTOR_DESCRIPTORS[extractor].category === "delimited";
}

function compactTableMeta(tableMeta: DataGridTableMeta | undefined, requiredColumns: string[]): DataGridTableMeta | undefined {
  if (!tableMeta?.columns) return tableMeta;
  const requiredNames = new Set(requiredColumns.map(normalizeName));
  return { ...tableMeta, columns: tableMeta.columns.filter((column) => requiredNames.has(normalizeName(column.name))) };
}

function normalizeName(name: string): string {
  const trimmed = name.trim();
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  const unquoted = (first === "`" && last === "`") || (first === '"' && last === '"') || (first === "[" && last === "]") ? trimmed.slice(1, -1) : trimmed;
  return unquoted.replace(/[a-z]/g, (character) => character.toUpperCase());
}

function columnExtra(column: string, tableMeta: DataGridTableMeta | undefined): string {
  const columnInfo = tableMeta?.columns?.find((item) => normalizeName(item.name) === normalizeName(column));
  return columnInfo?.extra?.toLowerCase() ?? "";
}

function isAutoGeneratedColumn(column: string, tableMeta: DataGridTableMeta | undefined): boolean {
  const columnInfo = tableMeta?.columns?.find((item) => normalizeName(item.name) === normalizeName(column));
  const defaultValue = columnInfo?.column_default?.toLowerCase() ?? "";
  return /\b(auto_increment|autoincrement|identity|smallserial|serial|bigserial)\b/.test(columnExtra(column, tableMeta)) || /\bnextval\s*\(/.test(defaultValue);
}

function isComputedColumn(column: string, tableMeta: DataGridTableMeta | undefined): boolean {
  const extra = columnExtra(column, tableMeta);
  return extra.includes("generated always as") && !extra.includes("identity");
}
