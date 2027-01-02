// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { invokePlugin, listPlugins } from "@/lib/backend/api";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ConnectionTree from "../ConnectionTree.vue";

const indexApi = vi.hoisted(() => ({ listIndexes: vi.fn(), getColumns: vi.fn(), executeQuery: vi.fn(), buildTableStructureChangeSql: vi.fn() }));

vi.mock("@/lib/common/clipboard", async (original) => ({
  ...(await original<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  ...indexApi,
  listPlugins: vi.fn(),
  invokePlugin: vi.fn(),
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
}));

async function mountTree(dynamic = true) {
  vi.mocked(invokePlugin).mockReset().mockResolvedValue({});
  vi.mocked(listPlugins).mockResolvedValue([
    {
      compatibility: { compatible: true },
      manifest: { id: "test.menu", name: "Test", drivers: [], contributions: [{ type: "context-menu", id: "tools", menu: "connection", label: "Tools", dynamic }] },
    },
  ]);
  const pinia = createPinia();
  const app = createApp(ConnectionTree).use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  useSettingsStore(pinia).editorSettings.sidebarMenuLayout = "full";
  store.connections = ["a", "b"].map((id) => ({ id, name: id, db_type: "duckdb" as const, database: ":memory:", host: "", port: 0, username: "", password: "" }));
  store.treeNodes = store.connections.map(({ id }) => ({ id, type: "connection", label: id, connectionId: id }));
  store.connectedIds.add("a");
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await nextTick();
  const open = async (id = "a") => {
    const row = root.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
    row.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
    await nextTick();
  };
  return { open, store, settings: useSettingsStore(pinia), root, pinia };
}

const menu = () => document.querySelector<HTMLElement>("[data-dbx-context-menu]");
const disconnect = () => menu()?.querySelector('[data-menu-action="contextMenu.disconnectConnection"]');

const pluginResult = (label: string) => ({ items: [{ label, action: { type: "invoke", id: "inspect" } }] });

it("opens static contributions with the built-in actions without calling a resolver", async () => {
  const { open } = await mountTree(false);
  await open();
  expect(disconnect()).toBeTruthy();
  expect(menu()?.textContent).toContain("Tools");
  expect(invokePlugin).not.toHaveBeenCalled();
});

it("shows built-in actions immediately and fills in dynamic items in the same menu", async () => {
  const { open } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  expect(invokePlugin).toHaveBeenCalledOnce();
  expect(disconnect()).toBeTruthy();
  const initial = menu();
  const button = disconnect();
  pending.resolve(pluginResult("Inspect connection"));
  await vi.waitFor(() => expect(menu()?.textContent).toContain("Inspect connection"));
  expect(menu()).toBe(initial);
  expect(disconnect()).toBe(button);
  const item = [...menu()!.querySelectorAll("button")].find((button) => button.textContent?.includes("Inspect connection"));
  item!.click();
  expect(invokePlugin).toHaveBeenLastCalledWith("test.menu", "contextMenu/tools", expect.objectContaining({ connection: expect.objectContaining({ id: "a" }), itemId: "inspect" }));
});

it("ignores stale results after changing connections or dismissing the menu", async () => {
  const { open } = await mountTree();
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await open();
  await open("b");
  expect(menu()?.querySelector('[data-menu-action="contextMenu.openConnection"]')).toBeTruthy();
  first.resolve(pluginResult("Stale item"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(menu()?.textContent).not.toContain("Stale item");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  second.resolve(pluginResult("Dismissed item"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(menu()).toBeNull();
});

it("keeps built-in actions usable when a plugin fails", async () => {
  const { open } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  const button = disconnect();
  expect(button).toBeTruthy();
  pending.reject(new Error("plugin timeout"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(disconnect()).toBe(button);
});

it("keeps the copy submenu open when plugin actions arrive", async () => {
  const { open } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  menu()!.querySelector<HTMLButtonElement>('[data-menu-action="contextMenu.copyName"]')!.click();
  await nextTick();
  expect(document.querySelectorAll("[data-dbx-context-menu]")).toHaveLength(2);
  pending.resolve(pluginResult("Inspect"));
  await vi.waitFor(() => expect(menu()?.textContent).toContain("Inspect"));
  expect(document.querySelectorAll("[data-dbx-context-menu]")).toHaveLength(2);
});

it("retains plugin entries when a pending layout change completes", async () => {
  const { open, settings } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  const saving = Promise.withResolvers<void>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (patch) => {
    await saving.promise;
    Object.assign(settings.editorSettings, patch);
  });
  await open();
  const toggle = () => menu()?.querySelector<HTMLButtonElement>('[data-menu-action="menu.layout"]');
  toggle()!.click();
  pending.resolve(pluginResult("Inspect"));
  await vi.waitFor(() => expect(menu()?.textContent).toContain("Inspect"));
  saving.resolve();
  await vi.waitFor(() => expect(toggle()?.getAttribute("aria-pressed")).toBe("false"));
  expect(menu()?.textContent).toContain("Inspect");
});

it("discards a pending response when its tree node disappears", async () => {
  const { open, store } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  expect(disconnect()).toBeTruthy();
  store.treeNodes = [];
  await nextTick();
  expect(menu()).toBeNull();
  pending.resolve(pluginResult("Removed"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(menu()).toBeNull();
});

const indexPreview = (tableName: string) => ({ statements: ["CREATE INDEX `ix (time)` USING BTREE ON `" + tableName + "` (`created_at` DESC);"], warnings: [], mysqlIndexOrderContract: 1 });

async function mountIndexTree() {
  const { root, store, settings, pinia } = await mountTree();
  settings.editorSettings.sidebarActivation = "double";
  const index = { name: "ix (time)", columns: ["created_at"], is_primary: false, is_unique: false, index_type: "BTREE", key_metadata_complete: true, visibility: "VISIBLE", key_directions: ["DESC"], key_is_expression: [false] };
  const scope = { connectionId: "a", database: "shop" };
  store.connections = [{ id: "a", name: "MySQL", db_type: "mysql", database_info: { productVersion: "8.0.46" }, host: "", port: 3306, username: "", password: "" }];
  store.treeNodes = [
    { ...scope, id: "idx", type: "index", tableName: "orders", label: "ix (time) (created_at DESC)", meta: index },
    { ...scope, id: "first", type: "table", label: "first" },
    { ...scope, id: "second", type: "table", label: "second" },
  ];
  await nextTick();
  vi.mocked(copyToClipboard).mockClear();
  indexApi.listIndexes.mockImplementation(async (_id, _db, _schema, table) => (table === "orders" ? [index] : []));
  indexApi.getColumns.mockReset().mockResolvedValue([{ name: "created_at" }]);
  indexApi.executeQuery.mockResolvedValue({ rows: [["InnoDB"]] });
  indexApi.buildTableStructureChangeSql.mockReset().mockImplementation(async ({ tableName }) => indexPreview(tableName));
  const queries = useQueryStore(pinia);
  const createTab = vi.spyOn(queries, "createTab").mockReturnValue("draft");
  const updateSql = vi.spyOn(queries, "updateSql").mockImplementation(() => {});
  const execute = vi.spyOn(queries, "executeTabSql").mockResolvedValue(undefined);
  const row = (id: string) => root.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
  const shortcut = (id: string, key: "c" | "v", fromRow = true) => {
    row(id).click();
    const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
    (fromRow ? row(id) : root.querySelector(".connection-tree-content")!).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };
  return { store, row, shortcut, createTab, updateSql, execute };
}

it.each(["row", "tree"])("copies the raw MySQL index name and keeps its snapshot via Ctrl+C on the %s", async (origin) => {
  const { store, shortcut } = await mountIndexTree();
  shortcut("idx", "c", origin === "row");
  expect(store.treeClipboard).toMatchObject({ kind: "mysql-index-copy", table: "orders", index: { name: "ix (time)", columns: ["created_at"], key_directions: ["DESC"] } });
  expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith("ix (time)");
});

it.each(["first", "second"])("only drafts the latest Ctrl+V target when %s finishes first", async (earlier) => {
  const { row, shortcut, createTab, updateSql, execute } = await mountIndexTree();
  const first = Promise.withResolvers<{ name: string }[]>();
  const second = Promise.withResolvers<{ name: string }[]>();
  indexApi.getColumns.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  shortcut("idx", "c");
  shortcut("first", "v");
  shortcut("first", "v");
  shortcut("second", "v", false);
  expect(indexApi.getColumns.mock.calls.map((call) => call[3])).toEqual(["first", "second"]);
  const columns = [{ name: "created_at" }];
  if (earlier === "first") {
    first.resolve(columns);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createTab).not.toHaveBeenCalled();
    shortcut("second", "v");
    expect(indexApi.getColumns).toHaveBeenCalledTimes(2);
    second.resolve(columns);
  } else {
    second.resolve(columns);
    await vi.waitFor(() => expect(updateSql).toHaveBeenCalledOnce());
    row("first").click();
    first.resolve(columns);
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(indexApi.buildTableStructureChangeSql).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tableName: "second" }));
  expect(createTab).toHaveBeenCalledOnce();
  expect(updateSql).toHaveBeenCalledExactlyOnceWith("draft", "CREATE INDEX `ix (time)` USING BTREE ON `shop`.`second` (`created_at` DESC);");
  expect(execute).not.toHaveBeenCalled();
});

it.each(["read-only", "disconnected", "replaced config", "changed clipboard"])("discards a pending MySQL index preview after a change to the target or source: %s", async (change) => {
  const { store, shortcut, createTab, updateSql } = await mountIndexTree();
  const preview = Promise.withResolvers<ReturnType<typeof indexPreview>>();
  indexApi.buildTableStructureChangeSql.mockReturnValueOnce(preview.promise);
  shortcut("idx", "c");
  shortcut("first", "v");
  await vi.waitFor(() => expect(indexApi.buildTableStructureChangeSql).toHaveBeenCalledOnce());
  if (change === "read-only") store.getConfig("a")!.read_only = true;
  if (change === "disconnected") store.connectedIds.delete("a");
  if (change === "replaced config") store.connections = [{ ...store.getConfig("a")! }];
  if (change === "changed clipboard") store.treeClipboard = null;
  preview.resolve(indexPreview("first"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(createTab).not.toHaveBeenCalled();
  expect(updateSql).not.toHaveBeenCalled();
});
