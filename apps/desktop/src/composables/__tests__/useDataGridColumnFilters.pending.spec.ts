// @vitest-environment happy-dom
import { computed, createApp, ref, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { useDataGridColumnFilters, type DataGridLocalFilterDraft } from "../useDataGridColumnFilters";
import { buildColumnValueFilterCondition } from "@/lib/dataGrid/dataGridColumnFilter";

vi.mock("@/lib/dataGrid/dataGridColumnFilter", async (original) => ({
  ...(await original<typeof import("@/lib/dataGrid/dataGridColumnFilter")>()),
  buildColumnValueFilterCondition: vi.fn(),
}));

it.each([false, true])("only discards a pending typed filter when the user changes a selection (touched: %s)", async (touched) => {
  const localFilterDraft = shallowRef<DataGridLocalFilterDraft | null>({ mode: "server", columnIndex: 0, values: new Set(["old"]), touched });
  const whereFilterInput = ref("");
  const result = { columns: ["name"], rows: [["Sam"]], has_more: false, affected_rows: 0, execution_time_ms: 0 };
  const applyWhereFilter = vi.fn(async () => {});
  let filters!: ReturnType<typeof useDataGridColumnFilters>;
  const app = createApp({
    setup() {
      filters = useDataGridColumnFilters({
        state: { localFilterDraft, localFilterSearch: ref("Sa"), localFilterOpenColumn: ref(0), localColumnFilters: shallowRef({}), serverColumnFilters: shallowRef({}) },
        getResult: () => result,
        getTableMeta: () => undefined,
        getConnectionId: () => undefined,
        getSchema: () => undefined,
        getExecutionDatabase: () => "shop",
        scopeIdentity: computed(() => "shop"),
        resolvedDatabaseType: computed(() => "mysql" as const),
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
        formatValue: String,
        waitForTableMeta: async () => null,
        applyWhereFilter,
        resetGridVerticalScroll: vi.fn(),
        emitLocalFiltersChange: vi.fn(),
      });
      return () => null;
    },
  });
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  const request = Promise.withResolvers<string>();
  vi.mocked(buildColumnValueFilterCondition).mockReturnValueOnce(request.promise);
  const pending = filters.applyTypedLocalFilterValue();
  if (touched) filters.toggleLocalFilterValue("new");
  else localFilterDraft.value = { ...localFilterDraft.value!, values: new Set(["new"]) };
  request.resolve("name = 'Sa'");
  await pending;
  expect(applyWhereFilter).toHaveBeenCalledTimes(touched ? 0 : 1);
  expect(whereFilterInput.value).toBe(touched ? "" : "name = 'Sa'");
  if (touched) expect(localFilterDraft.value?.values.has("new")).toBe(true);
});
