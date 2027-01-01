// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import ObjectBrowser from "../ObjectBrowser.vue";

it("invalidates a Doris drop confirmation when the same table is viewed in another catalog", async () => {
  vi.spyOn(api, "checkConnectionHealth").mockResolvedValue(undefined);
  vi.spyOn(api, "deleteSchemaCachePrefix").mockResolvedValue(undefined);
  const execute = vi.spyOn(api, "executeQuery").mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 });
  vi.spyOn(api, "listObjects").mockResolvedValue([]);
  vi.spyOn(api, "listTables").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  vi.spyOn(api, "saveHistory").mockResolvedValue(undefined);
  const pinia = createPinia();
  setActivePinia(pinia);
  const connection: ConnectionConfig = { id: "db", name: "Doris", db_type: "mysql", driver_profile: "doris", host: "localhost", port: 9030, username: "", password: "" };
  const store = useConnectionStore(pinia);
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  const catalog = ref("iceberg");
  const browser = shallowRef<InstanceType<typeof ObjectBrowser>>();
  const app = createApp(() => h(ObjectBrowser, { ref: browser, connection, database: "sales", catalog: catalog.value, initialObjectFilter: "tables" }));
  app.use(pinia).use(i18n).mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    vi.restoreAllMocks();
  });
  await nextTick();
  const row = { id: "items", type: "TABLE", name: "items" };
  const state = (browser.value!.$ as unknown as { setupState: { requestDrop: (target: typeof row) => void; confirmDrop: () => Promise<void>; dropPreviewSql: string; showDropConfirm: boolean } }).setupState;
  state.requestDrop(row);
  await vi.waitFor(() => expect(state.dropPreviewSql).toBe("DROP TABLE `iceberg`.`sales`.`items`;"));
  catalog.value = "warehouse";
  await nextTick();
  expect(state.showDropConfirm).toBe(false);
  expect(state.dropPreviewSql).toBe("");
  await state.confirmDrop();
  expect(execute).not.toHaveBeenCalled();
  state.requestDrop(row);
  await vi.waitFor(() => expect(state.dropPreviewSql).toBe("DROP TABLE `warehouse`.`sales`.`items`;"));
  await state.confirmDrop();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledWith("db", "sales", "DROP TABLE `warehouse`.`sales`.`items`;", undefined, undefined, { catalog: "warehouse" });
});
