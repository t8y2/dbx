import { filterGridRowOrder } from "@/lib/dataGrid/gridDisplayRows";
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { buildColumnValueFilterCondition, buildColumnValuesFilterCondition, parseFilterValue, removeColumnValueFilterCondition, replaceColumnValueFilterCondition, appendColumnValueFilterCondition } from "@/lib/dataGrid/dataGridColumnFilter";
import {
  buildDataGridLocalFilterOptions,
  filterDataGridLocalFilterOptions,
  parseDataGridLocalFilterCountQuery,
  sortDataGridLocalFilterOptions,
  type DataGridLocalFilterSort,
  dataGridLocalFilterKey,
  dataGridLocalFilterLabel,
  createLocalColumnMatcher,
  type DataGridLocalFilterOption,
} from "@/lib/dataGrid/dataGridLocalColumnFilterState";
import type { DataGridCachedServerColumnFilter } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
import { buildDataGridContextFilterCondition } from "@/lib/dataGrid/dataGridSql";
import type { ResultClientFilter } from "@/lib/dataGrid/gridClientFilter";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { DATA_GRID_DISTINCT_VALUE_DEFAULT_LIMIT, useDataGridDistinctValueLoader } from "@/composables/useDataGridDistinctValueLoader";
import type { ColumnInfo, ConnectionConfig, DatabaseType, QueryResult } from "@/types/database";

export type DataGridLocalFilterMode = "local" | "server";

export type DataGridLocalFilterDraft = {
  columnIndex: number;
  values: Set<string>;
  mode: DataGridLocalFilterMode;
  touched: boolean;
};

export interface DataGridColumnFilterState {
  localColumnFilters: Ref<Record<number, Set<string>>>;
  localFilterOpenColumn: Ref<number | null>;
  localFilterSearch: Ref<string>;
  localFilterDraft: Ref<DataGridLocalFilterDraft | null>;
  serverColumnFilters: Ref<Record<number, DataGridCachedServerColumnFilter>>;
}

interface TableMetadata {
  catalog?: string;
  database?: string;
  schema?: string;
  tableName: string;
  columns: ColumnInfo[];
}

export interface UseDataGridColumnFiltersOptions {
  state: DataGridColumnFilterState;
  getResult: () => QueryResult;
  getTableMeta: () => TableMetadata | undefined;
  getConnectionId: () => string | undefined;
  getSchema: () => string | undefined;
  getExecutionDatabase: () => string;
  scopeIdentity: ComputedRef<string>;
  resolvedDatabaseType: ComputedRef<DatabaseType | undefined>;
  canUseWhereSearch: ComputedRef<boolean>;
  canUseServerColumnFilter: ComputedRef<boolean>;
  structuredFilterCount: ComputedRef<number>;
  hasStructuredFilters: ComputedRef<boolean>;
  whereFilterInput: Ref<string>;
  canEditServerWhere?: () => boolean;
  getConnectionConfig: () => Pick<ConnectionConfig, "driver_profile" | "query_timeout_secs" | "query_timeout_inherit"> | undefined;
  getIdentifierQuote: () => string | undefined;
  getCompatibilityMode: () => string | undefined;
  getGlobalQueryTimeoutSecs: () => number | undefined;
  /**
   * #13237: in-memory value filters for grids that cannot re-query (query
   * results). They share this local-filter surface so the funnel and the
   * chip/clear path also cover them.
   */
  getClientColumnFilterActive?: (columnIndex: number) => boolean;
  getClientFilterCount?: () => number;
  clearClientFilters?: (columnIndex?: number) => void;
  getDistinctWhereInput?: (columnIndex: number) => string | undefined;
  getNewRows: () => readonly (readonly CellValue[])[];
  getRowData: (row: CellValue[], sourceIndex: number) => readonly CellValue[];
  formatValue: (value: CellValue, columnIndex: number) => string;
  waitForTableMeta: () => Promise<TableMetadata | null>;
  applyWhereFilter: () => Promise<void>;
  resetGridVerticalScroll: () => void;
  onOpen?: () => void;
  onClose?: () => void;
  emitLocalFiltersChange: (filters: Record<string, string[]>) => void;
}

export const DATA_GRID_SERVER_COLUMN_FILTER_LIMIT = DATA_GRID_DISTINCT_VALUE_DEFAULT_LIMIT;

export function useDataGridColumnFilters(options: UseDataGridColumnFiltersOptions) {
  const { state } = options;
  const localFilterSort = ref<DataGridLocalFilterSort>({ field: "value", direction: "asc" });
  // The database list already arrives as COUNT(*) DESC, value. Keep that exact
  // order (DB collation / NULL placement) until the user clicks a header, so
  // opening the panel never reshuffles equal-count rows.
  const serverFilterSortTouched = ref(false);
  const distinctValueLoader = useDataGridDistinctValueLoader({
    scopeIdentity: options.scopeIdentity,
    getConnectionId: options.getConnectionId,
    getExecutionDatabase: options.getExecutionDatabase,
    getSchema: options.getSchema,
    getDatabaseType: () => options.resolvedDatabaseType.value,
    getConnectionConfig: options.getConnectionConfig,
    getIdentifierQuote: options.getIdentifierQuote,
    getGlobalQueryTimeoutSecs: options.getGlobalQueryTimeoutSecs,
    waitForTableMeta: options.waitForTableMeta,
    formatValue: options.formatValue,
    getWhereInput: options.getDistinctWhereInput,
  });
  const serverFilterLoading = distinctValueLoader.loading;
  const serverFilterError = distinctValueLoader.error;
  const serverFilterOptions = distinctValueLoader.options;
  const serverFilterLimited = distinctValueLoader.limited;
  const serverFilterValueByKey = distinctValueLoader.valueByKey;

  function toggleLocalFilterSort(field: DataGridLocalFilterSort["field"]) {
    if (!state.localFilterDraft.value) return;
    serverFilterSortTouched.value = true;
    const current = localFilterSort.value;
    localFilterSort.value = {
      field,
      direction: current.field === field ? (current.direction === "asc" ? "desc" : "asc") : field === "count" ? "desc" : "asc",
    };
  }

  watch(
    state.localColumnFilters,
    (filters) => {
      options.emitLocalFiltersChange(Object.fromEntries(Object.entries(filters).flatMap(([columnIndex, values]) => (values.size > 0 ? [[columnIndex, [...values]]] : []))));
    },
    { deep: true },
  );

  function localFilterLabel(value: CellValue, columnIndex: number): string {
    return dataGridLocalFilterLabel(value, columnIndex, options.formatValue);
  }

  // 摘要和被其他列排除的已选项只需要少量标签，无需构建并排序整列。
  function selectedOptions(columnIndex: number, keys: Set<string>) {
    const found = new Map<string, DataGridLocalFilterOption>();
    const collect = (row: readonly CellValue[]) => {
      const value = row[columnIndex] ?? null;
      const key = dataGridLocalFilterKey(value);
      if (keys.has(key) && !found.has(key)) found.set(key, { key, value, label: localFilterLabel(value, columnIndex), count: 0 });
    };
    for (const [index, row] of options.getResult().rows.entries()) {
      collect(options.getRowData(row, index));
      if (found.size === keys.size) return found;
    }
    for (const row of options.getNewRows()) {
      collect(row);
      if (found.size === keys.size) break;
    }
    return found;
  }

  async function resultFilterDraftConditions(cellFilters: Record<number, ResultClientFilter>) {
    const result = options.getResult();
    const local = state.localColumnFilters.value;
    const columns = new Set([...Object.keys(local), ...Object.keys(cellFilters)].map(Number));
    // 结果中的辅助列、预览片段及二进制显示文本不代表原查询可用的筛选值。
    if (result.large_value_cells?.some((cell) => columns.has(cell.column_index)) || result.raw_blob_cells?.some((cell) => columns.has(cell.column_index))) return [];
    const conditions: (() => Promise<string | undefined>)[] = [];
    for (const index of columns) {
      const columnName = result.columns[index];
      if (!columnName || result.hidden_column_indexes?.includes(index)) return [];
      const type = result.column_types?.[index];
      const target = {
        databaseType: options.resolvedDatabaseType.value,
        identifierQuote: options.getIdentifierQuote(),
        compatibilityMode: options.getCompatibilityMode(),
        columnName,
        columnInfo: type ? { name: columnName, data_type: type, is_nullable: true } : undefined,
      };
      const keys = local[index];
      if (keys?.size) {
        // 使用原值而非显示标签，换页后缺失的选项不能静默丢弃。
        const selected = selectedOptions(index, keys);
        if (selected.size !== keys.size) return [];
        const values = [...selected.values()].map((option) => option.value);
        conditions.push(() => buildColumnValuesFilterCondition({ ...target, values }));
      }
      const cell = cellFilters[index];
      if (cell) conditions.push(() => buildDataGridContextFilterCondition({ ...target, mode: cell.mode, value: cell.value }));
    }
    return Promise.all(conditions.map((build) => build()));
  }

  function buildLocalFilterOptions(columnIndex: number): DataGridLocalFilterOption[] {
    const result = options.getResult();
    const otherFilters = Object.fromEntries(Object.entries(state.localColumnFilters.value).filter(([index]) => Number(index) !== columnIndex));
    const matchesOtherFilters = Object.keys(otherFilters).length ? createLocalColumnMatcher(otherFilters) : undefined;
    const filteredOptions = buildDataGridLocalFilterOptions({
      rows: result.rows,
      newRows: options.getNewRows(),
      columnIndex,
      getRowData: options.getRowData,
      formatValue: options.formatValue,
      includeRow: matchesOtherFilters ? (row, sourceIndex) => matchesOtherFilters(options.getRowData(row, sourceIndex)) : undefined,
      includeNewRow: matchesOtherFilters,
    });
    const selectedKeys = state.localColumnFilters.value[columnIndex];
    if (!matchesOtherFilters || !selectedKeys?.size) return filteredOptions;
    const missing = new Set(selectedKeys);
    for (const option of filteredOptions) missing.delete(option.key);
    if (!missing.size) return filteredOptions;
    const excluded = selectedOptions(columnIndex, missing);
    if (!excluded.size) return filteredOptions;
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    return [...filteredOptions, ...excluded.values()].sort((a, b) => collator.compare(a.label, b.label));
  }

  const localFilterActive = (columnIndex: number) => !!state.localColumnFilters.value[columnIndex]?.size || !!state.serverColumnFilters.value[columnIndex] || !!options.getClientColumnFilterActive?.(columnIndex);
  const localFilterCount = computed(() => Object.values(state.localColumnFilters.value).filter((values) => values.size).length + (options.getClientFilterCount?.() ?? 0));
  const serverColumnFilterCount = computed(() => Object.keys(state.serverColumnFilters.value).length);
  const hasLocalColumnFilters = computed(() => localFilterCount.value > 0);
  const hasServerColumnFilters = computed(() => serverColumnFilterCount.value > 0);
  const filterButtonCount = computed(() => options.structuredFilterCount.value + localFilterCount.value + serverColumnFilterCount.value);
  const filterButtonActive = computed(() => options.hasStructuredFilters.value || hasLocalColumnFilters.value || hasServerColumnFilters.value);
  // Compact chips need only a count. Resolve the complete selection lazily for
  // the conditions panel without rebuilding or sorting the entire option list.
  const columnConditions = computed(() => {
    const columns = options.getResult().columns;
    const columnName = (index: number) => columns[index] ?? `#${index + 1}`;
    const local = Object.entries(state.localColumnFilters.value)
      .filter(([, selected]) => selected.size > 0)
      .map(([index, selected]) => {
        const columnIndex = Number(index);
        const labels = computed(() => {
          const found = selectedOptions(columnIndex, selected);
          return [...selected].map((key) => found.get(key)?.label ?? key);
        });
        return {
          columnIndex,
          columnName: columnName(columnIndex),
          mode: "local" as const,
          paused: false,
          count: selected.size,
          get labels() {
            return labels.value;
          },
        };
      });
    const server = Object.entries(state.serverColumnFilters.value).map(([index, filter]) => ({
      columnIndex: Number(index),
      columnName: columnName(Number(index)),
      mode: "server" as const,
      paused: false,
      labels: filter.labels,
    }));
    return [...local, ...server];
  });
  const localFilterSummaries = computed(() => {
    const columns = options.getResult().columns;
    const summaries = Object.entries(state.localColumnFilters.value)
      .filter(([, selected]) => selected.size > 0)
      .map(([index, selected]) => {
        const columnIndex = Number(index);
        const keys = new Set<string>();
        for (const key of selected) {
          keys.add(key);
          if (keys.size === 3) break;
        }
        const labels = selectedOptions(columnIndex, keys);
        return { columnIndex, values: [...keys].map((key) => labels.get(key)?.label ?? key), count: selected.size };
      });
    for (const [index, filter] of Object.entries(state.serverColumnFilters.value)) {
      summaries.push({ columnIndex: Number(index), values: filter.labels.slice(0, 3), count: filter.labels.length });
    }
    return summaries.map(({ columnIndex, values, count }) => ({
      columnIndex,
      columnName: columns[columnIndex] ?? `#${columnIndex + 1}`,
      values,
      hiddenValueCount: count - values.length,
    }));
  });

  const localMatcher = computed(() => createLocalColumnMatcher(state.localColumnFilters.value));
  const localFilteredRows = computed(() => {
    const rows = options.getResult().rows;
    if (!hasLocalColumnFilters.value) return rows.length;
    const matches = localMatcher.value;
    return filterGridRowOrder(rows.length, (index) => matches(options.getRowData(rows[index], index)));
  });
  const rowMatchesLocalColumnFilters = (data: CellValue[]) => localMatcher.value(data);

  // 勾选值只改变草稿，不影响候选列及其统计。
  const optionSource = computed(() => (state.localFilterDraft.value?.mode === "server" ? "server" : state.localFilterDraft.value?.columnIndex));
  const localFilterAllOptions = computed(() => {
    const source = optionSource.value;
    if (source === "server") return serverFilterOptions.value;
    return source === undefined ? [] : buildLocalFilterOptions(source);
  });
  const localFilterOptions = computed(() => {
    // Server values arrive as COUNT(*) DESC, value; keep that as the default
    // order but let the same header toggles re-sort the loaded set.
    if (state.localFilterDraft.value?.mode === "server") return serverFilterSortTouched.value ? sortDataGridLocalFilterOptions(serverFilterOptions.value, localFilterSort.value) : serverFilterOptions.value;
    const matchingOptions = filterDataGridLocalFilterOptions(localFilterAllOptions.value, state.localFilterSearch.value);
    // Sort before limiting so frequent values outside the default first 500 remain discoverable.
    // buildDataGridLocalFilterOptions already returns value-ascending options, so the default
    // sort state skips the re-sort instead of re-running it on every search keystroke.
    const sort = localFilterSort.value;
    const sorted = sort.field === "value" && sort.direction === "asc" ? matchingOptions : sortDataGridLocalFilterOptions(matchingOptions, sort);
    return sorted.slice(0, 500);
  });
  const localFilterTypedValue = computed(() => state.localFilterSearch.value.trim());
  const localFilterDraftIsAllSelected = computed(() => {
    const draft = state.localFilterDraft.value;
    const allKeys = localFilterAllOptions.value.map((option) => option.key);
    return !!draft && allKeys.length > 0 && allKeys.every((key) => draft.values.has(key));
  });
  const localFilterAllVisibleSelected = computed(() => {
    const draft = state.localFilterDraft.value;
    return !!draft && localFilterOptions.value.length > 0 && localFilterOptions.value.every((option) => draft.values.has(option.key));
  });
  const canApplyTypedLocalFilterValue = computed(() => {
    const typed = localFilterTypedValue.value;
    if (!state.localFilterDraft.value || !typed || !options.canUseWhereSearch.value) return false;
    if (parseDataGridLocalFilterCountQuery(typed)) return false;
    const normalized = typed.toLowerCase();
    return !localFilterAllOptions.value.some((option) => option.label.toLowerCase() === normalized);
  });

  let draftSession = 0;
  function openLocalFilter(columnIndex: number, requestedMode: DataGridLocalFilterMode = "local") {
    draftSession++;
    options.onOpen?.();
    state.localFilterSearch.value = "";
    const mode = requestedMode === "server" && options.canUseServerColumnFilter.value ? "server" : "local";
    // The database list has always opened as count-desc (the SQL order), while
    // the local list opens value-asc; keep both defaults unchanged.
    localFilterSort.value = mode === "server" ? { field: "count", direction: "desc" } : { field: "value", direction: "asc" };
    serverFilterSortTouched.value = false;
    const selected = mode === "local" ? state.localColumnFilters.value[columnIndex] : undefined;
    state.localFilterDraft.value = { columnIndex, values: new Set(selected), mode, touched: false };
    if (mode === "local" && !selected) state.localFilterDraft.value.values = new Set(localFilterAllOptions.value.map((option) => option.key));
    state.localFilterOpenColumn.value = columnIndex;
    distinctValueLoader.reset();
  }

  function closeLocalFilter() {
    options.onClose?.();
    state.localFilterOpenColumn.value = null;
    state.localFilterDraft.value = null;
    state.localFilterSearch.value = "";
    serverFilterSortTouched.value = false;
    distinctValueLoader.reset();
  }

  function syncServerFilterDraft(columnIndex: number, filterOptions: DataGridLocalFilterOption[]) {
    const draft = state.localFilterDraft.value;
    if (!draft || draft.mode !== "server" || draft.columnIndex !== columnIndex || draft.touched) return;
    const activeFilter = state.serverColumnFilters.value[columnIndex];
    state.localFilterDraft.value = { ...draft, values: new Set(activeFilter?.keys ?? filterOptions.map((option) => option.key)) };
  }

  watch(serverFilterOptions, (filterOptions) => {
    const draft = state.localFilterDraft.value;
    if (draft?.mode === "server" && state.localFilterOpenColumn.value === draft.columnIndex) syncServerFilterDraft(draft.columnIndex, filterOptions);
  });

  async function loadServerFilterValues(columnIndex: number, searchValue: string) {
    if (!options.canUseServerColumnFilter.value || !options.getConnectionId()) return;
    const columnName = options.getResult().columns[columnIndex];
    if (!columnName) return;
    await distinctValueLoader.load({
      columnIndex,
      columnName,
      searchValue,
      limit: DATA_GRID_SERVER_COLUMN_FILTER_LIMIT,
      includeCounts: true,
    });
    if (state.localFilterOpenColumn.value === columnIndex) syncServerFilterDraft(columnIndex, serverFilterOptions.value);
  }

  watch(state.localFilterSearch, (value) => {
    const draft = state.localFilterDraft.value;
    if (!draft || draft.mode !== "server" || state.localFilterOpenColumn.value !== draft.columnIndex) return;
    const columnName = options.getResult().columns[draft.columnIndex];
    if (!columnName) return;
    distinctValueLoader.schedule({
      columnIndex: draft.columnIndex,
      columnName,
      searchValue: value,
      limit: DATA_GRID_SERVER_COLUMN_FILTER_LIMIT,
      includeCounts: true,
    });
  });

  watch(
    () => {
      const draft = state.localFilterDraft.value;
      if (!draft || draft.mode !== "server" || state.localFilterOpenColumn.value !== draft.columnIndex) return "";
      return `${draft.columnIndex}\u0000${options.getDistinctWhereInput?.(draft.columnIndex) ?? ""}`;
    },
    () => {
      const draft = state.localFilterDraft.value;
      if (!draft || draft.mode !== "server" || state.localFilterOpenColumn.value !== draft.columnIndex) return;
      void loadServerFilterValues(draft.columnIndex, state.localFilterSearch.value);
    },
  );

  function toggleLocalFilterValue(key: string) {
    const draft = state.localFilterDraft.value;
    if (!draft) return;
    const values = new Set(draft.values);
    if (values.has(key)) values.delete(key);
    else values.add(key);
    state.localFilterDraft.value = { ...draft, values, touched: true };
  }

  function toggleAllLocalFilterOptions() {
    const draft = state.localFilterDraft.value;
    if (!draft) return;
    const visibleKeys = localFilterOptions.value.map((option) => option.key);
    const values = new Set(draft.values);
    if (localFilterAllVisibleSelected.value) visibleKeys.forEach((key) => values.delete(key));
    else visibleKeys.forEach((key) => values.add(key));
    state.localFilterDraft.value = { ...draft, values, touched: true };
  }

  async function applyLocalFilter() {
    const draft = state.localFilterDraft.value;
    if (!draft) return;
    if (draft.mode === "server") {
      await applyServerColumnFilter(draft);
      return;
    }
    if (canApplyTypedLocalFilterValue.value && localFilterDraftIsAllSelected.value && localFilterOptions.value.length === 0) {
      await applyTypedLocalFilterValue();
      return;
    }
    const allKeys = new Set(localFilterAllOptions.value.map((option) => option.key));
    const selected = state.localFilterSearch.value.trim() ? new Set([...draft.values].filter((key) => localFilterOptions.value.some((option) => option.key === key))) : draft.values;
    const next = { ...state.localColumnFilters.value };
    if (selected.size === 0 || selected.size === allKeys.size) delete next[draft.columnIndex];
    else next[draft.columnIndex] = new Set(selected);
    state.localColumnFilters.value = next;
    closeLocalFilter();
    options.resetGridVerticalScroll();
  }

  function resolveFilterColumnInfo(columnIndex: number, columnName: string): Pick<ColumnInfo, "data_type"> | undefined {
    const tableColumn = options.getTableMeta()?.columns.find((column) => column.name === columnName);
    if (tableColumn?.data_type.trim()) return tableColumn;
    const resultType = options.getResult().column_types?.[columnIndex]?.trim();
    return resultType ? { data_type: resultType } : tableColumn;
  }

  function checkCurrentDraft(draft: DataGridLocalFilterDraft, typed = false) {
    const session = draftSession;
    const scope = options.scopeIdentity.value;
    const result = options.getResult();
    const search = state.localFilterSearch.value;
    const where = options.whereFilterInput.value;
    const keys = [...draft.values];
    return () => {
      const current = state.localFilterDraft.value;
      return (
        !!current &&
        session === draftSession &&
        current.columnIndex === draft.columnIndex &&
        current.mode === draft.mode &&
        current.touched === draft.touched &&
        options.canEditServerWhere?.() !== false &&
        where === options.whereFilterInput.value &&
        scope === options.scopeIdentity.value &&
        result === options.getResult() &&
        search === state.localFilterSearch.value &&
        // An untouched typed filter can receive new defaults from the values list.
        ((typed && !draft.touched) || (keys.length === current.values.size && keys.every((key) => current.values.has(key))))
      );
    };
  }

  async function applyServerColumnFilter(draft: DataGridLocalFilterDraft) {
    if (!draft.touched && !state.localFilterSearch.value.trim()) {
      closeLocalFilter();
      return;
    }
    if (canApplyTypedLocalFilterValue.value && serverFilterOptions.value.length === 0) {
      await applyTypedLocalFilterValue();
      return;
    }
    const columnName = options.getResult().columns[draft.columnIndex];
    if (!columnName) return;
    const values = [...draft.values].flatMap((key) => (serverFilterValueByKey.value.has(key) ? [serverFilterValueByKey.value.get(key)!] : []));
    if (values.length === 0) {
      closeLocalFilter();
      return;
    }
    const stillCurrent = checkCurrentDraft(draft);
    const condition = await buildColumnValuesFilterCondition({
      databaseType: options.resolvedDatabaseType.value,
      identifierQuote: options.getIdentifierQuote(),
      compatibilityMode: options.getCompatibilityMode(),
      columnName,
      columnInfo: resolveFilterColumnInfo(draft.columnIndex, columnName),
      values,
    });
    if (!condition || !stillCurrent()) return;
    const next = { ...state.localColumnFilters.value };
    delete next[draft.columnIndex];
    state.localColumnFilters.value = next;
    const previousCondition = state.serverColumnFilters.value[draft.columnIndex]?.condition;
    options.whereFilterInput.value = replaceColumnValueFilterCondition(options.whereFilterInput.value, previousCondition, condition);
    state.serverColumnFilters.value = {
      ...state.serverColumnFilters.value,
      [draft.columnIndex]: { condition, keys: [...draft.values], labels: values.map((value) => localFilterLabel(value, draft.columnIndex)) },
    };
    closeLocalFilter();
    await options.applyWhereFilter();
  }

  async function applyTypedLocalFilterValue() {
    const draft = state.localFilterDraft.value;
    if (!draft) return;
    const columnName = options.getResult().columns[draft.columnIndex];
    if (!columnName) return;
    const columnInfo = resolveFilterColumnInfo(draft.columnIndex, columnName);
    const stillCurrent = checkCurrentDraft(draft, true);
    const condition = await buildColumnValueFilterCondition({
      databaseType: options.resolvedDatabaseType.value,
      identifierQuote: options.getIdentifierQuote(),
      compatibilityMode: options.getCompatibilityMode(),
      columnName,
      columnInfo,
      rawValue: localFilterTypedValue.value,
    });
    if (!condition || !stillCurrent()) return;
    const next = { ...state.localColumnFilters.value };
    delete next[draft.columnIndex];
    state.localColumnFilters.value = next;
    if (draft.mode === "server") {
      const previousCondition = state.serverColumnFilters.value[draft.columnIndex]?.condition;
      const rawValue = localFilterTypedValue.value.trim();
      const value = (/^null$/i.test(rawValue) ? null : parseFilterValue(rawValue, columnInfo, options.resolvedDatabaseType.value)) as CellValue;
      options.whereFilterInput.value = replaceColumnValueFilterCondition(options.whereFilterInput.value, previousCondition, condition);
      state.serverColumnFilters.value = {
        ...state.serverColumnFilters.value,
        [draft.columnIndex]: { condition, keys: [dataGridLocalFilterKey(value)], labels: [localFilterLabel(value, draft.columnIndex)] },
      };
    } else {
      options.whereFilterInput.value = appendColumnValueFilterCondition(options.whereFilterInput.value, condition);
    }
    closeLocalFilter();
    await options.applyWhereFilter();
  }

  function clearLocalFilter(columnIndex?: number, applyServerWhereFilter = true) {
    let removedServerFilter = false;
    if (columnIndex === undefined) {
      state.localColumnFilters.value = {};
      let nextWhereInput = options.whereFilterInput.value;
      for (const filter of Object.values(state.serverColumnFilters.value)) nextWhereInput = removeColumnValueFilterCondition(nextWhereInput, filter.condition);
      removedServerFilter = Object.keys(state.serverColumnFilters.value).length > 0;
      state.serverColumnFilters.value = {};
      options.whereFilterInput.value = nextWhereInput;
    } else {
      const next = { ...state.localColumnFilters.value };
      delete next[columnIndex];
      state.localColumnFilters.value = next;
      const serverFilter = state.serverColumnFilters.value[columnIndex];
      if (serverFilter) {
        removedServerFilter = true;
        const nextServerFilters = { ...state.serverColumnFilters.value };
        delete nextServerFilters[columnIndex];
        state.serverColumnFilters.value = nextServerFilters;
        options.whereFilterInput.value = removeColumnValueFilterCondition(options.whereFilterInput.value, serverFilter.condition);
      }
    }
    closeLocalFilter();
    options.clearClientFilters?.(columnIndex);
    options.resetGridVerticalScroll();
    if (removedServerFilter && applyServerWhereFilter && options.canUseWhereSearch.value) void options.applyWhereFilter();
  }

  function resetDistinctValueCache() {
    distinctValueLoader.reset({ clearCache: true });
  }

  return {
    resultFilterDraftConditions,
    localFilterActive,
    localFilterCount,
    serverColumnFilterCount,
    hasLocalColumnFilters,
    hasServerColumnFilters,
    filterButtonCount,
    filterButtonActive,
    columnConditions,
    localFilterSummaries,
    localFilteredRows,
    rowMatchesLocalColumnFilters,
    localFilterAllOptions,
    localFilterOptions,
    localFilterSort,
    toggleLocalFilterSort,
    localFilterTypedValue,
    canApplyTypedLocalFilterValue,
    serverFilterLoading,
    serverFilterError,
    serverFilterOptions,
    serverFilterLimited,
    resetDistinctValueCache,
    openLocalFilter,
    closeLocalFilter,
    toggleLocalFilterValue,
    toggleAllLocalFilterOptions,
    applyLocalFilter,
    applyTypedLocalFilterValue,
    clearLocalFilter,
  };
}
