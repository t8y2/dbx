import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTION_ATTEMPT_CANCELLED_MESSAGE } from "@/lib/connection/connectionAttemptCancellation";
import { quickOpenMetadataConnectionFingerprint } from "@/lib/quickOpen/quickOpenMetadataCache";
import {
  completionCachePrefixForDatabase,
  completionColumnsCacheKey,
  completionColumnsCacheKeyPrefix,
  completionTablesCacheKey,
  decodeCompletionColumnsCache,
  encodeCompletionColumnsCache,
  encodeCompletionTablesCache,
  encodeMongoCompletionFieldsCache,
  encodeMongoCompletionIndexesCache,
  mongoCompletionFieldsCacheKey,
  mongoCompletionIndexesCacheKey,
} from "@/lib/metadata/completionCachePersistence";
import type { ConnectionConfig } from "@/types/database";
import { CONNECTION_CLOSED_BY_USER_MESSAGE, CONNECTION_PASSWORD_REQUIRED_MESSAGE, useConnectionStore } from "@/stores/connectionStore";
import { useConnectionPasswordPromptStore } from "@/stores/connectionPasswordPromptStore";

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
    read_only: false,
  } as ConnectionConfig;
}

function mongoConnection(): ConnectionConfig {
  return {
    id: "mongo-1",
    name: "Mongo",
    db_type: "mongodb",
    host: "127.0.0.1",
    port: 27017,
    username: "",
    password: "",
    database: "app",
    read_only: false,
  } as ConnectionConfig;
}

// Load the store once during collection. A cold module import inside the first
// test can outlive its timeout and make calls against the next test's mocks.
const backend = vi.hoisted(() => ({
  loadSchemaCache: vi.fn(),
  saveSchemaCache: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  completionAssistantSearch: vi.fn(),
  listTables: vi.fn(),
  getColumns: vi.fn(),
  connectDb: vi.fn(),
  listInstalledAgents: vi.fn(),
  sessionCredentialStatus: vi.fn(),
  connectionDatabaseInfo: vi.fn(),
  listSchemas: vi.fn(),
  listDorisCatalogs: vi.fn(),
  listDorisCatalogDatabases: vi.fn(),
  checkConnectionHealth: vi.fn(),
  mongoAggregateDocuments: vi.fn(),
  mongoListIndexSpecs: vi.fn(),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/api", () => backend);

describe("connectionStore completion persistence", () => {
  let persisted: Map<string, unknown>;
  const { loadSchemaCache, saveSchemaCache, deleteSchemaCachePrefix, completionAssistantSearch, listTables, getColumns, mongoAggregateDocuments, mongoListIndexSpecs } = backend;

  beforeEach(() => {
    vi.unstubAllGlobals();
    setActivePinia(createPinia());
    persisted = new Map();
    loadSchemaCache.mockReset().mockImplementation(async (key: string) => persisted.get(key) ?? null);
    saveSchemaCache.mockReset().mockImplementation(async (key: string, payload: unknown) => {
      persisted.set(key, payload);
    });
    deleteSchemaCachePrefix.mockReset().mockImplementation(async (prefix: string) => {
      for (const key of persisted.keys()) {
        if (key.startsWith(prefix)) persisted.delete(key);
      }
    });
    completionAssistantSearch.mockReset().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });
    listTables.mockReset().mockResolvedValue([]);
    getColumns.mockReset().mockResolvedValue([]);
    mongoAggregateDocuments.mockReset().mockResolvedValue({ documents: [], extended_documents: [] });
    mongoListIndexSpecs.mockReset().mockResolvedValue([]);
    backend.connectDb.mockReset().mockResolvedValue("mysql-1");
    backend.listInstalledAgents.mockReset().mockResolvedValue([]);
    backend.sessionCredentialStatus.mockReset().mockResolvedValue(false);
    backend.connectionDatabaseInfo.mockReset().mockResolvedValue(undefined);
    backend.listSchemas.mockReset().mockResolvedValue(["public"]);
    backend.listDorisCatalogs.mockReset().mockResolvedValue([]);
    backend.listDorisCatalogDatabases.mockReset().mockResolvedValue([]);
    backend.checkConnectionHealth.mockReset().mockResolvedValue(undefined);
  });

  async function storeWithConnection(dbType: "mysql" | "postgres" | "sqlserver" | "saphana" = "mysql") {
    const store = useConnectionStore();
    const config = dbType === "saphana" ? { ...mysqlConnection(), id: "hana-1", name: "SAP HANA", db_type: dbType, port: 30015, username: "SYSTEM", database: "" } : { ...mysqlConnection(), db_type: dbType };
    store.connections = [config];
    store.connectedIds.add(config.id);
    return { store, config, fingerprint: quickOpenMetadataConnectionFingerprint(config) };
  }

  it("keeps snapshots readable after password cancellation and revalidates only after explicit login (#17034)", async () => {
    const store = useConnectionStore();
    const config = { ...mysqlConnection(), save_password: false };
    store.connections = [config];
    const id = config.id;
    const fingerprint = quickOpenMetadataConnectionFingerprint(config);
    const key = completionColumnsCacheKey(id, "app", "users");
    persisted.set(completionTablesCacheKey(id, "app"), encodeCompletionTablesCache(fingerprint, [{ name: "users" }], false));
    persisted.set(key, encodeCompletionColumnsCache(fingerprint, "users", undefined, undefined, [{ table: "users", name: "email" }]));
    const prompt = vi.spyOn(useConnectionPasswordPromptStore(), "requestPassword").mockResolvedValue(null);
    await expect(store.ensureConnected(id, { allowPasswordPrompt: false })).rejects.toThrow(CONNECTION_PASSWORD_REQUIRED_MESSAGE);
    expect(prompt).not.toHaveBeenCalled();
    await expect(store.ensureConnected(id)).rejects.toThrow(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(store.connectionErrors[id]).toBeUndefined();

    expect(await store.refreshCompletionTables(id, "app", "us", 10)).toMatchObject([{ name: "users" }]);
    const columns = await store.listCompletionColumns(id, "app", "users");
    expect(columns).toMatchObject([{ name: "email" }]);
    expect(await store.listCompletionColumnsByPrefix(id, "app", "users", undefined, "em")).toMatchObject([{ name: "email" }]);
    expect(await store.listCompletionColumnsByPrefix(id, "app", "users", undefined, "ne")).toEqual([]);
    expect(await store.refreshCompletionColumns(id, "app", "missing")).toEqual([]);
    expect(await store.refreshCompletionSchemas(id, "app")).toEqual([]);
    expect(await store.refreshCompletionObjects(id, "app", "fn")).toEqual([]);
    expect(await store.refreshCompletionForeignKeys(id, "app", "users")).toEqual([]);
    expect(await store.refreshCompletionDatabases(id)).toEqual([]);
    await expect(store.listCompletionTables(id, "app", "", 10, undefined, false, undefined, undefined, { requireComplete: true })).rejects.toThrow(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(store.connectionErrors[id]).toBeUndefined();
    for (const read of [backend.connectDb, backend.listSchemas, listTables, backend.checkConnectionHealth, getColumns, completionAssistantSearch, saveSchemaCache, deleteSchemaCachePrefix]) expect(read).not.toHaveBeenCalled();

    prompt.mockResolvedValue({ password: "once", rememberPassword: false });
    await store.ensureConnected(id);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(backend.connectDb).toHaveBeenCalledOnce();
    expect(await store.refreshCompletionSchemas(id, "app")).toEqual(["public"]);
    listTables.mockResolvedValueOnce([{ name: "user_roles", table_type: "TABLE" }]);
    expect(await store.refreshCompletionTables(id, "app", "us", 10)).toMatchObject([{ name: "user_roles" }]);
    getColumns.mockResolvedValue([{ name: "email" }, { name: "new_column" }]);
    await store.refreshCompletionColumns(id, "app", "users");
    await vi.waitFor(() => expect(decodeCompletionColumnsCache(persisted.get(key))?.columns.map((column) => column.name)).toContain("new_column"));
    expect(columns.map((column) => column.name)).toContain("new_column");
    await store.refreshCompletionColumns(id, "app", "users");
    expect(getColumns).toHaveBeenCalledOnce();
  });

  it("uses the StarRocks catalog tree after password cancellation and refreshes it after login", async () => {
    const store = useConnectionStore();
    const config = { ...mysqlConnection(), driver_profile: "starrocks", save_password: false };
    const { id } = config;
    store.connections = [config];
    store.treeNodes = [
      {
        id,
        label: config.name,
        type: "connection",
        connectionId: id,
        children: [
          {
            id: "hive",
            label: "hive",
            type: "doris-catalog",
            connectionId: id,
            catalog: "hive",
            catalogType: "Hive",
            children: [{ id: "ods", label: "ods", type: "database", connectionId: id, catalog: "hive", database: "ods" }],
          },
        ],
      },
    ];
    const prompt = vi.spyOn(useConnectionPasswordPromptStore(), "requestPassword").mockResolvedValue(null);
    await expect(store.ensureConnected(id)).rejects.toThrow(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    backend.sessionCredentialStatus.mockClear();

    await expect(store.refreshCompletionCatalogs(id)).resolves.toMatchObject([{ name: "hive" }]);
    await expect(store.refreshCompletionDatabases(id, "HIVE")).resolves.toEqual(["ods"]);
    expect(prompt).toHaveBeenCalledOnce();
    expect(store.connectionErrors[id]).toBeUndefined();
    for (const read of [backend.sessionCredentialStatus, backend.connectDb, backend.listDorisCatalogs, backend.listDorisCatalogDatabases]) expect(read).not.toHaveBeenCalled();

    prompt.mockResolvedValue({ password: "once", rememberPassword: false });
    await store.ensureConnected(id);
    backend.listDorisCatalogs.mockResolvedValueOnce([
      { name: "hive", catalog_type: "Hive" },
      { name: "iceberg", catalog_type: "Iceberg" },
    ]);
    backend.listDorisCatalogDatabases.mockResolvedValueOnce([{ name: "dw" }]);
    await expect(store.listCompletionCatalogs(id)).resolves.toMatchObject([{ name: "hive" }, { name: "iceberg" }]);
    await expect(store.listCompletionDatabases(id, "HIVE")).resolves.toEqual(["dw"]);
    expect(backend.listDorisCatalogDatabases).toHaveBeenCalledWith(id, "hive");
  });

  it("respects an explicit disconnect even when the connection also needs a password", async () => {
    const store = useConnectionStore();
    const config = { ...mysqlConnection(), save_password: false };
    store.connections = [config];
    store.userClosedConnectionIds.add(config.id);
    const prompt = vi.spyOn(useConnectionPasswordPromptStore(), "requestPassword").mockResolvedValue(null);

    await expect(store.listCompletionSchemas(config.id, "app")).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    expect(prompt).not.toHaveBeenCalled();
    expect(backend.connectDb).not.toHaveBeenCalled();
    expect(backend.listSchemas).not.toHaveBeenCalled();
  });

  it("does not let a pending offline snapshot satisfy a fresh table request after login", async () => {
    const { store, config } = await storeWithConnection();
    listTables.mockResolvedValueOnce([{ name: "user_roles", table_type: "TABLE" }]);
    store.connections = [{ ...config, save_password: false }];
    store.connectedIds.delete(config.id);
    let finishRead!: () => void;
    const pending = new Promise<null>((resolve) => {
      finishRead = () => resolve(null);
    });
    loadSchemaCache.mockReturnValueOnce(pending);

    const offline = store.listCompletionTables(config.id, "app", "us", 10);
    await vi.waitFor(() => expect(loadSchemaCache).toHaveBeenCalledOnce());
    store.connectedIds.add(config.id);
    const fresh = store.listCompletionTables(config.id, "app", "us", 10);
    finishRead();
    await offline;
    expect(await fresh).toMatchObject([{ name: "user_roles" }]);
    expect(listTables).toHaveBeenCalledOnce();
  });

  it("does not start a connection from driver-specific completion when a password is missing", async () => {
    const store = useConnectionStore();
    store.connections = (["elasticsearch", "redis", "mongodb", "salesforce", "doris", "sqlserver"] as const).map((db_type) => ({ ...mysqlConnection(), id: db_type, db_type, save_password: false }));
    const results = await Promise.all([
      store.listElasticsearchCompletionIndices("elasticsearch", "app"),
      store.listElasticsearchCompletionFields("elasticsearch", "orders"),
      store.listRedisCompletionKeys("redis", "0"),
      store.listRedisCompletionCommandDocs("redis", "0"),
      store.listMongoCompletionCollections("mongodb", "app"),
      store.listMongoCompletionFields("mongodb", "app", "users"),
      store.listMongoCompletionIndexes("mongodb", "app", "users"),
      store.listSoqlCompletionObjects("salesforce", ""),
      store.listSoqlCompletionFields("salesforce", "", "Account"),
      store.listCompletionTables("doris", "app"),
    ]);
    for (const result of results) expect(result).toEqual([]);
    await expect(store.getSqlServerCompletionContext("sqlserver", "app")).rejects.toThrow(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(backend.sessionCredentialStatus).not.toHaveBeenCalled();
    expect(backend.connectDb).not.toHaveBeenCalled();
  });

  it.each([
    ["native StarRocks", { id: "starrocks-1", db_type: "starrocks" as const, driver_profile: undefined }],
    ["MySQL StarRocks profile", { id: "mysql-starrocks-1", db_type: "mysql" as const, driver_profile: "starrocks" }],
    ["MySQL SelectDB profile", { id: "mysql-selectdb-1", db_type: "mysql" as const, driver_profile: "selectdb" }],
  ])("shares a full table and view list across typed prefixes for %s", async (_label, profile) => {
    const objects = [...Array.from({ length: 240 }, (_, i) => ({ name: `base_${String(i).padStart(3, "0")}`, table_type: "BASE TABLE", comment: null })), { name: "z_ads_orders", table_type: "BASE TABLE", comment: "订单明细" }, { name: "z_mv_daily", table_type: "MATERIALIZED_VIEW", comment: null }];
    listTables.mockImplementation(async (_id: string, _database: string, _schema: string, filter?: string, limit?: number) => objects.filter((table) => !filter || table.name.includes(filter)).slice(0, limit ?? objects.length));

    const store = useConnectionStore();
    const config = { ...mysqlConnection(), ...profile };
    store.connections = [config];
    store.connectedIds.add(config.id);

    const initial = await store.listCompletionTables(config.id, "dw", "", 200);
    expect(initial).toHaveLength(200);
    expect(initial.some((table) => table.name === "z_ads_orders")).toBe(false);

    const typed = await store.listCompletionTables(config.id, "dw", "z", 200);
    expect(typed.map((table) => table.name)).toEqual(["z_mv_daily", "z_ads_orders"]);
    expect(store.lookupLocalCompletionTables(config.id, "dw", "z", 200).map((table) => table.name)).toEqual(["z_mv_daily", "z_ads_orders"]);
    expect(await store.refreshCompletionTables(config.id, "dw", "no_match", 200)).toEqual([]);
    expect(listTables).toHaveBeenCalledTimes(1);
    expect(listTables).toHaveBeenCalledWith(config.id, "dw", "dw", undefined, undefined);

    listTables.mockResolvedValueOnce([{ name: "z_after_ddl", table_type: "BASE TABLE", comment: null }]);
    store.invalidateCompletionCache(config.id, "dw");
    expect((await store.listCompletionTables(config.id, "dw", "z", 200)).map((table) => table.name)).toEqual(["z_after_ddl"]);
    expect(listTables).toHaveBeenCalledTimes(2);
  });

  it("serves persisted columns immediately and revalidates that table once", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    persisted.set(
      completionColumnsCacheKey(config.id, "app", "users"),
      encodeCompletionColumnsCache(fingerprint, "users", undefined, undefined, [
        { name: "id", table: "users", dataType: "bigint", isNullable: false },
        { name: "email", table: "users", dataType: "varchar" },
      ]),
    );
    getColumns.mockResolvedValue([
      { name: "id", data_type: "bigint", is_nullable: false },
      { name: "email", data_type: "varchar", is_nullable: true },
      { name: "created_at", data_type: "timestamp", is_nullable: true },
    ]);

    const snapshot = await store.listCompletionColumns(config.id, "app", "users");
    expect(snapshot).toEqual([
      { name: "id", table: "users", dataType: "bigint", isNullable: false },
      { name: "email", table: "users", dataType: "varchar" },
    ]);
    await vi.waitFor(() => expect(getColumns).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(saveSchemaCache).toHaveBeenCalled());
    const saved = saveSchemaCache.mock.calls.find(([key]) => key === completionColumnsCacheKey(config.id, "app", "users"))?.[1];
    expect(decodeCompletionColumnsCache(saved)?.columns.map((column) => column.name)).toContain("created_at");
    // The exact array handed to the editor is updated in place, so the tab that
    // already cached the snapshot sees the new column without a revision event.
    expect(snapshot.map((column) => column.name)).toContain("created_at");

    await expect(store.listCompletionColumns(config.id, "app", "users")).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: "created_at" })]));
    expect(getColumns).toHaveBeenCalledTimes(1);
  });

  it("writes canonical column metadata after a remote fetch", async () => {
    const { store, config } = await storeWithConnection();
    completionAssistantSearch.mockResolvedValue({
      candidates: [{ name: "id", kind: "column", data_type: "bigint", comment: "primary key" }],
      incomplete: false,
      fallback_used: false,
    });

    getColumns.mockResolvedValue([{ name: "id", data_type: "bigint", is_primary_key: true, is_nullable: false, comment: "primary key" }]);
    const id = { name: "id", table: "users", dataType: "bigint", isPrimaryKey: true, isNullable: false, comment: "primary key" };
    await expect(store.listCompletionColumns(config.id, "app", "users")).resolves.toMatchObject([id]);
    await vi.waitFor(() => expect(saveSchemaCache).toHaveBeenCalled());
    const saved = saveSchemaCache.mock.calls.find(([key]) => key === completionColumnsCacheKey(config.id, "app", "users"))?.[1];
    expect(decodeCompletionColumnsCache(saved)).toMatchObject({ table: "users", columns: [id] });
  });

  it("shares complete column details between cold prefix and ordinary completion", async () => {
    const { store, config } = await storeWithConnection();
    getColumns.mockResolvedValue([
      { name: "email", data_type: "varchar", character_maximum_length: 80, is_primary_key: true, is_nullable: false },
      { name: "amount", data_type: "decimal", numeric_precision: 12, numeric_scale: 2, is_nullable: true },
    ]);
    const email = { name: "email", dataType: "varchar", displayDataType: "varchar(80)", isPrimaryKey: true, isNullable: false };
    await expect(store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "em")).resolves.toMatchObject([email]);
    await expect(store.listCompletionColumns(config.id, "app", "users")).resolves.toMatchObject([email, { name: "amount", displayDataType: "decimal(12,2)", isNullable: true }]);
    expect(getColumns).toHaveBeenCalledTimes(1);
  });

  it("keeps PostgreSQL schema and nullability when completing a qualified prefix", async () => {
    const { store, config } = await storeWithConnection("postgres");
    getColumns.mockResolvedValue([{ name: "id", data_type: "integer", is_primary_key: true, is_nullable: false }]);
    await expect(store.listCompletionColumnsByPrefix(config.id, "app", "users", "public", "id")).resolves.toMatchObject([{ name: "id", schema: "public", isPrimaryKey: true, isNullable: false }]);
  });

  it("uses the schema resolved by PostgreSQL search_path for an unqualified prefix", async () => {
    const { store, config } = await storeWithConnection("postgres");
    completionAssistantSearch.mockResolvedValue({
      candidates: [{ kind: "column", parent_name: "users", parent_schema: "tenant", name: "id", data_type: "integer" }],
      incomplete: false,
      fallback_used: false,
    });
    getColumns.mockResolvedValue([{ name: "id", data_type: "integer", is_primary_key: true, is_nullable: false }]);
    const columns = await store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "id");
    expect(getColumns.mock.calls[0]?.slice(0, 4)).toEqual([config.id, "app", "tenant", "users"]);
    expect(columns).toMatchObject([{ name: "id", schema: "tenant", isPrimaryKey: true, isNullable: false }]);
    expect(store.lookupLocalCompletionColumnsByPrefix(config.id, "app", "users", "tenant", "id")).toEqual(columns);
    expect(store.lookupLocalCompletionColumnsByPrefix(config.id, "app", "users", "public", "id")).toEqual([]);
  });

  it("falls back to full-filter fuzzy table metadata before 2-char relaxation for SAP HANA schema-qualified completion (#16950)", async () => {
    listTables.mockImplementation(async (_connectionId: string, _database: string, schema: string, filter?: string) => {
      if (schema === "SAPHANADB" && filter === "ZMESS") {
        return [{ name: "ZMEST_MESSAGE", table_type: "TABLE", comment: "SAP HANA message table" }];
      }
      return [];
    });

    const { store } = await storeWithConnection("saphana");
    const tables = await store.listCompletionTables("hana-1", "", "ZMESS", 200, "SAPHANADB");

    expect(completionAssistantSearch.mock.calls.map(([request]) => (request as { match_mode?: string }).match_mode)).toEqual(["prefix", "contains"]);
    expect(listTables).toHaveBeenCalledOnce();
    expect(listTables).toHaveBeenCalledWith("hana-1", "", "SAPHANADB", "ZMESS", 600);
    expect(tables).toEqual([expect.objectContaining({ name: "ZMEST_MESSAGE", schema: "SAPHANADB", type: "table" })]);
    expect(store.lookupLocalCompletionTables("hana-1", "", "zmess", 20, "saphanadb").map((table) => table.name)).toEqual(["ZMEST_MESSAGE"]);
  });

  it("ranks fuzzy matches ahead of alphabetical truncation when relaxed metadata fallback exceeds limit (#16950)", async () => {
    listTables.mockImplementation(async (_connectionId: string, _database: string, _schema: string, filter?: string) => {
      if (filter === "ZMESS") return [];
      if (filter === "ZM") {
        return [...Array.from({ length: 15 }, (_, index) => ({ name: `AZM_NOISE_${String(index).padStart(2, "0")}`, table_type: "TABLE", comment: null })), { name: "ZMEST_MESSAGE", table_type: "TABLE", comment: null }];
      }
      return [];
    });

    const { store } = await storeWithConnection("saphana");
    const tables = await store.listCompletionTables("hana-1", "", "ZMESS", 5, "SAPHANADB");

    expect(listTables.mock.calls.map((call) => call[3])).toEqual(["ZMESS", "ZM"]);
    expect(tables).toHaveLength(5);
    expect(tables[0]).toMatchObject({ name: "ZMEST_MESSAGE", schema: "SAPHANADB" });
  });

  it("does not repeat a failed full-filter verification before relaxing the HANA mask", async () => {
    const { store, config } = await storeWithConnection("saphana");
    listTables.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce([{ name: "ZMEST_MESSAGE", table_type: "TABLE" }]);

    const tables = await store.listCompletionTables(config.id, "", "ZMESS", 5, "SAPHANADB", false, undefined, undefined, { verifySchemaMetadata: true });

    expect(listTables.mock.calls).toEqual([
      [config.id, "", "SAPHANADB", "ZMESS", 5],
      [config.id, "", "SAPHANADB", "ZM", 15],
    ]);
    expect(tables).toMatchObject([{ name: "ZMEST_MESSAGE", schema: "SAPHANADB" }]);
  });

  it("retries an invalidated two-character HANA lookup without indexing stale metadata", async () => {
    const { store, config } = await storeWithConnection("saphana");
    listTables
      .mockImplementationOnce(async () => {
        store.invalidateCompletionTableCache(config.id, "", "Z_OLD_MESSAGE", "SAPHANADB");
        return [{ name: "Z_OLD_MESSAGE", table_type: "TABLE" }];
      })
      .mockResolvedValueOnce([{ name: "Z_NEW_MESSAGE", table_type: "TABLE" }]);

    const tables = await store.listCompletionTables(config.id, "", "ZM", 5, undefined, false, "SAPHANADB");

    expect(listTables.mock.calls).toEqual([
      [config.id, "", "SAPHANADB", "ZM", 15],
      [config.id, "", "SAPHANADB", "ZM", 15],
    ]);
    expect(tables).toMatchObject([{ name: "Z_NEW_MESSAGE", schema: "SAPHANADB" }]);
    expect(store.lookupLocalCompletionTables(config.id, "", "ZM", 5, "SAPHANADB")).toEqual(tables);
  });

  it("does not merge globally indexed PostgreSQL tables back into a cached search_path lookup", async () => {
    const { store, config } = await storeWithConnection("postgres");
    completionAssistantSearch.mockResolvedValue({ candidates: [{ kind: "table", name: "users", schema: "Tenant" }], incomplete: false, fallback_used: false });
    await store.listCompletionTables(config.id, "app", "users", 20);
    completionAssistantSearch.mockResolvedValue({ candidates: [{ kind: "table", name: "users", schema: "tenant" }], incomplete: false, fallback_used: false });
    await store.listCompletionTables(config.id, "app", "users", 20, "tenant");
    expect(store.lookupLocalCompletionTables(config.id, "app", "users", 20, "Tenant")).toMatchObject([{ schema: "Tenant" }]);
    expect(store.lookupLocalCompletionTables(config.id, "app", "users", 20, "tenant")).toMatchObject([{ schema: "tenant" }]);
    expect(await store.listCompletionTables(config.id, "app", "users", 20)).toMatchObject([{ schema: "Tenant" }]);
  });

  it("rejects fallback relations before populating PostgreSQL full, prefix and persisted caches", async () => {
    const { store, config, fingerprint } = await storeWithConnection("postgres");
    const key = completionColumnsCacheKey(config.id, "app", "users", "tenant");
    // A previous version could save a fallback result with the requested schema stamped on it.
    persisted.set(key, encodeCompletionColumnsCache(fingerprint, "users", "tenant", undefined, [{ name: "wrong", table: "users", schema: "tenant" }]));
    getColumns.mockResolvedValueOnce([{ name: "id_wrong", resolved_schema: "Tenant", resolved_table: "users" }]).mockResolvedValueOnce([{ name: "id_wrong", resolved_schema: "tenant", resolved_table: "Users" }]);
    await expect(store.listCompletionColumnsByPrefix(config.id, "app", "users", "tenant", "id")).resolves.toEqual([]);
    await expect(store.listCompletionColumns(config.id, "app", "users", "tenant")).resolves.toEqual([]);
    expect(getColumns).toHaveBeenCalledTimes(2);
    expect(store.lookupLocalCompletionColumns(config.id, "app", "users", "tenant")).toEqual([]);
    expect(store.lookupLocalCompletionColumnsByPrefix(config.id, "app", "users", "tenant", "id")).toEqual([]);
    expect(saveSchemaCache).not.toHaveBeenCalled();
    getColumns.mockResolvedValueOnce([{ name: "id", resolved_schema: "tenant", resolved_table: "users" }]);
    await expect(store.listCompletionColumns(config.id, "app", "Users", "tenant", { tableQuoted: false })).resolves.toMatchObject([{ name: "id", table: "users" }]);
    expect(getColumns.mock.calls[2]?.[3]).toBe("users");
    expect(store.lookupLocalCompletionColumns(config.id, "app", "Users", "tenant")).toEqual([]);
    await vi.waitFor(() => expect(decodeCompletionColumnsCache(persisted.get(key))?.columns[0]?.name).toBe("id"));
  });

  it("does not overwrite verified PostgreSQL columns with another schema during refresh", async () => {
    const { store, config } = await storeWithConnection("postgres");
    getColumns.mockResolvedValueOnce([{ name: "id", data_type: "integer" }]).mockResolvedValueOnce([{ name: "id_wrong", resolved_schema: "tenant", resolved_table: "users" }]);
    const prefix = await store.listCompletionColumnsByPrefix(config.id, "app", "users", "Tenant", "id");
    await expect(store.listCompletionColumns(config.id, "app", "users", "Tenant", { schemaQuoted: true }, undefined, { forceRefresh: true })).resolves.toEqual([]);
    expect(prefix).toMatchObject([{ name: "id", schema: "Tenant" }]);
    expect(store.lookupLocalCompletionColumns(config.id, "app", "users", "Tenant")).toEqual(prefix);
    expect(saveSchemaCache).toHaveBeenCalledTimes(1);
  });

  it("keeps OpenTenBase uppercase folding confined to unquoted references", async () => {
    const { store, config } = await storeWithConnection("postgres");
    store.connections = [{ ...config, driver_profile: "opentenbase" }];
    getColumns.mockResolvedValue([{ name: "ID", resolved_schema: "TENANT", resolved_table: "USERS" }]);
    await expect(store.listCompletionColumns(config.id, "app", "users", "tenant", { tableQuoted: false, schemaQuoted: false })).resolves.toMatchObject([{ name: "ID" }]);
    await expect(store.listCompletionColumns(config.id, "app", "users", "tenant", { tableQuoted: false, schemaQuoted: true })).resolves.toEqual([]);
    await expect(store.listCompletionColumns(config.id, "app", "users", "tenant", { tableQuoted: true, schemaQuoted: false })).resolves.toEqual([]);
  });

  it("distinguishes failed and truncated search_path lookups from confirmed absence", async () => {
    const { store, config } = await storeWithConnection("postgres");
    const lookup = () => store.listCompletionTables(config.id, "app", "users", 20, undefined, false, undefined, undefined, { requireComplete: true });
    completionAssistantSearch.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({ candidates: [], incomplete: true, fallback_used: false });
    await expect(lookup()).rejects.toThrow("timeout");
    await expect(lookup()).rejects.toThrow("incomplete");
    await expect(lookup()).resolves.toEqual([]);
  });

  it("isolates physical PostgreSQL schemas across snapshots, full loads and in-place prefix refreshes", async () => {
    const { store, config, fingerprint } = await storeWithConnection("postgres");
    const lowerKey = completionColumnsCacheKey(config.id, "app", "users", "tenant");
    const mixedKey = completionColumnsCacheKey(config.id, "app", "users", "Tenant", undefined, { schemaQuoted: true });
    persisted.set(lowerKey, encodeCompletionColumnsCache(fingerprint, "users", "tenant", undefined, [{ name: "wrong", table: "users", schema: "Tenant" }]));
    getColumns.mockResolvedValueOnce([{ name: "id", data_type: "integer", is_nullable: true }]).mockResolvedValueOnce([{ name: "id", data_type: "bigint", is_primary_key: true, is_nullable: false }]);
    const lower = await store.listCompletionColumns(config.id, "app", "users", "tenant");
    const lowerPrefix = await store.listCompletionColumnsByPrefix(config.id, "app", "users", "tenant", "id");
    const mixedPrefix = await store.listCompletionColumnsByPrefix(config.id, "app", "users", "Tenant", "id");
    expect(getColumns).toHaveBeenCalledTimes(2);
    expect(lower).toMatchObject([{ schema: "tenant", name: "id", dataType: "integer" }]);
    expect(mixedPrefix).toMatchObject([{ schema: "Tenant", dataType: "bigint", isPrimaryKey: true }]);
    expect(store.lookupLocalCompletionColumns(config.id, "app", "users", "Tenant")).toEqual(mixedPrefix);
    expect(store.lookupLocalCompletionColumnsByPrefix(config.id, "app", "users", "Tenant", "id", undefined, { schemaQuoted: true })).toEqual(mixedPrefix);
    await vi.waitFor(() => expect(persisted.has(mixedKey)).toBe(true));
    expect(decodeCompletionColumnsCache(persisted.get(lowerKey))?.columns).toEqual(lower);
    expect(decodeCompletionColumnsCache(persisted.get(mixedKey))?.columns).toEqual(mixedPrefix);
    getColumns.mockResolvedValueOnce([{ name: "id_new", data_type: "text" }]);
    await store.listCompletionColumns(config.id, "app", "users", "Tenant", { schemaQuoted: true }, undefined, { forceRefresh: true });
    expect(mixedPrefix.map((column) => column.name)).toEqual(["id_new"]);
    expect(lowerPrefix.map((column) => column.name)).toEqual(["id"]);
    expect(lower[0]?.dataType).toBe("integer");
    store.invalidateCompletionTableCache(config.id, "app", "users", "Tenant");
    expect(store.lookupLocalCompletionColumns(config.id, "app", "users", "Tenant")).toEqual([]);
    expect(store.lookupLocalCompletionColumns(config.id, "app", "users", "tenant")).toEqual(lower);
    expect(store.lookupLocalCompletionColumnsByPrefix(config.id, "app", "users", "tenant", "id")).toEqual(lowerPrefix);
    expect(persisted.has(lowerKey)).toBe(true);
  });

  it("isolates mixed-case PostgreSQL search_path schemas from lowercase column caches", async () => {
    const { store, config } = await storeWithConnection("postgres");
    getColumns.mockResolvedValueOnce([{ name: "id", data_type: "integer", is_nullable: true }]).mockResolvedValueOnce([{ name: "id", data_type: "bigint", is_primary_key: true, is_nullable: false }]);
    const lower = await store.listCompletionColumnsByPrefix(config.id, "app", "users", "tenant", "id");
    completionAssistantSearch.mockResolvedValue({
      candidates: [{ kind: "column", parent_name: "users", parent_schema: "Tenant", name: "id" }],
      incomplete: false,
      fallback_used: false,
    });
    const mixed = await store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "id");
    const quoted = { schemaQuoted: true };
    expect(lower).toMatchObject([{ schema: "tenant", dataType: "integer", isNullable: true }]);
    expect(mixed).toMatchObject([{ schema: "Tenant", dataType: "bigint", isPrimaryKey: true, isNullable: false }]);
    expect(store.lookupLocalCompletionColumns(config.id, "app", "users", "tenant")).toEqual(lower);
    expect(store.lookupLocalCompletionColumnsByPrefix(config.id, "app", "users", "Tenant", "id", undefined, quoted)).toEqual(mixed);
    const lowerKey = completionColumnsCacheKey(config.id, "app", "users", "tenant");
    const mixedKey = completionColumnsCacheKey(config.id, "app", "users", "Tenant", undefined, quoted);
    await vi.waitFor(() => expect(persisted.has(mixedKey)).toBe(true));
    expect(decodeCompletionColumnsCache(persisted.get(lowerKey))?.columns).toEqual(lower);
    expect(decodeCompletionColumnsCache(persisted.get(mixedKey))?.columns).toEqual(mixed);
  });

  it("keeps SQL Server temporary table candidates without inventing nullability", async () => {
    const { store, config } = await storeWithConnection("sqlserver");
    completionAssistantSearch.mockResolvedValue({ candidates: [{ kind: "column", name: "id", data_type: "int" }], incomplete: false, fallback_used: false });
    const columns = await store.listCompletionColumns(config.id, "app", "#users", "dbo");
    expect(columns).toMatchObject([{ name: "id", table: "#users" }]);
    expect(columns[0]?.isNullable).toBeUndefined();
    expect(getColumns).not.toHaveBeenCalled();
  });

  it("refreshes key details for a prefix added after the snapshot", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    persisted.set(completionColumnsCacheKey(config.id, "app", "users"), encodeCompletionColumnsCache(fingerprint, "users", undefined, undefined, [{ name: "name", table: "users" }]));
    completionAssistantSearch.mockResolvedValue({ candidates: [{ kind: "column", name: "id", data_type: "bigint" }], incomplete: false, fallback_used: false });
    getColumns.mockResolvedValue([{ name: "id", data_type: "bigint", is_primary_key: true, is_nullable: false }]);
    await expect(store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "id")).resolves.toMatchObject([{ name: "id", isPrimaryKey: true, isNullable: false }]);
  });

  it("refilters all refreshed columns when a stale snapshot triggers a truncated prefix probe", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    persisted.set(completionColumnsCacheKey(config.id, "app", "users"), encodeCompletionColumnsCache(fingerprint, "users", undefined, undefined, [{ name: "name", table: "users" }]));
    const added = Array.from({ length: 150 }, (_, i) => ({ name: `ext_${i}`, data_type: "integer", is_nullable: false }));
    completionAssistantSearch.mockResolvedValue({
      candidates: added.slice(0, 128).map(({ name }) => ({ kind: "column", name })),
      incomplete: true,
      fallback_used: false,
    });
    getColumns.mockResolvedValue([{ name: "name", data_type: "varchar" }, ...added]);
    const columns = await store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "ext_");
    expect(columns.map((column) => column.name)).toEqual(added.map((column) => column.name));
    expect(store.lookupLocalCompletionColumnsByPrefix(config.id, "app", "users", undefined, "ext_149")).toMatchObject([{ name: "ext_149", isNullable: false }]);
  });

  it("answers a persisted prefix immediately and revalidates once per session", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    persisted.set(
      completionColumnsCacheKey(config.id, "app", "users"),
      encodeCompletionColumnsCache(fingerprint, "users", undefined, undefined, [
        { name: "id", table: "users", dataType: "bigint" },
        { name: "email", table: "users", dataType: "varchar" },
      ]),
    );
    getColumns.mockResolvedValue([
      { name: "id", data_type: "bigint", is_nullable: false },
      { name: "email", data_type: "varchar", is_nullable: true },
      { name: "email_verified", data_type: "boolean", is_nullable: true },
    ]);

    const snapshot = await store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "em");
    expect(snapshot).toEqual([{ name: "email", table: "users", dataType: "varchar" }]);
    await vi.waitFor(() => expect(getColumns).toHaveBeenCalledTimes(1));
    // Prefix slices derived from the full snapshot are refreshed in place too.
    expect(snapshot.map((column) => column.name)).toEqual(expect.arrayContaining(["email", "email_verified"]));
    await expect(store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "em")).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: "email" })]));
    expect(getColumns).toHaveBeenCalledTimes(1);
  });

  it("hydrates table names into the local index after a restart", async () => {
    const { store, config } = await storeWithConnection();
    store.savePersistedCompletionTables(
      config.id,
      "app",
      undefined,
      undefined,
      [
        { name: "users", type: "table" },
        { name: "orders", type: "table" },
      ],
      true,
    );
    await vi.waitFor(() => expect(saveSchemaCache).toHaveBeenCalled());
    expect(persisted.has(completionTablesCacheKey(config.id, "app"))).toBe(true);

    setActivePinia(createPinia());
    const restarted = useConnectionStore();
    restarted.connections = [config];
    const loaded = await restarted.loadPersistedCompletionTables(config.id, "app");
    expect(loaded?.tables.map((table) => table.name)).toEqual(["users", "orders"]);
    expect(restarted.lookupLocalCompletionTables(config.id, "app", "use").map((table) => table.name)).toEqual(["users"]);
  });

  it("deletes persisted metadata on a real invalidation but keeps it across disconnect", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    persisted.set(completionTablesCacheKey(config.id, "app"), { version: 1, capturedAt: Date.now(), connectionFingerprint: fingerprint, complete: true, tables: [{ name: "users" }] });

    await store.loadPersistedCompletionTables(config.id, "app");
    store.invalidateCompletionCache(config.id, "app", { preservePersisted: true });
    expect(store.lookupLocalCompletionTables(config.id, "app")).toEqual([]);
    await store.loadPersistedCompletionTables(config.id, "app");
    expect(store.lookupLocalCompletionTables(config.id, "app")).toMatchObject([{ name: "users" }]);
    expect(deleteSchemaCachePrefix).not.toHaveBeenCalled();
    expect(persisted.size).toBe(1);

    store.invalidateCompletionCache(config.id, "app");
    await vi.waitFor(() => expect(deleteSchemaCachePrefix).toHaveBeenCalledWith(completionCachePrefixForDatabase(config.id, "app")));
    expect(persisted.size).toBe(0);
  });

  it("does not restore old completion metadata while a prefix deletion is pending", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    const cacheKey = completionTablesCacheKey(config.id, "app");
    persisted.set(cacheKey, { version: 1, capturedAt: Date.now(), connectionFingerprint: fingerprint, complete: true, tables: [{ name: "old_table" }] });
    let allowDelete!: () => void;
    const deletionGate = new Promise<void>((resolve) => {
      allowDelete = resolve;
    });
    deleteSchemaCachePrefix.mockImplementationOnce(async () => {
      await deletionGate;
      persisted.delete(cacheKey);
    });

    store.invalidateCompletionCache(config.id, "app");
    expect(await store.loadPersistedCompletionTables(config.id, "app")).toBeNull();
    expect(loadSchemaCache).not.toHaveBeenCalled();
    expect(store.lookupLocalCompletionTables(config.id, "app", "old")).toEqual([]);
    expect(persisted.has(cacheKey)).toBe(true);

    store.savePersistedCompletionTables(config.id, "app", undefined, undefined, [{ name: "new_table", type: "table" }], true);
    expect(saveSchemaCache).not.toHaveBeenCalled();
    allowDelete();
    await vi.waitFor(() => expect(persisted.get(cacheKey)).toMatchObject({ tables: [{ name: "new_table" }] }));
  });

  it("serves persisted Mongo fields and indexes offline, then revalidates once after login", async () => {
    const store = useConnectionStore();
    const config = { ...mongoConnection(), save_password: false };
    store.connections = [config];
    const fingerprint = quickOpenMetadataConnectionFingerprint(config);
    persisted.set(mongoCompletionFieldsCacheKey(config.id, "app", "users"), encodeMongoCompletionFieldsCache(fingerprint, "users", [{ name: "email", type: "string" }]));
    persisted.set(mongoCompletionIndexesCacheKey(config.id, "app", "users"), encodeMongoCompletionIndexesCache(fingerprint, "users", [{ name: "_id_", keyPattern: "{ _id: 1 }" }]));

    await expect(store.listMongoCompletionFields(config.id, "app", "users")).resolves.toEqual([{ name: "email", type: "string" }]);
    await expect(store.listMongoCompletionIndexes(config.id, "app", "users")).resolves.toEqual([{ name: "_id_", keyPattern: "{ _id: 1 }" }]);
    expect(mongoAggregateDocuments).not.toHaveBeenCalled();
    expect(mongoListIndexSpecs).not.toHaveBeenCalled();

    store.connectedIds.add(config.id);
    await store.listMongoCompletionFields(config.id, "app", "users");
    await store.listMongoCompletionIndexes(config.id, "app", "users");
    await vi.waitFor(() => expect(mongoAggregateDocuments).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(mongoListIndexSpecs).toHaveBeenCalledTimes(1));

    await expect(store.listMongoCompletionFields(config.id, "app", "users")).resolves.toEqual([{ name: "email", type: "string" }]);
    await expect(store.listMongoCompletionIndexes(config.id, "app", "users")).resolves.toEqual([{ name: "_id_", keyPattern: "{ _id: 1 }" }]);
    expect(mongoAggregateDocuments).toHaveBeenCalledTimes(1);
    expect(mongoListIndexSpecs).toHaveBeenCalledTimes(1);
  });

  it("ignores display-name and password changes when validating a persisted snapshot", async () => {
    const { store, config } = await storeWithConnection();
    store.savePersistedCompletionTables(config.id, "app", undefined, undefined, [{ name: "users", type: "table" }], true);
    await vi.waitFor(() => expect(saveSchemaCache).toHaveBeenCalled());

    const renamed = { ...config, name: "Renamed", password: "rotated-password" };
    setActivePinia(createPinia());
    const restarted = useConnectionStore();
    restarted.connections = [renamed];
    const loaded = await restarted.loadPersistedCompletionTables(config.id, "app");
    expect(loaded?.tables.map((table) => table.name)).toEqual(["users"]);
  });

  it("invalidates a persisted column row through a differently-cased table name", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    const lowerKey = completionColumnsCacheKey(config.id, "app", "orders");
    persisted.set(lowerKey, encodeCompletionColumnsCache(fingerprint, "orders", undefined, undefined, [{ name: "id", table: "orders" }]));

    store.invalidateCompletionTableCache(config.id, "app", "Orders");

    await vi.waitFor(() => expect(deleteSchemaCachePrefix).toHaveBeenCalledWith(completionColumnsCacheKeyPrefix(config.id, "app", "orders")));
    expect(persisted.has(lowerKey)).toBe(false);
  });

  it("drops the persisted column scope when a table is invalidated", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    const columnKey = completionColumnsCacheKey(config.id, "app", "users");
    persisted.set(columnKey, encodeCompletionColumnsCache(fingerprint, "users", undefined, undefined, [{ name: "id", table: "users" }]));

    store.invalidateCompletionTableCache(config.id, "app", "users");
    await vi.waitFor(() => expect(deleteSchemaCachePrefix).toHaveBeenCalledWith(completionColumnsCacheKeyPrefix(config.id, "app", "users")));
    expect(persisted.has(columnKey)).toBe(false);
  });

  it("updates every editor that asked for the same prefix during revalidation", async () => {
    const { store, config, fingerprint } = await storeWithConnection();
    persisted.set(completionColumnsCacheKey(config.id, "app", "users"), encodeCompletionColumnsCache(fingerprint, "users", undefined, undefined, [{ name: "email", table: "users" }]));
    let release!: (rows: unknown[]) => void;
    getColumns.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = await store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "em");
    const second = await store.listCompletionColumnsByPrefix(config.id, "app", "users", undefined, "em");
    release([{ name: "email" }, { name: "email_verified" }]);
    await vi.waitFor(() => expect(saveSchemaCache).toHaveBeenCalled());
    expect(second.map((c) => c.name)).toContain("email_verified");
    expect(first.map((c) => c.name)).toContain("email_verified");
  });

  it("discards a Mongo snapshot that finishes loading after disconnection", async () => {
    const store = useConnectionStore();
    const config = mongoConnection();
    store.connections = [config];
    store.connectedIds.add(config.id);
    let release!: (snapshot: unknown) => void;
    loadSchemaCache.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const pending = store.listMongoCompletionFields(config.id, "app", "users");
    store.connectedIds.delete(config.id);
    store.invalidateCompletionCache(config.id, undefined, { preservePersisted: true });
    release(encodeMongoCompletionFieldsCache(quickOpenMetadataConnectionFingerprint(config), "users", [{ name: "stale" }]));
    await expect(pending).resolves.toEqual([]);
    expect(mongoAggregateDocuments).not.toHaveBeenCalled();
  });

  it("retries Mongo revalidation on the next request after a failed refresh", async () => {
    const store = useConnectionStore();
    const config = mongoConnection();
    store.connections = [config];
    store.connectedIds.add(config.id);
    persisted.set(mongoCompletionIndexesCacheKey(config.id, "app", "users"), encodeMongoCompletionIndexesCache(quickOpenMetadataConnectionFingerprint(config), "users", [{ name: "old" }]));
    mongoListIndexSpecs.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue([{ name: "new", keys: [] }]);
    await store.listMongoCompletionIndexes(config.id, "app", "users");
    await vi.waitFor(() => expect(mongoListIndexSpecs).toHaveBeenCalledTimes(1));
    await store.listMongoCompletionIndexes(config.id, "app", "users");
    await vi.waitFor(() => expect(mongoListIndexSpecs).toHaveBeenCalledTimes(2), { timeout: 250 });
  });
});
