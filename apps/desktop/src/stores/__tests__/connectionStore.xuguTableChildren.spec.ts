import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { sidebarTreeSecondaryValue } from "@/lib/sidebar/sidebarTreeLabel";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function connection(dbType: ConnectionConfig["db_type"]): ConnectionConfig {
  return {
    id: `${dbType}-1`,
    name: dbType,
    db_type: dbType,
    host: "127.0.0.1",
    port: 5138,
    username: "SYSDBA",
    password: "",
    database: "SHOP_DEMO",
  } as ConnectionConfig;
}

function findNode(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const child = node.children && findNode(node.children, id);
    if (child) return child;
  }
  return undefined;
}

async function setup(dbType: ConnectionConfig["db_type"], overrides: Record<string, unknown> = {}, configOverrides: Partial<ConnectionConfig> = {}) {
  const api = {
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    listConstraints: vi.fn().mockResolvedValue([]),
    listInstalledAgents: vi.fn().mockResolvedValue([]),
    listInstalledAgentsLocal: vi.fn().mockResolvedValue([{ db_type: "xugu", installed: true, installed_version: "0.1.23" }]),
    listPartitions: vi.fn().mockResolvedValue([]),
    listSubpartitions: vi.fn().mockResolvedValue([]),
    listTriggers: vi.fn().mockResolvedValue([]),
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveSchemaCache: vi.fn().mockResolvedValue(undefined),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };

  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => api);

  const { useConnectionStore } = await import("@/stores/connectionStore");
  const store = useConnectionStore();
  const config = { ...connection(dbType), ...configOverrides } as ConnectionConfig;
  const tableId = `${config.id}:SHOP_DEMO:SYSDBA:SHOP_ORDERS`;
  store.connections = [config];
  store.connectedIds.add(config.id);
  store.treeNodes = [
    {
      id: config.id,
      label: config.name,
      type: "connection",
      connectionId: config.id,
      isExpanded: true,
      children: [
        {
          id: tableId,
          label: "SHOP_ORDERS",
          type: "table",
          connectionId: config.id,
          database: "SHOP_DEMO",
          schema: "SYSDBA",
          tableName: "SHOP_ORDERS",
          isExpanded: false,
          children: [],
        },
      ],
    },
  ];

  await store.loadTableGroups(config.id, "SHOP_DEMO", "SHOP_ORDERS", "SYSDBA", tableId);
  return { api, config, store, tableId };
}

describe("connectionStore table child metadata", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("adds Xugu-only constraint and partition groups without changing PostgreSQL groups", async () => {
    const xugu = await setup("xugu");
    const xuguChildren = findNode(xugu.store.treeNodes, xugu.tableId)?.children?.map((node) => node.type);
    expect(xuguChildren).toEqual(["group-columns", "group-constraints", "group-fkeys", "group-triggers", "group-indexes", "group-table-partitions", "group-table-subpartitions"]);

    vi.resetModules();
    setActivePinia(createPinia());
    const postgres = await setup("postgres");
    const postgresChildren = findNode(postgres.store.treeNodes, postgres.tableId)?.children?.map((node) => node.type);
    expect(postgresChildren).toEqual(["group-columns", "group-indexes", "group-fkeys", "group-triggers"]);
  });

  it("hides Xugu-only groups when the installed Agent predates their metadata methods", async () => {
    const { store, tableId } = await setup("xugu", {
      listInstalledAgentsLocal: vi.fn().mockResolvedValue([{ db_type: "xugu", installed: true, installed_version: "0.1.22" }]),
    });

    const childTypes = findNode(store.treeNodes, tableId)?.children?.map((node) => node.type);
    expect(childTypes).toEqual(["group-columns", "group-fkeys", "group-triggers", "group-indexes"]);
  });

  it("loads OceanBase Oracle partitions and subpartitions through the metadata tree", async () => {
    const partition = { name: "P1", position: 1, value: "100", partition_type: "RANGE", partition_key: '"ID"' };
    const subpartition = { name: "P1_E", position: 1, value: "'east'", partition_type: "LIST", partition_key: '"REGION"' };
    const { api, config, store, tableId } = await setup("oceanbase-oracle", {
      listPartitions: vi.fn().mockResolvedValue([partition]),
      listSubpartitions: vi.fn().mockResolvedValue([subpartition]),
    });
    const partitions = findNode(store.treeNodes, `${tableId}:__table-partitions`)!;
    const subpartitions = findNode(store.treeNodes, `${tableId}:__table-subpartitions`)!;
    expect(partitions).toBeDefined();
    expect(subpartitions).toBeDefined();
    await store.loadTreeNodeChildren(partitions);
    await store.loadTreeNodeChildren(subpartitions);
    expect(api.listPartitions).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(partitions.children?.[0]).toMatchObject({ label: "P1 (RANGE: 100)", objectName: "P1", meta: partition });
    expect(subpartitions.children?.[0]).toMatchObject({ label: "P1_E (LIST: 'east')", objectName: "P1_E", meta: subpartition });
  });

  it("loads Dameng partitions and subpartitions lazily under table nodes", async () => {
    const partition = { name: "P2025", position: 1, value: "DATETIME'2026-01-01 00:00:00'", partition_type: "RANGE", partition_key: '"SALE_DATE"' };
    const hashPartition = { name: "DMHASHPART0", position: 2, value: "", partition_type: "", partition_key: '"ID"' };
    const subpartition = { name: "P2025_EAST", position: 1, value: "'EAST'", partition_type: "LIST", partition_key: '"REGION"' };
    const { api, config, store, tableId } = await setup("dameng", {
      listPartitions: vi.fn().mockResolvedValue([partition, hashPartition]),
      listSubpartitions: vi.fn().mockResolvedValue([subpartition]),
    });

    const partitions = findNode(store.treeNodes, `${tableId}:__table-partitions`)!;
    const subpartitions = findNode(store.treeNodes, `${tableId}:__table-subpartitions`)!;
    expect(partitions).toBeDefined();
    expect(subpartitions).toBeDefined();
    expect(api.listPartitions).not.toHaveBeenCalled();
    expect(api.listSubpartitions).not.toHaveBeenCalled();

    await store.loadTreeNodeChildren(partitions);
    await store.loadTreeNodeChildren(subpartitions);

    expect(api.listPartitions).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(api.listSubpartitions).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(partitions.objectCount).toBe(2);
    expect(partitions.children).toEqual([
      expect.objectContaining({ type: "partition", objectName: "P2025", label: "P2025 (RANGE: DATETIME'2026-01-01 00:00:00')", meta: partition }),
      expect.objectContaining({ type: "partition", objectName: "DMHASHPART0", label: "DMHASHPART0", meta: hashPartition }),
    ]);
    expect(subpartitions.objectCount).toBe(1);
    expect(subpartitions.children?.[0]).toMatchObject({ type: "subpartition", objectName: "P2025_EAST", label: "P2025_EAST (LIST: 'EAST')", meta: subpartition });
  });

  it("loads native MySQL partition boundaries and keeps zero estimates distinct from unknown", async () => {
    const partition = { name: "pmax", position: 2, value: "MAXVALUE", partition_type: "RANGE COLUMNS", partition_key: "created_on" };
    const listPartitions = vi.fn().mockResolvedValue([
      { ...partition, estimated_rows: 0 },
      { ...partition, name: "p2026", position: 1, value: "'2027-01-01'" },
    ]);
    const { api, config, store, tableId } = await setup("mysql", { listPartitions });
    const partitions = findNode(store.treeNodes, `${tableId}:__table-partitions`)!;
    expect(partitions).toBeDefined();
    expect(findNode(store.treeNodes, `${tableId}:__table-subpartitions`)).toBeUndefined();
    expect(api.listPartitions).not.toHaveBeenCalled();
    await store.loadTreeNodeChildren(partitions);
    expect(api.listPartitions).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    const children = partitions.children!;
    expect(children.map((child) => child.label)).toEqual(["pmax (RANGE COLUMNS: MAXVALUE)", "p2026 (RANGE COLUMNS: '2027-01-01')"]);
    const t = (key: string, params?: Record<string, number>) => `${key}:${params?.count}`;
    expect(sidebarTreeSecondaryValue(children[0], t)).toBe("~grid.rowsCount:0");
    expect(sidebarTreeSecondaryValue(children[1], t)).toBeUndefined();
  });

  it("shows and lazily loads table partitions for TDSQL connections", async () => {
    const listPartitions = vi.fn().mockResolvedValue([
      { name: "p202601", position: 1, value: "'2026-02-01'", partition_type: "RANGE COLUMNS", partition_key: "created_at", estimated_rows: 1280 },
      { name: "pmax", position: 2, value: "MAXVALUE", partition_type: "RANGE COLUMNS", partition_key: "created_at", estimated_rows: 0 },
    ]);
    const { api, config, store, tableId } = await setup("mysql", { listPartitions }, { driver_profile: "tdsql", database_info: { productVersion: "8.0.30-TXSQL" } });
    const partitions = findNode(store.treeNodes, `${tableId}:__table-partitions`)!;
    expect(partitions).toBeDefined();
    expect(findNode(store.treeNodes, `${tableId}:__table-subpartitions`)).toBeUndefined();
    expect(api.listPartitions).not.toHaveBeenCalled();

    await store.loadTreeNodeChildren(partitions);

    expect(api.listPartitions).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(partitions.objectCount).toBe(2);
    expect(partitions.children?.map((child) => child.label)).toEqual(["p202601 (RANGE COLUMNS: '2026-02-01')", "pmax (RANGE COLUMNS: MAXVALUE)"]);
    const t = (key: string, params?: Record<string, number>) => `${key}:${params?.count}`;
    expect(sidebarTreeSecondaryValue(partitions.children![0], t)).toBe("~grid.rowsCount:1280");
    expect(sidebarTreeSecondaryValue(partitions.children![1], t)).toBe("~grid.rowsCount:0");
  });

  it("keeps table partitions hidden for other MySQL-compatible profiles such as TiDB", async () => {
    const { store, tableId } = await setup("mysql", {}, { driver_profile: "tidb" });
    expect(findNode(store.treeNodes, `${tableId}:__table-partitions`)).toBeUndefined();
  });

  it("routes Xugu child groups to their dedicated metadata calls, including empty results", async () => {
    const listConstraints = vi.fn().mockResolvedValue([
      {
        name: "PK_SHOP_ORDERS",
        constraint_type: "PRIMARY KEY",
        definition: '"ORDER_ID"',
        columns: ["ORDER_ID"],
        ref_columns: [],
        deferrable: false,
        initially_deferred: false,
        enabled: true,
        valid: true,
      },
    ]);
    const { api, config, store, tableId } = await setup("xugu", { listConstraints });

    const constraints = findNode(store.treeNodes, `${tableId}:__constraints`)!;
    const partitions = findNode(store.treeNodes, `${tableId}:__table-partitions`)!;
    const subpartitions = findNode(store.treeNodes, `${tableId}:__table-subpartitions`)!;

    await store.loadTreeNodeChildren(constraints);
    await store.loadTreeNodeChildren(partitions);
    await store.loadTreeNodeChildren(subpartitions);

    expect(listConstraints).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(api.listPartitions).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(api.listSubpartitions).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(constraints.children?.[0]).toMatchObject({ type: "constraint", label: "PK_SHOP_ORDERS (PRIMARY KEY)" });
    expect(partitions.children).toEqual([]);
    expect(subpartitions.children).toEqual([]);
    expect(partitions.isExpanded).toBe(true);
    expect(subpartitions.isExpanded).toBe(true);
  });

  it("records exact counts for every successfully loaded table metadata group", async () => {
    const getColumns = vi.fn().mockResolvedValue([
      { name: "ORDER_ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      { name: "CUSTOMER_ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
    ]);
    const listIndexes = vi.fn().mockResolvedValue([{ name: "IDX_CUSTOMER", columns: ["CUSTOMER_ID"], unique: false }]);
    const listForeignKeys = vi.fn().mockResolvedValue([{ name: "FK_CUSTOMER", column: "CUSTOMER_ID", ref_table: "CUSTOMERS", ref_column: "ID" }]);
    const listTriggers = vi.fn().mockResolvedValue([{ name: "TR_AUDIT", timing: "BEFORE", event: "INSERT" }]);
    const listConstraints = vi.fn().mockResolvedValue([{ name: "PK_SHOP_ORDERS", constraint_type: "PRIMARY KEY", valid: true }]);
    const listPartitions = vi.fn().mockResolvedValue([]);
    const listSubpartitions = vi.fn().mockResolvedValue([]);
    const { store, tableId } = await setup("xugu", {
      getColumns,
      listIndexes,
      listForeignKeys,
      listTriggers,
      listConstraints,
      listPartitions,
      listSubpartitions,
    });

    expect(getColumns).not.toHaveBeenCalled();
    expect(listIndexes).not.toHaveBeenCalled();
    expect(listForeignKeys).not.toHaveBeenCalled();
    expect(listTriggers).not.toHaveBeenCalled();
    expect(listConstraints).not.toHaveBeenCalled();
    expect(listPartitions).not.toHaveBeenCalled();
    expect(listSubpartitions).not.toHaveBeenCalled();

    const groupTypes = ["group-columns", "group-indexes", "group-fkeys", "group-triggers", "group-constraints", "group-table-partitions", "group-table-subpartitions"] as const;
    for (const groupType of groupTypes) {
      const group = findNode(store.treeNodes, tableId)?.children?.find((node) => node.type === groupType);
      if (!group) throw new Error(`Missing ${groupType}`);
      await store.loadTreeNodeChildren(group);
    }

    expect(findNode(store.treeNodes, tableId)?.children?.map((node) => [node.type, node.objectCount])).toEqual([
      ["group-columns", 2],
      ["group-constraints", 1],
      ["group-fkeys", 1],
      ["group-triggers", 1],
      ["group-indexes", 1],
      ["group-table-partitions", 0],
      ["group-table-subpartitions", 0],
    ]);
  });

  it("counts the normalized foreign key nodes for a composite foreign key", async () => {
    const listForeignKeys = vi.fn().mockResolvedValue([
      { name: "FK_ORDER_CUSTOMER", column: "CUSTOMER_TENANT_ID", ref_table: "CUSTOMERS", ref_column: "TENANT_ID" },
      { name: "FK_ORDER_CUSTOMER", column: "CUSTOMER_ID", ref_table: "CUSTOMERS", ref_column: "ID" },
    ]);
    const { config, store, tableId } = await setup("mysql", { listForeignKeys });
    const foreignKeys = findNode(store.treeNodes, `${tableId}:__fkeys`)!;

    await store.loadTreeNodeChildren(foreignKeys);

    expect(listForeignKeys).toHaveBeenCalledWith(config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(foreignKeys.children).toHaveLength(1);
    expect(foreignKeys.objectCount).toBe(1);
  });

  it("keeps a rejected Xugu metadata group collapsed and clears its loading state", async () => {
    const listPartitions = vi.fn().mockRejectedValue(new Error("metadata denied"));
    const { store, tableId } = await setup("xugu", { listPartitions });
    const partitions = findNode(store.treeNodes, `${tableId}:__table-partitions`)!;

    await expect(store.loadTreeNodeChildren(partitions)).rejects.toThrow("metadata denied");

    expect(partitions.isLoading).toBe(false);
    expect(partitions.isExpanded).toBe(false);
    expect(partitions.children).toEqual([]);
    expect(partitions.objectCount).toBeUndefined();
  });

  it("shows Xugu trigger level and status without changing other database labels", async () => {
    const trigger = {
      name: "TR_EVENTS_ROW",
      timing: "BEFORE",
      event: "INSERT",
      level: "FOR EACH ROW",
      enabled: false,
      valid: false,
      condition: "NEW_VALUE >= 0",
      language: "PL/SQL",
      comment: "row audit trigger",
      created_at: "2026-08-10 09:30:00",
    };
    const xugu = await setup("xugu", { listTriggers: vi.fn().mockResolvedValue([trigger]) });
    const xuguGroup = findNode(xugu.store.treeNodes, `${xugu.tableId}:__triggers`)!;
    await xugu.store.loadTreeNodeChildren(xuguGroup);

    expect(xugu.api.listTriggers).toHaveBeenCalledWith(xugu.config.id, "SHOP_DEMO", "SYSDBA", "SHOP_ORDERS", undefined);
    expect(xuguGroup.children?.[0]).toMatchObject({
      type: "trigger",
      label: "TR_EVENTS_ROW (BEFORE · INSERT · FOR EACH ROW · Disabled · Invalid)",
      valid: false,
      comment: "row audit trigger",
      meta: trigger,
    });

    vi.resetModules();
    setActivePinia(createPinia());
    const postgres = await setup("postgres", { listTriggers: vi.fn().mockResolvedValue([trigger]) });
    const postgresGroup = findNode(postgres.store.treeNodes, `${postgres.tableId}:__triggers`)!;
    await postgres.store.loadTreeNodeChildren(postgresGroup);

    expect(postgresGroup.children?.[0]).toMatchObject({
      type: "trigger",
      label: "TR_EVENTS_ROW (BEFORE INSERT)",
      meta: trigger,
    });
    expect(postgresGroup.children?.[0]?.valid).toBeUndefined();
    expect(postgresGroup.children?.[0]?.comment).toBeUndefined();
  });
});
