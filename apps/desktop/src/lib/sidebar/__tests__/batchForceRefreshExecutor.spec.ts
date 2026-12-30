import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const mocks = vi.hoisted(() => ({
  listSchemas: vi.fn(),
  listTables: vi.fn(),
  getColumns: vi.fn(),
  listIndexes: vi.fn(),
  listForeignKeys: vi.fn(),
  listConstraints: vi.fn(),
  listTriggers: vi.fn(),
  getTableDisplayDdl: vi.fn(),
  getTableComment: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  loadSchemaCache: vi.fn(),
  saveSchemaCache: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => mocks);

import { loadObjectDdl } from "@/lib/metadata/objectDdlCache";
import { clearMetadataRuntimeCache } from "@/lib/metadata/metadataRuntimeCache";
import { clearTableMetadataCache, getCachedTableMetadata, loadTableMetadata } from "@/lib/metadata/tableMetadataCache";
import { discoverBatchRefreshTables, forceRefreshSingleTableStructure } from "@/lib/sidebar/batchForceRefreshExecutor";

const pgConnection: ConnectionConfig = {
  id: "pg-1",
  name: "Postgres",
  db_type: "postgres",
  host: "localhost",
  port: 5432,
  username: "postgres",
  password: "",
  database: "app",
};

const mysqlConnection: ConnectionConfig = {
  id: "mysql-1",
  name: "MySQL",
  db_type: "mysql",
  host: "localhost",
  port: 3306,
  username: "root",
  password: "",
  database: "shop",
};

beforeEach(() => {
  vi.clearAllMocks();
  clearMetadataRuntimeCache();
  clearTableMetadataCache();
  mocks.deleteSchemaCachePrefix.mockResolvedValue(undefined);
  mocks.loadSchemaCache.mockResolvedValue(null);
  mocks.saveSchemaCache.mockResolvedValue(undefined);
  mocks.getColumns.mockResolvedValue([{ name: "id", data_type: "int", is_nullable: false, is_primary_key: true }]);
  mocks.listIndexes.mockResolvedValue([]);
  mocks.listForeignKeys.mockResolvedValue([]);
  mocks.listConstraints.mockResolvedValue([]);
  mocks.listTriggers.mockResolvedValue([]);
  mocks.getTableDisplayDdl.mockResolvedValue("CREATE TABLE users (id INT);");
  mocks.getTableComment.mockResolvedValue("Users table");
});

describe("batchForceRefreshExecutor", () => {
  it("discovers tables across visible non-system schemas for a PostgreSQL database node", async () => {
    mocks.listSchemas.mockResolvedValue(["public", "sales", "pg_catalog", "information_schema"]);
    mocks.listTables.mockImplementation(async (_conn: string, _db: string, schema: string) => {
      if (schema === "public")
        return [
          { name: "users", table_type: "TABLE" },
          { name: "v_users", table_type: "VIEW" },
        ];
      if (schema === "sales") return [{ name: "orders", table_type: "BASE TABLE" }];
      return [];
    });

    const node: TreeNode = { id: "pg-1:app", type: "database", label: "app", connectionId: "pg-1", database: "app" };
    const ensureConnected = vi.fn().mockResolvedValue(undefined);
    const targets = await discoverBatchRefreshTables({ node, connection: pgConnection, ensureConnected });

    expect(ensureConnected).toHaveBeenCalledWith("pg-1");
    expect(mocks.listSchemas).toHaveBeenCalledWith("pg-1", "app");
    expect(targets.map((t) => t.displayName)).toEqual(["public.users", "sales.orders"]);
  });

  it("discovers tables directly for a MySQL group-tables node without calling listSchemas", async () => {
    mocks.listTables.mockResolvedValue([{ name: "orders", table_type: "TABLE" }]);
    const node: TreeNode = { id: "mysql-1:shop:tables", type: "group-tables", label: "Tables", connectionId: "mysql-1", database: "shop" };
    const targets = await discoverBatchRefreshTables({ node, connection: mysqlConnection, ensureConnected: vi.fn().mockResolvedValue(undefined) });

    expect(mocks.listSchemas).not.toHaveBeenCalled();
    expect(mocks.listTables).toHaveBeenCalledWith("mysql-1", "shop", "shop", undefined, undefined, undefined, ["TABLE"], undefined);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ metadataSchema: "shop", tableName: "orders", displayName: "orders" });
  });

  it("invalidates caches and force-refetches all PostgreSQL structure facets including constraints", async () => {
    // Seed tableMetadataCache so we can verify it is invalidated.
    await loadTableMetadata({ connectionId: "pg-1", database: "app", schema: "public", tableName: "users", databaseType: "postgres" });
    expect(getCachedTableMetadata({ connectionId: "pg-1", database: "app", schema: "public", tableName: "users", databaseType: "postgres" })).toBeDefined();
    vi.clearAllMocks();
    mocks.deleteSchemaCachePrefix.mockResolvedValue(undefined);
    mocks.getColumns.mockResolvedValue([{ name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true }]);
    mocks.listIndexes.mockResolvedValue([]);
    mocks.listForeignKeys.mockResolvedValue([]);
    mocks.listConstraints.mockResolvedValue([]);
    mocks.listTriggers.mockResolvedValue([]);
    mocks.getTableDisplayDdl.mockResolvedValue("CREATE TABLE public.users (id BIGINT);");
    mocks.getTableComment.mockResolvedValue("Updated comment");

    const onTableRefreshed = vi.fn();
    await forceRefreshSingleTableStructure({
      target: {
        key: "\u0000public\u0000users",
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        metadataSchema: "public",
        tableName: "users",
        displayName: "users",
      },
      connection: pgConnection,
      onTableRefreshed,
    });

    expect(getCachedTableMetadata({ connectionId: "pg-1", database: "app", schema: "public", tableName: "users", databaseType: "postgres" })).toBeUndefined();
    expect(mocks.deleteSchemaCachePrefix).toHaveBeenCalledWith("object-meta:v1:pg-1:app:public:users:");
    expect(mocks.deleteSchemaCachePrefix).toHaveBeenCalledWith("object-ddl:v1:pg-1:app:public:users:");
    expect(mocks.getColumns).toHaveBeenCalledWith("pg-1", "app", "public", "users", undefined);
    expect(mocks.listIndexes).toHaveBeenCalledWith("pg-1", "app", "public", "users", undefined);
    expect(mocks.listForeignKeys).toHaveBeenCalledWith("pg-1", "app", "public", "users", undefined);
    expect(mocks.listConstraints).toHaveBeenCalledWith("pg-1", "app", "public", "users", undefined);
    expect(mocks.listTriggers).toHaveBeenCalledWith("pg-1", "app", "public", "users", undefined, undefined);
    expect(mocks.getTableDisplayDdl).toHaveBeenCalledWith("pg-1", "app", "public", "users", undefined, undefined);
    expect(onTableRefreshed).toHaveBeenCalledTimes(1);
  });

  it("refreshes cached and in-flight Oracle DDL viewers with separate indexes without evicting sibling tables", async () => {
    const connection: ConnectionConfig = { ...pgConnection, id: "ora", db_type: "oracle", database: "ORCL" };
    const request = { connectionId: "ora", database: "ORCL", schema: "HR", tableName: "STAFF", separateIndexes: true, explicitOwner: "HR" };
    const sibling = { ...request, tableName: "STAFF_LOG" };
    const pending = { ...request, explicitOwner: undefined };
    const stale = "CREATE TABLE STAFF (ID NUMBER);";
    const fresh = "CREATE TABLE STAFF (ID NUMBER, NAME VARCHAR2(40));";
    mocks.getTableDisplayDdl.mockResolvedValueOnce(stale).mockResolvedValueOnce("CREATE TABLE STAFF_LOG (ID NUMBER);");
    await loadObjectDdl(request);
    await loadObjectDdl(sibling);
    expect((await loadObjectDdl(request)).cacheStatus).toBe("memory");

    let completeOldRequest!: (ddl: string) => void;
    mocks.getTableDisplayDdl
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            completeOldRequest = resolve;
          }),
      )
      .mockResolvedValue(fresh);
    const oldRequest = loadObjectDdl(pending);
    await vi.waitFor(() => expect(mocks.getTableDisplayDdl).toHaveBeenCalledTimes(3));
    await forceRefreshSingleTableStructure({
      target: { key: "staff", connectionId: "ora", database: "ORCL", schema: "HR", metadataSchema: "HR", tableName: "STAFF", displayName: "STAFF" },
      connection,
    });
    completeOldRequest(stale);
    await oldRequest;

    expect(await loadObjectDdl(request, { force: false })).toEqual({ ddl: fresh, cacheStatus: "remote" });
    expect(await loadObjectDdl(pending, { force: false })).toEqual({ ddl: fresh, cacheStatus: "remote" });
    expect((await loadObjectDdl(sibling)).cacheStatus).toBe("memory");
  });

  it("invalidates both flat metadata and DDL viewer schemas without deleting the whole database", async () => {
    const request = { connectionId: "mysql-1", database: "shop", schema: "shop", tableName: "orders" };
    await loadObjectDdl(request);
    await forceRefreshSingleTableStructure({
      target: { ...request, key: "orders", schema: "", metadataSchema: "", displayName: "orders" },
      connection: mysqlConnection,
    });
    for (const namespace of ["object-meta", "object-ddl"]) {
      expect(mocks.deleteSchemaCachePrefix).toHaveBeenCalledWith(`${namespace}:v1:mysql-1:shop::orders:`);
      expect(mocks.deleteSchemaCachePrefix).toHaveBeenCalledWith(`${namespace}:v1:mysql-1:shop:shop:orders:`);
      expect(mocks.deleteSchemaCachePrefix).not.toHaveBeenCalledWith(`${namespace}:v1:mysql-1:shop:`);
    }
    expect((await loadObjectDdl(request)).cacheStatus).toBe("remote");
  });

  it("skips unsupported constraints facet on MySQL and propagates core facet failures for retry", async () => {
    mocks.listIndexes.mockRejectedValueOnce(new Error("lock wait timeout"));

    await expect(
      forceRefreshSingleTableStructure({
        target: {
          key: "\u0000shop\u0000orders",
          connectionId: "mysql-1",
          database: "shop",
          schema: "",
          metadataSchema: "shop",
          tableName: "orders",
          displayName: "orders",
        },
        connection: mysqlConnection,
      }),
    ).rejects.toThrow("indexes: lock wait timeout");

    expect(mocks.listConstraints).not.toHaveBeenCalled();
  });
});
