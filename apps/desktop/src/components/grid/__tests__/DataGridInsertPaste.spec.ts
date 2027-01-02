// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import * as clipboard from "@/lib/common/clipboard";
import type { DatabaseType, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

async function pasteAsNewRows(text: string, databaseType: DatabaseType) {
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  vi.spyOn(clipboard, "canReadClipboardText").mockReturnValue(true);
  vi.spyOn(clipboard, "readTextFromClipboard").mockResolvedValue(text);
  const pinia = createPinia();
  setActivePinia(pinia);
  const result: QueryResult = { columns: ["id", "path"], rows: [[1, "x"]], column_types: ["int", "text"], affected_rows: 0, execution_time_ms: 1 };
  const tableMeta = { tableName: "files", primaryKeys: ["id"], columns: result.columns.map((name, index) => ({ name, data_type: index === 0 ? "int" : "text", is_nullable: true, is_primary_key: index === 0 })) };
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "table-data", result, databaseType, tableMeta, editable: true })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  const state = (grid.value!.$ as unknown as { setupState: { pasteClipboardAsNewRows: () => Promise<void>; newRows: unknown[][] } }).setupState;
  await state.pasteClipboardAsNewRows();
  return state.newRows;
}

it.each([
  ["postgres", String.raw`'C:\temp\new'`],
  ["postgres", String.raw`E'C:\\temp\\new'`],
  ["mysql", String.raw`'C:\\temp\\new'`],
] as const)("reads the backslashes of a pasted %s literal %s", async (databaseType, literal) => {
  expect(await pasteAsNewRows(`INSERT INTO files (id, path) VALUES (2, ${literal})`, databaseType)).toEqual([[2, String.raw`C:\temp\new`]]);
});
