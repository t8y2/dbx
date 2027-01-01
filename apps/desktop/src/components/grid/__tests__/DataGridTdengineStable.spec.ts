// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig } from "@/types/database";
import DataGrid from "../DataGrid.vue";

let gridNumber = 0;

async function mountGrid(tableType = "STABLE", where = "", timestamp = "TIMESTAMP", primary = true) {
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const build = vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("filtered");
  const execute = vi.fn(async (_sql: string) => {});
  const pinia = createPinia();
  useConnectionStore(pinia).connections.push({ id: "conn", db_type: "tdengine", database: "metrics" } as ConnectionConfig);
  const settings = useSettingsStore(pinia);
  Object.assign(settings.editorSettings, { dataGridRenderMode: "dom", dataGridFilterEditorView: "quick" });
  const host = document.body.appendChild(document.createElement("div"));
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const cacheKey = "tdengine-" + ++gridNumber;
  const time = "read`at";
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        ref: grid,
        cacheKey,
        context: "table-data",
        result: { columns: ["tbname", time], rows: [], affected_rows: 0, execution_time_ms: 1 },
        connectionId: "conn",
        database: "metrics",
        databaseType: "tdengine",
        initialWhereInput: where,
        onExecuteSql: execute,
        editable: false,
        tableMeta: { database: "metrics", tableName: "meters", tableType, primaryKeys: primary ? ["tbname", time] : [], columns: [{ name: time, data_type: timestamp, is_nullable: false, is_primary_key: primary, column_default: null, extra: null }] },
      }),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  const state = (grid.value!.$ as unknown as { setupState: { displayedWhereInput: string; applyTypedWhereFilter: () => Promise<void>; updateTypedWhereInput: (value: string) => void } }).setupState;
  return { state, build, execute, button: () => host.querySelector<HTMLButtonElement>("[data-tdengine-time-filter]") };
}

it("stages a bounded time filter for an empty TDengine stable and only executes on apply", async () => {
  const { state, button, build, execute } = await mountGrid();
  expect(button()).not.toBeNull();
  button()!.click();
  await nextTick();
  const where = "`read``at` >= NOW - 1h AND `read``at` <= NOW";
  expect(state.displayedWhereInput).toBe(where);
  expect(build).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(button()).toBeNull();
  await state.applyTypedWhereFilter();
  expect(build).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "tdengine", tableType: "STABLE", tableName: "meters", whereInput: where, guardUnboundedScan: true }));
  expect(execute).toHaveBeenCalledWith("filtered");
});

it.each([
  ["TABLE", "", "TIMESTAMP"],
  ["STABLE", "site = 'north'", "TIMESTAMP"],
  ["STABLE", "", "VARCHAR"],
])("does not insert a draft for %s with applied condition %s and type %s", async (tableType, where, type) => {
  const { state, button, execute, build } = await mountGrid(tableType, where, type);
  expect(button()).toBeNull();
  expect(state.displayedWhereInput).toBe(where);
  expect(build).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("does not assume an unmarked timestamp is the primary time column", async () => {
  const { button, build } = await mountGrid("STABLE", "", "TIMESTAMP", false);
  expect(button()).toBeNull();
  expect(build).not.toHaveBeenCalled();
});

it("does not replace a typed TAG draft and keeps the scan guard after clearing it", async () => {
  const { state, button, execute, build } = await mountGrid("SUPER TABLE");
  const stale = button()!;
  state.updateTypedWhereInput("site = 'south'");
  stale.click();
  await nextTick();
  expect(state.displayedWhereInput).toBe("site = 'south'");
  expect(button()).toBeNull();
  expect(execute).not.toHaveBeenCalled();
  await state.applyTypedWhereFilter();
  expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ whereInput: "site = 'south'", guardUnboundedScan: true }));
  state.updateTypedWhereInput("");
  await state.applyTypedWhereFilter();
  expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ whereInput: undefined, guardUnboundedScan: true }));
  expect(execute).toHaveBeenCalledTimes(2);
  expect(button()).not.toBeNull();
});
