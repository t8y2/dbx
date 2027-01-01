import { computed } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryResult } from "@/types/database";

const mocks = vi.hoisted(() => ({
  buildSortedQuerySql: vi.fn(),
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
  buildSortedQuerySql: mocks.buildSortedQuerySql,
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
    editorSettings: { pageSize: 200, queryResultMaxRowsEnabled: true, queryResultMaxRows: 1000, autoCalculateTotalRows: false, openTabsRestoreMode: "all", confirmUnsavedSqlClose: false, keepExplicitTransactionInAutoCommit: true },
  }),
}));

vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const okResult: QueryResult = { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

describe("Batch result sources and execution targets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildSortedQuerySql.mockReset().mockResolvedValue({ ok: true, sql: "SELECT sorted" });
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

  it.each(["mysql", "sqlserver"])("keeps the empty execution target separate from the saved label database (%s)", async (dbType) => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: dbType, database: "db_a" });
    const row = (name: string | null): QueryResult => ({ ...okResult, columns: ["name"], rows: [[name]] });
    mocks.executeMulti.mockResolvedValueOnce([row(null), { ...okResult, server_message: dbType === "sqlserver" || undefined }, row("db_b")]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const query = dbType === "mysql" ? "SELECT DATABASE() AS name" : "SELECT DB_NAME() AS name";
    const sql = [query, "USE db_b", query].join(dbType === "mysql" ? "; " : "\n");
    const id = store.createTab("connection", "", "Query", "query", undefined, sql);
    await store.executeTabSql(id, sql);
    const tab = store.getExecutionTab(id)!;
    expect(tab.results?.map((result) => result.sourceExecutionTarget?.database)).toEqual(["", undefined, "db_b"]);
    store.setActiveResultIndex(id, 0);
    expect(store.activeResultExecutionTarget(id)?.database).toBe("");
    expect(store.activeBatchExecutionTarget(id)?.database).toBe("");
    expect(await store.buildQueryResultExportRequest(id, { exportId: "fixture", filePath: "test.csv", format: "csv" })).toMatchObject({ database: "", sql: query });
  });

  it("paginates the isolated SELECT after leading USE statements", async () => {
    mocks.getConfig.mockReturnValue({ id: "connection", name: "Test", db_type: "sqlserver" });
    const query = "SELECT id FROM items ORDER BY id";
    const page = "SELECT TOP (200) id FROM items ORDER BY id";
    const sql = "USE next\n" + query;
    mocks.preparePaginationPlan.mockResolvedValueOnce({ sqlToExecute: page, pageSql: page, pageLimit: 200, pageOffset: 0 });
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

  it.each([
    ["SET NOCOUNT ON\nSELECT DB_NAME() AS name", false],
    ["IF 1=1 SELECT DB_NAME() AS name", true],
    ["IF UPDATE([status])\nSELECT DB_NAME() AS name", true],
    ["WHILE @i > 0\nSELECT DB_NAME() AS name", true],
  ])("follows a successful leading USE even with an implicit body (%s)", async (body, ambiguous) => {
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
    expect(tab.results?.[1]?.sourceStatement).toBe(ambiguous ? undefined : "SELECT DB_NAME() AS name");
    expect(tab.results?.[1]?.sourceStatementAmbiguous === true).toBe(ambiguous);
    if (ambiguous) {
      expect(mocks.preparePaginationPlan).not.toHaveBeenCalled();
      expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe(sql);
    }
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

  async function grid(sql: string, dbType = "sqlserver") {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const store = useQueryStore();
    mocks.getConfig.mockReturnValue({ id: "connection", db_type: dbType });
    const id = store.createTab("connection", "original", "Query", "query", undefined, sql);
    const tab = store.tabs.find((entry) => entry.id === id)!;
    await store.executeTabSql(id, sql);
    const first = tab.results?.findIndex((result) => result.columns.length && !result.server_message);
    if (first !== undefined && first >= 0) store.setActiveResultIndex(id, first);
    expect(tab.result?.columns.length).toBeGreaterThan(0);
    mocks.executeMulti.mockClear();
    return { id, tab, store, actions: useDataGridActions(computed(() => tab)) };
  }

  const unsafeInitializers = [
    "DECLARE @id bigint = NEXT VALUE FOR dbo.ids;",
    "DECLARE @id bigint = 42; SET @id = (nExT/**/VaLuE -- sequence\n FoR dbo.ids);",
    "DECLARE @id bigint\nSELECT @id = NEXT VALUE FOR dbo.ids;",
    "DECLARE @id int = 7\nDISABLE TRIGGER dbo.audit ON dbo.items",
    "DECLARE @id int = 1; SET @id = 7\nDISABLE TRIGGER ALL ON dbo.items;",
  ];
  it.each(unsafeInitializers)("危险变量批次只执行原始提交，刷新、排序、翻页和导出均不重放（%s）", async (initializer) => {
    const sql = `${initializer}\nSELECT id FROM items WHERE id = @id`;
    const row = { ...okResult, columns: ["id"], rows: [[7]], has_more: true };
    const submitted: string[] = [];
    mocks.executeMulti.mockImplementationOnce(async (_id, _database, statement) => {
      submitted.push(statement);
      return [row];
    });
    const { id, tab, actions, store } = await grid(sql);
    expect(submitted).toEqual([sql]);
    expect(tab.result).toMatchObject({ sourceStatementAmbiguous: true, truncated: true, has_more: false });
    expect(tab.result?.sourceStatement).toBeUndefined();
    expect(tab.result?.sourcePreamble).toBeUndefined();
    await actions.onReloadData(id, sql);
    await actions.onReloadData(id, sql, undefined, undefined, undefined, undefined, undefined, "refresh");
    await actions.onSort(id, "id", 0, "desc");
    await actions.onPaginate(id, 200, 200);
    expect(store.captureQueryResultExportRequest(id)).toBeUndefined();
    await expect(store.fetchTabResultForExport(id)).rejects.toThrow();
    expect(mocks.buildSortedQuerySql).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it.each(["DECLARE @id bigint = NEXT VALUE FOR dbo.ids", "DECLARE @id int\nDISABLE TRIGGER dbo.audit ON dbo.items"])("禁止整组刷新危险批次，其他批次仍按各自的执行库和常量导出（%s）", async (initializer) => {
    const sql = `${initializer}; SELECT @id AS id;\nGO\nUSE archive; DECLARE @id int = 42; SELECT id FROM items WHERE id = @id;`;
    const row = { ...okResult, columns: ["id"], rows: [[7]], truncated: true };
    mocks.executeMulti.mockResolvedValueOnce([row, { ...okResult, server_message: true }, { ...row }]);
    const { id, tab, actions, store } = await grid(sql);
    expect(tab.results?.[0]?.sourceStatementAmbiguous).toBe(true);
    expect(store.captureTabResultForExport(id, tab.results?.[0])).toBeUndefined();
    store.setActiveResultIndex(id, 2);
    const safeSql = "DECLARE @id int = 42;\nSELECT id FROM items WHERE id = @id";
    expect(await store.buildQueryResultExportRequest(id, { exportId: "fixture", filePath: "test.csv", format: "csv" })).toMatchObject({ sql: safeSql, queryBaseSql: safeSql, database: "archive" });
    for (const intent of ["refresh", "auto-refresh"] as const) {
      await actions.onReloadData(id, safeSql, undefined, undefined, undefined, undefined, undefined, intent);
    }
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });

  it("排序后批量导出只接收当前结果已验证的常量前置语句", async () => {
    const preamble = "DECLARE @id int = 42;";
    const query = "SELECT id FROM items WHERE id = @id";
    const row = { ...okResult, columns: ["id"], rows: [[42]], truncated: true };
    mocks.executeMulti.mockResolvedValueOnce([row, { ...row }]);
    const { id, tab, store } = await grid(`${preamble} ${query}; SELECT @id AS id`);
    tab.resultSortedSql = `${preamble}\n${query} ORDER BY id DESC`;
    const capture = store.captureTabResultForExport(id, tab.result);
    expect(capture).toBeDefined();
    mocks.preparePaginationPlan.mockResolvedValueOnce({ sqlToExecute: tab.resultSortedSql, pageLimit: 200, pageOffset: 0, useAgentResultSession: false });
    mocks.executeMulti.mockResolvedValueOnce([{ ...row, truncated: false }]);
    await capture!();
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe(tab.resultSortedSql);
    tab.resultSortedSql = `DECLARE @id int = NEXT VALUE FOR dbo.ids;\n${query} ORDER BY id DESC`;
    expect(store.captureTabResultForExport(id, tab.result)).toBeUndefined();
    expect(mocks.executeMulti).toHaveBeenCalledOnce();
  });

  it("stops load-more without replaying an implicit SQL Server write batch", async () => {
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, columns: ["id"], rows: [[1]], has_more: true }]);
    const { id, tab, actions } = await grid("INSERT INTO logs(id) VALUES(1)\nSELECT id FROM logs");
    expect(tab.result).toMatchObject({ sourceStatementAmbiguous: true, truncated: true, has_more: false });
    await actions.onPaginate(id, 1, 200, undefined, undefined, true);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.result?.rows).toEqual([[1]]);
    expect(tab.result?.has_more).toBe(false);
  });

  it.each([
    "SELECT * INTO #copied FROM products\nSELECT * FROM #copied",
    "SELECT * INTO #copied FROM products;\nSELECT * FROM #copied",
    "INSERT INTO logs(id) VALUES(1)\nSELECT id FROM logs",
    "BEGIN INSERT INTO logs(id) VALUES(1); SELECT id FROM logs; END",
    "WITH ids AS (SELECT 1 AS id) INSERT INTO logs OUTPUT inserted.id SELECT id FROM ids",
  ])("never replays writes on database sort or clear (%s)", async (sql) => {
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, columns: ["id"], rows: [[1]] }]);
    const { id, tab, actions } = await grid(sql);
    tab.resultSortDirection = "desc";
    await actions.onSort(id, "id", 0, "asc");
    expect(tab.resultSortDirection).toBe("desc");
    await actions.onSort(id, "id", 0, null);
    expect(tab.resultSortDirection).toBe("desc");
    expect(mocks.buildSortedQuerySql).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });

  it.each(["SELECT 'C:\\' AS path, 'SELECT' AS label", "WITH paths AS (SELECT 1 AS path) SELECT path FROM paths", "SELECT 1 AS path UNION ALL SELECT 2"])("sorts and clears an isolated query (%s)", async (sql) => {
    mocks.executeMulti.mockImplementation(async () => [{ ...okResult, columns: ["path", "label"], rows: [["C:\\", "SELECT"]] }]);
    const { id, actions } = await grid(sql);
    await actions.onSort(id, "path", 0, "asc");
    expect(mocks.buildSortedQuerySql).toHaveBeenCalledWith(expect.objectContaining({ originalSql: sql }));
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe("SELECT sorted");
    await actions.onSort(id, "path", 0, null);
    expect(mocks.executeMulti.mock.calls[1]?.[2]).toBe(sql);
  });

  it("discards a pending sort after switching results and refreshes from the starting database", async () => {
    const sql = "SELECT 1 AS id; USE next; SELECT 2 AS id";
    const row = (id: number) => ({ ...okResult, columns: ["id"], rows: [[id]] });
    mocks.executeMulti.mockImplementation(async () => [row(1), { ...okResult }, row(2)]);
    const { id, store, actions } = await grid(sql, "mysql");
    const pending = actions.onSort(id, "id", 0, "desc");
    store.setActiveResultIndex(id, 2);
    await pending;
    expect(mocks.buildSortedQuerySql).toHaveBeenCalledOnce();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    await actions.onReloadData(id, undefined, undefined, undefined, undefined, undefined, undefined, "refresh");
    expect(mocks.executeMulti.mock.calls[0]?.slice(1, 3)).toEqual(["original", sql]);
  });

  describe("SQL Server result mapping", () => {
    beforeEach(() => {
      mocks.getConfig.mockReturnValue({ id: "sql-1", db_type: "sqlserver", database: "app" });
      mocks.executeMulti.mockImplementation(async () => [{ ...okResult, columns: ["id"], rows: [[1]] }]);
    });
    it.each(["\n", " "])("按原文执行无分号的 SELECT 批次并标记结果来源（分隔符 %j）", async (separator) => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const first = "SELECT * FROM tms_Zone A WHERE A.charge_group = 'EXW'";
      const second = "SELECT * FROM tms_ZoneDetails A WHERE A.charge_group = 'EXW'";
      const sql = `${first}${separator}${second};`;
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, sql);
      mocks.executeMulti.mockImplementation(async (_id, _database, _sql, _schema, _executionId, options) => [
        { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["detail_id"], rows: Array.from({ length: 350 }, (_, index) => [index + 1]).slice(0, options.maxRows), affected_rows: 0, execution_time_ms: 1 },
      ]);

      await store.executeTabSql(tabId, sql, { sourceOffset: 0 });

      expect(mocks.preparePaginationPlan).not.toHaveBeenCalled();
      expect(mocks.executeMultiWithProgress).not.toHaveBeenCalled();
      expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
      expect(mocks.executeMulti.mock.calls[0]![2]).toBe(sql);
      expect(mocks.executeMulti.mock.calls[0]![5]).toMatchObject({ maxRows: 1000 });
      const results = store.tabs.find((tab) => tab.id === tabId)?.results;
      expect(results?.map((result) => [result.sourceLabel, result.sourceStatement, result.sourceFrom, result.rows.length])).toEqual([
        ["app.tms_Zone", first, 0, 1],
        ["app.tms_ZoneDetails", second, first.length + 1, 350],
      ]);
    });

    it("SQL Server 批次结果只能用独立行的前置注释命名", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const sql = "-- name: Zones\nSELECT * FROM tms_Zone -- comment on the first query\nSELECT * FROM tms_ZoneDetails\n-- name: Archive\nSELECT * FROM tms_Archive";
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, sql);
      mocks.executeMulti.mockResolvedValueOnce(Array.from({ length: 3 }, () => ({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 })));

      await store.executeTabSql(tabId, sql, { sourceOffset: 0 });

      expect(store.tabs.find((tab) => tab.id === tabId)?.results?.map((result) => result.sourceLabel)).toEqual(["Zones", "app.tms_ZoneDetails", "Archive"]);
    });

    it("SQL Server 批次的设置和消息不占用数据结果的位置", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const first = "SELECT id FROM products";
      const second = "SELECT id FROM archive";
      const sql = `SET NOCOUNT ON;\n${first} PRINT 'note' ${second}`;
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, sql);
      const dataResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
      const message = { columns: ["Message"], rows: [["note"]], affected_rows: 0, execution_time_ms: 0, server_message: true };
      mocks.executeMulti.mockResolvedValueOnce([dataResult, message, { ...message }, { ...dataResult }]);

      await store.executeTabSql(tabId, sql, { sourceOffset: 0 });

      expect(mocks.preparePaginationPlan).not.toHaveBeenCalled();
      expect(mocks.executeMulti.mock.calls[0]![2]).toBe(sql);
      expect(mocks.executeMulti.mock.calls[0]![5]).toMatchObject({ maxRows: 1000 });
      expect(store.tabs.find((tab) => tab.id === tabId)?.results?.map((result) => result.sourceLabel)).toEqual(["app.products", undefined, undefined, "app.archive"]);
    });

    it("带分号的 SQL Server 查询也会跳过警告并给数据页签标记来源", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const first = "SELECT SUM(id) FROM products";
      const second = "SELECT id FROM archive";
      const sql = `-- name: Products\n${first};\n${second};`;
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, sql);
      const dataResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
      const warning = { columns: ["Message"], rows: [["warning"]], affected_rows: 0, execution_time_ms: 0, server_message: true };
      mocks.executeMulti.mockResolvedValueOnce([dataResult, warning, { ...dataResult }]);

      await store.executeTabSql(tabId, sql, { sourceOffset: 0 });

      expect(mocks.preparePaginationPlan).toHaveBeenCalled();
      expect(mocks.executeMulti.mock.calls[0]![2]).toBe(sql);
      expect(store.tabs.find((tab) => tab.id === tabId)?.results?.map((result) => [result.sourceLabel, result.sourceStatement])).toEqual([
        ["Products", first],
        [undefined, undefined],
        ["app.archive", second],
      ]);
    });

    it("带分号的 SQL Server 批次含 SET 和 PRINT 时也按数据结果对齐来源", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const first = "SELECT id FROM products";
      const second = "SELECT id FROM archive";
      const sql = `SET NOCOUNT ON;\n-- name: Products\n${first};\nPRINT 'note';\n${second};`;
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, sql);
      const dataResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
      const message = { columns: ["Message"], rows: [["note"]], affected_rows: 0, execution_time_ms: 0, server_message: true };
      mocks.executeMulti.mockResolvedValueOnce([dataResult, message, { ...dataResult }]);

      await store.executeTabSql(tabId, sql, { sourceOffset: 0 });

      expect(store.tabs.find((tab) => tab.id === tabId)?.results?.map((result) => [result.sourceLabel, result.sourceStatement])).toEqual([
        ["Products", first],
        [undefined, undefined],
        ["app.archive", second],
      ]);
    });

    it("从原始文档恢复选区前的行注释名称并忽略嵌套块注释", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const prefix = "DECLARE @id int\r\n  -- name: Products\r\n  ";
      const sql = "SELECT id FROM products /* outer /* inner */\n-- name: Fake */ SELECT id FROM archive";
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, prefix + sql);
      mocks.executeMulti.mockResolvedValueOnce(Array.from({ length: 2 }, () => ({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 })));

      await store.executeTabSql(tabId, sql, { sourceOffset: prefix.length });

      expect(store.tabs.find((tab) => tab.id === tabId)?.results?.map((result) => [result.sourceLabel, result.sourceFrom])).toEqual([
        ["Products", prefix.length],
        ["app.archive", prefix.length + sql.indexOf("SELECT id FROM archive")],
      ]);
    });

    it("手动选中无分号批次时只用选区内的注释命名", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const prefix = "-- name: Not selected\n";
      const sql = "SELECT id FROM products\n-- name: Archived\nSELECT id FROM archive";
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, prefix + sql);
      mocks.executeMulti.mockResolvedValueOnce(Array.from({ length: 2 }, () => ({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 })));

      await store.executeTabSql(tabId, sql, { sourceOffset: prefix.length, manualSelection: true });

      expect(store.tabs.find((tab) => tab.id === tabId)?.results?.map((result) => [result.sourceLabel, result.sourceFrom])).toEqual([
        ["app.products", prefix.length],
        ["Archived", prefix.length + sql.indexOf("SELECT id FROM archive")],
      ]);
    });

    it("批量导出时每组结果从自己的执行库重新读取", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const sql = "SELECT id FROM products\nUSE archive\nSELECT id FROM products";
      const tabId = store.createTab("sql-1", "app", "Query", "query", undefined, sql);
      const page = (id: number): QueryResult => ({ ...okResult, columns: ["id"], rows: [[id]], truncated: true });
      mocks.executeMulti.mockResolvedValueOnce([page(1), page(2)]);
      await store.executeTabSql(tabId, sql);
      const tab = store.tabs.find((entry) => entry.id === tabId)!;
      store.setActiveResultIndex(tabId, 1);

      mocks.preparePaginationPlan.mockImplementation(async (options: { sql: string }) => ({ sqlToExecute: options.sql, pageLimit: 2, pageOffset: 0, useAgentResultSession: false }));
      const databases: string[] = [];
      mocks.executeMulti.mockImplementation(async (_id, database) => {
        databases.push(database);
        return [{ ...okResult, columns: ["id"], rows: [[1]] }];
      });
      for (const result of tab.results!) await store.captureTabResultForExport(tabId, result)!();

      expect(databases).toEqual(["app", "archive"]);
      expect(tab.activeResultIndex).toBe(1);
    });

    it("SQL Server 批次返回的结果无法逐个对应时不猜测来源", async () => {
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const sql = "SELECT * INTO #copied FROM products\nSELECT * FROM #copied";
      const tabId = store.createTab("sql-1", "app", "Query", "query");

      await store.executeTabSql(tabId, sql);

      expect(store.tabs.find((tab) => tab.id === tabId)?.result?.sourceLabel).toBeUndefined();
      expect(mocks.executeMulti.mock.calls[0]![2]).toBe(sql);
    });

    it.each(["SELECT * FROM products", "SELECT * FROM products\nUNION ALL\nSELECT * FROM archive", "SELECT * FROM (\nSELECT * FROM products\n) AS p", "SELECT * FROM products\n/* outer /* inner */\nSELECT fake FROM archived_products\n*/\nORDER BY id"])(
      "单条 SQL Server 查询仍使用分页计划（%s）",
      async (sql) => {
        const { useQueryStore } = await import("@/stores/queryStore");
        const store = useQueryStore();
        const tabId = store.createTab("sql-1", "app", "Query", "query");

        await store.executeTabSql(tabId, sql);

        expect(mocks.preparePaginationPlan).toHaveBeenCalledWith(expect.objectContaining({ queryBaseSql: sql, pagination: { limit: 200, offset: 0 } }));
      },
    );
  });
});
