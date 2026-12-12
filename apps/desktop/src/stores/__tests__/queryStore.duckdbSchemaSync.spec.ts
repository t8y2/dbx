import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectionQueryExecutionSchema } from "@/lib/database/jdbcDialect";
import type { ConnectionConfig, QueryResult } from "@/types/database";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  buildExplainSql: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  ensureConnected: vi.fn(),
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  executeQuery: vi.fn(),
  getConnectionConfig: vi.fn(),
  parseExplainResult: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  saveOpenTabsState: vi.fn(),
}));

vi.mock("@/lib/diagram/explainPlan", () => ({
  buildExplainSql: mocks.buildExplainSql,
  parseExplainResult: mocks.parseExplainResult,
  parseDamengExplainText: vi.fn(),
  parseOracleExplainText: vi.fn(),
  sqlServerExplainResult: vi.fn(),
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
    editorSettings: {
      autoCalculateTotalRows: false,
      pageSize: 100,
      continueOnErrorOnBatch: false,
      defaultAutoKeepResults: false,
      openTabsRestoreMode: "all",
      confirmUnsavedSqlClose: false,
    },
  }),
}));

vi.mock("@/composables/useDataGridEditor", () => ({
  clearDataGridPendingSnapshot: vi.fn(),
  clearDataGridPendingSnapshotsForTab: vi.fn(),
}));

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function duckDbConnection(): ConnectionConfig {
  return {
    id: "duckdb-1",
    name: "1.duckdb",
    db_type: "duckdb",
    host: "/tmp/1.duckdb",
    port: 0,
    username: "",
    password: "",
    database: "main",
    query_timeout_secs: 30,
  } as ConnectionConfig;
}

function okResult(schema: string): QueryResult {
  return {
    columns: ["current_database()", "current_schema()"],
    rows: [["1", schema]],
    affected_rows: 0,
    execution_time_ms: 1,
  };
}

describe("queryStore DuckDB schema sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.getConnectionConfig.mockReturnValue(duckDbConnection());
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.closeClientConnectionSession.mockResolvedValue(undefined);
    mocks.closeQuerySession.mockResolvedValue(undefined);
    mocks.saveOpenTabsState.mockResolvedValue(undefined);
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ sql, pagination }: { sql: string; pagination?: { limit: number; offset: number } }) => ({
      sqlToExecute: sql,
      pageSql: sql,
      pageLimit: pagination?.limit,
      pageOffset: pagination?.offset,
      countSql: undefined,
      useAgentResultSession: true,
    }));
    mocks.executeMulti.mockImplementation(async (_connId, _db, _sql, schema) => [okResult(schema ?? "main")]);
    mocks.executeMultiWithProgress.mockImplementation(async (_connId, _db, _sql, _onProgress, schema) => [okResult(schema ?? "main"), okResult(schema ?? "main")]);
    mocks.buildExplainSql.mockImplementation(async (_dbType, sql) => ({ ok: true, sql: `EXPLAIN ${sql}` }));
    mocks.executeQuery.mockResolvedValue({
      columns: ["explain_key", "explain_value"],
      rows: [["physical_plan", "SEQ_SCAN"]],
      affected_rows: 0,
      execution_time_ms: 1,
    });
    mocks.parseExplainResult.mockReturnValue({ databaseType: "duckdb", raw: "SEQ_SCAN", nodes: [] });
  });

  it("resolves query execution schema for DuckDB query tabs while leaving data tabs unqualified", () => {
    const conn = duckDbConnection();
    expect(connectionQueryExecutionSchema(conn, "main", "a", false)).toBe("a");
    expect(connectionQueryExecutionSchema(conn, "main", 'my "schema".a', false)).toBe('my "schema".a');
    expect(connectionQueryExecutionSchema(conn, "main", undefined, false)).toBeUndefined();
    expect(connectionQueryExecutionSchema(conn, "main", "a", true)).toBeUndefined();
  });

  it("forwards the selected schema to backend execution after switching schemas in the editor toolbar", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("duckdb-1", "main", "Query", "query", "main");

    await store.executeTabSql(tabId, "SELECT current_database(), current_schema();", {
      pagination: { limit: 100, offset: 0 },
    });
    expect(mocks.executeMulti).toHaveBeenLastCalledWith("duckdb-1", "main", "SELECT current_database(), current_schema();", "main", expect.any(String), expect.objectContaining({ pageSize: 100 }));

    store.updateSchema(tabId, "a", { schemaQualifiesSql: true });
    await store.executeTabSql(tabId, "SELECT * FROM items;", {
      pagination: { limit: 100, offset: 0 },
    });
    expect(mocks.executeMulti).toHaveBeenLastCalledWith("duckdb-1", "main", "SELECT * FROM items;", "a", expect.any(String), expect.objectContaining({ pageSize: 100 }));

    const specialSchema = 'sales "2026".a';
    store.updateSchema(tabId, specialSchema, { schemaQualifiesSql: true });
    await store.executeTabSql(tabId, "SELECT current_schema();");
    expect(mocks.executeMulti).toHaveBeenLastCalledWith("duckdb-1", "main", "SELECT current_schema();", specialSchema, expect.any(String), expect.any(Object));

    store.updateSchema(tabId, "main", { schemaQualifiesSql: true });
    await store.executeTabSql(tabId, "SELECT current_schema();");
    expect(mocks.executeMulti).toHaveBeenLastCalledWith("duckdb-1", "main", "SELECT current_schema();", "main", expect.any(String), expect.any(Object));

    store.updateSchema(tabId, "b", { schemaQualifiesSql: true });
    await store.executeTabSql(tabId, "SELECT current_schema(); SELECT * FROM items;");
    expect(mocks.executeMultiWithProgress).toHaveBeenLastCalledWith("duckdb-1", "main", "SELECT current_schema(); SELECT * FROM items;", expect.any(Function), "b", expect.any(Object));
  });

  it("forwards the active DuckDB schema to EXPLAIN and resets schema when switching attached databases", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("duckdb-1", "main", "Query", "query", "main");

    store.updateSchema(tabId, "a", { schemaQualifiesSql: true });
    await store.explainTabSql(tabId, "SELECT * FROM items", "duckdb");
    expect(mocks.executeQuery).toHaveBeenLastCalledWith("duckdb-1", "main", "EXPLAIN SELECT * FROM items", "a", expect.any(String), expect.objectContaining({ clientSessionId: `${tabId}:explain` }));

    store.updateDatabase(tabId, "analytics");
    expect(store.tabs.find((tab) => tab.id === tabId)?.schema).toBeUndefined();

    store.updateSchema(tabId, "reporting", { schemaQualifiesSql: true });
    await store.executeTabSql(tabId, "SELECT * FROM summary;");
    expect(mocks.executeMulti).toHaveBeenLastCalledWith("duckdb-1", "analytics", "SELECT * FROM summary;", "reporting", expect.any(String), expect.any(Object));
  });
});
