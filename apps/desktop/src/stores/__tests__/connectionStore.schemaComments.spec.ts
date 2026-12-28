import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { sidebarTreeNodeComment } from "@/lib/sidebar/sidebarTreeItemLayout";
import { saveSidebarDatabaseAlias, sidebarDatabaseAliasKey, sidebarScopeAliasTargets, sidebarScopeOptionLabel } from "@/lib/sidebar/sidebarDatabaseAlias";
import { filterSidebarTree } from "@/lib/sidebar/sidebarSearchTree";
import { resolveSelectedSidebarSearchDatabase } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { useConnectionStore } from "../connectionStore";

const loadSchemaCache = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("@/lib/backend/api", () => ({
  checkConnectionHealth: async () => undefined,
  deleteSchemaCachePrefix: async () => undefined,
  listInstalledAgents: async () => [],
  listSchemaInfos: async () => [
    { name: "information_schema", comment: null },
    { name: "pg_catalog", comment: null },
    { name: "public", comment: "共享数据" },
  ],
  loadSchemaCache,
  saveSchemaCache: async () => undefined,
}));

it.each([
  ["kingbase", "schemas-v5"],
  ["opengauss", "schemas-v3"],
] as const)("keeps %s schema comments and separates caches by system visibility", async (dbType, version) => {
  setActivePinia(createPinia());
  loadSchemaCache.mockClear();
  const store = useConnectionStore();
  const id = `${dbType}-1`;
  store.connections = [{ id, name: dbType, db_type: dbType, database: "app", show_system_schemas: false, schema_visibility: { migrate_legacy: false, databases: {} } } as ConnectionConfig];
  store.connectedIds.add(id);
  const database: TreeNode = { id: `${id}:app`, label: "app", type: "database", connectionId: id, database: "app", isExpanded: false, children: [] };
  store.treeNodes = [{ id, label: dbType, type: "connection", connectionId: id, isExpanded: true, children: [database] }];
  const node = store.treeNodes[0]!.children![0]!;
  const schemas = () => node.children!.filter((child) => child.type === "schema");

  await store.loadSchemas(id, "app");
  expect(schemas().map((schema) => schema.label)).toEqual(["public"]);
  const picker = store.projectRelationalNavigationTree([node])[0]!.children![0]!;
  expect(sidebarScopeOptionLabel("public", picker.relationalNavigationRanges?.[0])).toBe("public · 共享数据");
  expect(filterSidebarTree([picker], "共享数据", new Set()).map((item) => item.type)).toEqual(["relational-scope", "schema"]);

  store.connections[0]!.show_system_schemas = true;
  const selected = { information_schema: true, pg_catalog: true };
  store.connections[0]!.schema_visibility!.databases.app = selected;
  node.children = [];
  node.isExpanded = false;
  await store.loadSchemas(id, "app");
  const prefix = `${id}:app:${version}-visibility-v1`;
  expect(loadSchemaCache.mock.calls.map(([key]) => key)).toEqual([`${prefix}:hide-system:legacy`, `${prefix}:show-system:${encodeURIComponent(JSON.stringify(selected))}`]);
  expect(schemas().map((schema) => schema.label)).toEqual(["information_schema", "pg_catalog", "public"]);
  expect(schemas().map((schema) => sidebarTreeNodeComment(schema, false))).toEqual([null, null, "共享数据"]);
});

it("keeps aliases on the picker and releases a selected database hidden by navigation", () => {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  const connectionId = "mysql-1";
  store.connections = [{ id: connectionId, name: "mysql", db_type: "mysql" } as ConnectionConfig];
  const children: TreeNode[] = ["app", "other"].map((database) => ({
    id: database,
    type: "database",
    label: database,
    database,
    connectionId,
    children: [{ id: database + ".orders", type: "table", label: "orders", connectionId, database }],
  }));
  store.treeNodes = [{ id: connectionId, label: "mysql", type: "connection", connectionId, children }];
  const scope = { connectionId, kind: "database" } as const;
  const selected = () => resolveSelectedSidebarSearchDatabase(store.projectRelationalNavigationTree(store.treeNodes, true), "app.orders");
  store.setRelationalNavigationSelection(scope, { kind: "named", name: "app" });
  expect(selected()?.database).toBe("app");
  store.setRelationalNavigationSelection(scope, { kind: "named", name: "other" });
  expect(selected()).toBeUndefined();
  const picker = store.projectRelationalNavigationTree(store.treeNodes)[0]!.children![0]!;
  const targets = sidebarScopeAliasTargets(picker);
  expect(targets.map((target) => target.database)).toEqual(["other"]);
  const key = sidebarDatabaseAliasKey(targets[0]!)!;
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  try {
    saveSidebarDatabaseAlias(key, "报表库");
    expect(sidebarScopeOptionLabel("other", picker.relationalNavigationRanges?.[1])).toBe("other · 报表库");
    expect(filterSidebarTree([picker], "bbk", new Set())).toEqual([picker]);
    expect(filterSidebarTree([picker], "报表库", new Set()).map((item) => item.id)).toEqual([picker.id, "other"]);
    expect(filterSidebarTree([picker], "报表库", new Set(), undefined, { matchMode: "exact" })).toEqual([picker]);
  } finally {
    saveSidebarDatabaseAlias(key, "");
    vi.unstubAllGlobals();
  }
});
