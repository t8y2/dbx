import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TreeNode } from "@/types/database";

function oracleConnection(): ConnectionConfig {
  return {
    id: "oracle-1",
    name: "Oracle",
    db_type: "oracle",
    host: "127.0.0.1",
    port: 1521,
    username: "APP",
    password: "",
    database: "XE",
  } as ConnectionConfig;
}

function mysqlConnection(): ConnectionConfig {
  return {
    id: "mysql-1",
    name: "MySQL",
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "",
    database: "shop",
  } as ConnectionConfig;
}

type GroupKind = "group-views" | "group-sequences";

function groupSuffix(groupType: GroupKind): string {
  return groupType === "group-views" ? "__views" : "__sequences";
}

/**
 * Oracle exposes schemas as the connection's children, so a schema node carries the screen
 * spelling in `database` and in `schema`. `schemaSpelling` keeps the two from matching on
 * purpose: that is the shape a non-exact metadata read produced before this fix.
 */
function schemaNode(connectionId: string, schema: string, groupType: GroupKind, schemaSpelling = schema): TreeNode {
  const suffix = groupSuffix(groupType);
  return {
    id: `${connectionId}:${schema}`,
    label: schema,
    type: "schema",
    connectionId,
    database: schema,
    schema: schemaSpelling,
    isExpanded: true,
    children: [{ id: `${connectionId}:${schema}:${suffix}`, label: groupType, type: groupType, connectionId, database: schema, schema: schemaSpelling }],
  };
}

function tree(connectionId: string, schemas: { schema: string; spelling?: string; groupType?: GroupKind }[]): TreeNode[] {
  return [
    {
      id: connectionId,
      label: connectionId,
      type: "connection",
      connectionId,
      children: schemas.map((entry) => schemaNode(connectionId, entry.schema, entry.groupType ?? "group-views", entry.spelling)),
    },
  ] as TreeNode[];
}

async function setup(config: ConnectionConfig, initialTree: TreeNode[], listObjects = vi.fn().mockResolvedValue([]), listTables = vi.fn().mockResolvedValue([])) {
  const connectionId = config.id;
  const database = config.database || "";
  vi.resetModules();
  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => ({
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    connectDb: vi.fn().mockResolvedValue(connectionId),
    connectionDatabaseInfo: vi.fn().mockResolvedValue(null),
    connectionIdentifierQuote: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    listDatabases: vi.fn().mockResolvedValue([{ name: database }]),
    listInstalledAgents: vi.fn().mockResolvedValue([]),
    listObjects,
    listSchemas: vi.fn().mockResolvedValue(initialTree[0]?.children?.map((node) => node.label) ?? []),
    listTables,
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSchemaCache: vi.fn().mockResolvedValue(undefined),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
  }));

  const { useConnectionStore } = await import("@/stores/connectionStore");
  const store = useConnectionStore();
  store.connections = [config];
  store.connectedIds.add(connectionId);
  store.treeNodes = initialTree;
  return { store, listObjects, listTables };
}

async function loadGroup(store: Awaited<ReturnType<typeof setup>>["store"], schemaIndex: number) {
  const schemaTreeNode = store.treeNodes[0].children![schemaIndex];
  await store.loadObjectGroupChildren(schemaTreeNode.children![0], { force: true });
}

describe("root-schema engines load object groups with the dictionary identity", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("reads a quoted lowercase owner with the exact schema spelling", async () => {
    const { store, listTables } = await setup(oracleConnection(), tree("oracle-1", [{ schema: "qaup" }]));
    await loadGroup(store, 0);

    // #16504: a quoted lowercase owner is a distinct schema from its uppercase sibling.
    // Without exact identity the agent uppercases the owner and the tree lists QAUP's objects.
    expect(listTables).toHaveBeenCalledWith("oracle-1", "qaup", "qaup", undefined, expect.any(Number), 0, ["VIEW"], undefined, undefined, true);
  });

  it("reads a mixed-case owner sequence group with the exact schema spelling", async () => {
    const { store, listObjects } = await setup(oracleConnection(), tree("oracle-1", [{ schema: "Qaup2", groupType: "group-sequences" }]));
    await loadGroup(store, 0);

    expect(listObjects).toHaveBeenCalledWith("oracle-1", "Qaup2", "Qaup2", ["SEQUENCE"], undefined, expect.any(Number), 0, undefined, undefined, undefined, true);
  });

  it("keeps an uppercase owner on the legacy non-exact read", async () => {
    const { store, listTables } = await setup(oracleConnection(), tree("oracle-1", [{ schema: "APP" }]));
    await loadGroup(store, 0);

    expect(listTables.mock.calls.at(-1)?.[9]).not.toBe(true);
  });

  it("leaves non-root-schema engines untouched", async () => {
    const { store, listTables } = await setup(mysqlConnection(), tree("mysql-1", [{ schema: "shop" }]));
    await loadGroup(store, 0);

    expect(listTables.mock.calls.at(-1)?.[9]).not.toBe(true);
  });

  it("does not let a stale entry shadow the freshly indexed owner", async () => {
    // A non-exact read cached the sibling's view for this name. The refresh must replace it.
    let call = 0;
    const listTables = vi.fn().mockImplementation(async () => {
      call += 1;
      return call === 1 ? [{ name: "other_tbl", table_type: "VIEW", comment: null }] : [{ name: "other_tbl", table_type: "BASE TABLE", comment: null }];
    });
    const { store } = await setup(oracleConnection(), tree("oracle-1", [{ schema: "qaup" }]), undefined, listTables);

    await loadGroup(store, 0);
    expect(store.lookupLocalCompletionTables("oracle-1", "qaup", "other_tbl", 10, "qaup")[0]?.type).toBe("view");

    await loadGroup(store, 0);
    expect(store.lookupLocalCompletionTables("oracle-1", "qaup", "other_tbl", 10, "qaup")[0]?.type).toBe("table");
  });

  it("never surfaces the uppercase sibling for a quoted lowercase owner", async () => {
    const listTables = vi.fn().mockImplementation(async (_connectionId: string, _database: string, schema: string) => [{ name: "other_tbl", table_type: schema === "QAUP" ? "VIEW" : "BASE TABLE", comment: null }]);
    const { store } = await setup(oracleConnection(), tree("oracle-1", [{ schema: "qaup" }, { schema: "QAUP" }]), undefined, listTables);
    await loadGroup(store, 0);
    await loadGroup(store, 1);

    // Both owners share the folded completion scope; the lookup must keep them apart.
    expect(store.lookupLocalCompletionTables("oracle-1", "qaup", "other_tbl", 10, "qaup")[0]?.type).toBe("table");
    expect(store.lookupLocalCompletionTables("oracle-1", "QAUP", "other_tbl", 10, "QAUP")[0]?.type).toBe("view");
  });
});
