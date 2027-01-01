import { computed, ref, toRaw } from "vue";
import { buildColumnValueFilterCondition } from "@/lib/dataGrid/dataGridColumnFilter";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridColumnFilters, type DataGridColumnFilterState } from "@/composables/useDataGridColumnFilters";

vi.mock("@/lib/dataGrid/dataGridColumnFilter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dataGrid/dataGridColumnFilter")>()),
  buildColumnValueFilterCondition: vi.fn(),
}));

function createFilters() {
  const state: DataGridColumnFilterState = {
    localColumnFilters: ref({}),
    serverColumnFilters: ref({}),
    localFilterDraft: ref(null),
    localFilterSearch: ref(""),
    localFilterOpenColumn: ref(null),
  };
  const rows = Array.from({ length: 2 }, (_, index) => [index, "a" + (index % 2)]);
  const formatValue = vi.fn((value) => "v" + value);
  const applyWhereFilter = vi.fn(async () => {});
  const whereFilterInput = ref("enabled = 1");
  const scope = ref("orders");
  const grid = useDataGridColumnFilters({
    state,
    getResult: () => ({ columns: ["id", "category"], column_types: ["int", "varchar"], rows, affected_rows: 0, execution_time_ms: 1 }),
    getTableMeta: () => undefined,
    getConnectionId: () => "demo",
    getExecutionDatabase: () => "demo",
    getSchema: () => undefined,
    scopeIdentity: computed(() => scope.value),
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
  return { state, grid, formatValue, whereFilterInput, applyWhereFilter, scope };
}
const build = vi.mocked(buildColumnValueFilterCondition);

describe("database filters below column headers", () => {
  beforeEach(() => {
    build.mockReset();
    build.mockImplementation(async ({ columnName, rawValue }) => columnName + " = " + rawValue);
  });

  it("applies multiple values together and replaces or clears one without losing other predicates", async () => {
    const { grid, state, whereFilterInput, applyWhereFilter } = createFilters();
    state.localColumnFilters.value = { 0: new Set(["num:4"]), 1: new Set(["str:kept"]) };
    await grid.applyHeaderFilters({ 0: "7" });
    expect(state.localColumnFilters.value[0]).toBeUndefined();
    expect(state.localColumnFilters.value[1]).toEqual(new Set(["str:kept"]));
    await grid.applyHeaderFilters({ 0: "8", 1: "001" });
    expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ columnName: "category", columnInfo: { data_type: "varchar" }, rawValue: "001" }));
    expect(state.serverColumnFilters.value[1]?.keys).toEqual(["str:001"]);
    expect(whereFilterInput.value).toBe("((enabled = 1) AND (id = 8)) AND (category = 001)");
    expect(applyWhereFilter).toHaveBeenCalledTimes(2);
    await grid.applyHeaderFilters({ 0: "" });
    expect(whereFilterInput.value).toBe("(enabled = 1) AND (category = 001)");
    await grid.applyHeaderFilters({ 1: "" });
    expect(whereFilterInput.value).toBe("enabled = 1");
  });

  it("keeps the persisted filter state cloneable when removing one of two conditions", async () => {
    const { grid, state } = createFilters();
    await grid.applyHeaderFilters({ 0: "9", 1: "001" });
    await grid.applyHeaderFilters({ 0: "" });
    const restored = structuredClone(toRaw(state.serverColumnFilters.value));
    expect(restored[1]?.rawValue).toBe("001");
  });

  it("does not overwrite a WHERE edited while a condition is being built", async () => {
    const { grid, state, whereFilterInput, applyWhereFilter } = createFilters();
    const applying = grid.applyHeaderFilters({ 0: "1" });
    whereFilterInput.value = "region = 3";
    await applying;
    expect(whereFilterInput.value).toBe("region = 3");
    expect(state.serverColumnFilters.value).toEqual({});
    expect(applyWhereFilter).not.toHaveBeenCalled();
  });

  it("drops stale work when the table changes during condition generation", async () => {
    const { grid, state, whereFilterInput, applyWhereFilter, scope } = createFilters();
    const applying = grid.applyHeaderFilters({ 0: "1" });
    scope.value = "other";
    await applying;
    expect(state.serverColumnFilters.value).toEqual({});
    expect(whereFilterInput.value).toBe("enabled = 1");
    expect(applyWhereFilter).not.toHaveBeenCalled();
  });

  it("does not publish partial conditions after a builder error", async () => {
    const { grid, state, whereFilterInput, applyWhereFilter } = createFilters();
    build.mockResolvedValueOnce("id = 9").mockRejectedValueOnce(new Error("failed"));
    await expect(grid.applyHeaderFilters({ 0: "9", 1: "x" })).rejects.toThrow("failed");
    expect(state.serverColumnFilters.value).toEqual({});
    expect(whereFilterInput.value).toBe("enabled = 1");
    expect(applyWhereFilter).not.toHaveBeenCalled();
  });
});
