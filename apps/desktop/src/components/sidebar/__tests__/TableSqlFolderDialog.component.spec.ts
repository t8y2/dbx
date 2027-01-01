// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { createI18n } from "vue-i18n";
import { it, vi, expect, onTestFinished } from "vitest";
import * as api from "@/lib/backend/api";
import { tableSqlFolderKey } from "@/lib/savedSql/savedSqlTableFolders";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import TableSqlFolderDialog from "../TableSqlFolderDialog.vue";

const table: TreeNode = { id: "order", type: "table", connectionId: "pg", database: "app", catalog: "data", schema: "sales", label: "orders" };

async function setup() {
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
  const app = createApp(() => (dialog.value ? h(TableSqlFolderDialog, { ...dialog.value, onClose: () => (dialog.value = undefined) }) : null));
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
  return { connections, queries, library, saveFolder, saveFile, create, execute, dialog };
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
