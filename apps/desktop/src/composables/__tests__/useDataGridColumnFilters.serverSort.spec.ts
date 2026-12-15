// @vitest-environment happy-dom

import { createApp, defineComponent, h, ref, computed, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import { useDataGridColumnFilters, type DataGridColumnFilterState, type DataGridLocalFilterDraft } from "@/composables/useDataGridColumnFilters";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { QueryResult } from "@/types/database";

vi.mock("@/lib/backend/api", () => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/dataGrid/dataGridSql", () => ({ buildDataGridColumnDistinctValuesSql: vi.fn(async () => "SELECT DISTINCT VALUES") }));

const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const disposers: Array<() => void> = [];

function mountServerColumnFilters(rows: CellValue[][]) {
  const state: DataGridColumnFilterState = {
    localColumnFilters: ref({}),
    localFilterOpenColumn: ref<number | null>(null),
    localFilterSearch: ref(""),
    localFilterDraft: ref<DataGridLocalFilterDraft | null>(null),
    serverColumnFilters: ref({}),
  };
  const result: QueryResult = { columns: ["status"], rows: [] };
  const tableMeta = { schema: "public", tableName: "users", columns: [{ name: "status", data_type: "varchar", is_nullable: true }] };
  vi.mocked(api.executeQuery).mockResolvedValue({ columns: ["dbx_value", "dbx_count"], rows });
  let filters: ReturnType<typeof useDataGridColumnFilters> | undefined;
  const app = createApp(
    defineComponent({
      setup() {
        filters = useDataGridColumnFilters({
          state,
          getResult: () => result,
          getTableMeta: () => tableMeta,
          getConnectionId: () => "connection-1",
          getSchema: () => "public",
          getExecutionDatabase: () => "app",
          scopeIdentity: computed(() => "test"),
          resolvedDatabaseType: computed(() => "postgres"),
          canUseWhereSearch: computed(() => true),
          canUseServerColumnFilter: computed(() => true),
          structuredFilterCount: computed(() => 0),
          hasStructuredFilters: computed(() => false),
          whereFilterInput: ref(""),
          getConnectionConfig: () => undefined,
          getIdentifierQuote: () => undefined,
          getGlobalQueryTimeoutSecs: () => undefined,
          getNewRows: () => [],
          getRowData: (row) => row,
          formatValue: (value) => (value === null ? "NULL" : String(value)),
          waitForTableMeta: () => Promise.resolve(tableMeta),
          applyWhereFilter: () => Promise.resolve(),
          resetGridVerticalScroll: () => {},
          emitLocalFiltersChange: () => {},
        });
        return () => h("div");
      },
    }),
  );
  app.mount(document.createElement("div"));
  disposers.push(() => app.unmount());
  if (!filters) throw new Error("useDataGridColumnFilters was not mounted");
  return filters;
}

async function openServerFilterWithValues(filters: ReturnType<typeof useDataGridColumnFilters>) {
  filters.openLocalFilter(0, "server");
  await nextTick();
  await flushPromises();
  await nextTick();
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.restoreAllMocks();
});

describe("useDataGridColumnFilters server value filter sort", () => {
  it("opens the database value filter in count-desc order and re-sorts the loaded values on header clicks", async () => {
    const filters = mountServerColumnFilters([
      ["beta", 3],
      ["alpha", 2],
      ["zulu", 1],
    ]);

    await openServerFilterWithValues(filters);

    expect(filters.localFilterSort.value).toEqual({ field: "count", direction: "desc" });
    expect(filters.localFilterOptions.value.map((option) => [option.label, option.count])).toEqual([
      ["beta", 3],
      ["alpha", 2],
      ["zulu", 1],
    ]);

    filters.toggleLocalFilterSort("value");
    expect(filters.localFilterSort.value).toEqual({ field: "value", direction: "asc" });
    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["alpha", "beta", "zulu"]);

    filters.toggleLocalFilterSort("value");
    expect(filters.localFilterSort.value).toEqual({ field: "value", direction: "desc" });
    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["zulu", "beta", "alpha"]);

    filters.toggleLocalFilterSort("count");
    expect(filters.localFilterSort.value).toEqual({ field: "count", direction: "desc" });
    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["beta", "alpha", "zulu"]);

    filters.toggleLocalFilterSort("count");
    expect(filters.localFilterSort.value).toEqual({ field: "count", direction: "asc" });
    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["zulu", "alpha", "beta"]);
  });

  it("keeps the database order for equal counts until a header is clicked", async () => {
    // The local comparator would put NULL first and compare labels
    // case-insensitively; the untouched list must stay exactly as the server
    // returned it (DB collation / NULL placement).
    const filters = mountServerColumnFilters([
      ["alpha", 2],
      ["Alpha", 2],
      ["beta", 2],
      [null, 2],
    ]);

    await openServerFilterWithValues(filters);

    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["alpha", "Alpha", "beta", "NULL"]);

    filters.toggleLocalFilterSort("value");
    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["NULL", "alpha", "Alpha", "beta"]);
  });

  it("toggles the already-active count header from desc to asc on the first click", async () => {
    const filters = mountServerColumnFilters([
      ["beta", 3],
      ["alpha", 2],
      ["zulu", 1],
    ]);

    await openServerFilterWithValues(filters);
    expect(filters.localFilterSort.value).toEqual({ field: "count", direction: "desc" });

    // Count is the active sort on open, so clicking it flips the direction
    // instead of re-selecting the default desc.
    filters.toggleLocalFilterSort("count");
    expect(filters.localFilterSort.value).toEqual({ field: "count", direction: "asc" });
    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["zulu", "alpha", "beta"]);

    filters.toggleLocalFilterSort("count");
    expect(filters.localFilterSort.value).toEqual({ field: "count", direction: "desc" });
    expect(filters.localFilterOptions.value.map((option) => option.label)).toEqual(["beta", "alpha", "zulu"]);
  });
});
