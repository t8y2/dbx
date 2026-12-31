import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { sidebarTreeNodeComment } from "@/lib/sidebar/sidebarTreeItemLayout";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { useConnectionStore } from "../connectionStore";

const loadSchemaCache = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("@/lib/backend/api", () => ({
  checkConnectionHealth: async () => undefined,
  deleteSchemaCachePrefix: async () => undefined,
  listInstalledAgents: async () => [],
  listDatabases: async (id: string) => (id === "thin-only" ? [{ name: "" }] : [{ name: "" }, { name: "APP" }]),
  listSchemaInfos: async (id: string) => {
    if (id.startsWith("thin-")) return [];
    if (id === "gbase-single" || id === "gbase-system") return [{ name: "gbasedbt" }];
    if (id === "gbase-multi") return [{ name: "gbasedbt" }, { name: "app" }];
    return [
      { name: "information_schema", comment: null },
      { name: "pg_catalog", comment: null },
      { name: "public", comment: "共享数据" },
    ];
  },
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
  store.connections = [{ id, name: dbType, db_type: dbType, database: "app", show_system_schemas: false } as ConnectionConfig];
  store.connectedIds.add(id);
  const database: TreeNode = { id: `${id}:app`, label: "app", type: "database", connectionId: id, database: "app", isExpanded: false, children: [] };
  store.treeNodes = [{ id, label: dbType, type: "connection", connectionId: id, isExpanded: true, children: [database] }];
  const node = store.treeNodes[0]!.children![0]!;
  const schemas = () => node.children!.filter((child) => child.type === "schema");

  await store.loadSchemas(id, "app");
  expect(schemas().map((schema) => schema.label)).toEqual(["public"]);

  store.connections[0]!.show_system_schemas = true;
  node.children = [];
  node.isExpanded = false;
  await store.loadSchemas(id, "app");
  expect(loadSchemaCache.mock.calls.map(([key]) => key)).toEqual([`${id}:app:${version}:hide-system`, `${id}:app:${version}:show-system`]);
  expect(schemas().map((schema) => schema.label)).toEqual(["information_schema", "pg_catalog", "public"]);
  expect(schemas().map((schema) => sidebarTreeNodeComment(schema, false))).toEqual([null, null, "共享数据"]);
});

it.each([
  ["gbase-single", []],
  ["gbase-multi", ["app", "gbasedbt"]],
  ["gbase-system", ["gbasedbt"]],
] as const)("flattens only the single default GBase 8s owner in %s", async (id, expected) => {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  store.connections = [{ id, name: id, db_type: "gbase8s", database: "app", show_system_schemas: id === "gbase-system" } as ConnectionConfig];
  store.connectedIds.add(id);
  const database: TreeNode = { id: `${id}:app`, label: "app", type: "database", connectionId: id, database: "app", isExpanded: false, children: [] };
  store.treeNodes = [{ id, label: id, type: "connection", connectionId: id, isExpanded: true, children: [database] }];
  await store.loadSchemas(id, "app");
  const children = store.treeNodes[0]!.children![0]!.children!;
  expect(children.length).toBeGreaterThan(0);
  expect(
    children
      .filter((child) => child.type === "schema")
      .map((child) => child.label)
      .sort(),
  ).toEqual(expected);
});

it.each([
  ["#kyuubi.engine.type=TRINO", "schema"],
  ["auth=NONE;kyuubi.engine.type=trino", "schema"],
  ["#kyuubi.engine.type=SPARK", "flat"],
] as const)("expands Kyuubi databases in %s according to the selected engine", async (url_params, expected) => {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  const id = "kyuubi-1";
  store.connections = [{ id, name: id, db_type: "kyuubi", url_params } as ConnectionConfig];
  store.connectedIds.add(id);
  const database: TreeNode = { id: `${id}:iceberg`, label: "iceberg", type: "database", connectionId: id, database: "iceberg", isExpanded: false, children: [] };
  store.treeNodes = [{ id, label: id, type: "connection", connectionId: id, isExpanded: true, children: [database] }];
  const node = store.treeNodes[0]!.children![0]!;
  await store.loadTreeNodeChildren(node);
  expect(node.children!.length).toBeGreaterThan(0);
  const schemas = node.children!.filter((child) => child.type === "schema");
  if (expected === "schema") expect(schemas).toContainEqual(expect.objectContaining({ database: "iceberg", schema: "public" }));
  else expect(schemas).toHaveLength(0);
});

it.each(["thin-only", "thin-mixed"])("Phoenix Thin默认库保留空标识并可展开表分组 %s", async (id) => {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  store.connections = [{ id, name: id, db_type: "jdbc", connection_string: "jdbc:phoenix:thin:url=http://example.test" } as ConnectionConfig];
  store.connectedIds.add(id);
  store.treeNodes = [{ id, label: id, type: "connection", connectionId: id, isExpanded: true, children: [] }];
  await store.loadDatabases(id);
  const databases = store.treeNodes[0]!.children!.filter((child) => child.type === "database");
  expect(databases.map((node) => node.database)).toEqual(id === "thin-only" ? [""] : ["", "APP"]);
  expect(databases[0]!.label).toBe("tree.defaultDatabase");
  await store.loadTreeNodeChildren(databases[0]!);
  expect(databases[0]!.children).toContainEqual(expect.objectContaining({ type: "group-tables", database: "" }));
});
