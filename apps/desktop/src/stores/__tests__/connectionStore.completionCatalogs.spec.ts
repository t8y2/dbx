import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function starrocksConnection(): ConnectionConfig {
  return { id: "starrocks-1", name: "StarRocks", db_type: "starrocks", host: "127.0.0.1", port: 9030, username: "root", password: "", database: "app_db", read_only: false };
}

function mysqlConnection(): ConnectionConfig {
  return { ...starrocksConnection(), id: "mysql-1", name: "MySQL", db_type: "mysql", port: 3306 };
}

describe("connectionStore catalog completion", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("caches StarRocks catalogs on demand, supports tree fallback, skips plain MySQL, and clears on invalidation (#16830)", async () => {
    const listDorisCatalogs = vi
      .fn()
      .mockResolvedValueOnce([
        { name: "default_catalog", catalog_type: "Internal" },
        { name: "hive_catalog", catalog_type: "Hive" },
      ])
      .mockResolvedValueOnce([
        { name: "default_catalog", catalog_type: "Internal" },
        { name: "iceberg_catalog", catalog_type: "Iceberg" },
      ]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listDorisCatalogs,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [starrocksConnection(), mysqlConnection()];
    store.connectedIds.add("starrocks-1");
    store.connectedIds.add("mysql-1");
    store.treeNodes = [
      {
        id: "starrocks-1",
        label: "StarRocks",
        type: "connection",
        connectionId: "starrocks-1",
        children: [
          {
            id: "starrocks-1:catalogs",
            label: "Catalogs",
            type: "table-vgroup",
            connectionId: "starrocks-1",
            children: [
              { id: "starrocks-1:catalog:default_catalog", label: "default_catalog", type: "doris-catalog", connectionId: "starrocks-1", catalog: "default_catalog", catalogType: "Internal" },
              { id: "starrocks-1:catalog:tree_hive", label: "tree_hive", type: "doris-catalog", connectionId: "starrocks-1", catalog: "tree_hive", catalogType: "Hive" },
            ],
          },
        ],
      },
    ];

    expect(store.lookupLocalCompletionCatalogs("starrocks-1").map((c) => c.name)).toEqual(["default_catalog", "tree_hive"]);
    expect(await store.listCompletionCatalogs("mysql-1")).toEqual([]);
    expect(listDorisCatalogs).not.toHaveBeenCalled();

    const fetched = await store.listCompletionCatalogs("starrocks-1");
    expect(fetched.map((c) => c.name)).toEqual(["default_catalog", "hive_catalog"]);
    expect(await store.listCompletionCatalogs("starrocks-1")).toEqual(fetched);
    expect(store.lookupLocalCompletionCatalogs("starrocks-1")).toEqual(fetched);
    expect(listDorisCatalogs).toHaveBeenCalledTimes(1);

    store.invalidateCompletionCache("starrocks-1");
    const refreshed = await store.listCompletionCatalogs("starrocks-1");
    expect(refreshed.map((c) => c.name)).toEqual(["default_catalog", "iceberg_catalog"]);
    expect(listDorisCatalogs).toHaveBeenCalledTimes(2);
  });

  it("caches StarRocks external catalog databases independently from internal databases (#16830)", async () => {
    const listDatabases = vi.fn().mockResolvedValue([{ name: "app_db" }, { name: "internal_dw" }]);
    const listDorisCatalogDatabases = vi
      .fn()
      .mockResolvedValueOnce([{ name: "ods_db" }, { name: "dwd_db" }])
      .mockResolvedValueOnce([{ name: "ods_v2" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listDatabases,
      listDorisCatalogDatabases,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [starrocksConnection()];
    store.connectedIds.add("starrocks-1");
    store.treeNodes = [
      {
        id: "starrocks-1",
        label: "StarRocks",
        type: "connection",
        connectionId: "starrocks-1",
        children: [
          {
            id: "starrocks-1:catalog:hive_catalog",
            label: "hive_catalog",
            type: "doris-catalog",
            connectionId: "starrocks-1",
            catalog: "hive_catalog",
            catalogType: "Hive",
            children: [{ id: "starrocks-1:hive_catalog:tree_ods", label: "tree_ods", type: "database", connectionId: "starrocks-1", catalog: "hive_catalog", database: "tree_ods" }],
          },
        ],
      },
    ];

    expect(store.lookupLocalCompletionDatabases("starrocks-1", "", 20, "hive_catalog")).toEqual(["tree_ods"]);
    expect(await store.listCompletionDatabases("starrocks-1", "default_catalog")).toEqual(["app_db", "internal_dw"]);
    expect(listDatabases).toHaveBeenCalledTimes(1);
    expect(listDorisCatalogDatabases).not.toHaveBeenCalled();

    expect(await store.listCompletionDatabases("starrocks-1", "hive_catalog")).toEqual(["ods_db", "dwd_db"]);
    expect(await store.listCompletionDatabases("starrocks-1", "HIVE_CATALOG")).toEqual(["ods_db", "dwd_db"]);
    expect(listDorisCatalogDatabases).toHaveBeenCalledTimes(1);
    expect(listDorisCatalogDatabases).toHaveBeenCalledWith("starrocks-1", "hive_catalog");

    expect(store.lookupLocalCompletionDatabases("starrocks-1", "ods", 20, "hive_catalog")).toEqual(["ods_db"]);
    expect(store.lookupLocalCompletionDatabases("starrocks-1", "ods", 20)).toEqual([]);
    expect(store.lookupLocalCompletionDatabases("starrocks-1", "app", 20, "default_catalog")).toEqual(["app_db"]);

    store.invalidateCompletionCache("starrocks-1");
    expect(await store.listCompletionDatabases("starrocks-1", "hive_catalog")).toEqual(["ods_v2"]);
    expect(listDorisCatalogDatabases).toHaveBeenCalledTimes(2);
  });

  it("shares a StarRocks external catalog table list across prefixes and isolates it from internal tables (#16830)", async () => {
    const listTables = vi.fn(async (...args: unknown[]) => {
      const catalog = args[7] as string | undefined;
      if (catalog === "hive_catalog") {
        return [
          { name: "ext_orders", table_type: "BASE TABLE", comment: null },
          { name: "ext_users", table_type: "BASE TABLE", comment: null },
        ];
      }
      return [{ name: "local_orders", table_type: "BASE TABLE", comment: null }];
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [starrocksConnection()];
    store.connectedIds.add("starrocks-1");

    const extOrders = await store.listCompletionTables("starrocks-1", "ods_db", "ord", 20, undefined, false, undefined, "hive_catalog");
    const extUsers = await store.listCompletionTables("starrocks-1", "ods_db", "usr", 20, undefined, false, undefined, "HIVE_CATALOG");
    const internalOrders = await store.listCompletionTables("starrocks-1", "ods_db", "ord", 20);

    expect(extOrders).toEqual([{ name: "ext_orders", catalog: "hive_catalog", type: "table" }]);
    expect(extUsers).toEqual([{ name: "ext_users", catalog: "hive_catalog", type: "table" }]);
    expect(internalOrders).toEqual([{ name: "local_orders", catalog: undefined, type: "table" }]);
    expect(listTables).toHaveBeenCalledTimes(2);
    expect(listTables).toHaveBeenNthCalledWith(1, "starrocks-1", "ods_db", "", undefined, undefined, undefined, undefined, "hive_catalog");
    expect(listTables).toHaveBeenNthCalledWith(2, "starrocks-1", "ods_db", "ods_db", undefined, undefined);
  });
});
