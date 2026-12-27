// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";
import { listDatabases, listSchemaInfos, saveConnections } from "@/lib/backend/api";
import { buildDatabaseTreeNodes } from "@/lib/database/databaseTree";
import { useConnectionStore } from "@/stores/connectionStore";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { renameObjectError, renameObjectName, resetSidebarTreeDialogState } from "../sidebarTreeDialogState";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
  checkConnectionHealth: async () => {},
  deleteSchemaCachePrefix: async () => {},
  saveSchemaCache: async () => {},
  loadSchemaCache: async () => null,
  saveTableVGroups: async () => {},
  saveConnections: vi.fn(async () => {}),
  buildRenameDatabasePreflightSql: async () => "SELECT 0, 0, true",
  executeQuery: async () => ({ rows: [[0, 0, true]] }),
  buildRenameDatabaseSql: async () => 'ALTER DATABASE nacos RENAME TO "nacos-config";',
  executeScript: async () => ({}),
  listSchemaInfos: vi.fn(async () => [{ name: "public" }]),
  closeDatabaseConnection: async () => {},
  listDatabases: vi.fn(async () => [{ name: "nacos-config" }]),
}));

vi.mock("@/lib/table/mysqlDatabaseRename", async (original) => ({
  ...(await original<typeof import("@/lib/table/mysqlDatabaseRename")>()),
  loadMysqlDatabaseInventory: async () => ({ grantees: [] }),
  prepareMysqlDatabaseRename: async () => ({ previewSql: "CREATE DATABASE `nacos-config`;" }),
  executeMysqlDatabaseRename: async () => {},
}));

async function prepareRename(db: "mysql" | "postgres") {
  vi.mocked(saveConnections).mockClear();
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "c", name: db, db_type: db, host: "localhost", port: db === "mysql" ? 3306 : 5432, username: "root", password: "" }];
  store.connectedIds.add("c");
  store.treeNodes = [{ id: "c", type: "connection", label: db, connectionId: "c", children: buildDatabaseTreeNodes("c", [{ name: "nacos" }]) }];
  const scope = { connectionId: "c", objectType: "databases" } as const;
  const group = store.createTableVGroup(scope, "Development");
  store.moveTableToVGroup(scope, "nacos", group, "database");
  const node = store.treeNodes[0].children![0].children![0];
  const original = { ...node };
  store.toggleTreeNodePin(node);

  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const onOpenDialogController = vi.fn();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0, onOpenDialogController }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    resetSidebarTreeDialogState();
  });
  await nextTick();
  host.value!.buildContextMenu(node).find((item) => item.sidebarActionId === "contextMenu.renameDatabase")!.action!();
  renameObjectName.value = "nacos-config";
  await nextTick();
  return { store, node, original, confirm: () => onOpenDialogController.mock.lastCall![0].confirmRenameObject() };
}

function expectRefreshWarning(message: string) {
  const { persistentMessages, dismissToast } = useToast();
  const warning = persistentMessages.value.find((entry) => entry.message.includes(message));
  expect(warning).toBeDefined();
  dismissToast(warning!.id);
}

it.each([
  { db: "mysql", child: "group-tables" },
  { db: "postgres", child: "schema" },
] as const)("reloads the renamed $db database in its group and moves the pin to the new name", async ({ db, child }) => {
  const { store, original, confirm } = await prepareRename(db);
  store.selectedTreeNodeId = original.id;
  store.treeSelectionAnchorId = original.id;
  store.selectedTreeNodeIds = [original.id];
  await confirm();
  expect(renameObjectError.value).toBe("");
  const renamed = store.treeNodes[0].children![0].children![0];
  expect(renamed).toMatchObject({ id: "c:nacos-config", label: "nacos-config", database: "nacos-config" });
  expect(renamed.children).toContainEqual(expect.objectContaining({ type: child, database: "nacos-config" }));
  expect(store.selectedTreeNodeId).toBe(renamed.id);
  expect(store.selectedTreeNodeIds).toEqual([renamed.id]);
  expect(store.treeSelectionAnchorId).toBe(renamed.id);
  expect(store.isTreeNodePinned(renamed)).toBe(true);
  expect(store.isTreeNodePinned(original)).toBe(false);
});

it("does not restore stale children or report a failed rename when refreshing the new database fails", async () => {
  const { node, confirm } = await prepareRename("postgres");
  node.hiddenChildren = [{ id: "c:nacos:public", type: "schema", database: "nacos", label: "public" }];
  vi.mocked(listSchemaInfos).mockRejectedValueOnce(new Error("metadata unavailable"));
  await confirm();
  expect(renameObjectError.value).toBe("");
  expect(node.id).toBe("c:nacos-config");
  expect(node.children).toEqual([]);
  expect(node.hiddenChildren).toBeUndefined();
  expectRefreshWarning("metadata unavailable");
});

it("reloads the database list if the original row disappeared while the dialog was open", async () => {
  const { store, original, confirm } = await prepareRename("mysql");
  store.connections[0].visible_databases = ["nacos", "orders"];
  vi.mocked(listDatabases).mockResolvedValueOnce([{ name: "nacos-config" }, { name: "orders" }]);
  store.selectedTreeNodeIds = [original.id, "c:orders"];
  store.selectedTreeNodeId = "c:orders";
  store.treeSelectionAnchorId = "c:orders";
  store.treeNodes[0].children![0].children = [];
  await confirm();
  expect(renameObjectError.value).toBe("");
  const renamed = store.treeNodes[0].children!.find((item) => item.type === "table-vgroup")?.children?.[0];
  expect(renamed).toMatchObject({ id: "c:nacos-config", database: "nacos-config" });
  expect(store.selectedTreeNodeIds).toEqual(["c:nacos-config", "c:orders"]);
  expect(store.selectedTreeNodeId).toBe("c:orders");
  expect(store.treeSelectionAnchorId).toBe("c:orders");
  expect(store.isTreeNodePinned(renamed!)).toBe(true);
  expect(store.isTreeNodePinned(original)).toBe(false);
});

it("keeps an explicitly selected database visible after a full reload without rewriting other connections or patterns", async () => {
  const { store, confirm } = await prepareRename("mysql");
  store.connections[0].visible_databases = ["nacos", "orders", "nacos-config"];
  store.connections[0].visible_database_patterns = ["logs_%"];
  store.connections.push({ ...store.connections[0], id: "other" });
  await confirm();
  expect(saveConnections).toHaveBeenCalledWith([expect.objectContaining({ id: "c", visible_databases: ["nacos-config", "orders"], visible_database_patterns: ["logs_%"] })]);
  expect(store.connections[1].visible_databases).toEqual(["nacos", "orders", "nacos-config"]);
  await store.loadDatabases("c", { force: true });
  expect(store.treeNodes[0].children!.find((item) => item.type === "table-vgroup")?.children?.[0]?.database).toBe("nacos-config");
});

it("leaves pattern-only selections alone", async () => {
  const { store, confirm } = await prepareRename("mysql");
  store.connections[0].visible_database_patterns = ["nacos%"];
  await confirm();
  expect(saveConnections).not.toHaveBeenCalled();
  expect(store.connections[0].visible_databases).toBeUndefined();
});

it("does not overwrite newer connection edits when the visibility save completes", async () => {
  const { store, confirm } = await prepareRename("mysql");
  store.connections[0].visible_databases = ["nacos"];
  vi.mocked(saveConnections).mockImplementationOnce(async () => {
    store.connections = [
      { ...store.connections[0], visible_databases: ["orders"] },
      { ...store.connections[0], id: "added" },
    ];
  });
  await confirm();
  expect(store.connections.map((config) => config.id)).toEqual(["c", "added"]);
  expect(store.connections[0].visible_databases).toEqual(["orders"]);
});

it("refreshes the renamed database even if saving its visibility fails", async () => {
  const { store, node, confirm } = await prepareRename("mysql");
  store.connections[0].visible_databases = ["nacos"];
  vi.mocked(saveConnections).mockRejectedValueOnce(new Error("cannot save visibility"));
  await confirm();
  expect(renameObjectError.value).toBe("");
  expect(node.children).toContainEqual(expect.objectContaining({ type: "group-tables", database: "nacos-config" }));
  expectRefreshWarning("cannot save visibility");
});

it("removes the obsolete pin when the missing database row cannot be reloaded", async () => {
  const { store, original, confirm } = await prepareRename("mysql");
  store.treeNodes[0].children![0].children = [];
  vi.mocked(listDatabases).mockRejectedValueOnce(new Error("database list unavailable"));
  await confirm();
  expect(renameObjectError.value).toBe("");
  expect(store.isTreeNodePinned(original)).toBe(false);
  expectRefreshWarning("database list unavailable");
});
