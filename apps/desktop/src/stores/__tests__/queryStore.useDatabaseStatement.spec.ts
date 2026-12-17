import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryResult } from "@/types/database";

const mocks = vi.hoisted(() => ({
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  executeQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  saveOpenTabsState: vi.fn(),
  preparePaginationPlan: vi.fn(),
  getConfig: vi.fn(),
  ensureConnected: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  executeMulti: mocks.executeMulti,
  executeMultiWithProgress: mocks.executeMultiWithProgress,
  executeQuery: mocks.executeQuery,
  analyzeEditableQueryEditability: vi.fn().mockResolvedValue({ editable: false, reason: "complex-source" }),
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  saveOpenTabsState: mocks.saveOpenTabsState,
  prepareQueryPaginationExecutionPlan: mocks.preparePaginationPlan,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: mocks.getConfig,
    connectionIdentifierQuote: vi.fn(),
    ensureConnected: mocks.ensureConnected,
    recordConnectionLostError: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { pageSize: 100, openTabsRestoreMode: "all", confirmUnsavedSqlClose: false, keepExplicitTransactionInAutoCommit: true },
  }),
}));

const okResult: QueryResult = { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

describe("queryStore USE database statement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.getConfig.mockReturnValue({ id: "mysql-1", name: "MySQL", db_type: "mysql", query_timeout_secs: 45 });
    mocks.executeMulti.mockReset().mockImplementation(async () => [{ ...okResult }]);
    mocks.executeMultiWithProgress.mockImplementation((connectionId, database, sql, _onProgress, schema, options) => mocks.executeMulti(connectionId, database, sql, schema, options?.executionId, options));
    mocks.executeQuery.mockImplementation(async () => ({ ...okResult }));
    mocks.closeClientConnectionSession.mockResolvedValue(true);
    mocks.saveOpenTabsState.mockResolvedValue(undefined);
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.preparePaginationPlan.mockImplementation(async (options: { sql: string }) => ({ sqlToExecute: options.sql }));
  });

  it("follows a successful USE statement in the tab's database", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "dbx", "Query", "query");

    await store.executeTabSql(tabId, "USE dbx_dup;");

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(store.tabs.find((tab) => tab.id === tabId)?.database).toBe("dbx_dup");
    expect(mocks.closeClientConnectionSession).not.toHaveBeenCalled();
    await store.executeTabSql(tabId, "SET @probe = 12345;");
    await store.executeTabSql(tabId, "SELECT @probe;");
    expect(mocks.executeMulti.mock.calls.map((call) => call[1])).toEqual(["dbx", "dbx_dup", "dbx_dup"]);
    expect(new Set(mocks.executeMulti.mock.calls.map((call) => call[5].clientSessionId)).size).toBe(1);
  });

  it.each([
    { dbType: "mysql", separator: ";\n" },
    { dbType: "sqlserver", separator: ";\n" },
    { dbType: "sqlserver", separator: "\n" },
  ])("retains each result's database and the initial batch target ($dbType, $separator)", async ({ dbType, separator }) => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: dbType });
    const row = (database: string): QueryResult => ({ ...okResult, columns: ["name"], rows: [[database]] });
    const useResult = dbType === "sqlserver" ? { ...row("switched"), server_message: true as const } : { ...okResult };
    mocks.executeMulti.mockResolvedValueOnce([row("original"), useResult, row("next")]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const first = "SELECT 1 AS name";
    const sql = [first, "USE next", "SELECT 2 AS name"].join(separator) + ";";
    const id = store.createTab("connection", "original", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql, { sourceOffset: 0 });

    const tab = store.tabs.find((entry) => entry.id === id)!;
    expect(tab.database).toBe("next");
    expect(tab.results?.map((result) => result.sourceExecutionTarget?.database)).toEqual(["original", undefined, "next"]);
    store.setActiveResultIndex(id, 2);
    expect(store.activeResultExecutionTarget(id)?.database).toBe("next");
    expect(store.activeBatchExecutionTarget(id)?.database).toBe("original");

    store.setActiveResultIndex(id, 0);
    const target = store.activeResultExecutionTarget(id);
    expect(target?.database).toBe("original");
    const exportRequest = await store.buildQueryResultExportRequest(id, { exportId: "fixture", filePath: "test.csv", format: "csv" });
    expect(exportRequest).toMatchObject({ database: "original", sql: first });

    mocks.executeMulti.mockResolvedValueOnce([row("original")]);
    await store.executeTabSql(id, first, {
      executionTarget: target,
      resultBaseSql: first,
      replaceActiveResultInGroup: true,
      preserveResultDuringExecution: true,
    });
    expect(mocks.executeMulti.mock.calls.at(-1)?.[1]).toBe("original");
    expect(tab.database).toBe("next");
    expect(store.activeBatchExecutionTarget(id)?.database).toBe("original");
  });

  it.each([
    { dbType: "mysql", separator: ";\n" },
    { dbType: "sqlserver", separator: ";\n" },
    { dbType: "sqlserver", separator: "\n" },
  ])("records both USE targets from a connection-level tab ($dbType, $separator)", async ({ dbType, separator }) => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: dbType });
    const row = (database: string): QueryResult => ({ ...okResult, columns: ["name"], rows: [[database]] });
    const useResult = { ...okResult, server_message: dbType === "sqlserver" || undefined };
    const results = () => [{ ...useResult }, row("first"), { ...useResult }, row("second")];
    mocks.executeMulti.mockResolvedValueOnce(results()).mockResolvedValueOnce(results());
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const sql = ["USE first", "SELECT * FROM t1", "USE second", "SELECT * FROM t2"].join(separator) + ";";
    const id = store.createTab("connection", "", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql, { sourceOffset: 0 });

    const tab = store.tabs.find((entry) => entry.id === id)!;
    expect(tab.database).toBe("second");
    expect(tab.results?.map((result) => result.sourceExecutionTarget?.database)).toEqual([undefined, "first", undefined, "second"]);
    const batchTarget = store.activeBatchExecutionTarget(id);
    expect(batchTarget?.database).toBe("");
    store.setActiveResultIndex(id, 1);
    expect(store.activeResultExecutionTarget(id)?.database).toBe("first");
    expect(await store.buildQueryResultExportRequest(id, { exportId: "fixture", filePath: "test.csv", format: "csv" })).toMatchObject({
      database: "first",
      sql: "SELECT * FROM t1",
    });

    await store.executeTabSql(id, sql, { executionTarget: batchTarget, preserveResultDuringExecution: true });
    expect(mocks.executeMulti.mock.calls.map((call) => call[1])).toEqual(["", ""]);
  });

  it.each([
    { dbType: "sqlserver", separator: ";\n" },
    { dbType: "sqlserver", separator: "\n" },
    { dbType: "mysql", separator: ";\n" },
  ])("preserves the empty default database target for results before USE ($dbType, $separator)", async ({ dbType, separator }) => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: dbType });
    const row = (database: string): QueryResult => ({ ...okResult, columns: ["name"], rows: [[database]] });
    const useResult = { ...okResult, server_message: dbType === "sqlserver" || undefined };
    mocks.executeMulti.mockResolvedValueOnce([row("default"), { ...useResult }, row("next")]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const first = "SELECT * FROM t_default";
    const sql = [first, "USE next", "SELECT * FROM t_next"].join(separator) + ";";
    const id = store.createTab("connection", "", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql, { sourceOffset: 0 });

    const tab = store.tabs.find((entry) => entry.id === id)!;
    expect(tab.database).toBe("next");
    expect(tab.results?.map((result) => result.sourceExecutionTarget?.database)).toEqual(["", undefined, "next"]);
    store.setActiveResultIndex(id, 0);
    expect(store.activeResultExecutionTarget(id)?.database).toBe("");
    expect(await store.buildQueryResultExportRequest(id, { exportId: "fixture", filePath: "test.csv", format: "csv" })).toMatchObject({
      database: "",
      sql: first,
    });
  });

  it("paginates the isolated SELECT after leading USE statements", async () => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: "sqlserver" });
    const query = "SELECT id FROM items ORDER BY id";
    const page = "SELECT TOP (100) id FROM items ORDER BY id";
    const sql = "USE next\n" + query;
    mocks.preparePaginationPlan.mockResolvedValueOnce({ sqlToExecute: page, pageSql: page, pageLimit: 100, pageOffset: 0 });
    mocks.executeMulti.mockResolvedValueOnce([
      { ...okResult, server_message: true },
      { ...okResult, columns: ["id"], rows: [[1]] },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("connection", "original", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql);

    expect(mocks.preparePaginationPlan).toHaveBeenCalledWith(expect.objectContaining({ sql: query }));
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe("USE next\n" + page);
    expect(store.activeResultExecutionTarget(id)?.database).toBe("next");
  });

  it.each(["SET NOCOUNT ON\nSELECT DB_NAME() AS name", "IF 1=1 SELECT DB_NAME() AS name"])("follows a successful leading USE even with an implicit body (%s)", async (body) => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: "sqlserver" });
    const sql = "USE [next];\n" + body;
    const row = { ...okResult, columns: ["name"], rows: [["next"]] };
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, server_message: true }, row]).mockResolvedValueOnce([{ ...row }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("connection", "original", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql);
    const tab = store.tabs.find((entry) => entry.id === id)!;
    expect(tab.database).toBe("next");
    expect(store.activeBatchExecutionTarget(id)?.database).toBe("original");
    expect(tab.results?.[1]?.sourceStatement).toBe(body.startsWith("IF") ? undefined : "SELECT DB_NAME() AS name");
    await store.executeTabSql(id, "SELECT DB_NAME()");
    expect(mocks.executeMulti.mock.calls.at(-1)?.[1]).toBe("next");
  });

  it("does not follow an unsuccessful USE in a mixed SQL Server batch", async () => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: "sqlserver" });
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, execution_error: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("connection", "original", "Query", "query");
    await store.executeTabSql(id, "USE missing;\nSET NOCOUNT ON\nSELECT DB_NAME()");
    expect(store.tabs.find((entry) => entry.id === id)?.database).toBe("original");
  });

  it("does not apply single-query pagination to an implicit mixed SQL Server batch", async () => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: "sqlserver" });
    const sql = "USE next\nSELECT id FROM items\nPRINT 'done'";
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, columns: ["id"], rows: [[1]] }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("connection", "original", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql);

    expect(mocks.preparePaginationPlan).not.toHaveBeenCalled();
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe(sql);
  });

  it.each(["execution error", "empty columns", "request rejection"])("inherits provenance when replacing the first result with %s", async (failure) => {
    const row: QueryResult = { ...okResult, columns: ["name"], rows: [["original"]] };
    mocks.executeMulti.mockResolvedValueOnce([{ ...row, statement_index: 0 }, { ...okResult }, { ...row, statement_index: 2 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const first = "SELECT 1 AS name";
    const sql = first + "; USE next; SELECT 2 AS name;";
    const id = store.createTab("mysql-1", "original", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql);
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.setActiveResultIndex(id, 0);
    const before = tab.results!.slice();
    if (failure === "request rejection") mocks.executeMulti.mockRejectedValueOnce(new Error("request failed"));
    else mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, execution_error: failure === "execution error" }]);
    await store.executeTabSql(id, first, {
      executionTarget: store.activeResultExecutionTarget(id),
      resultBaseSql: first,
      replaceActiveResultInGroup: true,
      preserveResultDuringExecution: true,
    });

    expect(tab.database).toBe("next");
    expect(tab.result).toBe(tab.results?.[0]);
    expect(tab.result?.statement_index).toBe(0);
    expect(tab.results?.slice(1)).toEqual(before.slice(1));
    expect(store.activeResultExecutionTarget(id)?.database).toBe("original");
    expect(store.activeBatchExecutionTarget(id)?.database).toBe("original");
  });

  it("keeps the tab on its database when the USE statement fails", async () => {
    mocks.executeMulti.mockResolvedValue([{ ...okResult, execution_error: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "dbx", "Query", "query");

    await store.executeTabSql(tabId, "USE missing_db;");

    expect(store.tabs.find((tab) => tab.id === tabId)?.database).toBe("dbx");
  });

  it("keeps an explicit transaction reachable across USE and toolbar database changes", async () => {
    mocks.executeMulti.mockResolvedValue([{ ...okResult, auto_commit_open_transaction: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === tabId)!;
    await store.executeTabSql(tabId, "/* begin */ START TRANSACTION;");
    await store.executeTabSql(tabId, "USE dbx_dup;");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    store.updateDatabase(tabId, "dbx");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    expect(mocks.closeClientConnectionSession).not.toHaveBeenCalled();
    mocks.executeMulti.mockResolvedValue([{ ...okResult, auto_commit_open_transaction: false }]);
    await store.executeTabSql(tabId, "COMMIT;");
    expect(tab.autoCommitOpenTransaction).toBe(false);
    expect(mocks.executeMulti.mock.calls.every((call) => call[5].preserveExplicitTransaction)).toBe(true);
  });

  it.each([false, true])("clears the old transaction when a lost physical session is reported (throws=%s)", async (throws) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === tabId)!;
    tab.autoCommitOpenTransaction = true;
    const message = "MYSQL_CLIENT_SESSION_LOST: The original session was lost";
    if (throws) mocks.executeMulti.mockRejectedValue(new Error(message));
    else mocks.executeMulti.mockResolvedValue([{ ...okResult, execution_error: true, columns: ["Error"], rows: [[message]] }]);
    await store.executeTabSql(tabId, "COMMIT;");
    expect(tab.autoCommitOpenTransaction).toBe(false);
    expect(tab.result?.execution_error).toBe(true);
    expect(JSON.stringify(tab.result?.rows)).toContain("MYSQL_CLIENT_SESSION_LOST");
  });

  it.each([false, true])("does not clear a newer transaction when an older request reports a lost session (throws=%s)", async (throws) => {
    let finish!: (results: QueryResult[]) => void;
    let reject!: (error: Error) => void;
    mocks.executeMulti.mockReturnValue(
      new Promise((resolve, fail) => {
        finish = resolve;
        reject = fail;
      }),
    );
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const pending = store.executeTabSql(id, "COMMIT");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalled());
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.executionId = "newer-execution";
    tab.autoCommitOpenTransaction = true;
    if (throws) reject(new Error("MYSQL_CLIENT_SESSION_LOST: old session"));
    else finish([{ ...okResult, execution_error: true, auto_commit_open_transaction: false, columns: ["Error"], rows: [["MYSQL_CLIENT_SESSION_LOST: old session"]] }]);
    await pending;
    expect(tab.autoCommitOpenTransaction).toBe(true);
  });

  it("does not let a pending USE overwrite a newer toolbar database selection", async () => {
    let finish!: (results: QueryResult[]) => void;
    mocks.executeMulti.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.autoCommitOpenTransaction = true;
    const pending = store.executeTabSql(id, "USE earlier_database");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalled());
    store.updateDatabase(id, "latest_database");
    finish([{ ...okResult, auto_commit_open_transaction: true }]);
    await pending;
    expect(tab.database).toBe("latest_database");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    expect(mocks.closeClientConnectionSession).not.toHaveBeenCalled();
  });

  it("does not follow USE for dialects where it is not a database switch", async () => {
    mocks.getConfig.mockReturnValue({ id: "pg-1", name: "PostgreSQL", db_type: "postgres", query_timeout_secs: 45 });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "public_db", "Query", "query");

    await store.executeTabSql(tabId, "USE other_db;");

    expect(store.tabs.find((tab) => tab.id === tabId)?.database).toBe("public_db");
  });

  it("follows a successful USE for ClickHouse, whose HTTP sessions are stateless (#14798)", async () => {
    // ClickHouse runs every request with an explicit database parameter, so the
    // tab database IS the session state: a successful USE must switch it or
    // every subsequent query silently runs against the wrong database.
    mocks.getConfig.mockReturnValue({ id: "ch-1", name: "ClickHouse", db_type: "clickhouse", query_timeout_secs: 45 });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("ch-1", "default", "Query", "query");

    await store.executeTabSql(tabId, "USE `finance_prod_dw`;");

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(store.tabs.find((tab) => tab.id === tabId)?.database).toBe("finance_prod_dw");
    await vi.waitFor(() => expect(mocks.closeClientConnectionSession).toHaveBeenCalled());
  });
});
