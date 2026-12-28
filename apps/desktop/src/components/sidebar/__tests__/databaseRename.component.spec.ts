// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";
import { checkConnectionHealth, listDatabases, listSchemaInfos, listSchemas, saveConnections, saveTableVGroups } from "@/lib/backend/api";
import { buildDatabaseTreeNodes } from "@/lib/database/databaseTree";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import { createTableVGroup, emptyTableVGroupLayout, moveTableToVGroup, tableVGroupScopeKey } from "@/lib/table/tableVGroup";
import { useConnectionStore } from "@/stores/connectionStore";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { renameObjectError, renameObjectName, resetSidebarTreeDialogState } from "../sidebarTreeDialogState";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
  checkConnectionHealth: vi.fn(async () => {}),
  deleteSchemaCachePrefix: async () => {},
  saveSchemaCache: async () => {},
  loadSchemaCache: async () => null,
  saveTableVGroups: vi.fn(async () => {}),
  saveConnections: vi.fn(async () => {}),
  buildRenameDatabasePreflightSql: async () => "SELECT 0, 0, true",
  executeQuery: async () => ({ rows: [[0, 0, true]] }),
  buildRenameDatabaseSql: async () => 'ALTER DATABASE nacos RENAME TO "nacos-config";',
  executeScript: async () => ({}),
  listSchemaInfos: vi.fn(async () => [{ name: "public" }]),
  listSchemas: vi.fn(async () => ["public"]),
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
  vi.mocked(listDatabases).mockClear();
  vi.mocked(saveTableVGroups).mockReset();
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

it("invalidates database completions even without an explicit visible list", async () => {
  const { store, confirm } = await prepareRename("mysql");
  vi.mocked(listDatabases).mockResolvedValueOnce([{ name: "nacos" }]);
  expect(await store.listCompletionDatabases("c")).toEqual(["nacos"]);
  await confirm();
  expect(await store.listCompletionDatabases("c")).toEqual(["nacos-config"]);
  expect(saveConnections).not.toHaveBeenCalled();
});

it("ignores stale database and schema completions returned after a rename", async () => {
  const { store, confirm } = await prepareRename("postgres");
  const databases = Promise.withResolvers<{ name: string }[]>();
  const schemas = Promise.withResolvers<string[]>();
  vi.mocked(listDatabases).mockReturnValueOnce(databases.promise);
  vi.mocked(listSchemas).mockReturnValueOnce(schemas.promise);
  const pending = Promise.all([store.listCompletionDatabases("c"), store.listCompletionSchemas("c", "nacos")]);
  await vi.waitFor(() => expect(listDatabases).toHaveBeenCalledWith("c"));
  await confirm();
  databases.resolve([{ name: "nacos" }]);
  schemas.resolve(["stale"]);
  await pending;
  expect(await store.listCompletionDatabases("c")).toEqual(["nacos-config"]);
  expect(store.lookupLocalCompletionSchemas("c", "nacos")).toEqual([]);
});

it("saves the renamed default database and its exact schema filter without requiring a database filter", async () => {
  const { store, confirm } = await prepareRename("postgres");
  store.connections[0].database = "nacos";
  store.connections[0].visible_schemas = { nacos: ["public"], nacos2: ["billing"] };
  await confirm();
  const updated = { database: "nacos-config", visible_schemas: { "nacos-config": ["public"], nacos2: ["billing"] } };
  expect(store.connections[0]).toMatchObject(updated);
  expect(store.connections[0].visible_schemas).not.toHaveProperty("nacos");
  expect(saveConnections).toHaveBeenCalledWith([expect.objectContaining(updated)]);
});

it("keeps an empty schema selection and a different default on a temporary connection", async () => {
  const { store, confirm } = await prepareRename("postgres");
  Object.assign(store.connections[0], { one_time: true, database: "other", visible_schemas: { nacos: [] } });
  await confirm();
  expect(store.connections[0].visible_schemas).toEqual({ "nacos-config": [] });
  expect(store.connections[0].database).toBe("other");
  expect(saveConnections).not.toHaveBeenCalled();
});

it("carries production protection to the new name without unmarking case-sensitive siblings", async () => {
  const { store, original } = await prepareRename("mysql");
  store.connections[0].production_databases = ['"NACOS"', "orders"];
  await store.updateSidebarPreferencesAfterDatabaseRename(original, "nacos-config");
  for (const name of ["nacos-config", "NACOS", "orders"]) {
    expect(productionContextForDatabase(store.connections[0], name).active).toBe(true);
  }
  expect(saveConnections).toHaveBeenCalledWith([expect.objectContaining({ production_databases: ['"NACOS"', "orders", "nacos-config"] })]);
  await store.updateSidebarPreferencesAfterDatabaseRename(original, "NACOS-CONFIG");
  expect(saveConnections).toHaveBeenCalledTimes(1);
});

it("rechecks pool health after saving the new default database", async () => {
  const { store, original } = await prepareRename("mysql");
  store.connections[0].database = "nacos";
  await store.ensureConnected("c");
  vi.mocked(checkConnectionHealth).mockClear();
  await store.updateSidebarPreferencesAfterDatabaseRename(original, "nacos-config");
  await store.ensureConnected("c");
  expect(checkConnectionHealth).toHaveBeenCalledWith("c");
});

it("moves even unloaded schema and view layouts on disk without affecting sibling databases, connections or catalogs", async () => {
  const { store, confirm } = await prepareRename("postgres");
  const scope = { connectionId: "c", database: "nacos", schema: "public" };
  const group = createTableVGroup(emptyTableVGroupLayout(), "Development");
  const layout = moveTableToVGroup(group.layout, "accounts", group.groupId);
  const oldKey = tableVGroupScopeKey(scope)!;
  const newKey = tableVGroupScopeKey({ ...scope, database: "nacos-config" })!;
  const views = { ...scope, schema: "reports", objectType: "views" } as const;
  const viewLayout = { ...createTableVGroup(emptyTableVGroupLayout(), "Archived").layout, enabled: false };
  store.tableVGroupLayouts[oldKey] = layout;
  store.tableVGroupLayouts[tableVGroupScopeKey(views)!] = viewLayout;
  const unrelated = [
    { ...scope, database: "nacos2" },
    { ...scope, connectionId: "other" },
    { ...scope, catalog: "other" },
    { ...scope, linkedServer: "other" },
  ].map((item) => tableVGroupScopeKey(item)!);
  for (const key of unrelated) store.tableVGroupLayouts[key] = layout;
  await confirm();
  expect(store.tableVGroupLayouts[oldKey]).toBeUndefined();
  expect(store.tableVGroupLayouts[newKey]).toEqual(layout);
  expect(store.tableVGroupLayouts[tableVGroupScopeKey({ ...views, database: "nacos-config" })!]).toEqual(viewLayout);
  expect(saveTableVGroups).toHaveBeenCalledWith(newKey, layout);
  expect(saveTableVGroups).toHaveBeenCalledWith(oldKey, emptyTableVGroupLayout());
  for (const key of unrelated) expect(store.tableVGroupLayouts[key]).toEqual(layout);
});

it("does not let an in-flight debounced folder save resurrect the old database layout", async () => {
  const { store, confirm } = await prepareRename("mysql");
  const scope = { connectionId: "c", database: "nacos" };
  const oldKey = tableVGroupScopeKey(scope)!;
  const newKey = tableVGroupScopeKey({ ...scope, database: "nacos-config" })!;
  const finish = Promise.withResolvers<void>();
  let savedGroups: number | undefined;
  vi.mocked(saveTableVGroups).mockImplementation(async (key, layout) => {
    if (key !== oldKey) return;
    if (layout.groups.length) await finish.promise;
    savedGroups = layout.groups.length;
  });
  store.createTableVGroup(scope, "Development");
  const layout = store.tableVGroupLayouts[oldKey];
  await vi.waitFor(() => expect(saveTableVGroups).toHaveBeenCalledWith(oldKey, layout));
  const pending = confirm();
  await vi.waitFor(() => expect(saveTableVGroups).toHaveBeenCalledWith(newKey, layout));
  finish.resolve();
  await pending;
  expect(savedGroups).toBe(0);
});

it("retains the old saved table layout on failure and waits for the default database save before refreshing", async () => {
  const { store, node, confirm } = await prepareRename("mysql");
  const scope = { connectionId: "c", database: "nacos" };
  const oldKey = tableVGroupScopeKey(scope)!;
  const layout = createTableVGroup(emptyTableVGroupLayout(), "Development").layout;
  store.tableVGroupLayouts[oldKey] = layout;
  store.connections[0].database = "nacos";
  const save = Promise.withResolvers<void>();
  vi.mocked(saveConnections).mockReturnValueOnce(save.promise);
  const newKey = tableVGroupScopeKey({ ...scope, database: "nacos-config" })!;
  vi.mocked(saveTableVGroups).mockImplementation(async (key) => {
    if (key === newKey) throw new Error("layout save failed");
  });
  const pending = confirm();
  await vi.waitFor(() => expect(saveConnections).toHaveBeenCalled());
  const beforeSave = node.id;
  save.resolve();
  await pending;
  expect(beforeSave).toBe("c:nacos");
  expect(node.id).toBe("c:nacos-config");
  expect(store.tableVGroupLayouts[newKey]).toEqual(layout);
  expect(saveTableVGroups).not.toHaveBeenCalledWith(oldKey, emptyTableVGroupLayout());
  expectRefreshWarning("layout save failed");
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
