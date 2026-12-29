// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";
import { checkConnectionHealth, deleteSchemaCachePrefix, executeQuery, executeScript, listDatabases, listSchemaInfos, listTables, saveConnections, saveSchemaCache, saveTableVGroups } from "@/lib/backend/api";
import { buildDatabaseTreeNodes } from "@/lib/database/databaseTree";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import { executeMysqlDatabaseRename } from "@/lib/table/mysqlDatabaseRename";
import { createTableVGroup, emptyTableVGroupLayout, moveTableToVGroup, tableVGroupScopeKey } from "@/lib/table/tableVGroup";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { renameObjectError, renameObjectName, resetSidebarTreeDialogState } from "../sidebarTreeDialogState";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
  checkConnectionHealth: vi.fn(async () => {}),
  deleteSchemaCachePrefix: vi.fn(async () => {}),
  saveSchemaCache: vi.fn(async () => {}),
  loadSchemaCache: async () => null,
  saveTableVGroups: vi.fn(async () => {}),
  saveConnections: vi.fn(async () => {}),
  buildRenameDatabasePreflightSql: async () => "SELECT 0, 0, true",
  executeQuery: vi.fn(async () => ({ rows: [[0, 0, true]] })),
  buildRenameDatabaseSql: async () => 'ALTER DATABASE nacos RENAME TO "nacos-config";',
  executeScript: vi.fn(async () => ({})),
  listSchemaInfos: vi.fn(async () => [{ name: "public" }]),
  listTables: vi.fn(async () => []),
  listObjects: vi.fn(async () => []),
  closeDatabaseConnection: async () => {},
  listDatabases: vi.fn(async () => [{ name: "nacos-config" }]),
}));

vi.mock("@/lib/table/mysqlDatabaseRename", async (original) => ({
  ...(await original<typeof import("@/lib/table/mysqlDatabaseRename")>()),
  loadMysqlDatabaseInventory: async () => ({ grantees: [] }),
  prepareMysqlDatabaseRename: async () => ({ previewSql: "CREATE DATABASE `nacos-config`;" }),
  executeMysqlDatabaseRename: vi.fn(async () => {}),
}));

async function prepareRename(db: "mysql" | "postgres") {
  vi.mocked(saveConnections).mockClear();
  vi.mocked(executeScript).mockClear();
  vi.mocked(executeMysqlDatabaseRename).mockClear();
  vi.mocked(deleteSchemaCachePrefix).mockReset();
  vi.mocked(saveSchemaCache).mockClear();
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

it.each([
  [1, "nacosconfig"],
  ["1", "nacosconfig"],
  [0, "NacosConfig"],
  [2, "NacosConfig"],
] as const)("keeps the stored MySQL name visible after reload with lower_case_table_names=%j", async (mode, expected) => {
  const { store, confirm } = await prepareRename("mysql");
  store.connections[0].database = "nacos";
  store.connections[0].visible_databases = ["nacos"];
  renameObjectName.value = "NacosConfig";
  await nextTick();
  vi.mocked(executeQuery).mockResolvedValueOnce({ columns: ["@@lower_case_table_names"], rows: [[mode]], affected_rows: 0, execution_time_ms: 0 });
  await confirm();
  expect(listDatabases).not.toHaveBeenCalled();
  expect(saveConnections).toHaveBeenCalledWith([expect.objectContaining({ database: expected, visible_databases: [expected] })]);
  vi.mocked(listDatabases).mockResolvedValueOnce([{ name: expected }]);
  await store.loadDatabases("c", { force: true });
  const renamed = store.treeNodes[0].children!.find((item) => item.type === "table-vgroup")?.children?.[0];
  expect(renamed).toMatchObject({ id: `c:${expected}`, database: expected });
  expect(store.isTreeNodePinned(renamed!)).toBe(true);
});

it.each([
  { names: ["orders", "nacosconfig"], expected: "nacosconfig" },
  { names: ["nacosconfig", "NacosConfig"], expected: "NacosConfig" },
  { names: ["nacosconfig", "NACOSCONFIG"], expected: "NacosConfig" },
  { names: ["orders"], expected: "NacosConfig" },
])("resolves the renamed MySQL database from $names when the setting is unavailable", async ({ names, expected }) => {
  const { store, confirm } = await prepareRename("mysql");
  store.connections[0].database = "nacos";
  store.connections[0].visible_databases = ["nacos"];
  renameObjectName.value = "NacosConfig";
  await nextTick();
  vi.mocked(executeQuery).mockRejectedValueOnce(new Error("setting unavailable"));
  vi.mocked(listDatabases).mockResolvedValueOnce(names.map((name) => ({ name })));
  await confirm();
  expect(executeMysqlDatabaseRename).toHaveBeenCalledBefore(vi.mocked(listDatabases));
  expect(saveConnections).toHaveBeenCalledWith([expect.objectContaining({ database: expected, visible_databases: [expected] })]);
  if (names.includes(expected)) {
    vi.mocked(listDatabases).mockResolvedValueOnce(names.map((name) => ({ name })));
    await store.loadDatabases("c", { force: true });
  }
  const renamed = store.treeNodes[0].children!.find((item) => item.type === "table-vgroup")?.children?.[0];
  expect(renamed).toMatchObject({ id: `c:${expected}`, database: expected });
  expect(store.isTreeNodePinned(renamed!)).toBe(true);
});

it("warns without retrying a successful MySQL rename when both metadata reads fail", async () => {
  const { store, confirm } = await prepareRename("mysql");
  store.connections[0].visible_databases = ["nacos"];
  renameObjectName.value = "NacosConfig";
  await nextTick();
  vi.mocked(executeQuery).mockResolvedValueOnce({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 0, execution_error: true });
  vi.mocked(listDatabases).mockRejectedValueOnce(new Error("database list unavailable"));
  await confirm();
  expect(executeMysqlDatabaseRename).toHaveBeenCalledTimes(1);
  expect(renameObjectError.value).toBe("");
  expectRefreshWarning("database list unavailable");
  expect(store.connections[0].visible_databases).toEqual(["NacosConfig"]);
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
  const schemas = Promise.withResolvers<{ name: string }[]>();
  vi.mocked(listDatabases).mockReturnValueOnce(databases.promise);
  vi.mocked(listSchemaInfos).mockClear().mockReturnValueOnce(schemas.promise);
  const pending = Promise.all([store.listCompletionDatabases("c"), store.listCompletionSchemas("c", "nacos")]);
  await vi.waitFor(() => expect(listDatabases).toHaveBeenCalledWith("c"));
  await vi.waitFor(() => expect(listSchemaInfos).toHaveBeenCalledWith("c", "nacos", true));
  await confirm();
  databases.resolve([{ name: "nacos" }]);
  schemas.resolve([{ name: "stale" }]);
  expect(await pending).toEqual([[], []]);
  expect(await store.listCompletionDatabases("c")).toEqual(["nacos-config"]);
  expect(store.lookupLocalCompletionSchemas("c", "nacos")).toEqual([]);
});

it("moves the active navigation scope and explicit schema choices with a renamed database", async () => {
  const { store, confirm } = await prepareRename("postgres");
  onTestFinished(() => localStorage.removeItem("dbx-relational-navigation-scopes"));
  const root = { connectionId: "c", kind: "database" } as const;
  const schema = { connectionId: "c", kind: "schema", database: "nacos" } as const;
  store.setRelationalNavigationSelection(root, { kind: "named", name: "nacos" });
  store.setRelationalNavigationSelection(schema, { kind: "named", name: "accounting" });
  vi.mocked(listSchemaInfos).mockResolvedValueOnce([{ name: "public" }, { name: "accounting" }]);
  store.connections[0].schema_visibility = { migrate_legacy: false, databases: { nacos: { private: false, public: true }, other: {} } };
  await confirm();
  const expected = { migrate_legacy: false, databases: { "nacos-config": { private: false, public: true }, other: {} } };
  expect(store.connections[0].schema_visibility).toEqual(expected);
  expect(saveConnections).toHaveBeenCalledWith([expect.objectContaining({ schema_visibility: expected })]);
  expect(store.relationalNavigationSelection(root, [], false)).toEqual({ kind: "named", name: "nacos-config" });
  expect(store.relationalNavigationSelection({ ...schema, database: "nacos-config" }, [], false)).toEqual({ kind: "named", name: "accounting" });
  expect(store.relationalNavigationSelection(schema, [], false)).toEqual({ kind: "all" });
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

it("does not let a late database listing restore the old database or prune its folder after a rename", async () => {
  const { store, confirm } = await prepareRename("mysql");
  const databases = Promise.withResolvers<{ name: string }[]>();
  vi.mocked(listDatabases).mockReturnValueOnce(databases.promise);
  const refresh = store.loadDatabases("c", { force: true });
  await vi.waitFor(() => expect(listDatabases).toHaveBeenCalledWith("c"));
  await confirm();
  databases.resolve([{ name: "nacos" }]);
  await refresh;
  const folder = store.treeNodes[0].children!.find((item) => item.type === "table-vgroup");
  expect(folder?.children?.map((item) => item.database)).toEqual(["nacos-config"]);
  expect(store.treeNodes[0].isLoading).toBe(false);
});

it("keeps a renamed expanded database in the next paged projection without bringing back the old name", async () => {
  const { store, node, confirm } = await prepareRename("mysql");
  useSettingsStore().desktopSettings.sidebar_table_page_size = 1;
  node.isExpanded = true;
  vi.mocked(listDatabases).mockResolvedValueOnce([{ name: "nacos" }, { name: "orders" }]);
  await store.loadDatabases("c", { force: true });
  await confirm();
  await store.revealPagedDatabase("c", "orders");
  const children = store.treeNodes[0].children!;
  expect(children.find((item) => item.type === "table-vgroup")?.children?.[0]?.database).toBe("nacos-config");
  expect(children.filter((item) => item.type === "database").map((item) => item.database)).toEqual(["orders"]);
});

it("keeps a pinned database reachable when a fallback reload puts it beyond the first page", async () => {
  const { store, original, confirm } = await prepareRename("mysql");
  useSettingsStore().desktopSettings.sidebar_table_page_size = 1;
  store.treeNodes[0].children![0].children = [];
  store.selectedTreeNodeId = original.id;
  vi.mocked(listDatabases).mockResolvedValueOnce([{ name: "aaa" }, { name: "nacos-config" }]);
  await confirm();
  const renamed = store.treeNodes[0].children!.find((item) => item.type === "table-vgroup")?.children?.[0];
  expect(renamed?.database).toBe("nacos-config");
  expect(store.selectedTreeNodeId).toBe("c:nacos-config");
  expect(store.pinnedSidebarObjects[0]?.entry.database).toBe("nacos-config");
  expect(renamed?.children).toContainEqual(expect.objectContaining({ type: "group-tables", database: "nacos-config" }));
});

it("moves unloaded table shortcuts to the new scope and leaves same-name pins in other scopes alone", async () => {
  const { store, confirm } = await prepareRename("postgres");
  const table = { type: "table", connectionId: "c", database: "nacos", schema: "public", label: "accounts", id: "c:nacos:public:accounts" } as const;
  const sibling = { ...table, database: "nacos:public", id: "c:nacos:public:public:accounts" };
  const other = { ...table, connectionId: "other", id: "other:nacos:public:accounts" };
  for (const item of [table, sibling, other]) store.toggleTreeNodePin(item);
  await confirm();
  expect(store.pinnedSidebarObjects.map(({ entry }) => entry.id)).toEqual(["c:nacos-config", "c:nacos-config:public:accounts", sibling.id, other.id]);
  expect(store.isTreeNodePinned(table)).toBe(false);
  expect(store.isTreeNodePinned({ ...table, database: "nacos-config", id: "c:nacos-config:public:accounts" })).toBe(true);
});

it("expires the persisted database list even if its pre-rename write finishes late", async () => {
  const { store, confirm } = await prepareRename("mysql");
  vi.mocked(listDatabases).mockResolvedValueOnce([{ name: "nacos" }]);
  store.connections[0].database = "nacos";
  const key = "c:databases-v4:hide-system";
  let cached = false;
  const write = Promise.withResolvers<void>();
  vi.mocked(saveSchemaCache).mockImplementationOnce(async () => {
    await write.promise;
    cached = true;
  });
  vi.mocked(deleteSchemaCachePrefix).mockImplementation(async (prefix) => {
    if (key.startsWith(prefix)) cached = false;
  });
  const refresh = store.loadDatabases("c", { force: true });
  await vi.waitFor(() => expect(saveSchemaCache).toHaveBeenCalledWith(key, expect.anything()));
  const rename = confirm();
  await vi.waitFor(() => expect(saveConnections).toHaveBeenCalled());
  write.resolve();
  await Promise.all([rename, refresh]);
  expect(cached).toBe(false);
});

it.each(["mysql", "postgres"] as const)("runs only one %s rename when Enter is pressed twice", async (db) => {
  const { confirm } = await prepareRename(db);
  await Promise.all([confirm(), confirm()]);
  expect(db === "postgres" ? executeScript : executeMysqlDatabaseRename).toHaveBeenCalledTimes(1);
});

it("keeps the database folder when a fresh list arrives while preferences are saving", async () => {
  const { store, confirm } = await prepareRename("mysql");
  store.connections[0].database = "nacos";
  const save = Promise.withResolvers<void>();
  vi.mocked(saveConnections).mockReturnValueOnce(save.promise);
  const pending = confirm();
  await vi.waitFor(() => expect(saveConnections).toHaveBeenCalled());
  await store.loadDatabases("c", { force: true });
  save.resolve();
  await pending;
  const folder = store.treeNodes[0].children!.find((item) => item.type === "table-vgroup");
  expect(folder?.children?.map((item) => item.database)).toEqual(["nacos-config"]);
});

it("retains the source folder if the server lists the new name before the rename request returns", async () => {
  const { store, confirm } = await prepareRename("mysql");
  const complete = Promise.withResolvers<void>();
  vi.mocked(executeMysqlDatabaseRename).mockReturnValueOnce(complete.promise);
  const pending = confirm();
  await vi.waitFor(() => expect(executeMysqlDatabaseRename).toHaveBeenCalled());
  await store.loadDatabases("c", { force: true });
  complete.resolve();
  await pending;
  const folder = store.treeNodes[0].children!.find((item) => item.type === "table-vgroup");
  expect(folder?.children?.map((item) => item.database)).toEqual(["nacos-config"]);
});

it("releases the submit lock after the database rename fails", async () => {
  const { node, confirm } = await prepareRename("postgres");
  vi.mocked(executeScript).mockRejectedValueOnce(new Error("server busy"));
  await confirm();
  expect(renameObjectError.value).toContain("server busy");
  expect(node.database).toBe("nacos");
  await confirm();
  expect(node.database).toBe("nacos-config");
  expect(executeScript).toHaveBeenCalledTimes(2);
});

it("moves saved database and object name filters without changing sibling scopes", async () => {
  const { store, confirm } = await prepareRename("postgres");
  const database = { connectionId: "c", database: "nacos", nodeKind: "database" };
  const views = { ...database, schema: "public:one", nodeKind: "group-views" };
  const siblings = [
    { ...views, database: "nacos:other" },
    { ...views, catalog: "external" },
    { ...views, connectionId: "other" },
  ];
  const filter = { includePatterns: ["tenant_%"], excludePatterns: ["tenant_tmp"] };
  onTestFinished(() => localStorage.removeItem("dbx-sidebar-table-name-filters"));
  for (const scope of [database, views, ...siblings]) store.setSidebarTableNameFilter(store.tableNameFilterScopeKey(scope), filter);
  await confirm();
  const restored = useConnectionStore(createPinia());
  for (const current of [store, restored]) {
    for (const scope of [database, views]) {
      expect(current.tableNameFilterForScope({ ...scope, database: "nacos-config" })).toEqual(filter);
      expect(current.tableNameFilterForScope(scope)).toBeUndefined();
    }
    for (const scope of siblings) expect(current.tableNameFilterForScope(scope)).toEqual(filter);
  }
});

it("does not cancel a concurrent schema read for a sibling database", async () => {
  const { store, confirm } = await prepareRename("postgres");
  store.treeNodes[0].children!.push(...buildDatabaseTreeNodes("c", [{ name: "orders" }]));
  const schemas = Promise.withResolvers<{ name: string }[]>();
  vi.mocked(listSchemaInfos).mockClear().mockReturnValueOnce(schemas.promise);
  const pending = store.loadSchemas("c", "orders", { force: true });
  await vi.waitFor(() => expect(listSchemaInfos).toHaveBeenCalledWith("c", "orders", true));
  await confirm();
  schemas.resolve([{ name: "billing" }]);
  await pending;
  const orders = store.treeNodes[0].children!.find((item) => item.database === "orders");
  expect(orders?.children).toContainEqual(expect.objectContaining({ type: "schema", database: "orders", schema: "billing" }));
  expect(orders?.isLoading).toBe(false);
});

it("keeps the renamed database's schema pages when a cancelled read finishes late", async () => {
  const { store, node, confirm } = await prepareRename("postgres");
  useSettingsStore().desktopSettings.sidebar_table_page_size = 1;
  const schemas = Promise.withResolvers<{ name: string }[]>();
  const rows = [{ name: "a" }, { name: "z" }];
  vi.mocked(listSchemaInfos).mockClear().mockReturnValueOnce(schemas.promise).mockResolvedValueOnce(rows);
  const stale = store.loadSchemas("c", "nacos", { force: true });
  await vi.waitFor(() => expect(listSchemaInfos).toHaveBeenCalledWith("c", "nacos", true));
  await confirm();
  expect(node.children).toContainEqual(expect.objectContaining({ type: "schema", schema: "a", database: "nacos-config" }));
  schemas.resolve(rows);
  await stale;
  await store.revealPagedSchema("c", "nacos-config", "z");
  expect(node.children!.filter((child) => child.type === "schema").map((child) => child.id)).toEqual(["c:nacos-config:a", "c:nacos-config:z"]);
});

it.each(["filter", "databases", "clear", "schemas"] as const)("preserves a completed rename when another connection finishes saving its %s selection", async (selection) => {
  const { store, confirm } = await prepareRename("postgres");
  store.connections.push({ ...store.connections[0], id: "other", visible_database_patterns: ["other%"] });
  store.treeNodes.push({ id: "other", type: "connection", label: "other", connectionId: "other", children: [] });
  store.connectedIds.add("other");
  store.connections[0].database = "nacos";
  const save = Promise.withResolvers<void>();
  vi.mocked(saveConnections).mockReturnValueOnce(save.promise);
  const actions = {
    filter: () => store.setVisibleDatabaseFilter("other", ["other_db"], []),
    databases: () => store.setVisibleDatabases("other", ["other_db"]),
    clear: () => store.clearVisibleDatabases("other"),
    schemas: () => store.setVisibleSchemas("other", "other_db", ["public"], { names: ["public", "billing"], systemNames: new Set() }),
  };
  const pending = actions[selection]();
  await vi.waitFor(() => expect(saveConnections).toHaveBeenCalledTimes(1));
  await confirm();
  expect(store.getConfig("c")?.database).toBe("nacos-config");
  vi.mocked(listDatabases).mockResolvedValueOnce([{ name: "other_db" }]);
  save.resolve();
  await pending;
  expect(store.getConfig("c")?.database).toBe("nacos-config");
  expect(saveConnections).toHaveBeenNthCalledWith(1, [expect.objectContaining({ id: "other" })]);
  if (selection === "schemas") expect(store.getConfig("other")?.schema_visibility?.databases).toEqual({ other_db: { billing: false } });
  else if (selection === "clear") expect(store.getConfig("other")?.visible_database_patterns).toBeUndefined();
  else expect(store.getConfig("other")?.visible_databases).toEqual(["other_db"]);
});

it("moves the latest visibility selection when the same connection is still saving it", async () => {
  const { store, confirm } = await prepareRename("postgres");
  store.connections[0].database = "nacos";
  const save = Promise.withResolvers<void>();
  vi.mocked(saveConnections).mockReturnValueOnce(save.promise);
  const pending = store.setVisibleDatabaseFilter("c", ["nacos", "orders"], []);
  await vi.waitFor(() => expect(saveConnections).toHaveBeenCalledTimes(1));
  const rename = confirm();
  await vi.waitFor(() => expect(executeScript).toHaveBeenCalledTimes(1));
  save.resolve();
  await Promise.all([pending, rename]);
  const expected = { id: "c", database: "nacos-config", visible_databases: ["nacos-config", "orders"] };
  expect(store.getConfig("c")).toMatchObject(expected);
  expect(saveConnections).toHaveBeenLastCalledWith([expect.objectContaining(expected)]);
});

it("does not prune the renamed database's table folders when an old cache save finishes", async () => {
  const { store, confirm } = await prepareRename("mysql");
  useSettingsStore().editorSettings.sidebarObjectDisplay = "simple";
  const group = createTableVGroup(emptyTableVGroupLayout(), "Development");
  const layout = moveTableToVGroup(group.layout, "accounts", group.groupId);
  const key = (database: string) => tableVGroupScopeKey({ connectionId: "c", database })!;
  store.tableVGroupLayouts[key("nacos")] = layout;
  const save = Promise.withResolvers<void>();
  vi.mocked(saveSchemaCache).mockReturnValueOnce(save.promise);
  vi.mocked(listTables)
    .mockResolvedValueOnce([{ name: "orders", table_type: "BASE TABLE" }])
    .mockResolvedValueOnce([{ name: "accounts", table_type: "BASE TABLE" }]);
  const stale = store.loadTables("c", "nacos", undefined, { force: true });
  await vi.waitFor(() => expect(saveSchemaCache).toHaveBeenCalled());
  await confirm();
  expect(store.tableVGroupLayouts[key("nacos-config")]).toEqual(layout);
  save.resolve();
  await stale;
  expect(store.tableVGroupLayouts[key("nacos-config")]).toEqual(layout);
});

it("renames using the saved configuration after a pending visibility update fails", async () => {
  const { store, confirm } = await prepareRename("postgres");
  store.connections[0].visible_schemas = { nacos: ["public"] };
  const save = Promise.withResolvers<void>();
  vi.mocked(saveConnections).mockReturnValueOnce(save.promise);
  const pending = expect(store.setVisibleSchemas("c", "nacos", ["billing"], { names: ["public", "billing"], systemNames: new Set() })).rejects.toThrow("visibility unavailable");
  await vi.waitFor(() => expect(saveConnections).toHaveBeenCalledTimes(1));
  const rename = confirm();
  await vi.waitFor(() => expect(executeScript).toHaveBeenCalledTimes(1));
  save.reject(new Error("visibility unavailable"));
  await Promise.all([pending, rename]);
  expect(store.getConfig("c")?.visible_schemas).toEqual({ "nacos-config": ["public"] });
  expect(saveConnections).toHaveBeenLastCalledWith([expect.objectContaining({ id: "c", visible_schemas: { "nacos-config": ["public"] } })]);
});
