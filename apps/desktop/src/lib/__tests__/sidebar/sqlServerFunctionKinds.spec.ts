import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { collectSidebarRemoteSearchResults } from "@/lib/sidebar/sidebarRemoteSearch";
import { sidebarObjectNameFilterKeysForKind } from "@/lib/sidebar/sidebarObjectNameFilter";
import { tableVGroupScopeKey } from "@/lib/table/tableVGroup";
import type { ConnectionConfig, ObjectInfo, TableVGroupLayout, TreeNode } from "@/types/database";

const functionObjects: ObjectInfo[] = [
  { name: "fn_split", object_type: "FUNCTION_TABLE_VALUED", schema: "dbo" },
  { name: "fn_age", object_type: "FUNCTION_SCALAR", schema: "dbo" },
];

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

async function openSchema(options?: { schemaNodeType?: TreeNode["type"]; driverProfile?: string; objects?: ObjectInfo[] }) {
  // Mirrors the backend: only the requested kinds come back.
  const listObjects = vi.fn(async (_connectionId: string, _database: string, _schema: string, objectTypes: string[]) => (options?.objects ?? functionObjects).filter((object) => objectTypes.includes(object.object_type)));
  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => ({
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    invalidateObjectDdlCache: vi.fn().mockResolvedValue(undefined),
    listInstalledAgents: vi.fn().mockResolvedValue([]),
    listObjects,
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveSchemaCache: vi.fn().mockResolvedValue(undefined),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    saveTableVGroups: vi.fn().mockResolvedValue(undefined),
  }));

  const { useConnectionStore } = await import("@/stores/connectionStore");
  const { useSettingsStore } = await import("@/stores/settingsStore");
  const store = useConnectionStore();
  const connection = { id: "mssql", name: "SQL Server", db_type: "sqlserver", driver_profile: options?.driverProfile, host: "127.0.0.1", port: 1433, username: "sa", password: "", database: "app" } as ConnectionConfig;
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  useSettingsStore().editorSettings.sidebarObjectDisplay = "grouped";
  const schemaNode: TreeNode = { id: "mssql:app:dbo", label: "dbo", type: options?.schemaNodeType ?? "schema", connectionId: "mssql", database: "app", schema: "dbo", isExpanded: false, children: [] };
  store.treeNodes = [{ id: "mssql", label: "SQL Server", type: "connection", connectionId: "mssql", isExpanded: true, children: [{ id: "mssql:app", label: "app", type: "database", connectionId: "mssql", database: "app", isExpanded: true, children: [schemaNode] }] }];
  const schema = () => store.treeNodes[0].children![0].children![0];
  await store.loadTreeNodeChildren(schema());
  const container = () => schema().children!.find((node) => node.id === "mssql:app:dbo:__functions")!;
  const folder = (type: TreeNode["type"]) => container().children!.find((node) => node.type === type)!;
  return { store, listObjects, schema, container, folder };
}

const names = (node: TreeNode) => node.children?.map((child) => child.label);

describe("SQL Server function kinds", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("nests table-valued and scalar folders and loads each one separately", async () => {
    const { store, listObjects, container, folder } = await openSchema();

    expect(container()).toMatchObject({ type: "group-function-kinds", label: "tree.functions" });
    expect(container().children!.map((node) => [node.type, node.label])).toEqual([
      ["group-table-valued-functions", "tree.tableValuedFunctions"],
      ["group-scalar-functions", "tree.scalarFunctions"],
    ]);
    expect(listObjects).not.toHaveBeenCalled();

    await store.loadTreeNodeChildren(folder("group-table-valued-functions"));
    await store.loadTreeNodeChildren(folder("group-scalar-functions"));

    expect(listObjects.mock.calls.map((call) => call[3])).toEqual([["FUNCTION_TABLE_VALUED"], ["FUNCTION_SCALAR"]]);
    expect(names(folder("group-table-valued-functions"))).toEqual(["fn_split"]);
    expect(names(folder("group-scalar-functions"))).toEqual(["fn_age"]);
    expect(folder("group-scalar-functions").children![0]).toMatchObject({ type: "function", schema: "dbo" });
  });

  it("reloads the expanded folders when the container is refreshed", async () => {
    const { store, listObjects, container, folder } = await openSchema();
    container().isExpanded = true;
    await store.loadTreeNodeChildren(folder("group-scalar-functions"));
    listObjects.mockClear();

    await store.refreshTreeNode(container());

    expect(listObjects.mock.calls.map((call) => call[3])).toEqual([["FUNCTION_SCALAR"]]);
    expect(names(folder("group-scalar-functions"))).toEqual(["fn_age"]);
    expect(container().children).toHaveLength(2);
  });

  it("keeps loaded folders under a collapsed container when the schema list is rebuilt", async () => {
    const { store, schema, container, folder } = await openSchema();
    await store.loadTreeNodeChildren(folder("group-scalar-functions"));
    container().isExpanded = false;

    await store.loadTreeNodeChildren(schema(), { force: true });

    expect(container().isExpanded).toBe(false);
    expect(names(folder("group-scalar-functions"))).toEqual(["fn_age"]);
  });

  it("applies the container's name filter to both folders", async () => {
    const { store, container } = await openSchema();
    const scope = { connectionId: "mssql", database: "app", schema: "dbo" };

    store.setSidebarTableNameFilter(store.tableNameFilterScopeKey({ ...scope, nodeKind: container().type }), { includePatterns: ["fn_a%"], excludePatterns: [] });

    for (const nodeKind of ["group-table-valued-functions", "group-scalar-functions", "group-functions"]) {
      expect(store.tableNameFilterForScope({ ...scope, nodeKind })?.includePatterns).toEqual(["fn_a%"]);
    }
  });

  it("offers a filter saved for other functions as a source to copy", async () => {
    const { store, container } = await openSchema();
    const other = store.tableNameFilterScopeKey({ connectionId: "mssql", database: "other", schema: "dbo", nodeKind: "group-functions" });
    const procedures = store.tableNameFilterScopeKey({ connectionId: "mssql", database: "other", schema: "dbo", nodeKind: "group-procedures" });

    expect(sidebarObjectNameFilterKeysForKind([other, procedures], container().type)).toEqual([other]);
  });

  it("carries the groups of the former flat folder over to the folder of their members", async () => {
    const { store, folder } = await openSchema({ objects: [...functionObjects, { name: "fn_list", object_type: "FUNCTION_TABLE_VALUED", schema: "dbo" }] });
    const flatKey = tableVGroupScopeKey({ connectionId: "mssql", database: "app", schema: "dbo", objectType: "functions" })!;
    const flat: TableVGroupLayout = {
      version: 1,
      groups: ["both", "tables only", "unused"].map((name) => ({ id: name, name, collapsed: false })),
      order: [
        {
          type: "group",
          id: "both",
          children: [
            { type: "table", name: "fn_split" },
            { type: "table", name: "fn_age" },
          ],
        },
        { type: "group", id: "tables only", children: [{ type: "table", name: "fn_list" }] },
        { type: "group", id: "unused", children: [] },
      ],
    };
    store.tableVGroupLayouts = { [flatKey]: flat };

    await store.loadTreeNodeChildren(folder("group-table-valued-functions"));
    await store.loadTreeNodeChildren(folder("group-scalar-functions"));

    expect(names(folder("group-table-valued-functions"))).toEqual(["both", "tables only", "unused"]);
    expect(names(folder("group-scalar-functions"))).toEqual(["both", "unused"]);
    expect(names(folder("group-scalar-functions").children![0])).toEqual(["fn_age"]);
    expect(store.tableVGroupLayouts[flatKey]).toEqual(flat);

    // Deleting a carried-over group must not bring it back from the old layout.
    store.deleteTableVGroups(folder("group-scalar-functions"), ["both", "unused"]);
    await store.loadTreeNodeChildren(folder("group-scalar-functions"), { force: true });
    expect(names(folder("group-scalar-functions"))).toEqual(["fn_age"]);
  });

  it.each([{ schemaNodeType: "linked-server-schema" as const }, { driverProfile: "sqlserver-legacy" }])("keeps one flat functions group for %o", async (options) => {
    const { container } = await openSchema(options);
    expect(container()).toMatchObject({ type: "group-functions", children: [] });
  });

  it("searches both folders", async () => {
    const { schema } = await openSchema();
    const searched: string[] = [];
    await collectSidebarRemoteSearchResults({
      root: schema(),
      connectionId: "mssql",
      databaseScope: null,
      signal: new AbortController().signal,
      isSimpleParent: () => false,
      discover: async (node) => node.children ?? [],
      search: async (node) => {
        searched.push(node.type);
        return [];
      },
      onError: (error) => {
        throw error;
      },
    });
    expect(searched).toEqual(expect.arrayContaining(["group-table-valued-functions", "group-scalar-functions"]));
    expect(searched).not.toContain("group-function-kinds");
  });
});
