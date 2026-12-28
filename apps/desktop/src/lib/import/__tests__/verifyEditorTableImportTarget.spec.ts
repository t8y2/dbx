import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { editorTableImportFailureMessage, isWritableImportTableType, runQueryTabTableImport, sourceTabMatchesImportOrigin, verifyEditorTableImportTarget, type SqlImportTableOriginContext } from "@/lib/import/verifyEditorTableImportTarget";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import type { ConnectionConfig, QueryTab, TableInfo } from "@/types/database";

function makeConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "conn-pg",
    name: "Postgres Demo",
    db_type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "shop",
    username: "postgres",
    transport_layers: [],
    ...overrides,
  } as unknown as ConnectionConfig;
}

function makeTab(overrides: Partial<QueryTab> = {}): QueryTab {
  return {
    id: "tab-1",
    title: "Query 1",
    connectionId: "conn-pg",
    database: "shop",
    schema: "public",
    sql: "SELECT * FROM orders",
    isExecuting: false,
    mode: "query",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isWritableImportTableType", () => {
  it("accepts real writable table types and rejects views, foreign tables, super tables, and empty types", () => {
    for (const writable of ["TABLE", "BASE TABLE", "base_table", "PARTITIONED TABLE", "SYSTEM VERSIONED", "CHILD TABLE"]) {
      expect(isWritableImportTableType(writable), writable).toBe(true);
    }
    for (const nonWritable of [undefined, null, "", "VIEW", "MATERIALIZED VIEW", "MATERIALIZED_VIEW", "SYSTEM VIEW", "FOREIGN TABLE", "EXTERNAL TABLE", "STABLE", "SUPER TABLE", "SYNONYM", "SEQUENCE", "FUNCTION"]) {
      expect(isWritableImportTableType(nonWritable), String(nonWritable)).toBe(false);
    }
  });
});

describe("verifyEditorTableImportTarget", () => {
  it("verifies an uncached writable table via connection metadata and returns canonical coordinates", async () => {
    const conn = makeConnection();
    const listTables = vi.fn(async (): Promise<TableInfo[]> => [{ name: "orders", table_type: "BASE TABLE", schema: "public" }]);
    const ensureConnected = vi.fn(async () => undefined);

    const result = await verifyEditorTableImportTarget({
      target: { name: "orders", database: "shop", schema: "public" },
      origin: { tabId: "tab-1", connectionId: conn.id, database: "shop", schema: "public" },
      getConnection: (id) => (id === conn.id ? conn : undefined),
      ensureConnected,
      listTables,
    });

    expect(ensureConnected).toHaveBeenCalledWith(conn.id);
    expect(listTables).toHaveBeenCalledWith(conn.id, "shop", "public", "orders", undefined);
    expect(result).toEqual({
      ok: true,
      target: { connectionId: conn.id, database: "shop", schema: "public", tableName: "orders" },
    });
  });

  it("rejects an uncached view, materialized view, foreign table, or missing identifier", async () => {
    const conn = makeConnection();

    for (const [name, rows, expectedReason] of [
      ["v_orders", [{ name: "v_orders", table_type: "VIEW" }], "not-writable-table"],
      ["mv_orders", [{ name: "mv_orders", table_type: "MATERIALIZED VIEW" }], "not-writable-table"],
      ["ext_orders", [{ name: "ext_orders", table_type: "FOREIGN TABLE" }], "not-writable-table"],
      ["column_id", [{ name: "orders", table_type: "BASE TABLE" }], "target-not-found"],
    ] as const) {
      const result = await verifyEditorTableImportTarget({
        target: { name, database: "shop", schema: "public" },
        origin: { tabId: "tab-1", connectionId: conn.id, database: "shop", schema: "public" },
        getConnection: () => conn,
        ensureConnected: async () => undefined,
        listTables: async () => [...rows],
      });

      expect(result, name).toMatchObject({ ok: false, reason: expectedReason, objectName: name });
    }
  });

  it("re-verifies stale cached table targets against live metadata", async () => {
    const conn = makeConnection();
    const result = await verifyEditorTableImportTarget({
      target: { name: "orders", database: "shop", schema: "public", type: "table" },
      origin: { tabId: "tab-1", connectionId: conn.id, database: "shop", schema: "public" },
      getConnection: () => conn,
      ensureConnected: async () => undefined,
      listTables: async () => [{ name: "orders", table_type: "VIEW" }],
    });

    expect(result).toEqual({ ok: false, reason: "not-writable-table", objectName: "orders" });
  });

  it("respects dialect identifier folding and quoted exact case across Postgres, Oracle, and MySQL", async () => {
    const pgConn = makeConnection();
    // Postgres: unquoted `orders` matches the lowercase view rather than quoted `"Orders"` table.
    const pgViewHit = await verifyEditorTableImportTarget({
      target: { name: "orders", database: "shop", schema: "public" },
      origin: { connectionId: pgConn.id, database: "shop", schema: "public" },
      getConnection: () => pgConn,
      ensureConnected: async () => undefined,
      listTables: async () => [
        { name: "Orders", table_type: "BASE TABLE" },
        { name: "orders", table_type: "VIEW" },
      ],
    });
    expect(pgViewHit).toEqual({ ok: false, reason: "not-writable-table", objectName: "orders" });

    // Postgres: quoted `"Orders"` matches `"Orders"` exactly.
    const pgQuotedHit = await verifyEditorTableImportTarget({
      target: { name: "Orders", database: "shop", schema: "public", nameQuoted: true },
      origin: { connectionId: pgConn.id, database: "shop", schema: "public" },
      getConnection: () => pgConn,
      ensureConnected: async () => undefined,
      listTables: async () => [
        { name: "Orders", table_type: "BASE TABLE" },
        { name: "orders", table_type: "VIEW" },
      ],
    });
    expect(pgQuotedHit).toEqual({ ok: true, target: { connectionId: pgConn.id, database: "shop", schema: "public", tableName: "Orders" } });

    // Oracle: connection-root-schema resolves database/schema to owner schema and folds unquoted names upper.
    const oraConn = makeConnection({ id: "conn-ora", db_type: "oracle", database: "ORCL", username: "APP" });
    const oraListTables = vi.fn(async (): Promise<TableInfo[]> => [{ name: "ORDERS", table_type: "TABLE" }]);
    const oraHit = await verifyEditorTableImportTarget({
      target: { name: "orders", database: "CORE", schema: "CORE" },
      origin: { connectionId: oraConn.id, database: "ORCL", schema: "APP" },
      getConnection: () => oraConn,
      ensureConnected: async () => undefined,
      listTables: oraListTables,
    });
    expect(oraListTables).toHaveBeenCalledWith("conn-ora", "CORE", "CORE", "orders", undefined);
    expect(oraHit).toEqual({ ok: true, target: { connectionId: "conn-ora", database: "CORE", schema: "CORE", tableName: "ORDERS" } });

    // MySQL: cross-database lookup verifies target database while returning canonical driver table name.
    const mysqlConn = makeConnection({ id: "conn-mysql", db_type: "mysql", database: "shop" });
    const mysqlListTables = vi.fn(async (): Promise<TableInfo[]> => [{ name: "Events", table_type: "BASE TABLE" }]);
    const mysqlHit = await verifyEditorTableImportTarget({
      target: { name: "events", database: "analytics" },
      origin: { connectionId: mysqlConn.id, database: "shop" },
      getConnection: () => mysqlConn,
      ensureConnected: async () => undefined,
      listTables: mysqlListTables,
    });
    expect(mysqlListTables).toHaveBeenCalledWith("conn-mysql", "analytics", "analytics", "events", undefined);
    expect(mysqlHit).toEqual({ ok: true, target: { connectionId: "conn-mysql", database: "analytics", schema: undefined, tableName: "Events" } });
  });

  it("blocks read-only connections and re-checks write access after metadata fetch", async () => {
    setActivePinia(createPinia());
    const unlockStore = useReadOnlyUnlockStore();
    const roConn = makeConnection({ id: "conn-ro", read_only: true });

    const blockedBefore = await verifyEditorTableImportTarget({
      target: { name: "orders", database: "shop", schema: "public" },
      origin: { connectionId: roConn.id, database: "shop", schema: "public" },
      getConnection: () => roConn,
      ensureConnected: async () => undefined,
      listTables: async () => [{ name: "orders", table_type: "BASE TABLE" }],
    });
    expect(blockedBefore).toEqual({ ok: false, reason: "read-only-connection", objectName: "orders" });

    // Unlock expires while listTables is in flight.
    unlockStore.rememberWindow(roConn.id, 60_000);
    const blockedAfter = await verifyEditorTableImportTarget({
      target: { name: "orders", database: "shop", schema: "public" },
      origin: { connectionId: roConn.id, database: "shop", schema: "public" },
      getConnection: () => roConn,
      ensureConnected: async () => undefined,
      listTables: async () => {
        unlockStore.rememberWindow(roConn.id, 0);
        return [{ name: "orders", table_type: "BASE TABLE" }];
      },
    });
    expect(blockedAfter).toEqual({ ok: false, reason: "read-only-connection", objectName: "orders" });
  });

  it("reports verify-failed cleanly when metadata loading throws", async () => {
    const conn = makeConnection();
    const result = await verifyEditorTableImportTarget({
      target: { name: "orders", database: "shop", schema: "public" },
      origin: { connectionId: conn.id, database: "shop", schema: "public" },
      getConnection: () => conn,
      ensureConnected: async () => undefined,
      listTables: async () => {
        throw new Error("permission denied");
      },
    });

    expect(result).toEqual({ ok: false, reason: "verify-failed", objectName: "orders", message: "permission denied" });
    expect(editorTableImportFailureMessage(result as Extract<typeof result, { ok: false }>, (key, params) => `${key}:${JSON.stringify(params ?? {})}`)).toBe('tableImport.editorTargetVerifyFailed:{"message":"permission denied"}');
  });
});

describe("runQueryTabTableImport", () => {
  it("exits with source-tab-changed and never falls back to another active tab when the source tab is closed", async () => {
    const connA = makeConnection({ id: "conn-a", database: "dev_db" });
    const connB = makeConnection({ id: "conn-b", database: "prod_db" });
    const activeOtherTab = makeTab({ id: "tab-active", connectionId: connB.id, database: "prod_db" });
    const tabs = [activeOtherTab];
    const listTables = vi.fn(async () => [{ name: "orders", table_type: "BASE TABLE" }]);
    const onVerified = vi.fn();
    const onRejected = vi.fn();

    const result = await runQueryTabTableImport({
      table: { name: "orders", database: "dev_db", schema: "public", type: "table" },
      tabId: "tab-closed",
      origin: { tabId: "tab-closed", connectionId: connA.id, database: "dev_db", schema: "public" },
      findTab: (id) => tabs.find((tab) => tab.id === id),
      getConnection: (id) => (id === connA.id ? connA : id === connB.id ? connB : undefined),
      ensureConnected: async () => undefined,
      listTables,
      onVerified,
      onRejected,
    });

    expect(result).toEqual({ ok: false, reason: "source-tab-changed", objectName: "orders" });
    expect(listTables).not.toHaveBeenCalled();
    expect(onVerified).not.toHaveBeenCalled();
    expect(onRejected).toHaveBeenCalledWith(result);
  });

  it("aborts when the source tab changes connection or database before or during metadata verification", async () => {
    const connDev = makeConnection({ id: "conn-dev", database: "dev_db" });
    const connProd = makeConnection({ id: "conn-prod", database: "prod_db" });
    const tab = makeTab({ id: "tab-1", connectionId: connDev.id, database: "dev_db", schema: "public" });
    const origin: SqlImportTableOriginContext = { tabId: tab.id, connectionId: connDev.id, database: "dev_db", schema: "public" };
    const onVerified = vi.fn();
    const onRejected = vi.fn();

    // Database mutates while listTables is awaiting response.
    const midFlightResult = await runQueryTabTableImport({
      table: { name: "orders", database: "dev_db", schema: "public" },
      tabId: tab.id,
      origin,
      findTab: (id) => (id === tab.id ? tab : undefined),
      getConnection: (id) => (id === connDev.id ? connDev : connProd),
      ensureConnected: async () => undefined,
      listTables: async () => {
        tab.database = "staging_db";
        return [{ name: "orders", table_type: "BASE TABLE" }];
      },
      onVerified,
      onRejected,
    });

    expect(midFlightResult).toEqual({ ok: false, reason: "source-tab-changed", objectName: "orders" });
    expect(onVerified).not.toHaveBeenCalled();
    expect(onRejected).toHaveBeenCalledWith(midFlightResult);

    // Connection already changed before invocation.
    tab.database = "dev_db";
    tab.connectionId = connProd.id;
    expect(sourceTabMatchesImportOrigin(tab, origin)).toBe(false);

    const preFlightList = vi.fn(async () => [{ name: "orders", table_type: "BASE TABLE" }]);
    const preFlightResult = await runQueryTabTableImport({
      table: { name: "orders", database: "dev_db", schema: "public" },
      tabId: tab.id,
      origin,
      findTab: (id) => (id === tab.id ? tab : undefined),
      getConnection: (id) => (id === connDev.id ? connDev : connProd),
      ensureConnected: async () => undefined,
      listTables: preFlightList,
      onVerified,
      onRejected,
    });

    expect(preFlightResult).toEqual({ ok: false, reason: "source-tab-changed", objectName: "orders" });
    expect(preFlightList).not.toHaveBeenCalled();
    expect(onVerified).not.toHaveBeenCalled();
  });

  it("ignores superseded verification results when a newer import request takes over", async () => {
    const conn = makeConnection();
    const tab = makeTab();
    let activeRequest = 1;
    const onVerified = vi.fn();
    const onRejected = vi.fn();

    await runQueryTabTableImport({
      table: { name: "orders", database: "shop", schema: "public" },
      tabId: tab.id,
      origin: { tabId: tab.id, connectionId: conn.id, database: "shop", schema: "public" },
      findTab: (id) => (id === tab.id ? tab : undefined),
      getConnection: () => conn,
      ensureConnected: async () => undefined,
      listTables: async () => {
        activeRequest = 2;
        return [{ name: "orders", table_type: "BASE TABLE" }];
      },
      isCurrentRequest: () => activeRequest === 1,
      onVerified,
      onRejected,
    });

    expect(onVerified).not.toHaveBeenCalled();
    expect(onRejected).not.toHaveBeenCalled();
  });
});
