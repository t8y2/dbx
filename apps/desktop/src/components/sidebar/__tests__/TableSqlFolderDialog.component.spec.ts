// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { createI18n } from "vue-i18n";
import { it, vi, expect, onTestFinished } from "vitest";
import * as api from "@/lib/backend/api";
import SqlLibraryPanel from "@/components/layout/SqlLibraryPanel.vue";
import { rememberExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import { tableSqlFolderKey } from "@/lib/savedSql/savedSqlTableFolders";
import { sidebarTreeContextKey } from "@/lib/sidebar/sidebarTreeContext";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import TableSqlFolderDialog from "../TableSqlFolderDialog.vue";

const table: TreeNode = { id: "order", type: "table", connectionId: "pg", database: "app", catalog: "data", schema: "sales", label: "orders" };

const hit: TreeNode = { ...table, id: "indexed", label: "invoices" };

async function setup(visible?: TreeNode[]) {
  vi.stubGlobal("fetch", async () => new Response("[]"));
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionStore();
  const queries = useQueryStore();
  const library = useSavedSqlStore();
  connections.connections = [{ id: "pg", db_type: "postgres", database: "app" } as ConnectionConfig];
  connections.connectedIds.add("pg");
  connections.treeNodes = [{ ...table }, { ...table, id: "archive", schema: "archive" }];
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(api, "loadSavedSqlLibrary").mockResolvedValue({ folders: [], files: [] });
  const saveFolder = vi.spyOn(api, "saveSavedSqlFolder").mockImplementation(async (folder) => folder);
  const saveFile = vi.spyOn(api, "saveSavedSqlFile").mockImplementation(async (file) => file);
  const execute = vi.spyOn(api, "executeMulti").mockResolvedValue([]);
  const dialog = shallowRef<{ node: TreeNode; file: boolean }>();
  const host = document.body.appendChild(document.createElement("div"));
  const runtime = shallowRef<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const app = createApp(() => {
    if (visible) return h(SidebarTreeRuntimeHost, { ref: runtime, node: table, depth: 0 });
    return dialog.value ? h(TableSqlFolderDialog, { ...dialog.value, onClose: () => (dialog.value = undefined) }) : null;
  });
  if (visible) {
    vi.spyOn(api, "listPlugins").mockResolvedValue([]);
    app.provide(sidebarTreeContextKey, {
      getVisibleNodes: () => visible,
      getVisibleNodeIndex: (id) => visible.findIndex((node) => node.id === id),
      retainSearchDetailTable: connections.retainSidebarSearchDetailTable,
      findSearchDetailNode: connections.findSidebarSearchDetailNode,
    });
  }
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }))
    .mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    setActivePinia(undefined);
  });
  await library.initFromStorage();
  const create = async (node: TreeNode, name: string, file = false) => {
    dialog.value = { node, file };
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("form input")?.disabled).toBe(false));
    const input = document.querySelector<HTMLInputElement>("form input")!;
    input.value = name;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await vi.waitFor(() => expect(dialog.value).toBeUndefined());
    await nextTick();
  };
  const openTableMenu = async (node: TreeNode) => {
    const item = runtime.value!.buildContextMenu(node).find((entry) => entry.label === "savedSql.tableFolder");
    item!.action!();
    await vi.waitFor(() => expect(document.querySelector<HTMLSelectElement>("form select")?.disabled).toBe(false));
  };
  return { pinia, connections, queries, library, saveFolder, saveFile, create, execute, dialog, openTableMenu };
}

it("creates three real library levels and a draft in the original PostgreSQL schema, without executing", async () => {
  const { connections, queries, library, saveFolder, saveFile, create, execute } = await setup();
  const root = () => connections.treeNodes[0]!.children!.find((node) => node.type === "saved-sql-folder")!;
  await create(connections.treeNodes[0]!, "Sales");
  expect(localStorage.getItem(tableSqlFolderKey(table))).toBe(root().savedSqlFolderId);
  await create(root(), "Monthly");
  expect(root().isExpanded).toBe(true);
  await create(root().children![0]!, "Reports");
  const leaf = () => root().children![0]!.children![0]!;
  await create(leaf(), "totals", true);
  expect(leaf().isExpanded).toBe(true);
  expect(saveFolder).toHaveBeenCalledTimes(3);
  expect(library.allFolders).toHaveLength(3);
  expect(saveFile).toHaveBeenCalledOnce();
  expect(saveFile.mock.calls[0]![0]).toMatchObject({ connectionId: "pg", catalog: "data", database: "app", schema: "sales", folderId: leaf().savedSqlFolderId, name: "totals.sql", sql: "" });
  expect(queries.tabs.at(-1)).toMatchObject({ database: "app", schema: "sales", savedSqlId: leaf().children![0]!.savedSqlId });
  await connections.loadTableGroups("pg", "app", "orders", "archive", "archive", "data");
  expect(connections.treeNodes[1]!.children?.some((item) => item.type === "saved-sql-folder")).toBe(false);
  expect(execute).not.toHaveBeenCalled();
});

it("shows existing, new and imported SQL in a linked folder without changing saved targets", async () => {
  const { pinia, connections, library, create, execute } = await setup();
  const source = connections.treeNodes[0]!;
  await create(source, "Daily");
  const folder = library.allFolders[0]!;
  const target = { connectionId: "pg", database: "app", folderId: folder.id, sql: "SELECT 1" };
  const old = await library.saveFile({ ...target, name: "old.sql" });
  await library.saveFile({ ...target, name: "hive.sql", catalog: "hive" });

  const host = document.body.appendChild(document.createElement("div"));
  const panel = createApp(SqlLibraryPanel)
    .use(pinia)
    .use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  panel.mount(host);
  onTestFinished(() => {
    panel.unmount();
    host.remove();
  });
  const connection = host.querySelector<HTMLButtonElement>('[data-sql-library-connection="pg"]');
  if (connection?.getAttribute("aria-expanded") === "false") connection.click();
  await nextTick();
  const choose = async (label: string) => {
    const row = host.querySelector<HTMLElement>("[data-sql-library-folder]")!;
    const mountedAt = Date.now();
    await vi.waitUntil(() => Date.now() > mountedAt, { interval: 1 });
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    await nextTick();
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((item) => item.textContent?.trim() === label);
    expect(button).toBeTruthy();
    button!.click();
    await nextTick();
  };
  await choose("savedSql.newQuery");
  await vi.waitFor(() => expect(library.allFiles).toHaveLength(3));
  await choose("sqlLibrary.importIntoFolder");
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const files = ["import.sql", "archive.sql"].map((name) => Object.defineProperty(new File(["SELECT 7"], name), "webkitRelativePath", { value: "Inbox/" + name }));
  rememberExternalSqlFileTarget("Inbox/archive.sql", { connectionId: "pg", database: "app", catalog: "data", schema: "archive" });
  Object.defineProperty(input, "files", { value: files });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(library.allFiles).toHaveLength(5));

  const children = source.children!.find((node) => node.type === "saved-sql-folder")!.children!;
  expect(children.map((node) => node.label).sort()).toEqual(["import.sql", "new_query.sql", "old.sql"]);
  expect(library.allFiles.find((item) => item.name === "archive.sql")).toMatchObject({ catalog: "data", schema: "archive" });
  expect(children.find((node) => node.savedSqlId === old.id)).toMatchObject({ database: "app", schema: undefined, catalog: undefined });
  expect(execute).not.toHaveBeenCalled();
});

it("refreshes the loaded table and search result after a folder-only reorder", async () => {
  const { connections, library, create } = await setup();
  const source = connections.treeNodes[0]!;
  await create(source, "Daily");
  const folder = library.allFolders[0]!;
  connections.retainSidebarSearchDetailTable(hit);
  localStorage.setItem(tableSqlFolderKey(hit), folder.id);
  await connections.loadTableGroups("pg", "app", "invoices", "sales", "indexed", "data");
  const target = { connectionId: "pg", database: "app", schema: "sales", catalog: "data", folderId: folder.id, sql: "SELECT 1" };
  const first = await library.saveFile({ ...target, name: "first.sql" });
  const second = await library.saveFile({ ...target, name: "second.sql" });
  const names = (node: TreeNode) => node.children!.find((child) => child.type === "saved-sql-folder")!.children!.map((child) => child.label);
  const indexed = connections.resolveSidebarSearchDetailTable(hit);
  await nextTick();
  expect(names(source)).toEqual(["first.sql", "second.sql"]);
  expect(names(indexed)).toEqual(["first.sql", "second.sql"]);
  await library.reorderFiles(second.id, first.id, "before");
  await nextTick();
  expect(names(source)).toEqual(["second.sql", "first.sql"]);
  expect(names(indexed)).toEqual(["second.sql", "first.sql"]);
  expect(connections.treeNodes.map((node) => node.id)).toEqual(["order", "archive"]);
});

it("keeps the linked folder selected by ID after moving it under multiple levels", async () => {
  const { connections, library, create, saveFolder, dialog } = await setup();
  const source = connections.treeNodes[0]!;
  await create(source, "Daily");
  const linked = localStorage.getItem(tableSqlFolderKey(source))!;
  const parent = await library.createFolder("pg", "Reports");
  const child = await library.createFolder("pg", "Sales", parent.id);
  await library.moveFolderToFolder(linked, child.id);
  const other = await library.createFolder("other", "Daily");
  saveFolder.mockClear();

  dialog.value = { node: source, file: false };
  await vi.waitFor(() => expect(document.querySelector<HTMLSelectElement>("form select")?.disabled).toBe(false));
  const select = document.querySelector<HTMLSelectElement>("form select")!;
  expect(select.value).toBe(linked);
  expect(select.selectedOptions[0]?.textContent).toBe("Reports / Sales / Daily");
  expect(Array.from(select.options, (option) => option.value)).not.toContain(other.id);
  expect(document.querySelector("form input")).toBeNull();
  document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await vi.waitFor(() => expect(dialog.value).toBeUndefined());
  expect(localStorage.getItem(tableSqlFolderKey(source))).toBe(linked);
  expect(saveFolder).not.toHaveBeenCalled();
  expect(source.children?.find((node) => node.type === "saved-sql-folder")?.savedSqlFolderId).toBe(linked);
});

it("allows an explicit new root with the same name as the linked subfolder", async () => {
  const { connections, library, dialog } = await setup();
  const source = connections.treeNodes[0]!;
  const parent = await library.createFolder("pg", "Reports");
  const nested = await library.createFolder("pg", "Daily", parent.id);
  localStorage.setItem(tableSqlFolderKey(source), nested.id);
  dialog.value = { node: source, file: false };
  await vi.waitFor(() => expect(document.querySelector<HTMLSelectElement>("form select")?.value).toBe(nested.id));
  const select = document.querySelector<HTMLSelectElement>("form select")!;
  select.value = "";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await nextTick();
  const input = document.querySelector<HTMLInputElement>("form input")!;
  input.value = "Daily";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await vi.waitFor(() => expect(dialog.value).toBeUndefined());
  expect(localStorage.getItem(tableSqlFolderKey(source))).toBe(library.listFolders("pg").find((folder) => folder.name === "Daily")?.id);
  expect(library.listChildFolders("pg", parent.id)[0]?.id).toBe(nested.id);
});

it("unlinks the table projection without moving, deleting or resaving any library item", async () => {
  const { connections, library, create, saveFolder, saveFile, dialog } = await setup();
  const source = connections.treeNodes[0]!;
  await create(source, "Daily");
  const folder = source.children!.find((node) => node.type === "saved-sql-folder")!;
  await create(folder, "existing", true);
  const files = JSON.stringify(library.allFiles);
  dialog.value = { node: source, file: false };
  await vi.waitFor(() => expect(document.querySelector<HTMLSelectElement>("form select")?.value).toBe(folder.savedSqlFolderId));
  const select = document.querySelector<HTMLSelectElement>("form select")!;
  select.selectedIndex = select.options.length - 1;
  expect(select.value).toBe("-");
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await nextTick();
  document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await vi.waitFor(() => expect(dialog.value).toBeUndefined());
  expect(localStorage.getItem(tableSqlFolderKey(source))).toBeNull();
  expect(source.children?.some((node) => node.type === "saved-sql-folder")).toBe(false);
  expect(saveFolder).toHaveBeenCalledOnce();
  expect(saveFile).toHaveBeenCalledOnce();
  expect(JSON.stringify(library.allFiles)).toBe(files);
});

it("links a visible indexed table through its menu without inserting it into the loaded page", async () => {
  const { connections, saveFolder, openTableMenu, execute } = await setup([hit]);
  await openTableMenu(hit);
  document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await vi.waitFor(() => expect(document.querySelector("form select")).toBeNull());
  expect(saveFolder).toHaveBeenCalledOnce();
  const linked = localStorage.getItem(tableSqlFolderKey(hit));
  expect(linked).toBe(saveFolder.mock.calls[0]![0].id);
  expect(connections.findSidebarSearchDetailNode(hit)?.children?.find((node) => node.type === "saved-sql-folder")?.savedSqlFolderId).toBe(linked);
  expect(connections.treeNodes.map((node) => node.id)).toEqual(["order", "archive"]);
  expect(localStorage.getItem(tableSqlFolderKey(table))).toBeNull();
  expect(execute).not.toHaveBeenCalled();
});

it("does not link a new folder if the indexed table disappears while it is being created", async () => {
  const visible = [hit];
  const { saveFolder, openTableMenu } = await setup(visible);
  saveFolder.mockImplementationOnce(async (folder) => {
    visible.length = 0;
    return folder;
  });
  await openTableMenu(hit);
  document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await vi.waitFor(() => expect(document.querySelector("form [role=alert]")?.textContent).toBe("savedSql.tableFolderUnavailable"));
  expect(saveFolder).toHaveBeenCalledOnce();
  expect(localStorage.getItem(tableSqlFolderKey(hit))).toBeNull();
});

it.each(["hidden", "schema", "tableName", "cleared", "disconnected"])("rejects a stale indexed table on save (%s)", async (reason) => {
  const visible = [hit];
  const { connections, saveFolder, openTableMenu } = await setup(visible);
  await openTableMenu(hit);
  expect(connections.findSidebarSearchDetailNode(hit)).toBeTruthy();
  if (reason === "hidden") visible[0] = { ...table, hiddenChildren: [hit] };
  if (reason === "schema") visible[0] = { ...hit, schema: "archive" };
  if (reason === "tableName") visible[0] = { ...hit, tableName: "other" };
  if (reason === "cleared") connections.clearSidebarSearchDetailTables();
  if (reason === "disconnected") connections.connectedIds.delete("pg");
  document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await nextTick();
  expect(document.querySelector("form [role=alert]")?.textContent).toBe("savedSql.tableFolderUnavailable");
  expect(saveFolder).not.toHaveBeenCalled();
  expect(localStorage.getItem(tableSqlFolderKey(hit))).toBeNull();
});

it("does not save into a stale table after the active branch is replaced", async () => {
  const { connections, dialog, saveFolder } = await setup();
  dialog.value = { node: connections.treeNodes[0]!, file: false };
  await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("form input")?.disabled).toBe(false));
  connections.treeNodes = [];
  document.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await nextTick();
  expect(document.querySelector("form [role=alert]")?.textContent).toBe("savedSql.tableFolderUnavailable");
  expect(saveFolder).not.toHaveBeenCalled();
  expect(localStorage.getItem(tableSqlFolderKey(table))).toBeNull();
});
