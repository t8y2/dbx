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

const bookSchema = { class: "Book", multiTenancyConfig: { enabled: false }, properties: [{ name: "tenant" }] };

function schemaResult(schema: unknown = bookSchema, status = 200): QueryResult {
  return { columns: ["status", "response"], rows: [[status, JSON.stringify(schema)]], affected_rows: 0, execution_time_ms: 1 };
}

async function mountBrowser(values: { collection?: string; id?: string; schema?: () => Promise<QueryResult[]> } = {}) {
  const objects: QueryResult = {
    columns: ["note", "class", "id"],
    rows: [
      ["A", "Book", "77000000-1111-2222-3333-444444444444"],
      ["B", values.collection ?? "Book", values.id ?? chosenId],
    ],
    affected_rows: 0,
    execution_time_ms: 1,
  };
  if (values.schema) {
    objects.columns.push("tenant");
    for (const row of objects.rows) row.push("customer");
  }
  const execute = vi.spyOn(api, "executeMulti").mockResolvedValueOnce([objects]);
  if (values.schema) execute.mockImplementationOnce(values.schema);
  execute.mockResolvedValue([{ ...objects, columns: ["id", "distance"], rows: [[chosenId, 0]] }]);
  const cancel = vi.spyOn(api, "cancelQuery").mockResolvedValue(true);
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
  const buttons = Array.from(host.querySelectorAll("button"));
  const run = buttons.find((button) => button.textContent?.trim() === i18n.global.t("vector.run"))!;
  const refresh = buttons.find((button) => button.textContent?.trim() === i18n.global.t("vector.refresh"))!;
  run.click();
  await vi.waitFor(() => expect(result.value).toBe(objects));
  const getGrid = () =>
    vi.waitFor(
      () => {
        const instance = (browser.value!.$ as unknown as { setupState: { dataGridRef: InstanceType<typeof DataGrid> } }).setupState.dataGridRef;
        expect(instance?.$.type).toBe(DataGrid);
        return instance;
      },
      { timeout: 2000 },
    );
  return { host, grid: await getGrid(), getGrid, execute, cancel, result, run, refresh, collection };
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

it("updates a generated nearObject request after refreshing and selecting another object", async () => {
  const { host, grid, execute, result, refresh } = await mountBrowser();
  const objects = result.value!;
  grid.selectRow(1);
  await nextTick();
  host.querySelector<HTMLButtonElement>("[data-near-object]")!.click();
  await vi.waitFor(() => expect(result.value?.columns).toEqual(["id", "distance"]));
  const refreshed = { ...objects };
  execute.mockResolvedValueOnce([refreshed]);
  refresh.click();
  await vi.waitFor(() => expect(result.value).toBe(refreshed));
  grid.selectRow(0);
  await nextTick();
  host.querySelector<HTMLButtonElement>("[data-near-object]")!.click();
  await vi.waitFor(() => expect(result.value?.columns).toEqual(["id", "distance"]));
  expect(execute).toHaveBeenCalledTimes(4);
  expect(execute.mock.calls[3]![2]).toContain(objects.rows[0]![2]);
  expect(host.querySelector("textarea")!.value).toBe(execute.mock.calls[3]![2]);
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

it("trusts a default refresh but keeps the custom editor text and its subsequent response untrusted", async () => {
  const { host, grid, execute, result, run, refresh } = await mountBrowser();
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

  const refreshed = { ...original };
  execute.mockResolvedValueOnce([refreshed]);
  refresh.click();
  await vi.waitFor(() => expect(result.value).toBe(refreshed));
  expect(execute.mock.calls[2]![2]).toBe("GET /v1/objects?class=Book&limit=100");
  expect(editor.value).toBe("GET /v1/objects");
  grid.selectRow(1);
  await nextTick();
  expect(host.querySelector("[data-object-details]")).toBeTruthy();
  expect(host.querySelector("[data-near-object]")).toBeTruthy();

  host.querySelector<HTMLButtonElement>("[data-near-object]")!.click();
  await vi.waitFor(() => expect(result.value?.columns).toEqual(["id", "distance"]));
  expect(editor.value).toBe("GET /v1/objects");

  const custom = { ...original, columns: ["tenant", "class", "id"] };
  execute.mockResolvedValueOnce([custom]);
  run.click();
  await vi.waitFor(() => expect(result.value).toBe(custom));
  grid.selectRow(1);
  await nextTick();
  expect(execute.mock.calls[4]![2]).toBe("GET /v1/objects");
  expect(execute).toHaveBeenCalledTimes(5);
  expect(host.querySelector("[data-near-object]")).toBeNull();
  expect(host.querySelector("[data-object-details]")).toBeNull();
});

it("checks a flattened tenant property once without blocking the grid or a second refresh", async () => {
  let resolve!: (schema: QueryResult[]) => void;
  const { host, grid, execute, result, refresh } = await mountBrowser({ schema: () => new Promise((done) => (resolve = done)) });
  expect(execute.mock.calls[1]?.slice(0, 3)).toEqual(["db", "default", "GET /v1/schema/Book"]);
  grid.selectRow(1);
  await nextTick();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  expect(refresh.disabled).toBe(false);
  const refreshed = { ...result.value! };
  execute.mockResolvedValueOnce([refreshed]);
  refresh.click();
  await vi.waitFor(() => expect(result.value).toBe(refreshed));
  grid.selectRow(1);
  await nextTick();
  expect(host.querySelector("[data-object-details]")).toBeNull();
  resolve([schemaResult()]);
  await vi.waitFor(() => expect(host.querySelector("[data-near-object]")).toBeTruthy());
  expect(host.querySelector("[data-object-details]")).toBeTruthy();
  grid.selectRow(0);
  await nextTick();
  expect(execute).toHaveBeenCalledTimes(3);
  expect(result.value).toBe(refreshed);
  const next = { ...refreshed };
  execute.mockResolvedValueOnce([next]);
  refresh.click();
  await vi.waitFor(() => expect(result.value).toBe(next));
  grid.selectRow(1);
  await nextTick();
  expect(host.querySelector("[data-near-object]")).toBeTruthy();
  expect(execute).toHaveBeenCalledTimes(4);
});

it("retries a failed schema lookup on refresh and restores actions only after confirmation", async () => {
  const { host, grid, execute, result, refresh } = await mountBrowser({
    schema: async () => {
      throw new Error("schema unavailable");
    },
  });
  grid.selectRow(1);
  await nextTick();
  expect(host.textContent).not.toContain("schema unavailable");
  expect(host.querySelector("[data-near-object]")).toBeNull();
  expect(execute).toHaveBeenCalledTimes(2);
  const refreshed = { ...result.value! };
  execute.mockResolvedValueOnce([refreshed]).mockResolvedValueOnce([schemaResult()]);
  refresh.click();
  await vi.waitFor(() => expect(result.value).toBe(refreshed));
  grid.selectRow(1);
  await nextTick();
  expect(execute.mock.calls.map((call) => call[2])).toEqual(["GET /v1/objects?class=Book&limit=100", "GET /v1/schema/Book", "GET /v1/objects?class=Book&limit=100", "GET /v1/schema/Book"]);
  expect(new Set(execute.mock.calls.map((call) => call[4])).size).toBe(4);
  expect(host.querySelector("[data-object-details]")).toBeTruthy();
  expect(host.querySelector("[data-near-object]")).toBeTruthy();
});

it("keeps a confirmed multi-tenant class blocked across refreshes", async () => {
  const { host, grid, execute, result, refresh } = await mountBrowser({ schema: async () => [schemaResult({ ...bookSchema, multiTenancyConfig: { enabled: true } })] });
  grid.selectRow(1);
  await nextTick();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  const refreshed = { ...result.value! };
  execute.mockResolvedValueOnce([refreshed]);
  refresh.click();
  await vi.waitFor(() => expect(result.value).toBe(refreshed));
  grid.selectRow(1);
  await nextTick();
  expect(execute).toHaveBeenCalledTimes(3);
  expect(host.querySelector("[data-object-details]")).toBeNull();
  expect(host.querySelector("[data-near-object]")).toBeNull();
});

it("keeps the foreground cancellation handle separate while a schema request finishes", async () => {
  let resolveSchema!: (schema: QueryResult[]) => void;
  let resolveRefresh!: (rows: QueryResult[]) => void;
  const { execute, cancel, result, refresh, collection } = await mountBrowser({ schema: () => new Promise((done) => (resolveSchema = done)) });
  const objects = result.value!;
  execute.mockReturnValueOnce(new Promise((done) => (resolveRefresh = done)));
  refresh.click();
  await nextTick();
  const [browseId, schemaId, refreshId] = execute.mock.calls.map((call) => call[4]);
  expect(schemaId).toBeTruthy();
  expect(schemaId).not.toBe(browseId);
  expect(schemaId).not.toBe(refreshId);
  resolveSchema([schemaResult()]);
  await new Promise((done) => setTimeout(done, 0));
  expect(refresh.disabled).toBe(true);
  collection.value = "Author";
  await nextTick();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledWith(refreshId);
  resolveRefresh([objects]);
  await new Promise((done) => setTimeout(done, 0));
  expect(result.value).toBeUndefined();
});

it.each<[string, QueryResult]>([
  ["missing tenancy configuration", schemaResult({ class: "Book", properties: bookSchema.properties })],
  ["non-boolean flag", schemaResult({ ...bookSchema, multiTenancyConfig: { enabled: "false" } })],
  ["different class", schemaResult({ ...bookSchema, class: "Author" })],
  ["missing tenant property", schemaResult({ ...bookSchema, properties: [{ name: "title" }] })],
  ["failure status", schemaResult(bookSchema, 403)],
  ["execution error", { ...schemaResult(), execution_error: true }],
  ["truncated schema", { ...schemaResult(), truncated: true }],
  ["extra rows", { ...schemaResult(), rows: [...schemaResult().rows, [200, "{}"]] }],
  ["unexpected columns", { ...schemaResult(), columns: ["status", "data"] }],
  ["malformed JSON", { ...schemaResult(), rows: [[200, "{"]] }],
])("keeps ambiguous rows browsable without object actions for %s", async (_, response) => {
  const { host, grid, execute, result } = await mountBrowser({ schema: async () => [response] });
  grid.selectRow(1);
  await nextTick();
  expect(result.value?.rows[1]?.[2]).toBe(chosenId);
  expect(host.querySelector("[data-object-details]")).toBeNull();
  expect(host.querySelector("[data-near-object]")).toBeNull();
  expect(execute).toHaveBeenCalledTimes(2);
});

it("ignores a late schema after switching collections", async () => {
  let resolve!: (schema: QueryResult[]) => void;
  const { host, getGrid, execute, cancel, result, run, collection } = await mountBrowser({ schema: () => new Promise((done) => (resolve = done)) });
  const authors = { ...result.value!, rows: [["A", "Author", chosenId, "customer"]] };
  collection.value = "Author";
  await nextTick();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledWith(execute.mock.calls[1]![4]);
  execute.mockResolvedValueOnce([authors]).mockResolvedValueOnce([schemaResult({ ...bookSchema, class: "Author", multiTenancyConfig: { enabled: true } })]);
  run.click();
  await vi.waitFor(() => expect(result.value).toBe(authors));
  const grid = await getGrid();
  grid.selectRow(0);
  expect(execute.mock.calls[3]?.[2]).toBe("GET /v1/schema/Author");
  resolve([schemaResult()]);
  await new Promise((done) => setTimeout(done, 0));
  expect(result.value).toBe(authors);
  expect(grid.inspectSelectedRow()?.sourceIndex).toBe(0);
  expect(host.querySelector("[data-object-details]")).toBeNull();
  expect(host.querySelector("[data-near-object]")).toBeNull();
});

it("rejects an invalid limit and discards matches arriving after a collection switch", async () => {
  const { host, grid, execute, cancel, result, collection } = await mountBrowser();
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
