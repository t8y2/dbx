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

async function mountBrowser(values: { collection?: string; id?: string } = {}) {
  const objects: QueryResult = {
    columns: ["note", "class", "id"],
    rows: [
      ["A", "Book", "77000000-1111-2222-3333-444444444444"],
      ["B", values.collection ?? "Book", values.id ?? chosenId],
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
  const collection = shallowRef("Book");
  const browser = shallowRef<InstanceType<typeof VectorBrowser>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(VectorBrowser, {
        ref: browser,
        databaseType: "weaviate",
        connectionId: "db",
        database: "default",
        collection: collection.value,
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
  return { host, grid, execute, result, run, collection };
}

it("searches by the selected Weaviate object's UUID without a vector or a write", async () => {
  const { host, grid, execute, result } = await mountBrowser();
  const state = (grid.$ as unknown as { setupState: { resultClientFilters: Record<number, unknown> } }).setupState;
  state.resultClientFilters = { 0: { colIndex: 0, mode: "equals", value: "B" } };
  await nextTick();
  expect(grid.visibleSourceIndexes()).toEqual([1]);
  expect(host.querySelector("[data-near-object]")).toBeNull();
  grid.selectSingleCell(0, 0);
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
  expect(host.querySelector("textarea")!.value).toBe(request);
  expect(JSON.parse(body!).query).toBe(`{ Get { Book(limit: 10, nearObject: {id: "${chosenId}"}) { _additional { distance id } } } }`);
  expect(host.querySelector("[data-near-object]")).toBeNull();
});

it.each([{ collection: "Other" }, { id: "not-a-uuid" }, { id: "" }])("rejects mismatched collections and missing or invalid object identifiers: %j", async (values) => {
  const { host, grid, execute } = await mountBrowser(values);
  grid.selectRow(1);
  await nextTick();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
});

it("blocks hidden identifiers and any stale click after the selection expands to two rows", async () => {
  const { host, grid, execute } = await mountBrowser();
  grid.selectRow(1);
  await nextTick();
  const search = host.querySelector<HTMLButtonElement>("[data-near-object]")!;
  expect(search).toBeTruthy();
  grid.hideColumns([2]);
  await nextTick();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  grid.showAllColumns();
  grid.selectRow(1);
  await nextTick();
  const state = (grid.$ as unknown as { setupState: { selectedRowIds: Set<number> } }).setupState;
  const current = host.querySelector<HTMLButtonElement>("[data-near-object]")!;
  expect(current).toBeTruthy();
  state.selectedRowIds = new Set([0, 1]);
  current.click();
  search.click();
  await nextTick();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  expect(host.querySelector("[data-object-details]")).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
});

it("does not use a custom browse response with the same column names", async () => {
  const { host, grid, execute, result, run } = await mountBrowser();
  const editor = host.querySelector("textarea")!;
  editor.value = "GET /v1/objects";
  editor.dispatchEvent(new Event("input"));
  await nextTick();
  const original = result.value!;
  execute.mockResolvedValueOnce([{ ...original }]);
  run.click();
  await vi.waitFor(() => expect(result.value).not.toBe(original));
  grid.selectRow(1);
  await nextTick();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  expect(execute).toHaveBeenCalledTimes(2);
});

it("rejects an invalid limit and discards matches arriving after a collection switch", async () => {
  const { host, grid, execute, result, collection } = await mountBrowser();
  const cancel = vi.spyOn(api, "cancelQuery").mockResolvedValue(true);
  grid.selectRow(1);
  await nextTick();
  const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  const button = host.querySelector<HTMLButtonElement>("[data-near-object]")!;
  input.value = "0";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  expect(button.disabled).toBe(true);
  input.value = "3";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  let resolve!: (matches: QueryResult[]) => void;
  const original = result.value!;
  execute.mockReturnValueOnce(new Promise((done) => (resolve = done)));
  button.click();
  await nextTick();
  expect(execute.mock.calls[1]![2]).toContain("Book(limit: 3");
  collection.value = "Author";
  await nextTick();
  expect(cancel).toHaveBeenCalledTimes(1);
  resolve([original]);
  await nextTick();
  await nextTick();
  expect(result.value).toBeUndefined();
  expect(host.querySelector("[data-near-object]")).toBeNull();
});
