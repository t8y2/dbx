// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import DataGrid from "@/components/grid/DataGrid.vue";
import VectorBrowser from "../VectorBrowser.vue";

const chosenId = "66000000-1111-2222-3333-444444444444";

async function mountBrowser() {
  const objects: QueryResult = {
    columns: ["note", "class", "id"],
    rows: [
      ["A", "Book", "77000000-1111-2222-3333-444444444444"],
      ["B", "Book", chosenId],
    ],
    affected_rows: 0,
    execution_time_ms: 1,
  };
  const execute = vi
    .spyOn(api, "executeMulti")
    .mockResolvedValueOnce([objects])
    .mockResolvedValue([{ ...objects, columns: ["id", "distance"], rows: [[chosenId, 0]] }]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore(pinia).connections.push({ id: "db", db_type: "weaviate" } as ConnectionConfig);
  Object.assign(useSettingsStore(pinia).editorSettings, { dataGridRenderMode: "dom", dataGridQuickEntry: false });
  const result = shallowRef<QueryResult>();
  const browser = shallowRef<InstanceType<typeof VectorBrowser>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(VectorBrowser, {
        ref: browser,
        databaseType: "weaviate",
        connectionId: "db",
        database: "default",
        collection: "Book",
        result: result.value,
        "onUpdate:result": (value) => (result.value = value),
      }),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  const run = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.trim() === i18n.global.t("vector.run"))!;
  run.click();
  await vi.waitFor(() => expect(result.value).toBe(objects));
  const grid = await vi.waitFor(
    () => {
      const instance = (browser.value!.$ as unknown as { setupState: { dataGridRef: InstanceType<typeof DataGrid> } }).setupState.dataGridRef;
      expect(instance?.$.type).toBe(DataGrid);
      return instance;
    },
    { timeout: 2000 },
  );
  return { host, grid, execute, result, pinia, run };
}

it("searches by the selected Weaviate object's UUID without a vector or a write", async () => {
  const { host, grid, execute, result } = await mountBrowser();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  grid.selectSingleCell(1, 0);
  await nextTick();
  const search = host.querySelector<HTMLButtonElement>("[data-near-object]")!;
  expect(search).toBeTruthy();
  expect(execute).toHaveBeenCalledTimes(1);
  search.click();
  await vi.waitFor(() => expect(result.value?.columns).toEqual(["id", "distance"]));
  expect(execute).toHaveBeenCalledTimes(2);
  const [connection, database, request] = execute.mock.calls[1]!;
  expect([connection, database]).toEqual(["db", "default"]);
  const [path, body] = request.split("\n");
  expect(path).toBe("POST /v1/graphql");
  expect(JSON.parse(body!).query).toBe(`{ Get { Book(limit: 10, nearObject: {id: "${chosenId}"}) { _additional { distance id } } } }`);
  expect(host.querySelector("[data-near-object]")).toBeNull();
});
