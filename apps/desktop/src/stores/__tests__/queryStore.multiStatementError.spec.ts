import { createPinia, setActivePinia } from "pinia";
import { isActiveResultLoading } from "@/lib/sql/queryExecutionState";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { statementExecutionMarkers } from "@/lib/tabs/tabPresentation";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import type { QueryResult } from "@/types/database";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  defaultAutoKeepResults: false,
  continueOnErrorOnBatch: false,
  keepExplicitTransactionInAutoCommit: false,
  reportTransaction: vi.fn(),
  analyzeEditableQueryEditability: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  ensureConnected: vi.fn(),
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  executeQuery: vi.fn(),
  getConnectionConfig: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  saveOpenTabsState: vi.fn(),
  clearDataGridPendingSnapshot: vi.fn(),
  clearDataGridPendingSnapshotsForTab: vi.fn(),
  tabResultSnapshots: new Map<string, unknown>(),
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  cancelQuery: mocks.cancelQuery,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  executeMulti: mocks.executeMulti,
  executeMultiWithProgress: mocks.executeMultiWithProgress,
  executeQuery: mocks.executeQuery,
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: mocks.getConnectionConfig,
    recordConnectionLostError: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { autoCalculateTotalRows: false, pageSize: 100, continueOnErrorOnBatch: mocks.continueOnErrorOnBatch, defaultAutoKeepResults: mocks.defaultAutoKeepResults, keepExplicitTransactionInAutoCommit: mocks.keepExplicitTransactionInAutoCommit },
  }),
}));
vi.mock("@/lib/tabs/tabWindowOwnership", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabWindowOwnership")>()),
  reportTabWindowTransactionState: mocks.reportTransaction,
}));

vi.mock("@/composables/useDataGridEditor", () => ({
  clearDataGridPendingSnapshot: mocks.clearDataGridPendingSnapshot,
  clearDataGridPendingSnapshotsForTab: mocks.clearDataGridPendingSnapshotsForTab,
}));

vi.mock("@/lib/tabs/tabResultCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tabs/tabResultCache")>();
  return {
    ...actual,
    writeTabResultSnapshot: vi.fn(async (key: string, snapshot: unknown) => {
      mocks.tabResultSnapshots.set(key, actual.decodeTabResultSnapshot(actual.encodeTabResultSnapshot(snapshot as Parameters<typeof actual.encodeTabResultSnapshot>[0])));
      return true;
    }),
    readTabResultSnapshot: vi.fn(async (key: string) => mocks.tabResultSnapshots.get(key)),
    deleteTabResultSnapshot: vi.fn(async (key: string) => {
      mocks.tabResultSnapshots.delete(key);
    }),
  };
});

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function structuredTimeoutError() {
  return {
    version: 1 as const,
    code: "DBX-JDBC-2002",
    messageKey: "backendErrors.jdbc.operationTimedOut",
    messageParams: { stage: "execute" },
    source: "jdbcAgent" as const,
    operationOutcome: "unknown" as const,
  };
}

function structuredSqlError(detail = "duplicate key") {
  return {
    version: 1 as const,
    code: "DBX-JDBC-4001",
    messageKey: "backendErrors.jdbc.sqlFailed",
    messageParams: { stage: "execute" },
    source: "jdbcAgent" as const,
    operationOutcome: "unknown" as const,
    detail,
    diagnostics: { category: "sql", stage: "execute" },
  };
}

describe("queryStore multi-statement errors", () => {
  it.each(["oracle", "mysql", "postgres", "sqlite", "dameng", "db2", "sqlserver", "turso", "cloudflare-d1"] as const)(
    "marks selected statements at their absolute editor positions for %s",
    async (databaseType) => {
      mocks.getConnectionConfig.mockReturnValue({ id: "selection-connection", db_type: databaseType, database: "app" });
      mocks.executeMulti.mockResolvedValue([
        { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
      ]);
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const tabId = store.createTab("selection-connection", "app", "Selection");
      const tab = store.tabs.find((item) => item.id === tabId)!;
      tab.sql = "SELECT 0;\n\nSELECT 1;\nSELECT 2;\n\nSELECT 3;";
      const sourceOffset = tab.sql.indexOf("SELECT 1");
      const selectedSql = tab.sql.slice(sourceOffset, tab.sql.indexOf("\n\nSELECT 3"));

      await store.executeCurrentSql(selectedSql, { tabId, sourceOffset });

      expect(statementExecutionMarkers(tab.sql, tab.results, databaseType, tab.resultBaseSql, tab.resultEditorFingerprint, tab.batchSqlExecution)).toEqual([
        { from: sourceOffset, status: "success", successCount: 1, errorCount: 0 },
        { from: tab.sql.indexOf("SELECT 2"), status: "success", successCount: 1, errorCount: 0 },
      ]);
    },
    30_000,
  );

  it.each(["single", "indexed", "ambiguous", "use", "session_setup"] as const)("retains actual legacy export provenance without guessing statement positions (%s)", async (kind) => {
    const preview = (index?: number): QueryResult => ({
      columns: ["ID", "BODY"],
      rows: [[1, "preview"]],
      column_types: ["INT", "TEXT"],
      affected_rows: 0,
      execution_time_ms: 0,
      large_value_cells: [{ row_index: 0, column_index: 1, original_bytes: 5000 }],
      ...(index === undefined ? {} : { statement_index: index }),
    });
    const sql =
      kind === "single"
        ? "SELECT ID, BODY FROM app.FIRST"
        : kind === "indexed"
          ? "SELECT ID, BODY FROM app.FIRST; SELECT ID, BODY FROM app.SECOND"
          : kind === "ambiguous"
            ? "CALL p(); SELECT ID, BODY FROM app.SECOND"
            : kind === "use"
              ? "USE other; SELECT ID, BODY FROM other.SECOND"
              : "SET @v = 1; SELECT ID, BODY FROM app.SECOND";
    const results = kind === "single" ? [preview()] : kind === "indexed" ? [preview(0), preview(1)] : kind === "ambiguous" ? [preview(), preview()] : [{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 0, statement_index: 0 }, preview(1)];
    mocks.executeMulti.mockResolvedValue(results);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "Query");
    await store.executeTabSql(id, sql);
    const tab = store.tabs.find((item) => item.id === id)!;
    const source = (tab.results ?? [tab.result!]).at(-1)!.legacy_export_source!;
    expect(source).toMatchObject({ connectionId: "mysql-1", database: kind === "use" ? "other" : "app", databaseType: "mysql", ordinaryReadSafe: kind !== "ambiguous" && kind !== "session_setup" });
    expect(source.connectionFingerprint).toMatch(/^[0-9a-f]{16}$/);
    if (kind === "ambiguous") expect(source.statementSql).toBeUndefined();
    else expect(source.statementSql).toContain(kind === "single" ? "app.FIRST" : kind === "use" ? "other.SECOND" : "app.SECOND");
    tab.connectionId = "other";
    tab.database = "private";
    expect(source.connectionId).toBe("mysql-1");
    expect(source.database).toBe(kind === "use" ? "other" : "app");
  });

  it.each([
    ["oracle", "BEGIN\n NULL;\n NULL;\nEND;\n/\nSELECT 3;"],
    ["mysql", "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;"],
    ["pg", "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql; SELECT 3;"],
    ["sqlserver", "SELECT [a;b] FROM #temp;\nGO\nSELECT 3;"],
  ])("preserves Kingbase %s batch boundaries from the connection metadata", async (mode, sql) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "kingbase-1", db_type: "kingbase", database: "app", database_info: { compatibilityMode: mode } });
    mocks.executeMulti.mockResolvedValue([
      { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["value"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("kingbase-1", "app", "Query");
    await store.executeTabSql(tabId, sql);
    const batch = store.tabs.find((item) => item.id === tabId)!.batchSqlExecution;
    expect(batch?.items).toHaveLength(2);
    expect(batch?.items[1].sql).toBe("SELECT 3");
  });

  it.each(["oracle", "oceanbase-oracle"])("preserves the intended offset timing scope for %s", async (dbType) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "timing-offset", name: "Timing", db_type: dbType, database: "APP", query_timeout_secs: 30 });
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "complex-query" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options) => ({ sqlToExecute: options.sql, pageSql: options.sql, pageLimit: options.pagination.limit, pageOffset: options.pagination.offset, countSql: undefined, useAgentResultSession: true }));
    const timed = true;
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: ["VALUE"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 12, session_id: "offset-page", has_more: true, ...(timed ? { query_timings_ms: { agent_total: 10 } } : {}) }])
      .mockResolvedValueOnce([{ columns: ["VALUE"], rows: [[3], [4]], affected_rows: 0, execution_time_ms: 34, has_more: false, ...(timed ? { query_timings_ms: { agent_total: 30 } } : {}) }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("timing-offset", "APP", "Query", "query", "APP");
    await store.executeTabSql(tabId, "SELECT VALUE FROM T", { pagination: { limit: 2, offset: 2 } });
    const result = store.tabs.find((item) => item.id === tabId)!.result!;
    expect(result.rows).toEqual([[3], [4]]);
    expect(result.execution_time_ms).toBe(timed ? 46 : 34);
    expect(result.query_timings_ms).toEqual(timed ? { agent_total: 40 } : undefined);
    expect(result.timing_page_count).toBe(timed ? 2 : undefined);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.defaultAutoKeepResults = false;
    mocks.continueOnErrorOnBatch = false;
    mocks.keepExplicitTransactionInAutoCommit = false;
    mocks.reportTransaction.mockResolvedValue("idle");
    vi.unstubAllGlobals();
    mocks.tabResultSnapshots.clear();
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.cancelQuery.mockResolvedValue(true);
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.getConnectionConfig.mockReturnValue({
      id: "mysql-1",
      name: "MySQL",
      db_type: "mysql",
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options) => ({
      sqlToExecute: options.sql,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "multiple-statements" });
    mocks.executeMultiWithProgress.mockImplementation(async (connectionId, database, sql, onProgress, schema, options) => {
      const results = await mocks.executeMulti(connectionId, database, sql, schema, options?.executionId, options);
      const total = results.length;
      results.forEach((result: any, index: number) => {
        const statementIndex = result.statement_index ?? index;
        const success = result.execution_error !== true;
        onProgress({
          executionId: options?.executionId,
          statementIndex,
          completed: index + 1,
          total,
          success,
          executionTimeMs: result.execution_time_ms,
          affectedRows: result.affected_rows,
          error: success ? undefined : result.error,
        });
      });
      return results;
    });
  });

  it.each(["oceanbase-oracle", "oracle", "mysql", "postgres", "sqlite", "sqlserver", "db2"] as const)("measures complete result wait only for a single %s query result", async (databaseType) => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "timing-1",
      name: "Timing",
      db_type: databaseType,
      database: "APP",
      query_timeout_secs: 30,
    });
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const pending = deferred<QueryResult[]>();
    mocks.executeMulti.mockReturnValue(pending.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("timing-1", "APP", "Query", "query", "APP");
    try {
      const execution = store.executeTabSql(tabId, "SELECT VALUE FROM T");
      await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(1));
      clock = 145;
      pending.resolve([{ columns: ["VALUE"], rows: [[1]], affected_rows: 0, execution_time_ms: 12 }]);
      await execution;
      const result = store.tabs.find((item) => item.id === tabId)?.result;
      expect(result?.execution_time_ms).toBe(12);
      expect(result?.client_request_wait_ms).toBe(45);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps the previous query result mounted while a replacement query is slow", async () => {
    const pendingExecution = deferred<QueryResult[]>();
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]).mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", "app");

    await store.executeTabSql(tabId, "SELECT 1 AS value");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[1]]);

    const execution = store.executeTabSql(tabId, "SELECT 2 AS value");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(2));

    expect(tab.isExecuting).toBe(true);
    expect(tab.result?.rows).toEqual([[1]]);

    pendingExecution.resolve([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    await execution;

    expect(tab.isExecuting).toBe(false);
    expect(tab.result?.rows).toEqual([[2]]);
  });

  it("clears a previous error result during re-execution so the loading state is displayed", async () => {
    const pendingExecution = deferred<QueryResult[]>();
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["Error"], rows: [["syntax error"]], affected_rows: 0, execution_time_ms: 0, execution_error: true }]).mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", "app");

    await store.executeTabSql(tabId, "SELECT bad");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);

    const execution = store.executeTabSql(tabId, "SELECT 1 AS value");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(2));

    expect(tab.isExecuting).toBe(true);
    expect(tab.result).toBeUndefined();

    pendingExecution.resolve([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    await execution;

    expect(tab.isExecuting).toBe(false);
    expect(tab.result?.rows).toEqual([[1]]);
    expect(tab.result?.execution_error).toBeUndefined();
  });

  it("clears a cancelled error result during re-execution so the loading state is displayed", async () => {
    const pendingExecution = deferred<QueryResult[]>();
    mocks.executeMulti.mockRejectedValueOnce(new Error("Query canceled")).mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", "app");

    await store.executeTabSql(tabId, "SELECT sleep(10)");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.rows[0]?.[0]).toContain("Query canceled");

    const execution = store.executeTabSql(tabId, "SELECT 1 AS value");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(2));

    expect(tab.isExecuting).toBe(true);
    expect(tab.result).toBeUndefined();

    pendingExecution.resolve([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    await execution;

    expect(tab.isExecuting).toBe(false);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("opens the first error result from a mixed result batch", async () => {
    const structuredError = structuredTimeoutError();
    mocks.executeMulti.mockResolvedValue([
      { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["Error"], execution_error: true, error: structuredError, rows: [["no such table: missing"]], affected_rows: 0, execution_time_ms: 1 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT 1 AS value; SELECT * FROM missing");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.activeResultIndex).toBe(1);
    expect(tab.result?.columns).toEqual(["Error"]);
    expect(tab.result?.error).toEqual(structuredError);
    expect(tab.batchSqlExecution?.items[1]?.errorDetails).toEqual(structuredError);
    expect(tab.batchSqlExecution?.items[1]?.error).not.toBe(structuredError.code);
    expect(tab.batchSqlExecution?.items[1]?.error).not.toBe("[object Object]");
    expect(tab.batchSqlExecution?.items[1]?.error).toContain("no such table: missing");
  });

  it("preserves the original message when a top-level structured error omits detail", async () => {
    const structuredError = {
      version: 1 as const,
      code: "DBX-LEGACY-0001",
      messageKey: "backendErrors.legacy",
      messageParams: {},
      source: "legacyBackend" as const,
      operationOutcome: "unknown" as const,
    };
    const originalMessage = "ClickHouse error: table iceberg_backend.missing_table does not exist";
    mocks.getConnectionConfig.mockReturnValue({
      id: "clickhouse-1",
      name: "ClickHouse",
      db_type: "clickhouse",
      database: "iceberg_backend",
      query_timeout_secs: 30,
    });
    mocks.executeMulti.mockRejectedValue(
      new BackendErrorException({
        backendError: structuredError,
        message: originalMessage,
      }),
    );
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("clickhouse-1", "iceberg_backend", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM missing_table");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.rows[0]?.[0]).toContain(originalMessage);
    expect(tab.batchSqlExecution?.items[0]?.error).toContain(originalMessage);
  });

  it("annotates a thrown single-statement error so the locate flow keeps its source", async () => {
    const position = { line: 1, column: 16, offset: 15 };
    const structuredError = {
      ...structuredSqlError('ERROR: relation "no_such_table" does not exist'),
      errorPosition: position,
    };
    mocks.prepareQueryPaginationExecutionPlan.mockImplementationOnce(async (options) => ({
      sqlToExecute: `${options.sql} LIMIT 100`,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    mocks.executeMulti.mockRejectedValue(
      new BackendErrorException({
        backendError: structuredError,
        message: 'ERROR: relation "no_such_table" does not exist',
      }),
    );
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM no_such_table");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.error?.errorPosition).toEqual(position);
    expect(tab.result?.sourceStatement).toBe("SELECT * FROM no_such_table");
    expect(tab.result?.executedStatement).toBe("SELECT * FROM no_such_table LIMIT 100");
  });

  it("updates live per-statement progress before the batch promise resolves", async () => {
    const pendingExecution = deferred<any[]>();
    let reportProgress!: (progress: any) => void;
    mocks.executeMultiWithProgress.mockImplementationOnce((_connectionId, _database, _sql, onProgress) => {
      reportProgress = onProgress;
      return pendingExecution.promise;
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, "SELECT 1;\nSELECT 2;\nSELECT bad");

    const execution = store.executeTabSql(tabId, "SELECT 1;\nSELECT 2;\nSELECT bad");
    await vi.waitFor(() => expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items[0]?.status).toBe("running"));
    const executionId = store.tabs.find((item) => item.id === tabId)!.executionId!;
    // Only the statement that is running carries its own start.
    expect(store.tabs.find((item) => item.id === tabId)!.batchSqlExecution!.items.map((item) => item.startedAt !== undefined)).toEqual([true, false, false]);

    reportProgress({
      executionId,
      statementIndex: 0,
      completed: 1,
      total: 3,
      success: true,
      executionTimeMs: 4,
      affectedRows: 1,
    });

    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution).toMatchObject({
      completed: 1,
      total: 3,
      items: [{ status: "success", executionTimeMs: 4, affectedRows: 1 }, { status: "running", startedAt: expect.any(Number) }, { status: "pending" }],
    });

    pendingExecution.resolve([
      { columns: [], rows: [], affected_rows: 1, execution_time_ms: 4, statement_index: 0 },
      { columns: ["Error"], rows: [["bad statement"]], affected_rows: 0, execution_time_ms: 2, statement_index: 1, execution_error: true },
    ]);
    await execution;

    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution).toMatchObject({
      completed: 2,
      items: [{ status: "success" }, { status: "error", error: "bad statement" }, { status: "skipped" }],
    });
  });

  it.each(["oracle", "postgres"])("skips the redundant health probe before a %s batch execution", async (dbType) => {
    const sql = Array.from({ length: 20 }, (_, index) => `INSERT INTO users (id) VALUES (${index + 1});`).join("\n");
    const blockedHealthProbe = deferred<void>();
    mocks.ensureConnected.mockImplementation((_connectionId, options) => (options?.verifyHealth === false ? Promise.resolve() : blockedHealthProbe.promise));
    const connectionId = `${dbType}-1`;
    mocks.getConnectionConfig.mockReturnValue({
      id: connectionId,
      name: dbType,
      db_type: dbType,
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.executeMulti.mockResolvedValue(
      Array.from({ length: 20 }, (_, statementIndex) => ({
        columns: [],
        rows: [],
        affected_rows: 1,
        execution_time_ms: 1,
        statement_index: statementIndex,
      })),
    );
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab(connectionId, "app", "Query", "query", "public", sql);

    await store.executeTabSql(tabId, sql, { sourceOffset: 0 });

    expect(mocks.ensureConnected).toHaveBeenCalledWith(connectionId, { verifyHealth: false });
    expect(mocks.executeMultiWithProgress).toHaveBeenCalledTimes(1);
  });

  it("skips a failed statement and continues the original batch without replaying successful statements", async () => {
    const sqlError = structuredSqlError();
    const sql = "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\nINSERT INTO t VALUES (3)";
    mocks.executeMultiWithProgress
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 0 },
        { columns: ["Error"], rows: [["duplicate key"]], affected_rows: 0, execution_time_ms: 1, statement_index: 1, execution_error: true, error: sqlError },
      ])
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 0 },
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 1 },
      ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);

    await store.executeTabSql(tabId, sql);
    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items).toMatchObject([{ status: "success" }, { status: "error" }, { status: "skipped" }, { status: "skipped" }]);

    await expect(store.resumeBatchSql(tabId, "skip")).resolves.toBe(true);

    expect(mocks.executeMultiWithProgress).toHaveBeenCalledTimes(2);
    expect(mocks.executeMultiWithProgress.mock.calls[1]?.[2]).toBe("INSERT INTO t VALUES (2);\nINSERT INTO t VALUES (3)");
    expect(mocks.executeMultiWithProgress.mock.calls[1]?.[5]).toMatchObject({ continueOnError: false });
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.batchSqlExecution?.items).toMatchObject([{ status: "success" }, { status: "error" }, { status: "success" }, { status: "success" }]);
    expect(tab.results?.map((result) => result.statement_index)).toEqual([0, 1, 2, 3]);
    expect(tab.results?.[1]?.execution_error).toBe(true);
  });

  it("retries the failed statement and replaces its previous error result", async () => {
    const sqlError = structuredSqlError();
    const sql = "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\nINSERT INTO t VALUES (3)";
    mocks.executeMultiWithProgress
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 0 },
        { columns: ["Error"], rows: [["duplicate key"]], affected_rows: 0, execution_time_ms: 1, statement_index: 1, execution_error: true, error: sqlError },
      ])
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 0 },
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 1 },
      ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);

    await store.executeTabSql(tabId, sql);
    await expect(store.resumeBatchSql(tabId, "retry")).resolves.toBe(true);

    expect(mocks.executeMultiWithProgress.mock.calls[1]?.[2]).toBe("INSERT INTO t VALUES (2);\nINSERT INTO t VALUES (3)");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.batchSqlExecution?.items).toMatchObject([{ status: "success" }, { status: "success" }, { status: "success" }]);
    expect(tab.results?.map((result) => ({ index: result.statement_index, error: result.execution_error }))).toEqual([
      { index: 0, error: undefined },
      { index: 1, error: undefined },
      { index: 2, error: undefined },
    ]);
  });

  it.each(["retry", "skip"] as const)("tracks the moved tab's MySQL transaction when batch recovery runs with %s", async (action) => {
    mocks.keepExplicitTransactionInAutoCommit = true;
    const sql = "SELECT 1; CALL failed(); START TRANSACTION; SELECT 2";
    const ok = { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
    mocks.executeMultiWithProgress
      .mockReset()
      .mockResolvedValueOnce([
        { ...ok, statement_index: 0, auto_commit_open_transaction: false },
        { ...ok, statement_index: 1, execution_error: true, error: structuredSqlError(), auto_commit_open_transaction: false },
      ])
      .mockResolvedValueOnce([{ ...ok, statement_index: 0, auto_commit_open_transaction: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const source = useQueryStore();
    const tabId = source.createTab("mysql-1", "app", "Query", "query", undefined, sql);
    const handoff = await source.prepareDetachedTab(tabId);
    setActivePinia(createPinia());
    const target = useQueryStore();
    await target.receiveTabWindowTransfer(
      [tabId],
      async () => {
        await target.adoptDetachedTab(handoff);
        return true;
      },
      async () => {},
      async () => true,
    );
    const tab = target.tabs.find((item) => item.id === tabId)!;

    await target.executeTabSql(tabId, sql);
    await vi.waitFor(() =>
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [tabId, "inFlight"],
        [tabId, "idle"],
      ]),
    );
    // Keep the batch recovery snapshot while changing the visible namespace.
    tab.database = "new_database";
    mocks.reportTransaction.mockClear();

    await expect(target.resumeBatchSql(tabId, action)).resolves.toBe(true);
    expect(mocks.executeMultiWithProgress.mock.calls[1]?.slice(0, 2)).toEqual(["mysql-1", "app"]);
    expect(mocks.executeMultiWithProgress.mock.calls[1]?.[5]).toMatchObject({ clientSessionId: tabId });
    expect(tab.database).toBe("new_database");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    await vi.waitFor(() =>
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [tabId, "inFlight"],
        [tabId, "open"],
      ]),
    );
  });

  it.each([
    ["retry", 1, ["success", "success", "success", "success", "success"]],
    ["skip", 2, ["success", "error", "success", "success", "success"]],
    ["skip-all", 2, ["success", "error", "error", "success", "success"]],
  ] as const)("preserves MySQL delimiter boundaries and editor offsets on %s", async (action, startIndex, statuses) => {
    const statements = ["CREATE PROCEDURE completed() BEGIN SELECT 1; SELECT 2; END", "CREATE PROCEDURE failed() BEGIN SELECT 3; SELECT 4; END", "CREATE PROCEDURE later() BEGIN SELECT 5; SELECT 6; END", "CREATE PROCEDURE last_proc() BEGIN SELECT 7; SELECT 8; END", "SELECT 9"];
    const delimiterPrefix = "DELIMITER //\n";
    const suffix =
      statements
        .slice(0, -1)
        .map((statement) => `${statement} //\n`)
        .join("") + "DELIMITER ;\nSELECT 9;";
    const editorSql = `SELECT 'before';\n${delimiterPrefix}\n${suffix}`;
    const ok = { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
    const failure = { ...ok, columns: ["Error"], rows: [["routine already exists"]], execution_error: true, error: structuredSqlError("routine already exists") };
    mocks.executeMultiWithProgress
      .mockResolvedValueOnce([
        { ...ok, statement_index: 0 },
        { ...failure, statement_index: 1 },
      ])
      .mockResolvedValueOnce(statuses.slice(startIndex).map((status, statement_index) => ({ ...(status === "error" ? failure : ok), statement_index })));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, editorSql);
    const tab = store.tabs.find((item) => item.id === tabId)!;

    await store.executeTabSql(tabId, delimiterPrefix + suffix, { sourceOffset: editorSql.indexOf(suffix) - delimiterPrefix.length });
    expect(tab.batchSqlExecution?.items.map((item) => item.status)).toEqual(["success", "error", "skipped", "skipped", "skipped"]);
    await expect(store.resumeBatchSql(tabId, action)).resolves.toBe(true);

    expect(mocks.executeMultiWithProgress).toHaveBeenCalledTimes(2);
    const resumedSql = mocks.executeMultiWithProgress.mock.calls[1]?.[2];
    expect(resumedSql).toBe(delimiterPrefix + suffix.slice(suffix.indexOf(statements[startIndex])));
    expect(mocks.executeMultiWithProgress.mock.calls[1]?.[5]).toMatchObject({ continueOnError: action === "skip-all" });
    expect(splitSqlStatementRanges(resumedSql, "mysql").map((range) => range.sql)).toEqual(statements.slice(startIndex));
    const sourceRanges = statements.map((statement) => ({ from: editorSql.indexOf(statement), to: editorSql.indexOf(statement) + statement.length }));
    expect(tab.batchSqlExecution?.items).toMatchObject(sourceRanges.map((range, index) => ({ ...range, status: statuses[index] })));
    expect(tab.results?.map((result) => result.statement_index)).toEqual([0, 1, 2, 3, 4]);
    expect(tab.results?.map((result) => ({ from: result.sourceFrom, to: result.sourceTo }))).toEqual(sourceRanges);
  });

  it("retries against the original execution target after the tab target changes", async () => {
    const sqlError = structuredSqlError();
    const sql = "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2)";
    mocks.executeMultiWithProgress.mockResolvedValueOnce([{ columns: ["Error"], rows: [["duplicate key"]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, execution_error: true, error: sqlError }]).mockResolvedValueOnce([
      { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 0 },
      { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 1 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);

    await store.executeTabSql(tabId, sql, {
      executionTarget: {
        connectionId: "mysql-original",
        catalog: "catalog-original",
        database: "database-original",
        schema: "schema-original",
      },
    });
    const tab = store.tabs.find((item) => item.id === tabId)!;
    tab.connectionId = "mysql-current";
    tab.catalog = "catalog-current";
    tab.database = "database-current";
    tab.schema = "schema-current";

    await expect(store.resumeBatchSql(tabId, "retry")).resolves.toBe(true);

    expect(mocks.executeMultiWithProgress.mock.calls[1]?.slice(0, 5)).toEqual(["mysql-original", "database-original", sql, expect.any(Function), "schema-original"]);
    expect(mocks.executeMultiWithProgress.mock.calls[1]?.[5]).toMatchObject({ catalog: "catalog-original" });
  });

  it("continues past all later SQL errors only for the resumed batch", async () => {
    const sqlError = structuredSqlError();
    const sql = "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\nINSERT INTO t VALUES (3)";
    mocks.executeMultiWithProgress.mockResolvedValueOnce([{ columns: ["Error"], rows: [["duplicate key"]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, execution_error: true, error: sqlError }]).mockResolvedValueOnce([
      { columns: ["Error"], rows: [["another duplicate"]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, execution_error: true, error: sqlError },
      { columns: [], rows: [], affected_rows: 1, execution_time_ms: 2, statement_index: 1 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);

    await store.executeTabSql(tabId, sql);
    await expect(store.resumeBatchSql(tabId, "skip-all")).resolves.toBe(true);

    expect(mocks.executeMultiWithProgress.mock.calls[1]?.[5]).toMatchObject({ continueOnError: true });
    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items).toMatchObject([{ status: "error" }, { status: "error" }, { status: "success" }]);
  });

  it("offers another recovery from the latest error after a resumed batch stops again", async () => {
    const sqlError = structuredSqlError();
    const sql = "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\nINSERT INTO t VALUES (3);\nINSERT INTO t VALUES (4);\nINSERT INTO t VALUES (5)";
    mocks.executeMultiWithProgress
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 1, statement_index: 0 },
        { columns: ["Error"], rows: [["first error"]], affected_rows: 0, execution_time_ms: 1, statement_index: 1, execution_error: true, error: sqlError },
      ])
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 1, execution_time_ms: 1, statement_index: 0 },
        { columns: ["Error"], rows: [["second error"]], affected_rows: 0, execution_time_ms: 1, statement_index: 1, execution_error: true, error: sqlError },
      ])
      .mockResolvedValueOnce([{ columns: [], rows: [], affected_rows: 1, execution_time_ms: 1, statement_index: 0 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);

    await store.executeTabSql(tabId, sql);
    await store.resumeBatchSql(tabId, "skip");
    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items).toMatchObject([{ status: "success" }, { status: "error" }, { status: "success" }, { status: "error" }, { status: "skipped" }]);

    await expect(store.resumeBatchSql(tabId, "skip")).resolves.toBe(true);
    expect(mocks.executeMultiWithProgress.mock.calls[2]?.[2]).toBe("INSERT INTO t VALUES (5)");
    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items).toMatchObject([{ status: "success" }, { status: "error" }, { status: "success" }, { status: "error" }, { status: "success" }]);
    expect(store.tabs.find((item) => item.id === tabId)?.results?.map((result) => result.statement_index)).toEqual([0, 1, 2, 3, 4]);
  });

  it("marks every statement completed by a pipelined progress event", async () => {
    const pendingExecution = deferred<any[]>();
    let reportProgress!: (progress: any) => void;
    mocks.executeMultiWithProgress.mockImplementationOnce((_connectionId, _database, _sql, onProgress) => {
      reportProgress = onProgress;
      return pendingExecution.promise;
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const sql = "SET @n = 0;\nINSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\nSELECT COUNT(*) FROM t";
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);

    const execution = store.executeTabSql(tabId, sql);
    await vi.waitFor(() => expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items[0]?.status).toBe("running"));
    const executionId = store.tabs.find((item) => item.id === tabId)!.executionId!;

    reportProgress({
      executionId,
      statementIndex: 2,
      completed: 3,
      total: 4,
      success: true,
      executionTimeMs: 8,
      affectedRows: 1,
    });

    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution).toMatchObject({
      completed: 3,
      total: 4,
      items: [{ status: "success" }, { status: "success" }, { status: "success" }, { status: "running" }],
    });

    pendingExecution.resolve([
      { columns: [], rows: [], affected_rows: 0, execution_time_ms: 2, statement_index: 0 },
      { columns: [], rows: [], affected_rows: 1, execution_time_ms: 4, statement_index: 1 },
      { columns: [], rows: [], affected_rows: 1, execution_time_ms: 8, statement_index: 2 },
      { columns: ["COUNT(*)"], rows: [[2]], affected_rows: 0, execution_time_ms: 2, statement_index: 3 },
    ]);
    await execution;
  });

  it("settles the statements between coalesced progress events without overwriting a failure", async () => {
    mocks.continueOnErrorOnBatch = true;
    const pendingExecution = deferred<any[]>();
    let reportProgress!: (progress: any) => void;
    mocks.executeMultiWithProgress.mockImplementationOnce((_connectionId, _database, _sql, onProgress) => {
      reportProgress = onProgress;
      return pendingExecution.promise;
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const sql = Array.from({ length: 6 }, (_, index) => `INSERT INTO t VALUES (${index + 1});`).join("\n");
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);
    const batch = () => store.tabs.find((item) => item.id === tabId)?.batchSqlExecution;

    const execution = store.executeTabSql(tabId, sql);
    await vi.waitFor(() => expect(batch()?.items[0]?.status).toBe("running"));
    const executionId = store.tabs.find((item) => item.id === tabId)!.executionId!;
    const report = (statementIndex: number, success: boolean) =>
      reportProgress({
        executionId,
        statementIndex,
        completed: statementIndex + 1,
        total: 6,
        success,
        executionTimeMs: 1,
        affectedRows: success ? 1 : 0,
        error: success ? undefined : structuredSqlError(),
      });

    report(1, true);
    expect(batch()).toMatchObject({ completed: 2, items: [{ status: "success" }, { status: "success" }, { status: "running" }, { status: "pending" }, { status: "pending" }, { status: "pending" }] });
    report(3, false);
    expect(batch()).toMatchObject({ completed: 4, items: [{ status: "success" }, { status: "success" }, { status: "success" }, { status: "error" }, { status: "running" }, { status: "pending" }] });
    report(5, true);
    expect(batch()).toMatchObject({ completed: 6, items: [{ status: "success" }, { status: "success" }, { status: "success" }, { status: "error" }, { status: "success" }, { status: "success" }] });

    pendingExecution.resolve(
      Array.from({ length: 6 }, (_, index) =>
        index === 3 ? { columns: ["Error"], rows: [["duplicate key"]], affected_rows: 0, execution_time_ms: 1, statement_index: index, execution_error: true, error: structuredSqlError() } : { columns: [], rows: [], affected_rows: 1, execution_time_ms: 1, statement_index: index },
      ),
    );
    await execution;

    expect(batch()).toMatchObject({ completed: 6, items: [{ status: "success" }, { status: "success" }, { status: "success" }, { status: "error" }, { status: "success" }, { status: "success" }] });
  });

  it("records a top-level batch failure on the current statement", async () => {
    mocks.executeMultiWithProgress.mockRejectedValueOnce(new Error("transport failed"));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, "SELECT 1;\nSELECT 2");

    await store.executeTabSql(tabId, "SELECT 1;\nSELECT 2");

    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution).toMatchObject({
      completed: 1,
      items: [{ status: "error", error: "transport failed" }, { status: "skipped" }],
    });
  });

  it("preserves a structured top-level batch failure", async () => {
    const structuredError = structuredTimeoutError();
    mocks.executeMultiWithProgress.mockRejectedValueOnce(structuredError);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, "SELECT 1;\nSELECT 2");

    await store.executeTabSql(tabId, "SELECT 1;\nSELECT 2");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.error).toEqual(structuredError);
    expect(tab.result?.rows[0]?.[0]).toEqual(expect.any(String));
    expect(tab.result?.rows[0]?.[0]).not.toBe(structuredError.code);
    expect(tab.result?.rows[0]?.[0]).not.toBe("[object Object]");
    expect(tab.batchSqlExecution?.items[0]?.errorDetails).toEqual(structuredError);
    expect(tab.batchSqlExecution?.items[0]?.error).toBe(tab.result?.rows[0]?.[0]);
  });

  it("keeps completed progress and records a later top-level batch failure", async () => {
    mocks.executeMultiWithProgress.mockImplementationOnce((_connectionId, _database, _sql, onProgress, _schema, options) => {
      onProgress({
        executionId: options?.executionId,
        statementIndex: 0,
        completed: 1,
        total: 3,
        success: true,
        executionTimeMs: 4,
        affectedRows: 1,
      });
      return Promise.reject(new Error("connection lost"));
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, "SELECT 1;\nSELECT 2;\nSELECT 3");

    await store.executeTabSql(tabId, "SELECT 1;\nSELECT 2;\nSELECT 3");

    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution).toMatchObject({
      completed: 2,
      items: [{ status: "success" }, { status: "error", error: "connection lost" }, { status: "skipped" }],
    });
  });

  it("updates the live marker state for a single statement", async () => {
    const pendingExecution = deferred<any[]>();
    mocks.executeMulti.mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const sql = "SELECT 1";
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, sql);

    const execution = store.executeTabSql(tabId, sql);
    await vi.waitFor(() => expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items[0]?.status).toBe("running"));
    expect(mocks.executeMultiWithProgress).not.toHaveBeenCalled();

    pendingExecution.resolve([{ columns: ["Error"], rows: [["bad statement"]], affected_rows: 0, execution_time_ms: 3, statement_index: 0, execution_error: true }]);
    await execution;

    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution).toMatchObject({
      completed: 1,
      total: 1,
      items: [{ status: "error", executionTimeMs: 3, affectedRows: 0, error: "bad statement" }],
    });
  });

  it("marks the active statement cancelled and leaves later statements unexecuted", async () => {
    const pendingExecution = deferred<never>();
    mocks.executeMultiWithProgress.mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query", undefined, "SELECT 1;\nSELECT 2");

    const execution = store.executeTabSql(tabId, "SELECT 1;\nSELECT 2");
    await vi.waitFor(() => expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items[0]?.status).toBe("running"));
    await expect(store.cancelTabExecution(tabId)).resolves.toBe(true);
    pendingExecution.reject(new Error("Query canceled"));
    await execution;

    expect(store.tabs.find((item) => item.id === tabId)?.batchSqlExecution?.items).toMatchObject([{ status: "cancelled" }, { status: "skipped" }]);
  });

  it("opens a later PostgreSQL error result from a mixed result batch", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "postgres-1",
      name: "PostgreSQL",
      db_type: "postgres",
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.executeMulti.mockResolvedValue([
      { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1, statement_index: 0 },
      { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 1 },
      { columns: ["Error"], execution_error: true, rows: [["relation missing_table does not exist"]], affected_rows: 0, execution_time_ms: 1, statement_index: 2 },
      { columns: ["after_error"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, statement_index: 3 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("postgres-1", "app", "Query");

    await store.executeTabSql(tabId, "BEGIN; SELECT 1 AS value; SELECT * FROM missing_table");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.activeResultIndex).toBe(2);
    expect(tab.result).toMatchObject({
      columns: ["Error"],
      execution_error: true,
      rows: [["relation missing_table does not exist"]],
    });
    expect(tab.results).toHaveLength(4);
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("invalidates only the executing %s tab after successful CURRENT_SCHEMA changes", async (databaseType) => {
    mocks.getConnectionConfig.mockReturnValue({
      id: `${databaseType}-1`,
      name: databaseType,
      db_type: databaseType,
      database: "ORCL",
      query_timeout_secs: 30,
    });
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }])
      .mockResolvedValueOnce([{ columns: ["Error"], rows: [["schema missing"]], affected_rows: 0, execution_time_ms: 1, execution_error: true }])
      .mockResolvedValueOnce([{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabA = store.createTab(`${databaseType}-1`, "ORCL", "Tab A");
    const tabB = store.createTab(`${databaseType}-1`, "ORCL", "Tab B");
    // Exercise the explicit auto-commit execute-multi path.
    store.setAutoCommit(tabA, true);
    store.setAutoCommit(tabB, true);

    await store.executeTabSql(tabA, "ALTER SESSION SET CURRENT_SCHEMA = REPORTING");
    expect(store.tabs.find((tab) => tab.id === tabA)?.completionContextVersion).toBe(1);
    expect(store.tabs.find((tab) => tab.id === tabB)?.completionContextVersion).toBeUndefined();

    await store.executeTabSql(tabA, "/* retry */ ALTER SESSION SET CURRENT_SCHEMA = MISSING");
    expect(store.tabs.find((tab) => tab.id === tabA)?.completionContextVersion).toBe(1);

    await store.executeTabSql(tabA, "-- switch back\nALTER SESSION SET CURRENT_SCHEMA = APP");
    expect(store.tabs.find((tab) => tab.id === tabA)?.completionContextVersion).toBe(2);
    expect(mocks.executeMulti.mock.calls.map((call) => call[5]?.clientSessionId)).toEqual([tabA, tabA, tabA]);
  });

  it("resolves the actual SAP HANA schema from the executing Agent session", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "hana-1",
      name: "SAP HANA",
      db_type: "saphana",
      database: "",
      query_timeout_secs: 30,
    });
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }])
      .mockResolvedValueOnce([{ columns: ["Error"], rows: [["schema missing"]], affected_rows: 0, execution_time_ms: 1, execution_error: true }])
      .mockResolvedValueOnce([{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }]);
    mocks.executeQuery.mockResolvedValueOnce({ columns: ["CURRENT_SCHEMA"], rows: [["APP_SCHEMA"]], affected_rows: 0, execution_time_ms: 1 }).mockResolvedValueOnce({ columns: ["CURRENT_SCHEMA"], rows: [["MixedTargetSchema"]], affected_rows: 0, execution_time_ms: 1 });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabA = store.createTab("hana-1", "", "Tab A");
    const tabB = store.createTab("hana-1", "", "Tab B");

    await store.executeTabSql(tabA, "SET SCHEMA app_schema_synonym");
    expect(store.tabs.find((tab) => tab.id === tabA)).toMatchObject({ schema: "APP_SCHEMA", completionContextVersion: 1 });
    expect(store.tabs.find((tab) => tab.id === tabB)?.schema).toBeUndefined();

    await store.executeTabSql(tabA, 'SET SCHEMA "MissingSchema"');
    expect(store.tabs.find((tab) => tab.id === tabA)).toMatchObject({ schema: "APP_SCHEMA", completionContextVersion: 1 });

    await store.executeTabSql(tabA, '/* switch */ SET SCHEMA "MixedSchema"');
    expect(store.tabs.find((tab) => tab.id === tabA)).toMatchObject({ schema: "MixedTargetSchema", completionContextVersion: 2 });
    expect(mocks.executeMulti.mock.calls.map((call) => call[5]?.clientSessionId)).toEqual([tabA, tabA, tabA]);
    expect(mocks.executeQuery.mock.calls.map((call) => ({ sql: call[2], schema: call[3], clientSessionId: call[5]?.clientSessionId }))).toEqual([
      { sql: "SELECT CURRENT_SCHEMA FROM DUMMY", schema: undefined, clientSessionId: tabA },
      { sql: "SELECT CURRENT_SCHEMA FROM DUMMY", schema: undefined, clientSessionId: tabA },
    ]);
  });

  it("syncs the executing SQL Server tab after a successful standalone USE", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "sqlserver-1",
      name: "SQL Server",
      db_type: "sqlserver",
      database: "FooDB",
      query_timeout_secs: 30,
    });
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }])
      .mockResolvedValueOnce([{ columns: ["Error"], rows: [["Database does not exist"]], affected_rows: 0, execution_time_ms: 1, execution_error: true }])
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["Error"], rows: [["Table does not exist"]], affected_rows: 0, execution_time_ms: 1, execution_error: true },
      ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabA = store.createTab("sqlserver-1", "FooDB", "Tab A", "query", "dbo");
    const tabB = store.createTab("sqlserver-1", "FooDB", "Tab B", "query", "dbo");

    await store.executeTabSql(tabA, "/* switch */ USE [BarDB];");

    expect(store.tabs.find((tab) => tab.id === tabA)).toMatchObject({ database: "BarDB", schema: undefined });
    expect(store.tabs.find((tab) => tab.id === tabB)).toMatchObject({ database: "FooDB", schema: "dbo" });
    expect(mocks.closeClientConnectionSession).toHaveBeenCalledWith("sqlserver-1", "FooDB", tabA);

    await store.executeTabSql(tabA, "USE [MissingDB];");

    expect(store.tabs.find((tab) => tab.id === tabA)?.database).toBe("BarDB");

    await store.executeTabSql(tabA, "USE [ReportingDB];\nGO\nSELECT * FROM missing_table;");

    expect(store.tabs.find((tab) => tab.id === tabA)?.database).toBe("ReportingDB");
  });

  it("propagates SQL Server USE context through labels and paginates the final query", async () => {
    const firstPageRows = Array.from({ length: 100 }, (_, index) => [index + 1]);
    mocks.getConnectionConfig.mockReturnValue({
      id: "sqlserver-1",
      name: "SQL Server",
      db_type: "sqlserver",
      database: "FooDB",
      query_timeout_secs: 30,
    });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options) => {
      const offset = options.pagination.offset;
      const pageSql = `SELECT * FROM Users ORDER BY (SELECT NULL) OFFSET ${offset} ROWS FETCH NEXT 100 ROWS ONLY;`;
      return {
        sqlToExecute: pageSql,
        pageSql,
        pageLimit: 100,
        pageOffset: offset,
        countSql: "SELECT COUNT(*) AS dbx_total_rows FROM Users;",
        useAgentResultSession: false,
      };
    });
    mocks.executeMulti
      .mockResolvedValueOnce([
        { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 },
        { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["id"], rows: firstPageRows, affected_rows: 113, execution_time_ms: 1 },
      ])
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[101]], affected_rows: 113, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("sqlserver-1", "FooDB", "Users", "query", "dbo");
    const script = "USE FooDB;\nGO\nUSE [BarDB];\nGO\nSELECT * FROM Users;\nGO\n";

    await store.executeTabSql(tabId, script);

    const firstPage = store.tabs.find((tab) => tab.id === tabId)!;
    expect(mocks.prepareQueryPaginationExecutionPlan).toHaveBeenNthCalledWith(1, expect.objectContaining({ sql: "SELECT * FROM Users", queryBaseSql: "SELECT * FROM Users", pagination: expect.objectContaining({ limit: 100, offset: 0 }) }));
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe("USE FooDB;\nGO\nUSE [BarDB];\nGO\nSELECT * FROM Users ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY;\nGO\n");
    expect(mocks.executeMulti.mock.calls[0]?.[5]).toMatchObject({ maxRows: 100, fetchSize: 100 });
    expect(firstPage).toMatchObject({ database: "BarDB", schema: undefined, resultPageLimit: 100, resultPageOffset: 0 });
    expect(firstPage.result).toMatchObject({ sourceStatement: "SELECT * FROM Users", sourceLabel: "BarDB.Users" });
    expect(firstPage.result?.rows).toHaveLength(100);
    expect(firstPage.resultCountSql).toBe("USE FooDB;\nGO\nUSE [BarDB];\nGO\nSELECT COUNT(*) AS dbx_total_rows FROM Users;\nGO\n");
    expect(mocks.closeClientConnectionSession).toHaveBeenCalledWith("sqlserver-1", "FooDB", tabId);

    await store.executeTabSql(tabId, firstPage.result!.sourceStatement!, {
      resultBaseSql: firstPage.result!.sourceStatement,
      pagination: { limit: 100, offset: 100 },
      appendResult: { maxRows: 10_000 },
      preserveResultDuringExecution: true,
      replaceActiveResultInGroup: true,
    });

    expect(mocks.executeMulti.mock.calls[1]?.[1]).toBe("BarDB");
    expect(mocks.executeMulti.mock.calls[1]?.[2]).toBe("SELECT * FROM Users ORDER BY (SELECT NULL) OFFSET 100 ROWS FETCH NEXT 100 ROWS ONLY;");
    expect(store.tabs.find((tab) => tab.id === tabId)?.result?.rows).toHaveLength(101);
    expect(store.tabs.find((tab) => tab.id === tabId)?.result?.rows.at(-1)).toEqual([101]);
  });

  it("invalidates Oracle completion metadata when clearing a tab schema resets its session", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "oracle-1",
      name: "Oracle",
      db_type: "oracle",
      database: "ORCL",
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Oracle", "query", "REPORTING");

    store.updateSchema(tabId, undefined);

    expect(store.tabs.find((tab) => tab.id === tabId)).toMatchObject({
      schema: undefined,
      completionContextVersion: 1,
    });
  });

  it("preserves the selected statement's absolute editor range", async () => {
    mocks.executeMulti.mockResolvedValue([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const selectedSql = "SELECT * FROM users";

    await store.executeTabSql(tabId, selectedSql, { sourceOffset: 21 });

    expect(store.tabs.find((item) => item.id === tabId)?.result).toMatchObject({
      sourceStatement: selectedSql,
      sourceFrom: 21,
      sourceTo: 40,
    });
  });

  it("uses explicit statement indexes for selected multi-statement ranges", async () => {
    mocks.executeMulti.mockResolvedValue([
      { columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, statement_index: 1 },
      { columns: ["Error"], rows: [["failed"]], affected_rows: 0, execution_time_ms: 1, execution_error: true, statement_index: 2 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const selectedSql = "SELECT 1; SELECT 2; SELECT bad";

    await store.executeTabSql(tabId, selectedSql, { sourceOffset: 10 });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.[0]).toMatchObject({
      sourceStatement: "SELECT 2",
      sourceFrom: 20,
      sourceTo: 28,
      statement_index: 1,
    });
    expect(tab.results?.[1]).toMatchObject({
      sourceStatement: "SELECT bad",
      sourceFrom: 30,
      sourceTo: 40,
      statement_index: 2,
      execution_error: true,
    });
  });

  it("maps SQL Server batch result sets by source order when statement indexes are unavailable", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "sqlserver-1",
      name: "SQL Server",
      db_type: "sqlserver",
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.executeMulti.mockResolvedValue([
      { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("sqlserver-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM users; SELECT * FROM orders");

    expect(store.tabs.find((item) => item.id === tabId)?.results).toMatchObject([
      { sourceStatement: "SELECT * FROM users", sourceLabel: "app.users" },
      { sourceStatement: "SELECT * FROM orders", sourceLabel: "app.orders" },
    ]);
  });

  it("uses Name comments for their indexed query results", async () => {
    mocks.executeMulti.mockResolvedValue([
      { columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, statement_index: 1 },
      { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 0 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const sql = "-- Name: Users\nSELECT * FROM users;\n-- name : Orders\nSELECT * FROM orders";

    await store.executeTabSql(tabId, sql);

    expect(store.tabs.find((item) => item.id === tabId)?.results?.map((result) => result.sourceLabel)).toEqual(["Orders", "Users"]);
    expect(store.tabs.find((item) => item.id === tabId)?.results).toMatchObject([
      { sourceLabelKind: "comment", sourceQualifier: "app", sourceName: "orders" },
      { sourceLabelKind: "comment", sourceQualifier: "app", sourceName: "users" },
    ]);
  });

  it("does not repeatedly scan the full document when naming a selected large batch", async () => {
    const statementCount = 500;
    const statements = Array.from({ length: statementCount }, (_, index) => `-- Name: Result ${index}\nSELECT ${index};`);
    const sql = statements.join("\n");
    mocks.executeMulti.mockResolvedValue(Array.from({ length: statementCount }, (_, index) => ({ columns: ["value"], rows: [[index]], affected_rows: 0, execution_time_ms: 1, statement_index: index })));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    store.updateSql(tabId, sql);
    const originalFind = Array.prototype.find;
    let statementVisits = 0;
    const findSpy = vi.spyOn(Array.prototype, "find").mockImplementation(function (this: any[], predicate, thisArg) {
      const isStatementList = this.length === statementCount && typeof this[0]?.hitFrom === "number";
      return originalFind.call(this, (value, index, values) => {
        if (isStatementList) statementVisits += 1;
        return predicate.call(thisArg, value, index, values);
      });
    });
    try {
      await store.executeTabSql(tabId, sql, { sourceOffset: 0 });
    } finally {
      findSpy.mockRestore();
    }

    expect(statementVisits).toBeLessThan(statementCount * 20);
    expect(store.tabs.find((tab) => tab.id === tabId)?.results?.map((result) => result.sourceLabel)).toEqual(statements.map((_, index) => `Result ${index}`));
  });

  it("preserves document names for out-of-order results and a selection starting inside a statement", async () => {
    mocks.executeMulti.mockResolvedValue([
      { columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, statement_index: 1 },
      { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 0 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const sql = "-- Name: Users\nEXPLAIN SELECT * FROM users;\n-- Name: Orders\nSELECT * FROM orders;";
    const sourceOffset = sql.indexOf("SELECT");
    store.updateSql(tabId, sql);

    await store.executeTabSql(tabId, sql.slice(sourceOffset), { sourceOffset });

    expect(store.tabs.find((tab) => tab.id === tabId)?.results).toMatchObject([
      { sourceLabel: "Orders", sourceStatement: "SELECT * FROM orders", sourceFrom: sql.lastIndexOf("SELECT") },
      { sourceLabel: "Users", sourceStatement: "SELECT * FROM users", sourceFrom: sourceOffset },
    ]);
  });

  it("does not promote an unmarked Error alias without type metadata as a batch failure", async () => {
    mocks.executeMulti.mockResolvedValue([
      { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["Error"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT 1 AS value; SELECT 2 AS Error");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.activeResultIndex).toBe(0);
    expect(tab.result?.columns).toEqual(["value"]);
  });

  it("does not apply the MySQL result heuristic to a JDBC MySQL dialect", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "mysql-1",
      name: "JDBC MySQL",
      db_type: "jdbc",
      connection_string: "jdbc:mysql://localhost:3306/app",
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.executeMulti.mockResolvedValue([
      { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["Error"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT 1 AS value; SELECT 2 AS Error");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.activeResultIndex).toBe(0);
    expect(tab.result?.columns).toEqual(["value"]);
  });

  it("passes continueOnError=false from settings to executeMulti by default", async () => {
    mocks.executeMulti.mockResolvedValue([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT 1");

    expect(mocks.executeMulti).toHaveBeenCalledWith("mysql-1", "app", "SELECT 1", undefined, expect.any(String), expect.objectContaining({ continueOnError: false }));
  });
  it("passes the selected external catalog to query execution", async () => {
    mocks.executeMulti.mockResolvedValue([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "bi", "Query", "query", undefined, undefined, "paimon_catalog");

    await store.executeTabSql(tabId, "SELECT * FROM events");

    expect(mocks.executeMulti).toHaveBeenCalledWith("mysql-1", "bi", "SELECT * FROM events", undefined, expect.any(String), expect.objectContaining({ catalog: "paimon_catalog" }));
  });

  it("keeps old and new executions as result runs, then lets normal execution replace the active run", async () => {
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }])
      .mockResolvedValueOnce([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }])
      .mockResolvedValueOnce([{ columns: ["value"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeCurrentSql("SELECT 1 AS value");
    await store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultAutoSave).toBeUndefined();
    expect(tab.resultRuns).toHaveLength(2);
    expect(tab.activeResultRunId).toBe(tab.resultRuns?.[1]?.id);
    const firstRunRevision = tab.resultRuns?.[0]?.resultGridRevision;
    const secondRunRevision = tab.resultRuns?.[1]?.resultGridRevision;
    expect(firstRunRevision).toBeTruthy();
    expect(secondRunRevision).toBeTruthy();
    expect(secondRunRevision).not.toBe(firstRunRevision);
    expect(mocks.clearDataGridPendingSnapshot).toHaveBeenCalledTimes(1);

    expect(await store.setActiveResultRun(tabId, tab.resultRuns![0]!.id)).toBe(true);
    expect(tab.result?.rows[0]?.[0]).toBe(1);
    expect(await store.setActiveResultRun(tabId, tab.resultRuns![1]!.id)).toBe(true);
    expect(tab.result?.rows[0]?.[0]).toBe(2);

    await store.executeCurrentSql("SELECT 3 AS value");

    expect(tab.resultRuns).toHaveLength(2);
    expect(tab.activeResultRunId).toBe(tab.resultRuns?.[1]?.id);
    expect(tab.resultGridRevision).toBe(tab.resultRuns?.[1]?.resultGridRevision);
    expect(tab.resultGridRevision).not.toBe(secondRunRevision);
    expect(mocks.clearDataGridPendingSnapshot).toHaveBeenCalledTimes(2);
    expect(await store.setActiveResultRun(tabId, tab.resultRuns![0]!.id)).toBe(true);
    expect(tab.result?.rows[0]?.[0]).toBe(1);
    expect(await store.setActiveResultRun(tabId, tab.resultRuns![1]!.id)).toBe(true);
    expect(tab.resultRuns?.[1]).toMatchObject({
      sql: "SELECT 3 AS value",
      result: { rows: [[3]] },
    });
  });

  it("keeps ordinary executions in the single-result path by default", async () => {
    mocks.executeMulti.mockResolvedValue([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeCurrentSql("SELECT 1 AS value");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[1]]);
    expect(tab.resultRuns).toBeUndefined();
    expect(tab.activeResultRunId).toBeUndefined();
  });

  it("uses the immutable target context instead of the result tab namespace", async () => {
    mocks.executeMulti.mockResolvedValue([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "source-db", "Target", "query", "source-schema", "SELECT 1", "source-catalog");

    await store.executeTabSql(tabId, "SELECT 1", {
      targetContext: { scope: "database", database: "target-db", schema: "target-schema" },
    });

    expect(mocks.executeMulti).toHaveBeenCalledWith("mysql-1", "target-db", "SELECT 1", "target-schema", expect.any(String), expect.objectContaining({ catalog: undefined }));
  });

  it("clears the database and schema for a connection-scoped target", async () => {
    mocks.getConnectionConfig.mockReturnValue({ id: "etcd-1", name: "etcd", db_type: "etcd", database: "stale" });
    mocks.executeMulti.mockResolvedValue([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("etcd-1", "stale", "Target", "query", "stale-schema", "GET /", "stale-catalog");

    await store.executeTabSql(tabId, "GET /", { targetContext: { scope: "connection" } });

    expect(mocks.executeMulti).toHaveBeenCalledWith("etcd-1", "", "GET /", undefined, expect.any(String), expect.objectContaining({ catalog: undefined }));
  });

  it("restores the retained result when a new-result execution fails before dispatch", async () => {
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value");
    mocks.ensureConnected.mockRejectedValueOnce(new Error("connection failed"));

    await store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.activeResultRunId).toBe(tab.resultRuns?.[0]?.id);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("hydrates a restored active run before starting a new-result execution", async () => {
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    store.toggleResultAutoSave(tabId);
    const run = tab.resultRuns?.[0];
    expect(run?.resultCacheKey).toBeTruthy();
    run!.result = undefined;
    run!.results = undefined;
    tab.result = undefined;
    tab.results = undefined;
    mocks.ensureConnected.mockRejectedValueOnce(new Error("connection failed"));

    await store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });

    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.activeResultRunId).toBe(run?.id);
    expect(tab.result?.rows).toEqual([[1]]);
    expect(mocks.tabResultSnapshots.has(run!.resultCacheKey!)).toBe(true);

    run!.result = undefined;
    run!.results = undefined;
    tab.result = undefined;
    tab.results = undefined;

    expect(await store.setActiveResultRun(tabId, run!.id)).toBe(true);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("captures a new run when another retained run is selected during execution", async () => {
    const pendingExecution = deferred<Array<{ columns: string[]; rows: number[][]; affected_rows: number; execution_time_ms: number }>>();
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]).mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value", { openInNewResultTab: true });
    const tab = store.tabs.find((item) => item.id === tabId)!;
    const retainedRunId = tab.activeResultRunId!;
    const retainedRunCacheKey = tab.resultRuns?.find((run) => run.id === retainedRunId)?.resultCacheKey;
    expect(tab.batchSqlExecution?.submittedSql).toBe("SELECT 1 AS value");

    const execution = store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(2));
    expect(tab.executingResultRunId).toBeNull();
    expect(isActiveResultLoading(tab)).toBe(true);
    expect(await store.setActiveResultRun(tabId, retainedRunId)).toBe(true);
    expect(tab.batchSqlExecution?.submittedSql).toBe("SELECT 1 AS value");
    expect(isActiveResultLoading(tab)).toBe(false);
    pendingExecution.resolve([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    await execution;

    expect(tab.executingResultRunId).toBeUndefined();
    expect(isActiveResultLoading(tab)).toBe(false);
    expect(tab.resultRuns).toHaveLength(2);
    expect(tab.activeResultRunId).not.toBe(retainedRunId);
    expect(tab.result).toMatchObject({ rows: [[2]] });
    expect(tab.batchSqlExecution?.submittedSql).toBe("SELECT 2 AS value");
    expect(tab.resultRuns?.find((run) => run.id === tab.activeResultRunId)?.resultCacheKey).not.toBe(retainedRunCacheKey);
    expect(await store.setActiveResultRun(tabId, retainedRunId)).toBe(true);
    expect(tab.result).toMatchObject({ rows: [[1]] });
    expect(tab.batchSqlExecution?.submittedSql).toBe("SELECT 1 AS value");

    const newRunId = tab.resultRuns?.find((run) => run.id !== retainedRunId)?.id;
    expect(newRunId).toBeTruthy();
    expect(await store.setActiveResultRun(tabId, newRunId!)).toBe(true);
    await vi.waitFor(() => expect(mocks.tabResultSnapshots.has(retainedRunCacheKey!)).toBe(true));
    const retainedRun = tab.resultRuns?.find((run) => run.id === retainedRunId);
    expect(retainedRun).toBeTruthy();
    retainedRun!.result = undefined;
    retainedRun!.results = undefined;
    retainedRun!.batchSqlExecution = undefined;

    expect(await store.setActiveResultRun(tabId, retainedRunId)).toBe(true);
    expect(tab.result).toMatchObject({ rows: [[1]] });
    expect(tab.batchSqlExecution?.submittedSql).toBe("SELECT 1 AS value");
  });

  it("keeps loading scoped to the result run being rerun", async () => {
    const pendingExecution = deferred<Array<{ columns: string[]; rows: number[][]; affected_rows: number; execution_time_ms: number }>>();
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]).mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value", { openInNewResultTab: true });
    const tab = store.tabs.find((item) => item.id === tabId)!;
    const executingRunId = tab.activeResultRunId!;

    const execution = store.executeCurrentSql("SELECT 2 AS value");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(2));

    expect(tab.executingResultRunId).toBe(executingRunId);
    expect(isActiveResultLoading(tab)).toBe(true);
    pendingExecution.resolve([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    await execution;

    expect(tab.executingResultRunId).toBeUndefined();
    expect(isActiveResultLoading(tab)).toBe(false);
  });

  it("restores the retained result when a new-result execution returns no result", async () => {
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]).mockResolvedValueOnce([]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value");

    await store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.activeResultRunId).toBe(tab.resultRuns?.[0]?.id);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("restores the retained result when a new-result execution is cancelled", async () => {
    const pendingExecution = deferred<never>();
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]).mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value");

    const execution = store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(2));
    await expect(store.cancelTabExecution(tabId)).resolves.toBe(true);
    pendingExecution.reject(new Error("Query canceled"));
    await execution;

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.activeResultRunId).toBe(tab.resultRuns?.[0]?.id);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("keeps the retained result when a cancelled execution still returns data", async () => {
    const pendingExecution = deferred<Array<{ columns: string[]; rows: number[][]; affected_rows: number; execution_time_ms: number }>>();
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]).mockImplementationOnce(() => pendingExecution.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value");

    const execution = store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(2));
    await expect(store.cancelTabExecution(tabId)).resolves.toBe(true);
    pendingExecution.resolve([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    await execution;

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.activeResultRunId).toBe(tab.resultRuns?.[0]?.id);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("restores the adjacent retained result after closing the active run", async () => {
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]).mockResolvedValueOnce([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    await store.executeCurrentSql("SELECT 1 AS value");
    await store.executeCurrentSql("SELECT 2 AS value", { openInNewResultTab: true });
    const tab = store.tabs.find((item) => item.id === tabId)!;
    const activeRunId = tab.activeResultRunId!;

    expect(await store.removeResultRun(tabId, activeRunId)).toBe(true);

    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.activeResultRunId).toBe(tab.resultRuns?.[0]?.id);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("does not clear a newer result while closing the previous result session", async () => {
    const pendingClose = deferred<void>();
    mocks.closeQuerySession.mockReturnValue(pendingClose.promise);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    tab.result = { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, session_id: "result-session-1" };
    tab.resultSessionId = "result-session-1";
    tab.resultClientSessionId = "result-client-1";

    const closing = store.closeQueryResult(tabId);
    expect(tab.result).toBeUndefined();

    tab.result = { columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, session_id: "result-session-2" };
    tab.resultSessionId = "result-session-2";
    tab.resultClientSessionId = "result-client-2";
    pendingClose.resolve();

    await expect(closing).resolves.toBe(true);
    expect(tab.result?.rows).toEqual([[2]]);
    expect(tab.resultSessionId).toBe("result-session-2");
    expect(tab.resultClientSessionId).toBe("result-client-2");
  });

  it("clears every retained result run while preserving the query tab", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    tab.sql = "select draft";
    tab.result = { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, session_id: "result-session-1" };
    tab.resultSessionId = "result-session-1";
    tab.resultClientSessionId = "result-client-1";
    tab.resultAutoSave = true;
    tab.resultRuns = [
      {
        id: "run-1",
        title: "Run 1",
        sequence: 1,
        sql: "select 1",
        createdAt: 1,
        result: tab.result,
        resultSessionId: "result-session-1",
        resultClientSessionId: "result-client-1",
      },
      {
        id: "run-2",
        title: "Run 2",
        sequence: 2,
        sql: "select 2",
        createdAt: 2,
        result: { columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, session_id: "result-session-2" },
        resultSessionId: "result-session-2",
        resultClientSessionId: "result-client-2",
      },
    ];
    tab.activeResultRunId = "run-1";

    await expect(store.clearQueryResults(tabId)).resolves.toBe(true);

    expect(mocks.closeQuerySession).toHaveBeenCalledTimes(2);
    expect(tab.sql).toBe("select draft");
    expect(tab.resultAutoSave).toBe(true);
    expect(tab.result).toBeUndefined();
    expect(tab.results).toBeUndefined();
    expect(tab.resultRuns).toBeUndefined();
    expect(tab.activeResultRunId).toBeUndefined();
  });

  async function prepareDiskBackedAutoKeptResult(initialError = false) {
    mocks.defaultAutoKeepResults = true;
    const { useQueryStore } = await import("@/stores/queryStore");
    const cache = await import("@/lib/tabs/tabResultCache");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "Restore");
    mocks.executeMulti.mockResolvedValue(initialError ? [{ columns: ["Error"], rows: [["ORA-00942 error occur at position: 14"]], execution_error: true, affected_rows: 0, execution_time_ms: 1 }] : [{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    await store.executeCurrentSql("SELECT 1");
    const tab = store.tabs.find((item) => item.id === id)!;
    const run = tab.resultRuns![0]!;
    const snapshot = mocks.tabResultSnapshots.get(run.resultCacheKey!) as Awaited<ReturnType<typeof cache.readTabResultSnapshot>>;
    tab.result = undefined;
    tab.results = undefined;
    run.result = undefined;
    run.results = undefined;
    mocks.executeMulti.mockClear();
    const read = deferred<Awaited<ReturnType<typeof cache.readTabResultSnapshot>>>();
    vi.mocked(cache.readTabResultSnapshot).mockImplementationOnce(() => read.promise);
    return { store, id, tab, read, snapshot };
  }

  it("reserves execution before restoring retained results and rejects a repeated run", async () => {
    const { store, tab, read, snapshot } = await prepareDiskBackedAutoKeptResult();
    const execution = store.executeCurrentSql("SELECT 2");
    expect(tab.isExecuting).toBe(true);
    expect(tab.executionId).toBeTruthy();
    const preparationId = tab.executionId;
    await expect(store.executeCurrentSql("SELECT 2")).resolves.toBe(false);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    read.resolve(snapshot);
    await execution;
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(tab.resultRuns).toHaveLength(2);
    expect(tab.isExecuting).toBe(false);
    expect(tab.executionId).toBeUndefined();
    expect(tab.result?.sourceExecutionId).toBe(mocks.executeMulti.mock.calls[0]?.[4]);
    expect(tab.result?.sourceExecutionId).not.toBe(preparationId);
  });

  it("does not relabel an old error restored when connection preparation fails", async () => {
    const { store, tab, read, snapshot } = await prepareDiskBackedAutoKeptResult(true);
    const oldId = snapshot?.result?.sourceExecutionId;
    mocks.ensureConnected.mockRejectedValueOnce(new Error("connection preparation failed"));
    const execution = store.executeCurrentSql("SELECT 2");
    const preparationId = tab.executionId;
    read.resolve(snapshot);
    await expect(execution).resolves.toBe(false);
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.sourceExecutionId).toBe(oldId);
    expect(tab.result?.sourceExecutionId).not.toBe(preparationId);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });

  it("binds a new caught SQL error to the execution that produced it", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "Error provenance");
    mocks.executeMulti.mockRejectedValueOnce(new Error("ORA-00942 error occur at position: 14"));
    await store.executeCurrentSql("SELECT * FROM missing");
    const result = store.tabs.find((tab) => tab.id === id)!.result;
    expect(result?.execution_error).toBe(true);
    expect(result?.sourceExecutionId).toBe(mocks.executeMulti.mock.calls[0]?.[4]);
    expect(result?.sourceExecutionId).toBeTruthy();
  });

  it("binds returned batch errors without relabeling the replaced result group's other members", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "Group provenance");
    mocks.executeMulti.mockResolvedValueOnce([
      { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["Error"], rows: [["ORA-00942 error occur at position: 14"]], execution_error: true, affected_rows: 0, execution_time_ms: 1 },
    ]);
    await store.executeTabSql(id, "SELECT 1; SELECT * FROM missing");
    const tab = store.tabs.find((tab) => tab.id === id)!;
    const oldId = tab.results?.[0]?.sourceExecutionId;
    expect(oldId).toBe(mocks.executeMulti.mock.calls[0]?.[4]);
    expect(tab.result?.sourceExecutionId).toBe(oldId);
    store.setActiveResultIndex(id, 0);
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    await store.executeTabSql(id, "SELECT 2", { replaceActiveResultInGroup: true, preserveResultDuringExecution: true });
    expect(tab.results?.[1]?.sourceExecutionId).toBe(oldId);
    expect(tab.result?.sourceExecutionId).toBe(mocks.executeMulti.mock.calls[1]?.[4]);
    expect(tab.result?.sourceExecutionId).not.toBe(oldId);
  });

  it("does not relabel the displayed result when only advancing its retained cursor", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "Cursor provenance");
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    await store.executeTabSql(id, "SELECT 1");
    const tab = store.tabs.find((tab) => tab.id === id)!;
    const oldResult = tab.result;
    const oldId = oldResult?.sourceExecutionId;
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor" }]);
    await store.executeTabSql(id, "SELECT 2", { retainDisplayedResult: true, preserveResultDuringExecution: true });
    expect(tab.result).toBe(oldResult);
    expect(tab.result?.sourceExecutionId).toBe(oldId);
    expect(tab.result?.sourceExecutionId).not.toBe(mocks.executeMulti.mock.calls[1]?.[4]);
  });

  it("rejects executeCurrentSql when another query is currently executing", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "ConcurrentRun");
    const tab = store.tabs.find((item) => item.id === id)!;
    const gate = deferred<QueryResult[]>();
    mocks.executeMulti.mockReturnValueOnce(gate.promise);

    const firstRun = store.executeCurrentSql("SELECT 1", { tabId: id });
    expect(tab.isExecuting).toBe(true);

    const secondRun = await store.executeCurrentSql("SELECT 2", { tabId: id });
    expect(secondRun).toBe(false);

    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledTimes(1));

    const thirdRun = await store.executeCurrentSql("SELECT 3", { tabId: id });
    expect(thirdRun).toBe(false);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);

    gate.resolve([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    await firstRun;
    expect(tab.isExecuting).toBe(false);
  });

  it.each([false, true])("cancels result restoration without dispatch and ignores its late payload (old error: %s)", async (initialError) => {
    const { store, id, tab, read, snapshot } = await prepareDiskBackedAutoKeptResult(initialError);
    const execution = store.executeCurrentSql("SELECT 2");
    await expect(store.cancelTabExecution(id)).resolves.toBe(true);
    expect(tab.isExecuting).toBe(false);
    expect(mocks.cancelQuery).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 }]);
    await store.executeCurrentSql("SELECT 3");
    read.resolve(snapshot);
    await expect(execution).resolves.toBe(false);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(tab.result?.rows).toEqual([[3]]);
    expect(tab.result?.sourceExecutionId).toBe(mocks.executeMulti.mock.calls[0]?.[4]);
    expect(tab.isExecuting).toBe(false);
  });

  it("releases the preparation reservation when result restoration rejects", async () => {
    const { store, tab, read } = await prepareDiskBackedAutoKeptResult();
    const execution = store.executeCurrentSql("SELECT 2");
    const rejected = expect(execution).rejects.toThrow("disk read failed");
    read.reject(new Error("disk read failed"));
    await rejected;
    expect(tab.isExecuting).toBe(false);
    expect(tab.executionId).toBeUndefined();
    expect(tab.queryExecutionStartedAt).toBeUndefined();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    await store.executeCurrentSql("SELECT 3");
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
  });

  it("does not revive a closed tab when its pending result read completes", async () => {
    const { store, id, tab, read, snapshot } = await prepareDiskBackedAutoKeptResult();
    const execution = store.executeCurrentSql("SELECT 2");
    store.closeTab(id, { force: true });
    read.resolve(snapshot);
    await expect(execution).resolves.toBe(false);
    expect(store.tabs.some((item) => item.id === id)).toBe(false);
    expect(tab.result).toBeUndefined();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });

  it("preserves an imported plain result on the first query when auto-keep is the default", async () => {
    mocks.defaultAutoKeepResults = true;
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const sourceId = store.createTab("mysql-1", "app", "Source");
    store.toggleResultAutoSave(sourceId);
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    await store.executeCurrentSql("SELECT 1");
    const bytes = await store.exportResultArchive(sourceId);
    const importedId = await store.importResultArchive(bytes!);
    const tab = store.tabs.find((item) => item.id === importedId)!;
    expect(tab.resultAutoSave).toBe(true);
    expect(tab.resultRuns).toBeUndefined();
    expect(tab.result?.rows).toEqual([[1]]);
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["value"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    await store.executeCurrentSql("SELECT 2");
    expect(tab.resultRuns).toHaveLength(2);
    expect(tab.result?.rows).toEqual([[2]]);
    await expect(store.setActiveResultRun(importedId!, tab.resultRuns![0]!.id)).resolves.toBe(true);
    expect(tab.result?.rows).toEqual([[1]]);
  });
});
