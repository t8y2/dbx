// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ColumnInfo, ConnectionConfig, QueryResult, QueryTab } from "@/types/database";
import DataGrid from "../DataGrid.vue";

function mountPreview() {
  const pinia = createPinia();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setActivePinia(pinia);
  useSettingsStore().editorSettings.dataGridRenderMode = "dom";
  useConnectionStore().connections = [{ id: "pg", db_type: "postgres" } as ConnectionConfig];
  const store = useQueryStore();
  store.tabs = [{ id: "preview", mode: "data", connectionId: "pg", database: "demo", tableMetaPending: true } as QueryTab];
  const result: QueryResult = { columns: ["id", "note"], rows: [[7, "part"]], large_value_cells: [{ row_index: 0, column_index: 1, original_bytes: 4096 }], has_more: false, affected_rows: 0, execution_time_ms: 0 };
  const columns = [
    { name: "id", data_type: "int4" },
    { name: "note", data_type: "text" },
  ] as ColumnInfo[];
  const tableMeta = ref({ database: "demo", schema: "public", tableName: "items", tableType: "TABLE", columns, primaryKeys: [] as string[] });
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  vi.spyOn(api, "buildDataGridContextFilterCondition").mockResolvedValue("id = 7");
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("SELECT id, note FROM items WHERE id = 7");
  const execute = vi.spyOn(api, "executeMulti").mockResolvedValue([{ ...result, rows: [[7, "complete"]], large_value_cells: [] }]);
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "table-data", tabId: "preview", databaseType: "postgres", connectionId: "pg", database: "demo", tableMeta: tableMeta.value, result })));
  app.use(pinia);
  app.use(i18n);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  app.mount(host);
  return { host, tableMeta, execute, tab: store.tabs[0]! };
}

it("only offers a virtual row identifier once metadata confirms a keyless table", async () => {
  const { host, tab } = mountPreview();
  const control = () => host.querySelector('[data-toolbar-action="virtual-row-identifier"]');
  await nextTick();
  expect(control()).toBeNull();
  tab.tableMetaPending = false;
  await nextTick();
  expect(control()).not.toBeNull();
});

it("hydrates a visible truncated cell when the primary key arrives without scrolling", async () => {
  const { tab, tableMeta, execute } = mountPreview();
  await nextTick();
  await vi.advanceTimersByTimeAsync(300);
  expect(execute).not.toHaveBeenCalled();
  tableMeta.value = { ...tableMeta.value, primaryKeys: ["id"] };
  tab.tableMetaPending = false;
  await nextTick();
  await vi.advanceTimersByTimeAsync(300);
  expect(execute).toHaveBeenCalledOnce();
  expect(api.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ tableName: "items", primaryKeys: ["id"], columns: ["id", "note"], limit: 1 }));
});
