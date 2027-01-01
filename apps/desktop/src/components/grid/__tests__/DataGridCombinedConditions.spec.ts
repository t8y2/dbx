// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import DataGrid from "../DataGrid.vue";

vi.mock("@/lib/table/tableSelectSql", async (original) => ({
  ...(await original<typeof import("@/lib/table/tableSelectSql")>()),
  buildTableSelectSql: async ({ whereInput, orderBy }: { whereInput?: string; orderBy?: string }) => JSON.stringify([whereInput, orderBy]),
}));
vi.mock("@/lib/dataGrid/dataGridSql", async (original) => ({
  ...(await original<typeof import("@/lib/dataGrid/dataGridSql")>()),
  buildDataGridContextFilterCondition: async () => "id = 7",
}));

it("synchronizes combined WHERE and ORDER BY once and clears a disabled sort", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom", dataGridFilterEditorView: "conditions", dataGridOrderByVisible: true });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const execute = vi.fn(async (_sql: string) => {});
  const order = vi.fn(),
    column = vi.fn(),
    where = vi.fn(),
    direction = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        ref: grid,
        context: "table-data",
        databaseType: "mysql",
        result: { columns: ["id"], rows: [[7]], has_more: false, affected_rows: 0, execution_time_ms: 0 },
        tableMeta: { database: "db", tableName: "t", columns: [{ name: "id", data_type: "INT", is_nullable: false, is_primary_key: true }], primaryKeys: ["id"] },
        onExecuteSql: execute,
        "onUpdate:whereInput": where,
        "onUpdate:structuredOrderByInput": order,
        "onUpdate:sortColumn": column,
        "onUpdate:sortDirection": direction,
      }),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  try {
    await nextTick();
    const { setupState: state } = grid.value!.$ as unknown as {
      setupState: {
        sortBuilderOpen: boolean;
        structuredSortRules: object[];
        structuredFilterRules: object[];
        applyStructuredFilters(): Promise<void>;
      };
    };
    state.sortBuilderOpen = true;
    state.structuredFilterRules = [{ id: "filter", columnName: "id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND" }];
    for (const disabled of [false, true]) {
      state.structuredSortRules = [{ id: "sort", columnName: "id", direction: "desc", disabled }];
      await nextTick();
      execute.mockClear();
      await state.applyStructuredFilters();
      expect(execute).toHaveBeenCalledOnce();
      const [predicate, sorting] = JSON.parse(execute.mock.calls[0]![0]);
      expect(predicate).toContain("id = 7");
      expect(where).toHaveBeenLastCalledWith(predicate);
      expect(order).toHaveBeenLastCalledWith(disabled ? "" : expect.stringContaining("DESC"));
      expect(sorting ?? "").toBe(order.mock.lastCall![0]);
      expect(column).toHaveBeenLastCalledWith(disabled ? undefined : "id");
      expect(direction).toHaveBeenLastCalledWith(disabled ? undefined : "desc");
    }
  } finally {
    app.unmount();
    host.remove();
  }
});
