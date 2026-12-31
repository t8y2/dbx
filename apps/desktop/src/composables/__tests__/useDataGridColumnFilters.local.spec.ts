import { computed, ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { useDataGridColumnFilters, type DataGridColumnFilterState } from "@/composables/useDataGridColumnFilters";

function createFilters() {
  const state: DataGridColumnFilterState = {
    localColumnFilters: ref({}),
    serverColumnFilters: ref({}),
    localFilterDraft: ref(null),
    localFilterSearch: ref(""),
    localFilterOpenColumn: ref(null),
  };
  const rows = Array.from({ length: 1200 }, (_, index) => [index, "a" + (index % 2)]);
  const formatValue = vi.fn((value) => "v" + value);
  const applyWhereFilter = vi.fn(async () => {});
  const whereFilterInput = ref("enabled = 1");
  const grid = useDataGridColumnFilters({
    state,
    getResult: () => ({ columns: ["id", "category"], column_types: ["int", "varchar"], rows, affected_rows: 0, execution_time_ms: 1 }),
    getTableMeta: () => undefined,
    getConnectionId: () => "demo",
    getExecutionDatabase: () => "demo",
    getSchema: () => undefined,
    scopeIdentity: computed(() => "orders"),
    resolvedDatabaseType: computed(() => "postgres" as const),
    canUseWhereSearch: computed(() => true),
    canUseServerColumnFilter: computed(() => true),
    structuredFilterCount: computed(() => 0),
    hasStructuredFilters: computed(() => false),
    whereFilterInput,
    getConnectionConfig: () => undefined,
    getIdentifierQuote: () => undefined,
    getCompatibilityMode: () => undefined,
    getGlobalQueryTimeoutSecs: () => undefined,
    getNewRows: () => [],
    getRowData: (row) => row,
    formatValue,
    waitForTableMeta: async () => null,
    applyWhereFilter,
    resetGridVerticalScroll: vi.fn(),
    emitLocalFiltersChange: vi.fn(),
  });
  return { state, grid, formatValue };
}

describe("local column filter workload", () => {
  it("builds the high-cardinality option list once per open, including subsequent selection changes", () => {
    const { state, grid, formatValue } = createFilters();
    grid.openLocalFilter(0);
    expect(state.localFilterDraft.value?.values.size).toBe(1200);
    expect(grid.localFilterOptions.value).toHaveLength(500);
    grid.toggleLocalFilterValue("num:3");
    state.localFilterSearch.value = "v1199";
    expect(grid.localFilterOptions.value.map((entry) => entry.key)).toEqual(["num:1199"]);
    expect(formatValue).toHaveBeenCalledTimes(1200);
  });

  it("formats just the three labels shown in the summary and retains unavailable keys", () => {
    const { state, grid, formatValue } = createFilters();
    state.localColumnFilters.value = { 0: new Set(["num:7", "num:1", "num:3", "num:5000"]) };
    expect(grid.localFilterSummaries.value).toEqual([{ columnIndex: 0, columnName: "id", values: ["v7", "v1", "v3"], hiddenValueCount: 1 }]);
    expect(formatValue).toHaveBeenCalledTimes(3);
    state.localColumnFilters.value = { 0: new Set(["num:5000"]) };
    expect(grid.localFilterSummaries.value[0]?.values).toEqual(["num:5000"]);
  });

  it("retains selected values excluded by another filter with zero counts", () => {
    const { state, grid, formatValue } = createFilters();
    state.localColumnFilters.value = { 0: new Set(["num:2", "num:3"]), 1: new Set(["str:a0"]) };
    grid.openLocalFilter(0);
    expect(grid.localFilterAllOptions.value.slice(0, 4).map((entry) => [entry.label, entry.count])).toEqual([
      ["v0", 1],
      ["v2", 1],
      ["v3", 0],
      ["v4", 1],
    ]);
    expect(formatValue).toHaveBeenCalledTimes(601);
  });
});
