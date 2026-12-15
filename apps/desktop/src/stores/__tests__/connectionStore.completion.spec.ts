import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSqlCompletionContext } from "@/lib/sql/sqlCompletion";
import { filterSchemaNamesForConnection } from "@/lib/database/visibleDatabases";
import type { ConnectionConfig, TreeNode } from "@/types/database";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function postgresConnection(): ConnectionConfig {
  return {
    id: "pg-1",
    name: "Postgres",
    db_type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    username: "postgres",
    password: "",
    database: "app",
    read_only: false,
  } as ConnectionConfig;
}

function spannerConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "spanner-1",
    name: "Cloud Spanner",
    db_type: "spanner",
    host: "spanner.googleapis.com",
    port: 443,
    username: "",
    database: "projects/test-project/instances/test-instance/databases/app",
  } as ConnectionConfig;
}

function mysqlConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "mysql-1",
    name: "MySQL",
    db_type: "mysql",
    port: 3306,
    username: "root",
  } as ConnectionConfig;
}

function redisConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "redis-1",
    name: "Redis",
    db_type: "redis",
    port: 6379,
    database: "0",
  } as ConnectionConfig;
}

function oracleConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "oracle-1",
    name: "Oracle 11g",
    db_type: "oracle",
    port: 1521,
    username: "APP",
    database: "ORCL",
  } as ConnectionConfig;
}

function jdbcOracleConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "jdbc-oracle-1",
    name: "Oracle via JDBC",
    db_type: "jdbc",
    port: 1521,
    username: "APP",
    database: "ORCL",
    connection_string: "jdbc:oracle:thin:@127.0.0.1:1521/ORCL",
  } as ConnectionConfig;
}

function oceanBaseOracleConnection(): ConnectionConfig {
  return {
    ...oracleConnection(),
    id: "oceanbase-oracle-1",
    name: "OceanBase Oracle",
    db_type: "oceanbase-oracle",
    database: "OBORCL",
  } as ConnectionConfig;
}

function sapHanaConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "hana-1",
    name: "SAP HANA",
    db_type: "saphana",
    port: 30015,
    username: "SYSTEM",
    database: "",
  } as ConnectionConfig;
}

function sqlServerConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "sqlserver-1",
    name: "SQL Server",
    db_type: "sqlserver",
    port: 1433,
    username: "sa",
    database: "app",
  } as ConnectionConfig;
}

function damengConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "dameng-1",
    name: "Dameng",
    db_type: "dameng",
    port: 5236,
    username: "dbx_test",
    database: "",
  } as ConnectionConfig;
}

function db2Connection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "db2-1",
    name: "DB2",
    db_type: "db2",
    port: 50000,
    username: "DBX_TEST",
    database: "",
  } as ConnectionConfig;
}

function dorisConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "doris-1",
    name: "Doris",
    db_type: "doris",
    port: 9030,
    username: "root",
    database: "sales",
  } as ConnectionConfig;
}

function tdengineConnection(): ConnectionConfig {
  return {
    ...postgresConnection(),
    id: "tdengine-1",
    name: "TDengine",
    db_type: "tdengine",
    port: 6041,
    username: "root",
    database: "issue_5685",
  } as ConnectionConfig;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("connectionStore completion assistant", () => {
  it.each([["routine", "sequence"], ["function", "sequence"], ["sequence"]] as const)("preserves requested OceanBase sequence candidates for %j", async (...objectKinds) => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({ candidates: [{ name: "ORDER_SEQ", kind: "sequence", schema: "APP" }], incomplete: false, fallback_used: false });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn(), completionAssistantSearch }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");
    expect(await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "ORDER", 20, "APP", undefined, false, "APP", [...objectKinds])).toEqual([expect.objectContaining({ name: "ORDER_SEQ", type: "sequence", schema: "APP" })]);
  });
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("retains only PUBLIC synonyms from listTables metadata for an unqualified Oracle lookup", async () => {
    const listTables = vi.fn().mockResolvedValue([
      { name: "PUBLIC_ALIAS", table_type: "SYNONYM" },
      { name: "PUBLIC_TABLE", table_type: "TABLE" },
    ]);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn().mockResolvedValue(undefined), listTables }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");
    await store.listCompletionTables("oracle-1", "ORCL", "", undefined, "PUBLIC");
    expect(listTables).toHaveBeenCalledOnce();
    const matches = store.lookupLocalCompletionTables("oracle-1", "ORCL", "", 20, undefined, undefined, { schema: "A", includePublicSynonyms: true });
    expect(matches).toEqual([expect.objectContaining({ schema: "PUBLIC", name: "PUBLIC_ALIAS", tableType: "SYNONYM" })]);
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("%s scopes warm completion candidates before limiting and permits explicitly qualified hidden owners", async (dbType) => {
    const candidates = [
      { name: "A_OTHER", schema: "B", kind: "table", data_type: "TABLE" },
      { name: "A_SYSTEM", schema: "SYS", kind: "table", data_type: "TABLE" },
      { name: "Z_LOCAL", schema: "A", kind: "table", data_type: "TABLE" },
      { name: "PRIVATE_ALIAS", schema: "A", kind: "table", data_type: "SYNONYM" },
      { name: "PUBLIC_ALIAS", schema: "PUBLIC", kind: "table", data_type: "SYNONYM" },
      { name: "Z_LOCAL", schema: "PUBLIC", kind: "table", data_type: "SYNONYM" },
    ];
    const completionAssistantSearch = vi.fn().mockResolvedValue({ candidates, incomplete: false, fallback_used: false });
    const listTables = vi.fn().mockRejectedValue(new Error("metadata unavailable"));
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn().mockResolvedValue(undefined), completionAssistantSearch, listTables }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [{ ...oracleConnection(), db_type: dbType, visible_schemas: { ORCL: ["A"] } }];
    store.connectedIds.add("oracle-1");
    await store.listCompletionTables("oracle-1", "ORCL", "", 100, undefined, true, "A");
    const unknown = await store.listCompletionTables("oracle-1", "ORCL", "", 100, undefined, false);
    expect(unknown.map((table) => table.schema)).toEqual(["PUBLIC", "PUBLIC"]);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(1);
    const implicit = await store.listCompletionTables("oracle-1", "ORCL", "", 3, undefined, false, "A");
    expect(implicit.map((table) => [table.schema, table.name]).sort()).toEqual([
      ["A", "PRIVATE_ALIAS"],
      ["A", "Z_LOCAL"],
      ["PUBLIC", "PUBLIC_ALIAS"],
    ]);
    const explicit = await store.listCompletionTables("oracle-1", "ORCL", "", 100, "B", false, "A");
    expect(explicit.map((table) => [table.schema, table.name])).toEqual([["B", "A_OTHER"]]);
    const calls = completionAssistantSearch.mock.calls.length;
    expect(await store.listCompletionTables("oracle-1", "ORCL", "", 100, "B", false, "A")).toMatchObject(explicit);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(calls);
    expect(await store.listCompletionTables("oracle-1", "ORCL", "", 3, undefined, false, "A")).toMatchObject(implicit);
    completionAssistantSearch.mockRejectedValue(new Error("metadata timeout"));
    const fallback = await store.listCompletionTables("oracle-1", "ORCL", "AL", 100, undefined, false, "A");
    expect(fallback.map((table) => table.schema)).not.toContain("B");
    expect(fallback.map((table) => table.schema)).not.toContain("SYS");
    expect(fallback.map((table) => table.name).sort()).toEqual(["PRIVATE_ALIAS", "PUBLIC_ALIAS", "Z_LOCAL"]);
    listTables.mockResolvedValue([{ name: "UNVERIFIED_OWNER", table_type: "TABLE" }]);
    const quoted = await store.listCompletionTables("oracle-1", "ORCL", "", 100, "MixedOwner", false, "A", undefined, { oracleScope: { schema: "MixedOwner", includePublicSynonyms: false } });
    expect(quoted).toEqual([]);

    store.connectedIds.delete("oracle-1");
    const offline = await store.listCompletionTables("oracle-1", "ORCL", "", 101, undefined, false, "A", undefined, { allowConnection: false });
    expect(offline.map((table) => [table.schema, table.name]).sort()).toEqual([
      ["A", "PRIVATE_ALIAS"],
      ["A", "Z_LOCAL"],
      ["PUBLIC", "PUBLIC_ALIAS"],
    ]);
  });

  it("does not replace the active connection during a cold metadata search", async () => {
    const connectDb = vi.fn().mockResolvedValue("pg-1");
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "users", kind: "table", schema: "public", comment: "Application users" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      connectionDatabaseInfo: vi.fn().mockResolvedValue(null),
      connectionIdentifierQuote: vi.fn().mockResolvedValue('"'),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.activeConnectionId = "already-active";

    const tables = await store.listCompletionTables("pg-1", "app", "users", 20, undefined, true, undefined, undefined, { activateConnection: false });

    expect(connectDb).toHaveBeenCalledOnce();
    expect(store.connectedIds.has("pg-1")).toBe(true);
    expect(store.activeConnectionId).toBe("already-active");
    expect(tables).toEqual([{ name: "users", schema: "public", type: "table", detail: "→ Application users", comment: "Application users" }]);
  });

  it("serves the editor's schema-scoped local lookup from a warmed tab schema", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [
        { name: "users", kind: "table", schema: "public" },
        { name: "orders", kind: "table", schema: "public" },
      ],
      incomplete: false,
      fallback_used: false,
    });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn(),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    // What the editor prefetch now runs: a listing scoped to the tab schema.
    await store.listCompletionTables("pg-1", "app", "", 200, "public", false, "public", undefined, { activateConnection: false });

    // What table-name completion reads synchronously on the first keystroke.
    const localTables = store.lookupLocalCompletionTables("pg-1", "app", "", 200, "public");
    expect(localTables.map((table) => table.name)).toEqual(expect.arrayContaining(["users", "orders"]));
    // A schema outside the warmed scope must not inherit its tables.
    const otherSchemaTables = store.lookupLocalCompletionTables("pg-1", "app", "", 200, "analytics");
    expect(otherSchemaTables).toEqual([]);
  });
  it("preserves materialized view candidates from the remote completion catalog", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "daily_orders_mv", kind: "materialized_view", schema: "public" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn().mockResolvedValue(undefined), completionAssistantSearch }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    await expect(store.listCompletionTables("pg-1", "app", "daily_orders_mv", 20, "public")).resolves.toEqual([{ name: "daily_orders_mv", schema: "public", type: "materialized_view" }]);
  });

  it("does not connect when metadata search explicitly disallows connection activation", async () => {
    const connectDb = vi.fn().mockResolvedValue("pg-1");
    const completionAssistantSearch = vi.fn().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ connectDb, completionAssistantSearch }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];

    await expect(store.listCompletionTables("pg-1", "app", "users", 20, undefined, true, undefined, undefined, { activateConnection: false, allowConnection: false })).resolves.toEqual([]);
    expect(connectDb).not.toHaveBeenCalled();
    expect(completionAssistantSearch).not.toHaveBeenCalled();
  });

  it("falls back to the server COMMAND catalog when COMMAND DOCS is unsupported", async () => {
    const redisExecuteCommand = vi
      .fn()
      .mockRejectedValueOnce(new Error("unknown subcommand 'DOCS'"))
      .mockResolvedValueOnce({
        command: "COMMAND",
        safety: "allowed",
        value: [["get", 2, ["readonly"], 1, 1, 1, ["@read"], [], [], []]],
      });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      redisExecuteCommand,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [redisConnection()];
    store.connectedIds.add("redis-1");

    const docs = await store.listRedisCompletionCommandDocs("redis-1", "0");
    const cached = await store.listRedisCompletionCommandDocs("redis-1", "0");

    expect(redisExecuteCommand).toHaveBeenNthCalledWith(1, "redis-1", 0, "COMMAND DOCS");
    expect(redisExecuteCommand).toHaveBeenNthCalledWith(2, "redis-1", 0, "COMMAND");
    expect(redisExecuteCommand).toHaveBeenCalledTimes(2);
    expect(docs).toEqual([
      {
        name: "GET",
        summary: undefined,
        since: undefined,
        group: undefined,
        arity: 2,
        keySpecs: [{ beginSearch: { type: "index", index: 1 }, findKeys: { type: "range", lastKey: 0, keyStep: 1, limit: 0 } }],
      },
    ]);
    expect(cached).toEqual(docs);
  });

  it("merges COMMAND key positions into COMMAND DOCS metadata", async () => {
    const redisExecuteCommand = vi
      .fn()
      .mockResolvedValueOnce({
        command: "COMMAND DOCS",
        safety: "allowed",
        value: { get: { summary: "Returns a value.", arguments: [{ name: "key", type: "key" }] } },
      })
      .mockResolvedValueOnce({
        command: "COMMAND",
        safety: "allowed",
        value: [["get", 2, ["readonly"], 1, 1, 1, ["@read"], [], [], []]],
      });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      redisExecuteCommand,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [redisConnection()];
    store.connectedIds.add("redis-1");

    const docs = await store.listRedisCompletionCommandDocs("redis-1", "0");

    expect(docs[0]).toMatchObject({
      name: "GET",
      arity: 2,
      keySpecs: [{ beginSearch: { type: "index", index: 1 }, findKeys: { type: "range", lastKey: 0, keyStep: 1, limit: 0 } }],
    });
  });

  it("does not let an invalidated Redis metadata request overwrite fresh cache", async () => {
    const staleDocs = deferred<{ command: string; safety: string; value: unknown }>();
    const freshDocs = deferred<{ command: string; safety: string; value: unknown }>();
    let docsRequestCount = 0;
    const redisExecuteCommand = vi.fn((_connectionId: string, _database: number, command: string) => {
      if (command === "COMMAND DOCS") {
        docsRequestCount += 1;
        return docsRequestCount === 1 ? staleDocs.promise : freshDocs.promise;
      }
      return Promise.resolve({
        command: "COMMAND",
        safety: "allowed",
        value: [["get", 2, ["readonly"], 1, 1, 1, ["@read"], [], [], []]],
      });
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      redisExecuteCommand,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [redisConnection()];
    store.connectedIds.add("redis-1");

    const staleRequest = store.listRedisCompletionCommandDocs("redis-1", "0");
    await vi.waitFor(() => expect(redisExecuteCommand).toHaveBeenCalledTimes(1));
    store.invalidateCompletionCache("redis-1");
    const freshRequest = store.listRedisCompletionCommandDocs("redis-1", "0");
    freshDocs.resolve({ command: "COMMAND DOCS", safety: "allowed", value: { get: { summary: "fresh" } } });
    await expect(freshRequest).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: "GET", summary: "fresh" })]));

    staleDocs.resolve({ command: "COMMAND DOCS", safety: "allowed", value: { get: { summary: "stale" } } });
    await staleRequest;

    await expect(store.listRedisCompletionCommandDocs("redis-1", "0")).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: "GET", summary: "fresh" })]));
  });

  it("does not suggest binary Redis key displays that the command input cannot execute", async () => {
    const redisScanKeysBatch = vi.fn().mockResolvedValue({
      cursor: 0,
      keys: [
        { key_display: "plain", key_raw: "cGxhaW4=", key_type: "string", ttl: -1 },
        { key_display: String.raw`literal\\xAC`, key_raw: "bGl0ZXJhbFx4QUM=", key_type: "string", ttl: -1 },
        { key_display: "\\xac", key_raw: "rA==", key_type: "string", ttl: -1 },
      ],
      total_keys: 3,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      redisScanKeysBatch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [redisConnection()];
    store.connectedIds.add("redis-1");

    await expect(store.listRedisCompletionKeys("redis-1", "0")).resolves.toEqual(["plain", String.raw`literal\\xAC`]);
  });

  it("preserves TDengine stable type in completion metadata", async () => {
    const listTables = vi.fn().mockResolvedValue([
      { name: "test_tb", table_type: "STABLE", comment: null },
      { name: "ordinary_table", table_type: "TABLE", comment: null },
    ]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [tdengineConnection()];
    store.connectedIds.add("tdengine-1");

    const tables = await store.listCompletionTables("tdengine-1", "issue_5685");

    expect(tables).toEqual([
      { name: "test_tb", type: "table", tableType: "STABLE" },
      { name: "ordinary_table", type: "table" },
    ]);
  });

  it("deduplicates in-flight assistant table requests", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "accounts", kind: "table", schema: "public" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listSchemas: vi.fn().mockResolvedValue(["public"]),
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const [first, second] = await Promise.all([store.listCompletionTables("pg-1", "app", "acc", 20, "public"), store.listCompletionTables("pg-1", "app", "acc", 20, "public")]);

    // Both callers share one in-flight prefix lookup plus its widened substring lookup.
    expect(completionAssistantSearch.mock.calls.map(([request]) => (request as { match_mode?: string }).match_mode)).toEqual(["prefix", "contains"]);
    expect(first).toEqual(second);
    expect(first[0]).toMatchObject({ name: "accounts", schema: "public", type: "table" });
  });

  it("returns fallback metadata when assistant table search fails", async () => {
    const completionAssistantSearch = vi.fn().mockRejectedValue(new Error("assistant unavailable"));
    const listTables = vi.fn().mockResolvedValue([{ name: "accounts", table_type: "BASE TABLE", comment: "Customer accounts" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listSchemas: vi.fn().mockResolvedValue(["public"]),
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const tables = await store.listCompletionTables("pg-1", "app", "acc", 20, "public");

    expect(completionAssistantSearch).toHaveBeenCalledTimes(1);
    expect(listTables).toHaveBeenCalledWith("pg-1", "app", "public", "acc", 20);
    expect(tables).toEqual([{ name: "accounts", schema: "public", type: "table", detail: "→ Customer accounts", comment: "Customer accounts" }]);
  });

  it("verifies selected-schema tables when the completion index is stale", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [],
      incomplete: false,
      fallback_used: false,
    });
    const listTables = vi.fn().mockResolvedValue([{ name: "accounts", table_type: "BASE TABLE", comment: "Customer accounts" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listSchemas: vi.fn().mockResolvedValue(["reporting"]),
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const tables = await store.listCompletionTables("pg-1", "app", "accounts", 200, "reporting", false, "reporting", undefined, { verifySchemaMetadata: true });

    expect(completionAssistantSearch.mock.calls.map(([request]) => (request as { match_mode?: string }).match_mode)).toEqual(["prefix", "contains"]);
    expect(listTables).toHaveBeenCalledWith("pg-1", "app", "reporting", "accounts", 200);
    expect(tables).toEqual([{ name: "accounts", schema: "reporting", type: "table", detail: "→ Customer accounts", comment: "Customer accounts" }]);
  });

  it("widens a sparse prefix search with substring matches", async () => {
    const completionAssistantSearch = vi.fn(async (request: { match_mode?: string }) =>
      request.match_mode === "contains" ? { candidates: [{ name: "YY_SFXXMK", kind: "view", schema: "public" }], incomplete: false, fallback_used: false } : { candidates: [{ name: "SFXXMK", kind: "table", schema: "public" }], incomplete: false, fallback_used: false },
    );

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listSchemas: vi.fn().mockResolvedValue(["public"]),
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const tables = await store.listCompletionTables("pg-1", "app", "sfxxm", 200, "public");

    expect(completionAssistantSearch.mock.calls.map(([request]) => (request as { match_mode?: string }).match_mode)).toEqual(["prefix", "contains"]);
    expect(tables.map((table) => table.name)).toEqual(["SFXXMK", "YY_SFXXMK"]);
  });

  it("skips the substring lookup when the prefix search fills the result budget or the filter is short", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "accounts", kind: "table", schema: "public" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listSchemas: vi.fn().mockResolvedValue(["public"]),
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    await store.listCompletionTables("pg-1", "app", "acc", 1, "public");
    expect(completionAssistantSearch).toHaveBeenCalledTimes(1);

    await store.listCompletionTables("pg-1", "app", "ac", 200, "public");
    expect(completionAssistantSearch).toHaveBeenCalledTimes(2);
  });

  it("keeps schema-qualified local table completion scoped to the selected schema", async () => {
    const completionAssistantSearch = vi.fn().mockRejectedValue(new Error("assistant unavailable"));
    const listTables = vi.fn(async (_connectionId: string, _database: string, schema: string, filter: string) => {
      if (schema === "dim_game_base" && filter === "dim") {
        return [{ name: "dim_game", table_type: "BASE TABLE", comment: null }];
      }
      return [];
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listSchemas: vi.fn().mockResolvedValue(["dim_game_base", "dws_game_sdk_base"]),
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const dimTables = await store.listCompletionTables("pg-1", "app", "dim", 20, "dim_game_base");
    const dwsTables = store.lookupLocalCompletionTables("pg-1", "app", "d", 20, "dws_game_sdk_base");

    expect(dimTables).toEqual([{ name: "dim_game", schema: "dim_game_base", type: "table" }]);
    expect(dwsTables).toEqual([]);
  });

  it("preserves table filter casing for assistant searches", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "TEST_USERS", kind: "table", schema: "SYSDBA" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listSchemas: vi.fn().mockResolvedValue(["SYSDBA"]),
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const tables = await store.listCompletionTables("pg-1", "app", "TEST_", 20, "SYSDBA");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ mask: "TEST_", schema: "SYSDBA", parent_schema: "SYSDBA" }));
    expect(tables).toEqual([{ name: "TEST_USERS", schema: "SYSDBA", type: "table" }]);
  });

  it("scopes Oracle table completion to a qualified schema case-insensitively", async () => {
    const completionAssistantSearch = vi.fn(async (request: { schema?: string | null }) => ({
      candidates: request.schema?.toLowerCase() === "scott" ? [{ name: "EMP", kind: "table", schema: "SCOTT", data_type: "TABLE" }] : [],
      incomplete: false,
      fallback_used: false,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const tables = await store.listCompletionTables("oracle-1", "ORCL", "", 20, "scott", false, "APP");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "scott", parent_schema: "scott", global_search: false, mask: "" }));
    expect(tables).toEqual([expect.objectContaining({ name: "EMP", schema: "SCOTT", applyName: undefined, boost: 2400 })]);
    expect(store.lookupLocalCompletionTables("oracle-1", "ORCL", "", 20, "scott")).toEqual([expect.objectContaining({ name: "EMP", schema: "SCOTT", applyName: "EMP", boost: 2400 })]);
    expect(store.lookupLocalCompletionTables("oracle-1", "ORCL", "", 20, "scott", undefined, { schema: "SCOTT", includePublicSynonyms: false })).toEqual(tables);
  });

  it("lets an earlier table lookup finish while the schema choices are refreshed", async () => {
    let finishTables!: (value: { name: string; table_type: string; comment: null }[]) => void;
    const listTables = vi.fn(
      () =>
        new Promise<{ name: string; table_type: string; comment: null }[]>((resolve) => {
          finishTables = resolve;
        }),
    );
    const listSchemaInfos = vi.fn().mockResolvedValue([{ name: "public" }]);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn().mockResolvedValue(undefined), listTables, listSchemaInfos }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = { ...mysqlConnection(), one_time: true };
    store.connections = [connection];
    store.connectedIds.add(connection.id);
    const tableRevision = store.completionCacheRevision(connection.id, "app");
    const choiceRevision = store.schemaChoiceRevision(connection.id, "app");
    const pending = store.listCompletionTables(connection.id, "app");
    await vi.waitFor(() => expect(listTables).toHaveBeenCalledOnce());

    await expect(store.listNavigationSchemaChoices(connection.id, "app", true, true)).resolves.toEqual(["public"]);
    expect(store.schemaChoiceRevision(connection.id, "app")).toBeGreaterThan(choiceRevision);
    expect(store.completionCacheRevision(connection.id, "app")).toBe(tableRevision);
    finishTables([{ name: "orders", table_type: "TABLE", comment: null }]);

    await expect(pending).resolves.toEqual([expect.objectContaining({ name: "orders" })]);
    expect(store.lookupLocalCompletionTables(connection.id, "app").map((table) => table.name)).toEqual(["orders"]);
    expect(listTables).toHaveBeenCalledOnce();
  });

  it("reuses Oracle columns already read by the sidebar for a bare name in the same owner", async () => {
    const getColumns = vi.fn().mockResolvedValue([{ name: "EMPLOYEE_ID", data_type: "NUMBER", is_nullable: false }]);
    const completionAssistantSearch = vi.fn();
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      getColumns,
      listIndexes: vi.fn().mockResolvedValue([]),
      completionAssistantSearch,
    }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = oracleConnection();
    const columnGroupId = `${connection.id}:APP:APP:EMPLOYEES:__columns`;
    store.connections = [connection];
    store.connectedIds.add(connection.id);
    store.treeNodes = [{ id: columnGroupId, label: "Columns", type: "group-columns", connectionId: connection.id, database: "APP", schema: "APP", tableName: "EMPLOYEES", children: [] }];

    await store.loadColumns(connection.id, "APP", "EMPLOYEES", "APP", columnGroupId);

    expect(store.lookupLocalCompletionColumns(connection.id, "ORCL", "employees", "APP", undefined, { tableQuoted: false })).toEqual([expect.objectContaining({ name: "EMPLOYEE_ID", table: "EMPLOYEES", schema: "APP" })]);
    expect(store.lookupLocalCompletionColumns(connection.id, "ORCL", "employees", "OTHER", undefined, { tableQuoted: false })).toEqual([]);
    expect(store.lookupLocalCompletionColumns(connection.id, "ORCL", "employees", "APP", undefined, { tableQuoted: true })).toEqual([]);
    expect(getColumns).toHaveBeenCalledExactlyOnceWith(connection.id, "APP", "APP", "EMPLOYEES", undefined);
    expect(completionAssistantSearch).not.toHaveBeenCalled();
  });

  it("reconciles a non-empty filtered cache with a table added to the sidebar tree", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "REPORT_0001", kind: "table", schema: "APP" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const first = await store.listCompletionTables("oracle-1", "ORCL", "REPORT", 200, "APP");
    const assistantCallsBeforeSidebarLoad = completionAssistantSearch.mock.calls.length;
    store.treeNodes = [
      {
        id: "oracle-1:ORCL:APP:tables",
        label: "Tables",
        type: "group-tables",
        connectionId: "oracle-1",
        database: "ORCL",
        schema: "APP",
        children: [
          { id: "report-0001", label: "REPORT_0001", type: "table", connectionId: "oracle-1", database: "ORCL", schema: "APP" },
          { id: "report-1001", label: "REPORT_1001", type: "table", connectionId: "oracle-1", database: "ORCL", schema: "APP" },
          { id: "other-schema", label: "REPORT_1001", type: "table", connectionId: "oracle-1", database: "ORCL", schema: "OTHER" },
        ],
      },
    ] as TreeNode[];

    const merged = await store.listCompletionTables("oracle-1", "ORCL", "REPORT", 200, "APP");

    expect(first).toEqual([expect.objectContaining({ name: "REPORT_0001", schema: "APP" })]);
    expect(merged.map((table) => table.name)).toEqual(["REPORT_0001", "REPORT_1001"]);
    expect(merged.every((table) => table.schema === "APP")).toBe(true);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(assistantCallsBeforeSidebarLoad);
  });

  it("reconciles an empty filtered cache after the sidebar loads a late table", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const first = await store.listCompletionTables("oracle-1", "ORCL", "REPORT_1001", 200, "APP");
    const assistantCallsBeforeSidebarLoad = completionAssistantSearch.mock.calls.length;
    store.treeNodes = [
      {
        id: "oracle-1:ORCL:APP:tables",
        label: "Tables",
        type: "group-tables",
        connectionId: "oracle-1",
        database: "ORCL",
        schema: "APP",
        children: [{ id: "report-1001", label: "REPORT_1001", type: "table", connectionId: "oracle-1", database: "ORCL", schema: "APP" }],
      },
    ] as TreeNode[];

    const merged = await store.listCompletionTables("oracle-1", "ORCL", "REPORT_1001", 200, "APP");

    expect(first).toEqual([]);
    expect(merged).toEqual([expect.objectContaining({ name: "REPORT_1001", schema: "APP", type: "table" })]);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(assistantCallsBeforeSidebarLoad);
  });

  it("maps global Oracle tables with safe qualification and schema priority", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [
        { name: "DEPT_DICT", kind: "table", schema: "APP", data_type: "TABLE", comment: "Department dictionary" },
        { name: "DEPT_DICT", kind: "view", schema: "COMM", data_type: "VIEW", comment: "Department dictionary" },
        { name: "V_DEPT_DICT", kind: "view", schema: "SYS", data_type: "VIEW" },
        { name: "DEPT_DICT_ALIAS", kind: "table", schema: "PUBLIC", data_type: "SYNONYM" },
      ],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const tables = await store.listCompletionTables("oracle-1", "ORCL", "DEPT_D", 20, "APP", true);

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "APP", parent_schema: null, global_search: true, mask: "DEPT_D" }));
    expect(tables).toEqual([
      expect.objectContaining({ name: "DEPT_DICT", schema: "APP", detail: "APP · table  → Department dictionary", applyName: "DEPT_DICT", boost: 2400 }),
      expect.objectContaining({ name: "DEPT_DICT", schema: "COMM", detail: "COMM · view  → Department dictionary", applyName: "COMM.DEPT_DICT", boost: 0 }),
      expect.objectContaining({ name: "V_DEPT_DICT", schema: "SYS", applyName: "SYS.V_DEPT_DICT", boost: -1200 }),
      expect.objectContaining({ name: "DEPT_DICT_ALIAS", schema: "PUBLIC", applyName: "DEPT_DICT_ALIAS", detail: "PUBLIC · synonym", boost: 1200 }),
    ]);
  });

  it("maps global OceanBase Oracle tables with safe qualification and schema priority", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [
        { name: "ORDERS", kind: "table", schema: "DWD", data_type: "TABLE" },
        { name: "ORDERS", kind: "table", schema: "STAGING", data_type: "TABLE" },
      ],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");

    const tables = await store.listCompletionTables("oceanbase-oracle-1", "OBORCL", "ORD", 20, "DWD", true, "DWD");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "DWD", parent_schema: null, global_search: true, mask: "ORD" }));
    expect(tables).toEqual([expect.objectContaining({ name: "ORDERS", schema: "DWD", applyName: "ORDERS", boost: 2400 }), expect.objectContaining({ name: "ORDERS", schema: "STAGING", applyName: "STAGING.ORDERS", boost: 0 })]);
  });

  it("scopes OceanBase Oracle table completion when a schema qualifier is present", async () => {
    const completionAssistantSearch = vi.fn(async (request: { schema?: string | null; parent_schema?: string | null }) => ({
      candidates: request.parent_schema?.toLowerCase() === "staging" ? [{ name: "ORDERS", kind: "table", schema: "STAGING", data_type: "TABLE" }] : [],
      incomplete: false,
      fallback_used: false,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listTables: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");

    const tables = await store.listCompletionTables("oceanbase-oracle-1", "OBORCL", "", 20, "staging", false, "DWD");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "staging", parent_schema: "staging", global_search: false, mask: "" }));
    expect(tables).toEqual([expect.objectContaining({ name: "ORDERS", schema: "STAGING", applyName: undefined, boost: 2400 })]);
  });

  it("keeps quoted Oracle siblings distinct in the remote result and local index", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: ["FOO", "Foo"].map((name) => ({ name, kind: "table", schema: "HR", data_type: "TABLE" })),
      incomplete: false,
      fallback_used: false,
    });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listTables: vi.fn().mockResolvedValue([]),
    }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");
    const scope = { schema: "HR", includePublicSynonyms: false };
    const tables = await store.listCompletionTables("oracle-1", "ORCL", "FO", 20, "HR", false, "HR", undefined, { oracleScope: scope });
    expect(tables.map((table) => table.name).sort()).toEqual(["FOO", "Foo"]);
    const local = store.lookupLocalCompletionTables("oracle-1", "ORCL", "FO", 20, "HR", undefined, scope);
    expect(local.map((table) => table.name).sort()).toEqual(["FOO", "Foo"]);
  });

  it("lets Oracle resolve CURRENT_SCHEMA for unqualified column completion", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [],
      incomplete: false,
      fallback_used: false,
    });
    const getColumns = vi.fn().mockResolvedValue([{ name: "REPORT_ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const columns = await store.listCompletionColumns("oracle-1", "ORCL", "ORDERS", undefined, { clientSessionId: "tab-a", version: 0 });

    expect(completionAssistantSearch).not.toHaveBeenCalled();
    expect(getColumns).toHaveBeenCalledWith("oracle-1", "ORCL", "", "ORDERS", undefined, "tab-a");
    expect(columns).toEqual([expect.objectContaining({ name: "REPORT_ID", table: "ORDERS", schema: undefined, dataType: "NUMBER" })]);
    expect(store.lookupLocalCompletionColumns("oracle-1", "ORCL", "ORDERS")).toEqual([]);
  });

  // #14075: a busy metadata pool made completion give up on the first failure,
  // so one large-schema load left the editor without columns.
  it("retries a busy metadata pool instead of returning no columns", async () => {
    const getColumns = vi
      .fn()
      .mockRejectedValueOnce(new Error("DBX metadata pool is busy; please retry"))
      .mockResolvedValueOnce([{ name: "REPORT_ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const columns = await store.listCompletionColumns("oracle-1", "ORCL", "ORDERS", undefined, { clientSessionId: "tab-a", version: 0 });

    expect(getColumns).toHaveBeenCalledTimes(2);
    expect(columns).toEqual([expect.objectContaining({ name: "REPORT_ID", table: "ORDERS" })]);
  });

  it("passes OceanBase synonym lookup context separately and isolates selected schemas", async () => {
    const getColumns = vi.fn().mockResolvedValue([{ name: "ID", data_type: "NUMBER", is_nullable: false }]);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ getColumns, checkConnectionHealth: vi.fn().mockResolvedValue(undefined) }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");
    await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "Alias", undefined, { currentSchema: "MixedOwner" });
    expect(getColumns).toHaveBeenLastCalledWith("oceanbase-oracle-1", "OBORCL", "", "Alias", undefined, undefined, "MixedOwner");
    await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "Alias", undefined, { currentSchema: "OtherOwner" });
    expect(getColumns).toHaveBeenLastCalledWith("oceanbase-oracle-1", "OBORCL", "", "Alias", undefined, undefined, "OtherOwner");
    expect(getColumns).toHaveBeenCalledTimes(2);
  });

  it("lets a JDBC connection to Oracle resolve CURRENT_SCHEMA for unqualified column completion, same as the native Oracle driver", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [],
      incomplete: false,
      fallback_used: false,
    });
    const getColumns = vi.fn().mockResolvedValue([{ name: "REPORT_ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [jdbcOracleConnection()];
    store.connectedIds.add("jdbc-oracle-1");

    // No schema is selected (undefined) — before the fix this fell through
    // both the Oracle current-schema completion path and the schema-required
    // guard, silently returning [] without ever calling getColumns.
    const columns = await store.listCompletionColumns("jdbc-oracle-1", "ORCL", "ORDERS", undefined, { clientSessionId: "tab-a", version: 0 });

    expect(completionAssistantSearch).not.toHaveBeenCalled();
    expect(getColumns).toHaveBeenCalledWith("jdbc-oracle-1", "ORCL", "", "ORDERS", undefined, "tab-a");
    expect(columns).toEqual([expect.objectContaining({ name: "REPORT_ID", table: "ORDERS", schema: undefined, dataType: "NUMBER" })]);
  });

  it("loads Cloud Spanner columns from the empty GoogleSQL default schema", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "SingerId", kind: "column", schema: "", parent_schema: "", parent_name: "Singers", data_type: "INT64" }],
      incomplete: false,
      fallback_used: false,
    });
    const getColumns = vi.fn();

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [spannerConnection()];
    store.connectedIds.add("spanner-1");

    const columns = await store.listCompletionColumns("spanner-1", spannerConnection().database, "Singers", "");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "", parent_schema: "", parent_name: "Singers" }));
    expect(getColumns).not.toHaveBeenCalled();
    expect(columns).toEqual([expect.objectContaining({ name: "SingerId", table: "Singers", schema: "", dataType: "INT64" })]);
  });

  it.each(["sales", "public"])("keeps Cloud Spanner column completion scoped to the named %s schema", async (schema) => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "OrderId", kind: "column", schema, parent_schema: schema, parent_name: "Orders", data_type: schema === "public" ? "bigint" : "INT64" }],
      incomplete: false,
      fallback_used: false,
    });
    const getColumns = vi.fn();

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [spannerConnection()];
    store.connectedIds.add("spanner-1");

    const columns = await store.listCompletionColumns("spanner-1", spannerConnection().database, "Orders", schema);

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema, parent_schema: schema, parent_name: "Orders" }));
    expect(getColumns).not.toHaveBeenCalled();
    expect(columns).toEqual([expect.objectContaining({ name: "OrderId", table: "Orders", schema })]);
  });

  it("still skips column metadata for another schema-aware database without a selected schema", async () => {
    const completionAssistantSearch = vi.fn();
    const getColumns = vi.fn();

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    await expect(store.listCompletionColumns("pg-1", "app", "orders", undefined)).resolves.toEqual([]);
    expect(completionAssistantSearch).not.toHaveBeenCalled();
    expect(getColumns).not.toHaveBeenCalled();
  });

  it.each(["empty", "error"] as const)("falls back to canonical Cloud Spanner metadata after an %s assistant result", async (assistantResult) => {
    const completionAssistantSearch = assistantResult === "empty" ? vi.fn().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false }) : vi.fn().mockRejectedValue(new Error("assistant unavailable"));
    const getColumns = vi.fn().mockResolvedValue([{ name: "SingerId", data_type: "INT64", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [spannerConnection()];
    store.connectedIds.add("spanner-1");

    const columns = await store.listCompletionColumns("spanner-1", spannerConnection().database, "Singers", "");

    expect(completionAssistantSearch).toHaveBeenCalledOnce();
    expect(getColumns).toHaveBeenCalledWith("spanner-1", spannerConnection().database, "", "Singers", undefined, undefined);
    expect(columns).toEqual([expect.objectContaining({ name: "SingerId", table: "Singers", schema: "", dataType: "INT64" })]);
  });

  it("uses the Dameng login schema for unqualified column completion", async () => {
    const completionAssistantSearch = vi.fn().mockRejectedValue(new Error("assistant unavailable"));
    const getColumns = vi.fn().mockResolvedValue([{ name: "ID", data_type: "BIGINT", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [damengConnection()];
    store.connectedIds.add("dameng-1");

    const first = await store.listCompletionColumns("dameng-1", "", "tb_user");
    const cached = await store.listCompletionColumns("dameng-1", "", "tb_user");

    expect(completionAssistantSearch).toHaveBeenCalledTimes(1);
    expect(getColumns).toHaveBeenCalledTimes(1);
    expect(getColumns).toHaveBeenCalledWith("dameng-1", "", "dbx_test", "tb_user", undefined, undefined);
    expect(first).toEqual([expect.objectContaining({ name: "ID", table: "tb_user", schema: "dbx_test" })]);
    expect(cached).toEqual(first);
  });

  it("uses the DB2 login schema for unqualified column completion", async () => {
    // DB2's CURRENT SCHEMA starts as the authorization ID of the session user, so an
    // unqualified reference resolves against the login schema — the same convention
    // as Dameng (see the test above). Without the fallback `listCompletionColumns`
    // takes its schema-required early return and never asks for the columns at all,
    // so a tab that has no schema selected gets an empty candidate list.
    const completionAssistantSearch = vi.fn().mockRejectedValue(new Error("assistant unavailable"));
    const getColumns = vi.fn().mockResolvedValue([{ name: "PMNUM", data_type: "VARCHAR", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [db2Connection()];
    store.connectedIds.add("db2-1");

    const first = await store.listCompletionColumns("db2-1", "", "pm");

    expect(getColumns).toHaveBeenCalledWith("db2-1", "", "DBX_TEST", "pm", undefined, undefined);
    expect(first).toEqual([expect.objectContaining({ name: "PMNUM", table: "pm", schema: "DBX_TEST" })]);
  });

  it("rejects assistant columns returned for a different MySQL parent table", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [
        { name: "status", kind: "column", schema: "app", parent_schema: "app", parent_name: "TB_KPI_SET_SCORE_DETAIL", data_type: "tinyint" },
        { name: "priority", kind: "column", schema: "app", parent_schema: "app", parent_name: "tb_kpi_set_score_relationship", data_type: "smallint" },
        { name: "archived_status", kind: "column", schema: "archive", parent_schema: "archive", parent_name: "tb_kpi_set_score_detail", data_type: "tinyint" },
        { name: "legacy_flag", kind: "column", schema: "app", data_type: "tinyint" },
      ],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns: vi.fn(),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [mysqlConnection()];
    store.connectedIds.add("mysql-1");

    const columns = await store.listCompletionColumns("mysql-1", "app", "tb_kpi_set_score_detail", "app");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ parent_name: "tb_kpi_set_score_detail", parent_schema: "app" }));
    expect(columns.map((column) => [column.name, column.table])).toEqual([
      ["status", "tb_kpi_set_score_detail"],
      ["legacy_flag", "tb_kpi_set_score_detail"],
    ]);
  });

  it("keeps PostgreSQL quoted column caches separate from unquoted identifiers", async () => {
    const completionAssistantSearch = vi.fn(async (request: { parent_name?: string | null; parent_schema?: string | null }) => ({
      candidates: [
        {
          name: request.parent_name === "Orders" ? "QuotedId" : "lower_id",
          kind: "column",
          parent_schema: request.parent_schema,
          parent_name: request.parent_name,
          data_type: "integer",
        },
      ],
      incomplete: false,
      fallback_used: false,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns: vi.fn(),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const unquoted = await store.listCompletionColumns("pg-1", "app", "orders", "public", { tableQuoted: false, schemaQuoted: false });
    const quoted = await store.listCompletionColumns("pg-1", "app", "Orders", "Public", { tableQuoted: true, schemaQuoted: true });

    expect(completionAssistantSearch).toHaveBeenCalledTimes(2);
    expect(unquoted.map((column) => column.name)).toEqual(["lower_id"]);
    expect(quoted.map((column) => column.name)).toEqual(["QuotedId"]);
    expect(store.lookupLocalCompletionColumns("pg-1", "app", "orders", "public", undefined, { tableQuoted: false, schemaQuoted: false }).map((column) => column.name)).toEqual(["lower_id"]);
    expect(store.lookupLocalCompletionColumns("pg-1", "app", "Orders", "Public", undefined, { tableQuoted: true, schemaQuoted: true }).map((column) => column.name)).toEqual(["QuotedId"]);
  });

  it("reads PostgreSQL prefix columns back with the same quoted context", async () => {
    const completionAssistantSearch = vi.fn(async (request: { parent_name?: string | null; parent_schema?: string | null }) => ({
      candidates: (request.parent_name === "Orders" ? ["QuotedName"] : ["name", "native"]).map((name) => ({
        name,
        kind: "column",
        parent_schema: request.parent_schema,
        parent_name: request.parent_name,
        data_type: "text",
      })),
      incomplete: false,
      fallback_used: false,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    await store.listCompletionColumnsByPrefix("pg-1", "app", "orders", "public", "na", undefined, { tableQuoted: false, schemaQuoted: false });
    const narrowed = await store.listCompletionColumnsByPrefix("pg-1", "app", "orders", "public", "nam", undefined, { tableQuoted: false, schemaQuoted: false });
    await store.listCompletionColumnsByPrefix("pg-1", "app", "Orders", "Public", "Na", undefined, { tableQuoted: true, schemaQuoted: true });

    expect(completionAssistantSearch).toHaveBeenCalledTimes(2);
    expect(narrowed.map((column) => column.name)).toEqual(["name"]);
    expect(store.lookupLocalCompletionColumnsByPrefix("pg-1", "app", "orders", "public", "na", undefined, { tableQuoted: false, schemaQuoted: false }).map((column) => column.name)).toEqual(["name", "native"]);
    expect(store.lookupLocalCompletionColumnsByPrefix("pg-1", "app", "orders", "public", "nam", undefined, { tableQuoted: false, schemaQuoted: false }).map((column) => column.name)).toEqual(["name"]);
    expect(store.lookupLocalCompletionColumnsByPrefix("pg-1", "app", "Orders", "Public", "Na", undefined, { tableQuoted: true, schemaQuoted: true }).map((column) => column.name)).toEqual(["QuotedName"]);
  });

  it("normalizes unquoted Oracle aliases while preserving quoted case before catalog lookup", async () => {
    const completionAssistantSearch = vi.fn();
    const getColumns = vi.fn().mockResolvedValue([]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    await store.listCompletionColumns("oracle-1", "ORCL", "orders_alias", undefined, { clientSessionId: "tab-a", version: 0, tableQuoted: false });
    await store.listCompletionColumns("oracle-1", "ORCL", "orders_alias", undefined, { clientSessionId: "tab-a", version: 1, tableQuoted: true });
    await store.listCompletionColumns("oracle-1", "ORCL", "Orders_Alias", undefined, { clientSessionId: "tab-a", version: 2, tableQuoted: true });

    expect(getColumns.mock.calls.map((call) => call[3])).toEqual(["ORDERS_ALIAS", "orders_alias", "Orders_Alias"]);
    expect(completionAssistantSearch).not.toHaveBeenCalled();
  });

  it.each(["empty", "error"] as const)("normalizes unquoted OceanBase Oracle identifiers after an %s assistant result", async (assistantResult) => {
    const completionAssistantSearch = assistantResult === "empty" ? vi.fn().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false }) : vi.fn().mockRejectedValue(new Error("assistant unavailable"));
    const getColumns = vi.fn().mockResolvedValue([{ name: "ORDER_ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");

    const lower = await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "orders_alias", "app", { tableQuoted: false, schemaQuoted: false });
    const upper = await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "ORDERS_ALIAS", "APP", { tableQuoted: false, schemaQuoted: false });

    expect(completionAssistantSearch).toHaveBeenCalledOnce();
    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "APP", parent_schema: "APP", parent_name: "ORDERS_ALIAS" }));
    expect(getColumns).toHaveBeenCalledOnce();
    expect(getColumns).toHaveBeenCalledWith("oceanbase-oracle-1", "OBORCL", "APP", "ORDERS_ALIAS", undefined, undefined);
    expect(lower).toEqual([expect.objectContaining({ name: "ORDER_ID", table: "ORDERS_ALIAS", schema: "APP" })]);
    expect(upper).toEqual(lower);
  });

  it("uses the OceanBase Oracle session schema for an unqualified aliased table", async () => {
    const completionAssistantSearch = vi.fn();
    const getColumns = vi.fn().mockResolvedValue([{ name: "PARAM_VALUE", data_type: "VARCHAR2(100)", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const sql = "select a. from tbparam a";
    const completion = getSqlCompletionContext(sql, sql.indexOf("a.") + 2, { databaseType: "oceanbase-oracle" });
    const reference = completion.referencedTables[0];
    expect(reference).toEqual(expect.objectContaining({ name: "tbparam", alias: "a", schema: undefined, nameQuoted: false }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");

    const columns = await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", reference!.name, reference!.schema, {
      clientSessionId: "tab-a",
      version: 0,
      tableQuoted: reference!.nameQuoted,
      schemaQuoted: reference!.schemaQuoted,
    });

    expect(completionAssistantSearch).not.toHaveBeenCalled();
    expect(getColumns).toHaveBeenCalledWith("oceanbase-oracle-1", "OBORCL", "", "TBPARAM", undefined, "tab-a");
    expect(columns).toEqual([expect.objectContaining({ name: "PARAM_VALUE", table: "TBPARAM", schema: undefined, dataType: "VARCHAR2(100)" })]);
    expect(store.lookupLocalCompletionColumns("oceanbase-oracle-1", "OBORCL", "TBPARAM")).toEqual([]);
  });

  it("keeps quoted OceanBase Oracle identifiers exact and isolated from unquoted cache entries", async () => {
    const completionAssistantSearch = vi.fn(async (request: { parent_name?: string | null; parent_schema?: string | null }) => ({
      candidates: [
        {
          name: request.parent_name === "ORDERS_ALIAS" ? "UPPER_ID" : "MixedId",
          kind: "column",
          schema: request.parent_schema,
          parent_schema: request.parent_schema,
          parent_name: request.parent_name,
          data_type: "NUMBER",
        },
      ],
      incomplete: false,
      fallback_used: false,
    }));
    const getColumns = vi.fn();

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");

    const unquoted = await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "orders_alias", "app", { tableQuoted: false, schemaQuoted: false });
    const unquotedCached = await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "ORDERS_ALIAS", "APP", { tableQuoted: false, schemaQuoted: false });
    const quoted = await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "Orders_Alias", "AppSchema", { tableQuoted: true, schemaQuoted: true });
    const quotedCached = await store.listCompletionColumns("oceanbase-oracle-1", "OBORCL", "Orders_Alias", "AppSchema", { tableQuoted: true, schemaQuoted: true });

    expect(completionAssistantSearch.mock.calls.map(([request]) => ({ schema: request.schema, parent_schema: request.parent_schema, parent_name: request.parent_name }))).toEqual([
      { schema: "APP", parent_schema: "APP", parent_name: "ORDERS_ALIAS" },
      { schema: "AppSchema", parent_schema: "AppSchema", parent_name: "Orders_Alias" },
    ]);
    expect(getColumns).not.toHaveBeenCalled();
    expect(unquoted).toEqual([expect.objectContaining({ name: "UPPER_ID", table: "ORDERS_ALIAS", schema: "APP" })]);
    expect(unquotedCached).toEqual(unquoted);
    expect(quoted).toEqual([expect.objectContaining({ name: "MixedId", table: "Orders_Alias", schema: "AppSchema" })]);
    expect(quotedCached).toEqual(quoted);
    expect(store.lookupLocalCompletionColumns("oceanbase-oracle-1", "OBORCL", "orders_alias", "app", undefined, { tableQuoted: false, schemaQuoted: false })).toEqual(unquoted);
    expect(store.lookupLocalCompletionColumns("oceanbase-oracle-1", "OBORCL", "Orders_Alias", "AppSchema", undefined, { tableQuoted: true, schemaQuoted: true })).toEqual(quoted);
  });

  it("normalizes unquoted SAP HANA table and schema names before column lookup", async () => {
    const completionAssistantSearch = vi.fn(async (request: { parent_name?: string | null; parent_schema?: string | null }) => ({
      candidates: [
        {
          name: request.parent_name === "ACDOCA" ? "BELNR" : "MixedColumn",
          kind: "column",
          schema: request.parent_schema,
          parent_schema: request.parent_schema,
          parent_name: request.parent_name,
          data_type: "NVARCHAR",
        },
      ],
      incomplete: false,
      fallback_used: false,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns: vi.fn(),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sapHanaConnection()];
    store.connectedIds.add("hana-1");

    const unquoted = await store.listCompletionColumns("hana-1", "", "acdoca", "saphanadb", { tableQuoted: false, schemaQuoted: false });
    const quoted = await store.listCompletionColumns("hana-1", "", "MixedTable", "MixedSchema", { tableQuoted: true, schemaQuoted: true });

    expect(completionAssistantSearch.mock.calls.map(([request]) => ({ schema: request.schema, parent_schema: request.parent_schema, parent_name: request.parent_name }))).toEqual([
      { schema: "SAPHANADB", parent_schema: "SAPHANADB", parent_name: "ACDOCA" },
      { schema: "MixedSchema", parent_schema: "MixedSchema", parent_name: "MixedTable" },
    ]);
    expect(unquoted).toEqual([expect.objectContaining({ name: "BELNR", table: "ACDOCA", schema: "SAPHANADB" })]);
    expect(quoted).toEqual([expect.objectContaining({ name: "MixedColumn", table: "MixedTable", schema: "MixedSchema" })]);
  });

  it("invalidates only the changed table completion metadata", async () => {
    const getColumns = vi.fn(async (_connectionId: string, _database: string, _schema: string, table: string) => [
      {
        name: `${table}_column_${getColumns.mock.calls.length}`,
        data_type: "integer",
        is_nullable: false,
        column_default: null,
        is_primary_key: false,
        extra: null,
      },
    ]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch: vi.fn().mockRejectedValue(new Error("assistant unavailable")),
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    await store.listCompletionColumns("sqlserver-1", "app", "users", "dbo");
    await store.listCompletionColumns("sqlserver-1", "app", "orders", "dbo");
    await store.listCompletionColumns("sqlserver-1", "app", "users", "dbo");
    await store.listCompletionColumns("sqlserver-1", "app", "orders", "dbo");
    expect(getColumns.mock.calls.map((call) => call[3])).toEqual(["users", "orders"]);

    expect(store.invalidateCompletionTableCache("sqlserver-1", "app", "users", "dbo")).toBeGreaterThan(0);

    await store.listCompletionColumns("sqlserver-1", "app", "users", "dbo");
    await store.listCompletionColumns("sqlserver-1", "app", "orders", "dbo");
    expect(getColumns.mock.calls.map((call) => call[3])).toEqual(["users", "orders", "users"]);
  });

  it("caches Mongo completion indexes and invalidates them via invalidateCompletionTableCache and invalidateCompletionCache", async () => {
    const mongoListIndexSpecs = vi.fn().mockResolvedValue([
      {
        name: "email_1",
        keys: [{ field: "email", direction: "1" }],
        is_unique: true,
        is_primary: false,
        is_sparse: false,
        expire_after_seconds: null,
        partial_filter_expression: null,
        background: false,
        bucket_size: null,
        hidden: false,
        properties_complete: true,
        extra_options: null,
      },
    ]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      mongoListIndexSpecs,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [
      {
        ...postgresConnection(),
        id: "mongo-1",
        name: "MongoDB",
        db_type: "mongodb",
      },
    ];
    store.connectedIds.add("mongo-1");

    const first = await store.listMongoCompletionIndexes("mongo-1", "app", "users");
    expect(first).toEqual([{ name: "email_1", keyPattern: "{ email: 1 }" }]);
    const second = await store.listMongoCompletionIndexes("mongo-1", "app", "users");
    expect(second).toEqual([{ name: "email_1", keyPattern: "{ email: 1 }" }]);
    expect(mongoListIndexSpecs).toHaveBeenCalledTimes(1);

    expect(store.invalidateCompletionTableCache("mongo-1", "app", "users")).toBeGreaterThan(0);
    await store.listMongoCompletionIndexes("mongo-1", "app", "users");
    expect(mongoListIndexSpecs).toHaveBeenCalledTimes(2);

    store.invalidateCompletionCache("mongo-1", "app");
    await store.listMongoCompletionIndexes("mongo-1", "app", "users");
    expect(mongoListIndexSpecs).toHaveBeenCalledTimes(3);
  });

  it("does not let an invalidated column request overwrite fresh metadata", async () => {
    const staleColumns = deferred<unknown[]>();
    const freshColumns = deferred<unknown[]>();
    const getColumns = vi.fn().mockReturnValueOnce(staleColumns.promise).mockReturnValueOnce(freshColumns.promise);
    const column = (name: string) => ({
      name,
      data_type: "integer",
      is_nullable: false,
      column_default: null,
      is_primary_key: false,
      extra: null,
      comment: null,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch: vi.fn().mockRejectedValue(new Error("assistant unavailable")),
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    const staleRequest = store.listCompletionColumns("sqlserver-1", "app", "users", "dbo");
    await vi.waitFor(() => expect(getColumns).toHaveBeenCalledTimes(1));
    store.invalidateCompletionTableCache("sqlserver-1", "app", "users", "dbo");
    const freshRequest = store.listCompletionColumns("sqlserver-1", "app", "users", "dbo");
    freshColumns.resolve([column("fresh_column")]);
    await expect(freshRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_column" })]);

    staleColumns.resolve([column("stale_column")]);
    await expect(staleRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_column" })]);
    await expect(store.listCompletionColumns("sqlserver-1", "app", "users", "dbo")).resolves.toEqual([expect.objectContaining({ name: "fresh_column" })]);
    expect(getColumns).toHaveBeenCalledTimes(2);
  });

  it("does not reuse or index a stale assistant column response after invalidation", async () => {
    const staleResponse = deferred<any>();
    const freshResponse = deferred<any>();
    const completionAssistantSearch = vi.fn().mockReturnValueOnce(staleResponse.promise).mockReturnValueOnce(freshResponse.promise);
    const response = (name: string) => ({
      candidates: [{ name, kind: "column", parent_schema: "dbo", parent_name: "users", data_type: "integer" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    const staleRequest = store.listCompletionColumns("sqlserver-1", "app", "users", "dbo");
    await vi.waitFor(() => expect(completionAssistantSearch).toHaveBeenCalledTimes(1));
    store.invalidateCompletionTableCache("sqlserver-1", "app", "users", "dbo");
    const freshRequest = store.listCompletionColumns("sqlserver-1", "app", "users", "dbo");
    await vi.waitFor(() => expect(completionAssistantSearch).toHaveBeenCalledTimes(2));

    freshResponse.resolve(response("fresh_column"));
    await expect(freshRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_column" })]);

    staleResponse.resolve(response("stale_column"));
    await expect(staleRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_column" })]);
    expect(store.lookupLocalCompletionColumns("sqlserver-1", "app", "users", "dbo")).toEqual([expect.objectContaining({ name: "fresh_column" })]);
  });

  it("does not let an invalidated table request overwrite fresh metadata", async () => {
    const staleTables = deferred<any[]>();
    const freshTables = deferred<any[]>();
    const listTables = vi.fn().mockReturnValueOnce(staleTables.promise).mockReturnValueOnce(freshTables.promise);
    const table = (name: string) => ({ name, table_type: "BASE TABLE", comment: null });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const staleRequest = store.listCompletionTables("pg-1", "app", "", undefined, "public");
    await vi.waitFor(() => expect(listTables).toHaveBeenCalledTimes(1));
    store.invalidateCompletionCache("pg-1", "app");
    const freshRequest = store.listCompletionTables("pg-1", "app", "", undefined, "public");
    await vi.waitFor(() => expect(listTables).toHaveBeenCalledTimes(2));

    freshTables.resolve([table("fresh_table")]);
    await expect(freshRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_table" })]);

    staleTables.resolve([table("stale_table")]);
    await expect(staleRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_table" })]);
    await expect(store.listCompletionTables("pg-1", "app", "", undefined, "public")).resolves.toEqual([expect.objectContaining({ name: "fresh_table" })]);
    expect(listTables).toHaveBeenCalledTimes(2);
  });

  it("does not let an invalidated foreign key request overwrite fresh metadata", async () => {
    const staleForeignKeys = deferred<any[]>();
    const freshForeignKeys = deferred<any[]>();
    const listForeignKeys = vi.fn().mockReturnValueOnce(staleForeignKeys.promise).mockReturnValueOnce(freshForeignKeys.promise);
    const foreignKey = (name: string) => ({ name, column: "customer_id", ref_schema: "public", ref_table: "customers", ref_column: "id" });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listForeignKeys,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const staleRequest = store.listCompletionForeignKeys("pg-1", "app", "orders", "public");
    await vi.waitFor(() => expect(listForeignKeys).toHaveBeenCalledTimes(1));
    store.invalidateCompletionTableCache("pg-1", "app", "orders", "public");
    const freshRequest = store.listCompletionForeignKeys("pg-1", "app", "orders", "public");
    await vi.waitFor(() => expect(listForeignKeys).toHaveBeenCalledTimes(2));

    freshForeignKeys.resolve([foreignKey("fresh_fk")]);
    await expect(freshRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_fk" })]);

    staleForeignKeys.resolve([foreignKey("stale_fk")]);
    await expect(staleRequest).resolves.toEqual([expect.objectContaining({ name: "fresh_fk" })]);
    await expect(store.listCompletionForeignKeys("pg-1", "app", "orders", "public")).resolves.toEqual([expect.objectContaining({ name: "fresh_fk" })]);
    expect(listForeignKeys).toHaveBeenCalledTimes(2);
  });

  it("keeps the same table cached in other catalogs", async () => {
    const getColumns = vi.fn(async (_connectionId: string, _database: string, _schema: string, table: string, catalog?: string) => [
      {
        name: `${catalog}_${table}`,
        data_type: "integer",
        is_nullable: false,
        column_default: null,
        is_primary_key: false,
        extra: null,
      },
    ]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch: vi.fn(),
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [dorisConnection()];
    store.connectedIds.add("doris-1");

    await store.listCompletionColumns("doris-1", "sales", "users", undefined, undefined, "internal");
    await store.listCompletionColumns("doris-1", "sales", "users", undefined, undefined, "hive");
    expect(getColumns.mock.calls.map((call) => call[4])).toEqual(["internal", "hive"]);

    expect(store.invalidateCompletionTableCache("doris-1", "sales", "users", undefined, "internal")).toBeGreaterThan(0);

    await store.listCompletionColumns("doris-1", "sales", "users", undefined, undefined, "internal");
    await store.listCompletionColumns("doris-1", "sales", "users", undefined, undefined, "hive");
    expect(getColumns.mock.calls.map((call) => call[4])).toEqual(["internal", "hive", "internal"]);
  });

  it("keeps quoted and unquoted Oracle objects separate in the local column index", async () => {
    const completionAssistantSearch = vi.fn(async (request: { parent_name?: string | null }) => ({
      candidates: [
        {
          name: request.parent_name === "ORDERS_ALIAS" ? "UPPER_ID" : "LOWER_ID",
          kind: "column",
          schema: "APP",
          parent_schema: "APP",
          parent_name: request.parent_name,
          data_type: "NUMBER",
        },
      ],
      incomplete: false,
      fallback_used: false,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns: vi.fn(),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    await store.listCompletionColumns("oracle-1", "ORCL", "orders_alias", "APP", { tableQuoted: false, schemaQuoted: false });
    await store.listCompletionColumns("oracle-1", "ORCL", "orders_alias", "APP", { tableQuoted: true, schemaQuoted: false });

    expect(store.lookupLocalCompletionColumns("oracle-1", "ORCL", "ORDERS_ALIAS", "APP").map((column) => column.name)).toEqual(["UPPER_ID"]);
    expect(store.lookupLocalCompletionColumns("oracle-1", "ORCL", "orders_alias", "APP").map((column) => column.name)).toEqual(["LOWER_ID"]);
    expect(store.lookupLocalCompletionColumns("oracle-1", "ORCL", "orders_alias", "app", undefined, { tableQuoted: false, schemaQuoted: false }).map((column) => column.name)).toEqual(["UPPER_ID"]);
    expect(store.lookupLocalCompletionColumns("oracle-1", "ORCL", "orders_alias", "APP", undefined, { tableQuoted: true, schemaQuoted: false }).map((column) => column.name)).toEqual(["LOWER_ID"]);
  });

  it("isolates Oracle CURRENT_SCHEMA column caches by tab and context version", async () => {
    const completionAssistantSearch = vi.fn();
    const getColumns = vi
      .fn()
      .mockResolvedValueOnce([{ name: "APP_ID", data_type: "NUMBER", is_nullable: false }])
      .mockResolvedValueOnce([{ name: "REPORT_ID", data_type: "NUMBER", is_nullable: false }])
      .mockResolvedValueOnce([{ name: "SYSTEM_ID", data_type: "NUMBER", is_nullable: false }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const app = await store.listCompletionColumns("oracle-1", "ORCL", "SHARED_TABLE", undefined, { clientSessionId: "tab-a", version: 0 });
    const cachedApp = await store.listCompletionColumns("oracle-1", "ORCL", "SHARED_TABLE", undefined, { clientSessionId: "tab-a", version: 0 });
    const reporting = await store.listCompletionColumns("oracle-1", "ORCL", "SHARED_TABLE", undefined, { clientSessionId: "tab-a", version: 1 });
    const independentTab = await store.listCompletionColumns("oracle-1", "ORCL", "SHARED_TABLE", undefined, { clientSessionId: "tab-b", version: 0 });

    expect(app.map((column) => column.name)).toEqual(["APP_ID"]);
    expect(cachedApp.map((column) => column.name)).toEqual(["APP_ID"]);
    expect(reporting.map((column) => column.name)).toEqual(["REPORT_ID"]);
    expect(independentTab.map((column) => column.name)).toEqual(["SYSTEM_ID"]);
    expect(getColumns).toHaveBeenCalledTimes(3);
    expect(getColumns.mock.calls.map((call) => call[5])).toEqual(["tab-a", "tab-a", "tab-b"]);
    expect(completionAssistantSearch).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps explicit completion for a hidden Oracle schema on the shared assistant path (migrated=%s)", async (migrated) => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "EXPLICIT_ID", kind: "column", schema: "REPORTING", parent_schema: "REPORTING", parent_name: "SHARED_TABLE", data_type: "NUMBER" }],
      incomplete: false,
      fallback_used: false,
    });
    const getColumns = vi.fn();

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [{ ...oracleConnection(), visible_schemas: { ORCL: [] }, schema_visibility: migrated ? { migrate_legacy: false, databases: { ORCL: { REPORTING: false } } } : undefined }];
    store.connectedIds.add("oracle-1");

    expect(filterSchemaNamesForConnection(["REPORTING"], store.connections[0], "ORCL")).toEqual([]);

    const columns = await store.listCompletionColumns("oracle-1", "ORCL", "SHARED_TABLE", "REPORTING", { clientSessionId: "tab-a", version: 2 });

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "REPORTING", parent_schema: "REPORTING", parent_name: "SHARED_TABLE" }));
    expect(getColumns).not.toHaveBeenCalled();
    expect(columns).toEqual([expect.objectContaining({ name: "EXPLICIT_ID", schema: "REPORTING" })]);
  });

  it("filters OceanBase routines on the server and preserves case-distinct names", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [
        { name: "CALC", kind: "procedure", schema: "APP", data_type: "PROCEDURE" },
        { name: "Calc", kind: "function", schema: "APP", data_type: "FUNCTION" },
      ],
      incomplete: false,
      fallback_used: false,
    });
    const listCompletionObjects = vi.fn();
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn(), completionAssistantSearch, listCompletionObjects }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");
    const objects = await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "CA", 20, "APP");
    expect(objects.map((object) => object.name)).toEqual(["CALC", "Calc"]);
    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ mask: "CA", parent_schema: "APP", max_results: 20, object_kinds: ["routine"] }));
    expect(listCompletionObjects).not.toHaveBeenCalled();
    expect((await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "Ca", 20, "APP", undefined, false, "APP", ["function"], true)).map((object) => object.name)).toEqual(["Calc"]);
  });

  it("retains OceanBase legacy-agent fallback without treating an empty search as unsupported", async () => {
    const completionAssistantSearch = vi.fn().mockRejectedValueOnce(new Error("OceanBase agent does not support filtered routine completion")).mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });
    const listCompletionObjects = vi.fn().mockResolvedValue([{ name: "P", object_type: "PROCEDURE", schema: "APP" }]);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn(), completionAssistantSearch, listCompletionObjects }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");
    expect((await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "P", 20, "APP")).map((object) => object.name)).toEqual(["P"]);
    expect(await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "ZZ", 20, "APP")).toEqual([]);
    expect(listCompletionObjects).toHaveBeenCalledTimes(1);
  });

  it("preserves OceanBase package overload identities and isolates quoted package caches", async () => {
    const completionAssistantSearch = vi.fn(async (request: { parent_name: string; parent_schema: string }) => ({
      candidates: [1, 2].map((id) => ({ name: "RUN", kind: "procedure", schema: request.parent_schema, parent_schema: request.parent_schema, parent_name: request.parent_name, routine_id: `${request.parent_name}:${id}`, signature: id === 1 ? "" : null })),
      incomplete: false,
      fallback_used: false,
    }));
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn(), completionAssistantSearch }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");
    const upper = await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "R", 20, "APP", "PKG");
    const mixed = await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "R", 20, "APP", "Pkg");
    expect(upper.map((object) => [object.routineId, object.signature])).toEqual([
      ["PKG:1", ""],
      ["PKG:2", undefined],
    ]);
    expect(mixed.map((object) => object.routineId)).toEqual(["Pkg:1", "Pkg:2"]);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(2);
    expect(await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "R", 20, "APP", "PKG")).toEqual(upper);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(2);
  });

  it("does not turn an OceanBase package query failure into standalone routines", async () => {
    const completionAssistantSearch = vi.fn().mockRejectedValue(new Error("package dictionary permission denied"));
    const listCompletionObjects = vi.fn();
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn(), completionAssistantSearch, listCompletionObjects }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");
    await expect(store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "R", 20, "APP", "PKG")).rejects.toThrow("package dictionary permission denied");
    expect(listCompletionObjects).not.toHaveBeenCalled();
  });

  it("does not restore invalidated OceanBase routine results or their local index", async () => {
    const stale = deferred<{ candidates: Array<{ name: string; kind: string; schema: string }>; incomplete: boolean; fallback_used: boolean }>();
    const completionAssistantSearch = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ candidates: [{ name: "P_NEW", kind: "procedure", schema: "APP" }], incomplete: false, fallback_used: false });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn(), completionAssistantSearch }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oceanBaseOracleConnection()];
    store.connectedIds.add("oceanbase-oracle-1");
    const pending = store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "P", 20, "APP");
    await vi.waitFor(() => expect(completionAssistantSearch).toHaveBeenCalledTimes(1));
    store.invalidateCompletionTableCache("oceanbase-oracle-1", "OBORCL", "P_OLD", "APP");
    await store.listCompletionObjects("oceanbase-oracle-1", "OBORCL", "P", 20, "APP");
    stale.resolve({ candidates: [{ name: "P_OLD", kind: "procedure", schema: "APP" }], incomplete: false, fallback_used: false });
    expect((await pending).map((object) => object.name)).toEqual(["P_NEW"]);
    expect(store.lookupLocalCompletionObjects("oceanbase-oracle-1", "OBORCL", "P", 20, "APP").map((object) => object.name)).toEqual(["P_NEW"]);
  });

  it("maps Oracle package members without scanning every schema", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "CALCULATE_BONUS", kind: "function", schema: "HR", parent_schema: "HR", parent_name: "PAYROLL", data_type: "FUNCTION" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listObjects: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const objects = await store.listCompletionObjects("oracle-1", "ORCL", "CALC", 20, "HR", "PAYROLL", false, "APP");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ object_kinds: ["routine"], mask: "CALC", schema: "APP", parent_schema: "HR", parent_name: "PAYROLL", global_search: false }));
    expect(objects).toEqual([expect.objectContaining({ name: "CALCULATE_BONUS", schema: "HR", type: "function", parentSchema: "HR", parentName: "PAYROLL", dataType: undefined, applyName: "HR.CALCULATE_BONUS", boost: 0 })]);
  });

  it("maps Oracle sequence objects from completion assistant", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "ORDER_SEQ", kind: "sequence", schema: "HR", data_type: "SEQUENCE" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listObjects: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const objects = await store.listCompletionObjects("oracle-1", "ORCL", "ORDER", 20, "HR", undefined, false, "APP", ["routine", "sequence"]);

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ object_kinds: ["routine", "sequence"], mask: "ORDER", schema: "APP" }));
    expect(objects).toEqual([expect.objectContaining({ name: "ORDER_SEQ", schema: "HR", type: "sequence", dataType: undefined, applyName: "HR.ORDER_SEQ" })]);
  });

  it("maps Oracle sequence objects from listObjects in fallback path", async () => {
    const listCompletionObjects = vi.fn().mockResolvedValue([{ name: "ORDER_SEQ", object_type: "SEQUENCE", schema: "HR" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch: vi.fn().mockRejectedValue(new Error("assistant disabled")),
      listCompletionObjects,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");

    const objects = await store.listCompletionObjects("oracle-1", "ORCL", "ORDER", 20, "HR", undefined, false, "APP", ["routine", "sequence"]);

    expect(objects).toEqual([expect.objectContaining({ name: "ORDER_SEQ", schema: "HR", type: "sequence" })]);
  });

  it("loads PostgreSQL routines by prefix and preserves return metadata", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "st_area", kind: "function", schema: "public", data_type: "double precision", comment: "Returns an area" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listCompletionObjects: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const objects = await store.listCompletionObjects("pg-1", "app", "st_", 20, "public", undefined, false, "public", ["function"]);

    expect(completionAssistantSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        object_kinds: ["function"],
        mask: "st_",
        schema: "public",
        parent_schema: "public",
        match_mode: "prefix",
      }),
    );
    expect(objects).toEqual([
      expect.objectContaining({
        name: "st_area",
        schema: "public",
        type: "function",
        dataType: "double precision",
        comment: "Returns an area",
        applyName: "st_area",
        boost: 1000,
      }),
    ]);
  });

  it("loads PostgreSQL sequences without falling back to routine metadata", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "OrderSequence", kind: "sequence", schema: "App" }],
      incomplete: false,
      fallback_used: false,
    });
    const listCompletionObjects = vi.fn().mockResolvedValue([{ name: "not_a_sequence", object_type: "FUNCTION" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listCompletionObjects,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const objects = await store.listCompletionObjects("pg-1", "app", "Order", 20, "App", undefined, false, undefined, ["sequence"], true);
    await store.listCompletionObjects("pg-1", "app", "Order", 20, undefined, undefined, false, undefined, ["sequence"]);
    await store.listCompletionObjects("pg-1", "app", "order", 20, "App", undefined, false, undefined, ["sequence"], true);

    // Each lookup issues a prefix search plus a widened substring search; the prefix
    // requests carry the scoping and case sensitivity under test here.
    const prefixRequests = completionAssistantSearch.mock.calls.map(([request]) => request as { match_mode?: string }).filter((request) => request.match_mode === "prefix");
    expect(prefixRequests).toHaveLength(3);
    expect(prefixRequests[0]).toEqual(
      expect.objectContaining({
        object_kinds: ["sequence"],
        mask: "Order",
        case_sensitive: true,
        schema: "App",
        parent_schema: null,
      }),
    );
    expect(prefixRequests[1]).toEqual(
      expect.objectContaining({
        object_kinds: ["sequence"],
        mask: "Order",
        case_sensitive: false,
        schema: null,
        parent_schema: null,
      }),
    );
    expect(prefixRequests[2]).toEqual(
      expect.objectContaining({
        object_kinds: ["sequence"],
        mask: "order",
        case_sensitive: true,
        schema: "App",
        parent_schema: null,
      }),
    );
    expect(listCompletionObjects).not.toHaveBeenCalled();
    expect(objects).toEqual([expect.objectContaining({ name: "OrderSequence", schema: "App", type: "sequence" })]);
  });

  it.each([
    ["empty", vi.fn().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false }), false],
    ["permission error", vi.fn().mockRejectedValue(new Error("permission denied for sequence")), true],
  ])("returns an empty sequence fallback for %s metadata", async (_caseName, completionAssistantSearch, expectMetadataCall) => {
    const listCompletionObjects = vi.fn().mockResolvedValue([{ name: "not_a_sequence", object_type: "FUNCTION" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listCompletionObjects,
      listSchemaInfos: vi.fn().mockResolvedValue([{ name: "public", comment: null }]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    await expect(store.listCompletionObjects("pg-1", "app", "missing", 20, undefined, undefined, false, undefined, ["sequence"])).resolves.toEqual([]);
    // The sequence-only error fallback loads schema-level objects (filtered to
    // sequences), so the metadata call goes through on permission errors; the
    // empty-metadata case returns [] without touching the metadata API.
    if (expectMetadataCall) expect(listCompletionObjects).toHaveBeenCalled();
    else expect(listCompletionObjects).not.toHaveBeenCalled();
  });

  it("searches the server-reported SQL Server default schema without treating the username as a schema", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "st_area", kind: "function", schema: "app_user", data_type: "float" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listCompletionObjects: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    const objects = await store.listCompletionObjects("sqlserver-1", "app", "st_", 20, undefined, undefined, false, "app_user");

    expect(completionAssistantSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        schema: "app_user",
        parent_schema: null,
        mask: "st_",
      }),
    );
    expect(objects).toEqual([
      expect.objectContaining({
        name: "st_area",
        schema: "app_user",
        type: "function",
        dataType: "float",
        applyName: "app_user.st_area",
        boost: 1000,
      }),
    ]);
  });

  it("prefers an explicit SQL Server routine schema over the current default schema", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "calculate_tax", kind: "function", schema: "sales", data_type: "decimal" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listCompletionObjects: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    await store.listCompletionObjects("sqlserver-1", "BarDB", "calculate_", 20, "sales", undefined, false, "app_user");

    expect(completionAssistantSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        database: "BarDB",
        schema: "sales",
        parent_schema: "sales",
        mask: "calculate_",
      }),
    );
  });

  it("caches SQL Server completion context independently for each database", async () => {
    const getSqlServerCompletionContext = vi.fn(async (_connectionId: string, database: string) => ({
      default_schema: database === "BarDB" ? "bar_user" : "foo_user",
      supports_session_database_switch: true,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      getSqlServerCompletionContext,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    const foo = await store.getSqlServerCompletionContext("sqlserver-1", "FooDB");
    const fooCached = await store.getSqlServerCompletionContext("sqlserver-1", "FooDB");
    const bar = await store.getSqlServerCompletionContext("sqlserver-1", "BarDB");

    expect(foo).toMatchObject({ default_schema: "foo_user" });
    expect(fooCached).toEqual(foo);
    expect(bar).toMatchObject({ default_schema: "bar_user" });
    expect(getSqlServerCompletionContext).toHaveBeenCalledTimes(2);
  });

  it("keeps SQL Server routine results isolated across databases", async () => {
    const completionAssistantSearch = vi.fn(async (request: { database: string }) => ({
      candidates: [{ name: request.database === "BarDB" ? "bar_proc" : "foo_proc", kind: "procedure", schema: "app_user" }],
      incomplete: false,
      fallback_used: false,
    }));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listCompletionObjects: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    const foo = await store.listCompletionObjects("sqlserver-1", "FooDB", "", 20, undefined, undefined, false, "app_user");
    const bar = await store.listCompletionObjects("sqlserver-1", "BarDB", "", 20, undefined, undefined, false, "app_user");

    expect(foo.map((object) => object.name)).toEqual(["foo_proc"]);
    expect(bar.map((object) => object.name)).toEqual(["bar_proc"]);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(2);
  });

  it("limits concurrent completion column metadata requests per connection database", async () => {
    const gates = [deferred<any[]>(), deferred<any[]>(), deferred<any[]>(), deferred<any[]>()];
    let activeColumns = 0;
    let maxActiveColumns = 0;
    const getColumns = vi.fn((_connectionId: string, _database: string, _schema: string, table: string) => {
      const index = Number(table.replace("table_", ""));
      activeColumns++;
      maxActiveColumns = Math.max(maxActiveColumns, activeColumns);
      return gates[index].promise.finally(() => {
        activeColumns--;
      });
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch: vi.fn().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false }),
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    const requests = [0, 1, 2, 3].map((index) => store.listCompletionColumns("pg-1", "app", `table_${index}`, "public"));

    await vi.waitFor(() => expect(getColumns).toHaveBeenCalledTimes(2));
    expect(maxActiveColumns).toBe(2);
    gates[0].resolve([{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);
    await vi.waitFor(() => expect(getColumns).toHaveBeenCalledTimes(3));
    gates[1].resolve([{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);
    gates[2].resolve([{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);
    gates[3].resolve([{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);

    await Promise.all(requests);
    expect(maxActiveColumns).toBe(2);
  });

  it("keeps Doris table completion caches isolated by catalog", async () => {
    const listTables = vi.fn(async (...args: unknown[]) => {
      const catalog = args[7];
      return [{ name: catalog ? "external_orders" : "internal_orders", table_type: "BASE TABLE", comment: null }];
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [dorisConnection()];
    store.connectedIds.add("doris-1");

    const internal = await store.listCompletionTables("doris-1", "sales", "orders", 20);
    const external = await store.listCompletionTables("doris-1", "sales", "orders", 20, undefined, false, undefined, "hive_catalog");

    expect(listTables).toHaveBeenNthCalledWith(1, "doris-1", "sales", "sales", undefined, undefined);
    expect(listTables).toHaveBeenNthCalledWith(2, "doris-1", "sales", "", undefined, undefined, undefined, undefined, "hive_catalog");
    expect(internal).toEqual([{ name: "internal_orders", catalog: undefined, type: "table" }]);
    expect(external).toEqual([{ name: "external_orders", catalog: "hive_catalog", type: "table" }]);
    expect(store.lookupLocalCompletionTables("doris-1", "sales", "", 20)).toEqual(internal);
    expect(store.lookupLocalCompletionTables("doris-1", "sales", "", 20, undefined, "hive_catalog")).toEqual(external);
  });

  it.each([{ db_type: "mysql" }, { db_type: "mysql", driver_profile: "tidb" }, { db_type: "sqlite" }] as const)("recovers leading-prefix table names from a saturated metadata lookup (%j)", async (profile) => {
    const looseMatches = Array.from({ length: 200 }, (_, index) => ({ name: `aa_dense_${index}`, table_type: "BASE TABLE", comment: null }));
    const listTables = vi.fn().mockResolvedValueOnce(looseMatches).mockResolvedValueOnce(looseMatches.slice(0, 1));
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "dense_policy", kind: "view", schema: "app", comment: "Live policy" }],
      incomplete: false,
      fallback_used: false,
    });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn().mockResolvedValue(undefined), listTables, completionAssistantSearch }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = { ...mysqlConnection(), ...profile };
    store.connections = [config];
    store.connectedIds.add(config.id);

    const tables = await store.listCompletionTables(config.id, "app", "dense", 200);
    expect(tables).toHaveLength(200);
    expect(tables[0]).toEqual(expect.objectContaining({ name: "dense_policy", type: "view", detail: expect.stringContaining("Live policy") }));
    expect(tables.map((table) => table.name)).toContain("aa_dense_0");
    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ object_kinds: ["table", "view"], mask: "dense", match_mode: "prefix", max_results: 200 }));
    const refreshed = await store.refreshCompletionTables(config.id, "app", "dense", 200);
    expect(refreshed[0]?.name).toBe("dense_policy");
    expect(refreshed).toHaveLength(200);
    await store.listCompletionTables(config.id, "app", "aa_dense_0", 200);
    expect(completionAssistantSearch).toHaveBeenCalledTimes(1);
  });

  it("keeps broad table matches when the supplemental prefix request fails", async () => {
    const table = { name: "archived_policy", table_type: "BASE TABLE", comment: null };
    const listTables = vi.fn().mockResolvedValue([table]);
    const completionAssistantSearch = vi.fn().mockRejectedValue(new Error("prefix metadata unavailable"));
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn().mockResolvedValue(undefined), listTables, completionAssistantSearch }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = mysqlConnection();
    store.connections = [config];
    store.connectedIds.add(config.id);

    await expect(store.listCompletionTables(config.id, "app", "policy", 1)).resolves.toEqual([expect.objectContaining({ name: table.name })]);
    expect(completionAssistantSearch).toHaveBeenCalledOnce();
  });

  it("shares a full Doris table and view list across prefixes, including misses", async () => {
    const objects = [
      ...Array.from({ length: 1963 }, (_, i) => ({ name: `base_${i}`, table_type: "BASE TABLE", comment: null })),
      ...Array.from({ length: 58 }, (_, i) => ({ name: `report_${i}`, table_type: "VIEW", comment: null })),
      { name: "report_zebra", table_type: "VIEW", comment: "Year-end warehouse" },
    ];
    const listTables = vi.fn(async (_id: string, _database: string, _schema: string, filter?: string, limit?: number) => objects.filter((table) => !filter || table.name.includes(filter)).slice(0, limit ?? objects.length));
    const getColumns = vi.fn();
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({ checkConnectionHealth: vi.fn().mockResolvedValue(undefined), listTables, getColumns }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [dorisConnection()];
    store.connectedIds.add("doris-1");

    const [prefetch, typed] = await Promise.all([store.listCompletionTables("doris-1", "sales", "", 500), store.listCompletionTables("doris-1", "sales", "report_z", 20)]);
    expect(prefetch).toHaveLength(500);
    expect(prefetch.some((table) => table.name === "report_zebra")).toBe(false);
    expect(typed).toEqual([expect.objectContaining({ name: "report_zebra", type: "view" })]);
    expect(store.lookupLocalCompletionTables("doris-1", "sales", "warehouse", 20)).toEqual(typed);
    expect(await store.refreshCompletionTables("doris-1", "sales", "no_matches", 20)).toEqual([]);
    expect(listTables).toHaveBeenCalledTimes(1);
    expect(getColumns).not.toHaveBeenCalled();

    listTables.mockResolvedValueOnce([{ name: "report_new", table_type: "VIEW", comment: null }]);
    store.invalidateCompletionCache("doris-1", "sales");
    expect(await store.listCompletionTables("doris-1", "sales", "report", 20)).toEqual([expect.objectContaining({ name: "report_new", type: "view" })]);
    expect(store.lookupLocalCompletionTables("doris-1", "sales", "report_z", 20)).toEqual([]);
    expect(listTables).toHaveBeenCalledTimes(2);
  });

  it("passes Doris catalog to column metadata and isolates same-name table caches", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });
    const getColumns = vi.fn(async (_connectionId: string, _database: string, _schema: string, _table: string, catalog?: string) => [
      {
        name: catalog ? "external_id" : "internal_id",
        data_type: "BIGINT",
        is_nullable: false,
        column_default: null,
        is_primary_key: true,
        extra: null,
        comment: null,
      },
    ]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [dorisConnection()];
    store.connectedIds.add("doris-1");

    const internal = await store.listCompletionColumns("doris-1", "sales", "orders");
    const external = await store.listCompletionColumns("doris-1", "sales", "orders", undefined, undefined, "hive_catalog");

    expect(completionAssistantSearch).toHaveBeenCalledTimes(1);
    expect(getColumns).toHaveBeenNthCalledWith(1, "doris-1", "sales", "sales", "orders", undefined, undefined);
    expect(getColumns).toHaveBeenNthCalledWith(2, "doris-1", "sales", "sales", "orders", "hive_catalog", undefined);
    expect(internal.map((column) => column.name)).toEqual(["internal_id"]);
    expect(external.map((column) => column.name)).toEqual(["external_id"]);
    expect(store.lookupLocalCompletionColumns("doris-1", "sales", "orders").map((column) => column.name)).toEqual(["internal_id"]);
    expect(store.lookupLocalCompletionColumns("doris-1", "sales", "orders", undefined, "hive_catalog").map((column) => column.name)).toEqual(["external_id"]);
  });

  it("evicts old completion database entries", async () => {
    const listDatabases = vi.fn(async (connectionId: string) => [{ name: `db_${connectionId}` }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listDatabases,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();

    for (let index = 0; index < 51; index++) {
      const id = `pg-${index}`;
      store.addEphemeralConnection({ ...postgresConnection(), id, name: `Postgres ${index}` });
      await store.listCompletionDatabases(id);
    }

    await store.listCompletionDatabases("pg-0");

    expect(listDatabases).toHaveBeenCalledTimes(52);
  });

  it("invalidates cached completion databases for a connection", async () => {
    const listDatabases = vi
      .fn()
      .mockResolvedValueOnce([{ name: "Archive" }])
      .mockResolvedValueOnce([{ name: "Reporting" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listDatabases,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [sqlServerConnection()];
    store.connectedIds.add("sqlserver-1");

    expect(await store.listCompletionDatabases("sqlserver-1")).toEqual(["Archive"]);
    expect(await store.listCompletionDatabases("sqlserver-1")).toEqual(["Archive"]);

    store.invalidateCompletionCache("sqlserver-1");

    expect(await store.listCompletionDatabases("sqlserver-1")).toEqual(["Reporting"]);
    expect(listDatabases).toHaveBeenCalledTimes(2);
  });

  it("evicts completion schema index entries while retaining shared metadata", async () => {
    const listSchemaInfos = vi.fn(async (_connectionId: string, database: string) => [{ name: `schema_${database}`, comment: null }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listSchemaInfos,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.addEphemeralConnection(postgresConnection());

    for (let index = 0; index < 51; index++) {
      await store.listCompletionSchemas("pg-1", `db_${index}`);
    }

    expect(store.lookupLocalCompletionSchemas("pg-1", "db_0")).toEqual([]);
    expect(await store.listCompletionSchemas("pg-1", "db_0")).toEqual(["schema_db_0"]);
    expect(store.lookupLocalCompletionSchemas("pg-1", "db_0")).toEqual(["schema_db_0"]);
    expect(listSchemaInfos).toHaveBeenCalledTimes(51);
  });

  it("searches local completion tables and column prefixes by comment (#12033)", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [
        { name: "t_user", kind: "table", schema: "public", comment: "用户基础信息表" },
        { name: "t_order", kind: "table", schema: "public", comment: "订单表" },
      ],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection()];
    store.connectedIds.add("pg-1");

    await store.listCompletionTables("pg-1", "app", "", 20, "public");

    // Match by Chinese comment
    const matchedByComment = store.lookupLocalCompletionTables("pg-1", "app", "用户", 20, "public");
    expect(matchedByComment.map((t) => t.name)).toEqual(["t_user"]);

    // Match by comment pinyin initials
    const matchedByPinyin = store.lookupLocalCompletionTables("pg-1", "app", "ddb", 20, "public");
    expect(matchedByPinyin.map((t) => t.name)).toEqual(["t_order"]);
  });

  it("loads an Oracle simple-tree table for locate regardless of schema identifier case (#15212)", async () => {
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listTables: vi.fn().mockResolvedValue([{ name: "EMP", table_type: "TABLE", comment: null }]),
      listTablesByPage: vi.fn(),
    }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settings = useSettingsStore();
    settings.editorSettings.sidebarObjectDisplay = "simple";

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [oracleConnection()];
    store.connectedIds.add("oracle-1");
    store.treeNodes = [
      {
        id: "oracle-1",
        label: "Oracle",
        type: "connection",
        connectionId: "oracle-1",
        children: [{ id: "oracle-1:HR:HR", label: "HR", type: "schema", connectionId: "oracle-1", database: "HR", schema: "HR", children: [] }],
      },
    ];

    const loaded = await store.loadTableForLocate({ connectionId: "oracle-1", database: "hr", schema: "hr", tableName: "EMP" });
    expect(loaded).toBe(true);
    expect(store.treeNodes[0]?.children?.[0]?.children?.map((child) => child.label)).toContain("EMP");
  });

  it("uses currentSchema for Dameng non-global table assistant searches (#15630)", async () => {
    const completionAssistantSearch = vi.fn().mockResolvedValue({
      candidates: [{ name: "SYS_USER", kind: "table", schema: "YJ1235" }],
      incomplete: false,
      fallback_used: false,
    });

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [damengConnection()];
    store.connectedIds.add("dameng-1");

    const tables = await store.listCompletionTables("dameng-1", "", "", 500, undefined, false, "YJ1235");

    expect(completionAssistantSearch).toHaveBeenCalledWith(expect.objectContaining({ schema: "YJ1235", parent_schema: "YJ1235", global_search: false }));
    expect(tables).toEqual([{ name: "SYS_USER", schema: "YJ1235", type: "table" }]);
  });

  it("forwards identifier quoting as case_sensitive and avoids caching empty column results (#15630)", async () => {
    const completionAssistantSearch = vi
      .fn()
      .mockResolvedValueOnce({ candidates: [], incomplete: false, fallback_used: false })
      .mockResolvedValueOnce({
        candidates: [{ name: "id", kind: "column", schema: "YJ1235", parent_schema: "YJ1235", parent_name: "SYS_USER", data_type: "VARCHAR(36 CHAR)" }],
        incomplete: false,
        fallback_used: false,
      })
      .mockResolvedValueOnce({
        candidates: [{ name: "ExactId", kind: "column", schema: "YJ1235", parent_schema: "YJ1235", parent_name: "Sys_User", data_type: "BIGINT" }],
        incomplete: false,
        fallback_used: false,
      });
    const getColumns = vi.fn().mockResolvedValueOnce([]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      getColumns,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [damengConnection()];
    store.connectedIds.add("dameng-1");

    // Transient empty response must not poison the column cache.
    await expect(store.listCompletionColumns("dameng-1", "", "sys_user", "YJ1235", { tableQuoted: false, schemaQuoted: false })).resolves.toEqual([]);
    const retried = await store.listCompletionColumns("dameng-1", "", "sys_user", "YJ1235", { tableQuoted: false, schemaQuoted: false });
    expect(retried).toEqual([expect.objectContaining({ name: "id", table: "SYS_USER", schema: "YJ1235" })]);

    // Quoted identifiers set case_sensitive: true.
    const quoted = await store.listCompletionColumns("dameng-1", "", "Sys_User", "YJ1235", { tableQuoted: true, schemaQuoted: false });
    expect(quoted).toEqual([expect.objectContaining({ name: "ExactId", table: "Sys_User", schema: "YJ1235" })]);
    expect(completionAssistantSearch).toHaveBeenNthCalledWith(1, expect.objectContaining({ parent_name: "SYS_USER", parent_schema: "YJ1235", case_sensitive: false }));
    expect(completionAssistantSearch).toHaveBeenNthCalledWith(3, expect.objectContaining({ parent_name: "Sys_User", parent_schema: "YJ1235", case_sensitive: true }));
  });

  it("resolves Dameng local completion caches across empty tab databases and falls back to login schema on assistant error (#16649)", async () => {
    const completionAssistantSearch = vi.fn().mockRejectedValue(new Error("assistant unavailable"));
    const listTables = vi.fn().mockResolvedValue([{ name: "SYS_USER", schema: "DBX_TEST", table_type: "TABLE" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      completionAssistantSearch,
      listTables,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [damengConnection()];
    store.connectedIds.add("dameng-1");
    store.treeNodes = [
      {
        id: "dameng-1",
        label: "Dameng",
        type: "connection",
        connectionId: "dameng-1",
        children: [
          {
            id: "dameng-1:DMHR",
            label: "DMHR",
            type: "schema",
            connectionId: "dameng-1",
            database: "DMHR",
            schema: "DMHR",
            children: [
              {
                id: "dameng-1:DMHR:EMPLOYEE",
                label: "EMPLOYEE",
                type: "table",
                connectionId: "dameng-1",
                database: "DMHR",
                schema: "DMHR",
              },
            ],
          },
        ],
      },
    ];

    expect(store.lookupLocalCompletionSchemas("dameng-1", "")).toEqual(["DMHR"]);
    expect(store.lookupLocalCompletionTables("dameng-1", "", "employee", 50, "dmhr")).toEqual([{ name: "EMPLOYEE", schema: "DMHR", type: "table" }]);
    expect(store.lookupLocalCompletionTables("dameng-1", "OTHER_SCHEMA", "employee", 50)).toEqual([{ name: "EMPLOYEE", schema: "DMHR", type: "table" }]);

    const fallbackTables = await store.listCompletionTables("dameng-1", "", "sys_user", 50, undefined, false, undefined);
    expect(listTables).toHaveBeenCalledWith("dameng-1", "", "DBX_TEST", "sys_user", 50);
    expect(fallbackTables).toEqual([{ name: "SYS_USER", schema: "DBX_TEST", type: "table" }]);
  });
});
