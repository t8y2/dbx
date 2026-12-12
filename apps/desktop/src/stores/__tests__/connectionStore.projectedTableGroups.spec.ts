import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { filterLocallySearchedTables } from "@/lib/sidebar/sidebarSearchTree";
import type { ConnectionConfig, TreeNode } from "@/types/database";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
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
    database: "app",
  } as ConnectionConfig;
}

async function setupStore() {
  const getColumns = vi.fn().mockResolvedValue([{ name: "id", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: "Primary identifier" }]);
  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => ({
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    listInstalledAgents: vi.fn().mockResolvedValue([]),
    getColumns,
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveSchemaCache: vi.fn().mockResolvedValue(undefined),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
  }));

  const { useConnectionStore } = await import("@/stores/connectionStore");
  const store = useConnectionStore();
  const connection = mysqlConnection();
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  store.treeNodes = [
    {
      id: connection.id,
      label: connection.name,
      type: "connection",
      connectionId: connection.id,
      isExpanded: true,
      children: [
        {
          id: "mysql-1:app",
          label: "app",
          type: "database",
          connectionId: connection.id,
          database: "app",
          isExpanded: true,
          children: [],
        },
      ],
    },
  ];
  return { store, connection, getColumns };
}

const TABLE_ID = "mysql-1:app:orders";
const DB_NODE = "mysql-1:app";

function localHit(store: Awaited<ReturnType<typeof setupStore>>["store"]): TreeNode {
  const options = {
    enabled: true,
    queries: { [DB_NODE]: "orders" },
    indexedResults: { [DB_NODE]: [{ name: "orders", table_type: "TABLE" }] },
    resolveIndexedTable: store.resolveSidebarSearchDetailTable,
  };
  return filterLocallySearchedTables(store.treeNodes, options)[0].children![0].children![0];
}

beforeEach(() => {
  installLocalStorage();
  vi.resetModules();
  setActivePinia(createPinia());
});

describe("locally indexed table details (#14748)", () => {
  it("reuses the retained table and shows its column comment without adding it to the live page", async () => {
    const { store, connection, getColumns } = await setupStore();
    const indexedTable = localHit(store);
    expect(indexedTable.id).toBe(TABLE_ID);
    store.retainSidebarSearchDetailTable(indexedTable);
    await store.loadTableGroups(connection.id, "app", "orders", undefined, TABLE_ID);

    const table = localHit(store);
    expect(table).toBe(store.resolveSidebarSearchDetailTable(indexedTable));
    const columnsGroup = table.children?.find((node) => node.type === "group-columns");
    expect(columnsGroup).toBeDefined();
    await store.loadColumns(connection.id, "app", "orders", undefined, columnsGroup!.id);

    const visibleTable = localHit(store);
    expect(visibleTable.children?.find((node) => node.id === columnsGroup!.id)?.children).toMatchObject([{ label: "id (INT)", meta: { name: "id", comment: "Primary identifier" } }]);
    expect(getColumns).toHaveBeenCalledTimes(1);
    expect(store.treeNodes[0].children?.[0].children).toEqual([]);

    visibleTable.isExpanded = false;
    expect(localHit(store).isExpanded).toBe(false);
    visibleTable.isExpanded = true;
    expect(localHit(store).children?.find((node) => node.id === columnsGroup!.id)?.children).toHaveLength(1);
  });

  it("prefers the live table once its page arrives and returns a fresh projection after clearing", async () => {
    const { store, connection } = await setupStore();
    const indexedTable = localHit(store);
    store.retainSidebarSearchDetailTable(indexedTable);
    await store.loadTableGroups(connection.id, "app", "orders", undefined, TABLE_ID);
    expect(localHit(store).children?.length).toBeGreaterThan(0);

    const livePage = store.treeNodes[0].children![0].children!;
    livePage.push({ ...indexedTable, isExpanded: false, children: [] });
    expect(localHit(store)).toMatchObject({ id: TABLE_ID, isExpanded: false, children: [] });
    livePage.pop();
    store.clearSidebarSearchDetailTables();
    expect(localHit(store).children ?? []).toEqual([]);
  });
});
