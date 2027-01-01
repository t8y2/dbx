import { createPinia, setActivePinia } from "pinia";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDataGridStructuredFilterStates } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
import { clearDataGridSortBuilderMemoryCache } from "@/composables/useDataGridSortBuilder";
import { resetRowIdLocatorStateForTests } from "@/lib/table/tableRowIdSupport";

import { resultPaginationFailures } from "@/lib/query/queryResultError";

import { analyzeEditableQueryEditability } from "@/lib/sql/sqlAnalysis";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  buildTableSelectSql: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  executeMulti: vi.fn(),
  executeInManualTransaction: vi.fn(),
  getConnectionConfig: vi.fn(),
  recordConnectionLostError: vi.fn(),
  saveOpenTabsState: vi.fn(),
  loadTableColumns: vi.fn(),
  loadTableMetadata: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  metadataGeneration: 0,
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  buildTableSelectSql: mocks.buildTableSelectSql,
  cancelQuery: mocks.cancelQuery,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  executeMulti: mocks.executeMulti,
  executeInManualTransaction: mocks.executeInManualTransaction,
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: mocks.getConnectionConfig,
    recordConnectionLostError: mocks.recordConnectionLostError,
    metadataGenerationFor: () => mocks.metadataGeneration,
  }),
}));

vi.mock("@/lib/metadata/tableMetadataCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/metadata/tableMetadataCache")>();
  return {
    ...actual,
    loadTableColumns: mocks.loadTableColumns,
    loadTableMetadata: mocks.loadTableMetadata,
  };
});

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { pageSize: 1000 },
  }),
}));

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

describe("queryStore table data refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    clearDataGridStructuredFilterStates();
    clearDataGridSortBuilderMemoryCache();
    resetRowIdLocatorStateForTests();
    setActivePinia(createPinia());
    mocks.metadataGeneration = 0;
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "complex-query" });
    mocks.prepareQueryPaginationExecutionPlan.mockResolvedValue({ useAgentResultSession: false });
    mocks.executeInManualTransaction.mockReset();
    mocks.closeQuerySession.mockResolvedValue(true);
    mocks.getConnectionConfig.mockReturnValue({
      id: "pg-1",
      name: "Postgres",
      db_type: "postgres",
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT id, status FROM public.users WHERE status = 'ACTIVE' ORDER BY created_at DESC LIMIT 25 OFFSET 50");
    mocks.executeMulti.mockReset().mockResolvedValue([
      {
        columns: ["id", "status"],
        rows: [],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);
  });

  it.each([true, false])("达梦表数据仅在能按键回读时发送预览标志和预算（有主键=%s）", async (hasKey) => {
    const connectionId = "dm-preview";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "dameng", database: "APP" });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab(connectionId, "APP", "LOGS", "data", "APP");
    const column = { name: "ID", data_type: "INT", is_nullable: false, is_primary_key: hasKey, column_default: null, extra: null };
    const columns = [column, { ...column, name: "BODY", data_type: "TEXT", is_primary_key: false }];
    store.setTableMeta(tabId, { tableName: "LOGS", schema: "APP", columns, primaryKeys: hasKey ? ["ID"] : [] });
    await store.executeTabSql(tabId, 'SELECT * FROM "APP"."LOGS"', { pagination: { limit: 100, offset: 0 } });
    expect(mocks.executeMulti).toHaveBeenCalledOnce();
    const options = mocks.executeMulti.mock.calls[0]?.[5];
    if (hasKey) {
      expect(options).toMatchObject({ tableDataPreview: true, resultKeyColumns: ["ID"] });
      expect(options.maxResultBytes).toBeGreaterThan(0);
    } else {
      expect(options.tableDataPreview).toBeUndefined();
      expect(options.maxResultBytes).toBeUndefined();
    }
  });

  it.each([false, true])("keeps the loaded page and stops using an expired OceanBase cursor (append=%s)", async (append) => {
    const connectionId = "ob-page-test";
    const sql = "SELECT id FROM users";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oceanbase-oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({
      sqlToExecute: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-lost", has_more: true }])
      .mockRejectedValueOnce({ version: 1, code: "DBX-JDBC-5001", messageKey: "backendErrors.jdbc.protocolFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown", detail: "Query session not found", diagnostics: { stage: "fetch", category: "protocol" } })
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[3]], affected_rows: 0, execution_time_ms: 1, session_id: "fresh", has_more: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab(connectionId, "app", "users", "query");
    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const loadedResult = tab.result;
    const nextPage = {
      pagination: { limit: 2, offset: 2, sessionId: "cursor-lost", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
      ...(append ? { appendResult: { maxRows: 100 } } : {}),
    };

    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(tab.result).toBe(loadedResult);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(tab.resultPageOffset).toBe(0);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe("session-lost");
    expect(mocks.recordConnectionLostError).not.toHaveBeenCalled();
    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
    store.sortTabResultLocally(tabId, "id", 0, "desc");
    expect(tab.result?.rows).toEqual([[2], [1]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe("session-lost");
    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(2);

    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    expect(tab.result?.rows).toEqual([[3]]);
    expect(tab.resultSessionId).toBe("fresh");
    expect(resultPaginationFailures.get(tab.result!)).toBeUndefined();
  });

  it("retires the displayed cursor when a page times out and the same cursor responds late", async () => {
    const connectionId = "ob-timeout";
    const sql = "SELECT id FROM users";
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-1", has_more: true };
    const response = Promise.withResolvers<(typeof firstPage)[]>();
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oceanbase-oracle", database: "app", query_timeout_secs: 1 });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({
      sqlToExecute: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));
    mocks.executeMulti.mockResolvedValueOnce([firstPage]).mockReturnValueOnce(response.promise);
    mocks.cancelQuery.mockResolvedValueOnce(true);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "users", "query");
    const tab = store.tabs.find((item) => item.id === id)!;
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const displayed = tab.result!;
    const nextPage = {
      pagination: { limit: 2, offset: 2, sessionId: "cursor-1", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
    };
    vi.useFakeTimers();
    try {
      const next = store.executeTabSql(id, sql, nextPage);
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.cancelQuery).toHaveBeenCalledOnce();
      await expect(next).resolves.toBe(false);
      response.resolve([{ ...firstPage, rows: [[3], [4]], session_id: "cursor-1" }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.result).toBe(displayed);
      expect(displayed.rows).toEqual([[1], [2]]);
      expect(resultPaginationFailures.get(displayed)?.kind).toBe("session-lost");
      expect(mocks.closeQuerySession.mock.calls).toEqual([[connectionId, "app", "cursor-1", id]]);
      expect(await store.executeTabSql(id, sql, nextPage)).toBe(false);
      expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { delayResponse: false, manualTransaction: false, responseCursor: "cursor-1" },
    { delayResponse: true, manualTransaction: false, responseCursor: "cursor-2" },
    { delayResponse: true, manualTransaction: true, responseCursor: "cursor-2" },
  ])("keeps the old page and closes discarded response cursors after cancellation (%j)", async ({ delayResponse, manualTransaction, responseCursor }) => {
    const connectionId = "ob-cancel-test";
    const sql = "SELECT id FROM users";
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-1", has_more: true };
    const nextResponse = Promise.withResolvers<(typeof firstPage)[]>();
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oceanbase-oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({
      sqlToExecute: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));
    const execute = manualTransaction ? mocks.executeInManualTransaction : mocks.executeMulti;
    execute.mockResolvedValueOnce([firstPage]).mockReturnValueOnce(nextResponse.promise);
    mocks.cancelQuery.mockResolvedValueOnce(true);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "users", "query");
    const tab = store.tabs.find((item) => item.id === id)!;
    if (manualTransaction) {
      tab.autoCommit = false;
      tab.txnSessionId = "source-txn";
    }
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const loadedResult = tab.result;
    const next = store.executeTabSql(id, sql, {
      pagination: { limit: 2, offset: 2, sessionId: "cursor-1", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));

    vi.useFakeTimers();
    try {
      await expect(store.cancelTabExecution(id)).resolves.toBe(true);
      const closeCalls: Array<Array<string | undefined>> = manualTransaction ? [[connectionId, "app", "cursor-1", undefined, undefined, "source-txn"]] : [[connectionId, "app", "cursor-1", id]];
      if (delayResponse) {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(tab.isExecuting).toBe(false);
      }
      if (manualTransaction) tab.txnSessionId = "replacement-txn";
      nextResponse.resolve([{ ...firstPage, rows: [[3]], session_id: responseCursor }]);
      await expect(next).resolves.toBe(false);
      expect(tab.result).toBe(loadedResult);
      expect(tab.result?.rows).toEqual([[1], [2]]);
      expect(tab.resultPageOffset).toBe(0);
      expect(tab.resultSessionId).toBeUndefined();
      expect(resultPaginationFailures.get(tab.result!)?.kind).toBe("session-lost");
      if (responseCursor !== "cursor-1") closeCalls.push([connectionId, "app", responseCursor, manualTransaction ? undefined : id, undefined, manualTransaction ? "source-txn" : undefined]);
      expect(mocks.closeQuerySession.mock.calls).toEqual(closeCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { message: "Statement 1 failed: driver error. The manual transaction session was discarded; rollback could not be confirmed.", connectionLost: false },
    { message: "Statement 1 failed: driver error. The manual transaction session was discarded; rollback could not be confirmed. Rollback failed: session unavailable", connectionLost: false },
    { message: "Statement 1 failed: Agent RPC error (-32000): Query session not found: q. The manual transaction was rolled back.", connectionLost: false },
    { message: "Transaction session not found or expired; it may have been auto-rolled back due to inactivity", connectionLost: false },
    { message: "Statement 1 failed: Agent RPC error (-32000): ORA-03113. The manual transaction was rolled back.", connectionLost: true },
    { message: "Statement 1 failed: Agent RPC error (-32000): ORA-03113\nORA-02063: preceding line from REMOTE. The manual transaction was rolled back.", connectionLost: false },
  ])("retains the page and blocks reads on a rolled-back Oracle cursor: $message", async ({ message, connectionLost }) => {
    const connectionId = "oracle-txn-page";
    const sql = "SELECT id FROM T";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({ sqlToExecute: sql, pageLimit: pagination.limit, pageOffset: pagination.offset, useAgentResultSession: true }));
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "q", has_more: true };
    mocks.executeInManualTransaction.mockResolvedValueOnce([firstPage]).mockRejectedValueOnce(new Error(message));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "T", "query");
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    tab.autoCommit = false;
    tab.txnSessionId = "txn-1";
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const loaded = tab.result!;
    const page = { pagination: { limit: 2, offset: 2, sessionId: "q" }, preservePageOnFailure: true, preserveResultDuringExecution: true };

    expect(await store.executeTabSql(id, sql, page)).toBe(false);
    expect(tab.result).toBe(loaded);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(loaded)?.kind).toBe("session-lost");
    expect(mocks.recordConnectionLostError).toHaveBeenCalledTimes(connectionLost ? 1 : 0);
    expect(await store.executeTabSql(id, sql, page)).toBe(false);
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2);
    expect(tab.txnSessionId).toBeUndefined();
  });

  it.each([
    { append: false, columns: [], lost: true },
    { append: true, columns: [], lost: true },
    { append: true, columns: ["id"], lost: false },
  ])("distinguishes a legacy Oracle missing cursor from normal exhaustion (%j)", async ({ append, columns, lost }) => {
    const connectionId = "oracle-legacy-page";
    const sql = "SELECT id FROM T";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({ sqlToExecute: sql, pageLimit: pagination.limit, pageOffset: pagination.offset, useAgentResultSession: true }));
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "q", has_more: true };
    mocks.executeMulti.mockResolvedValueOnce([firstPage]).mockResolvedValueOnce([{ ...firstPage, columns, rows: [], session_id: null, has_more: false }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "T", "query");
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const displayed = tab.result!;
    const page = {
      pagination: { limit: 2, offset: 2, sessionId: "q", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
      ...(append ? { appendResult: { maxRows: 100 } } : {}),
    };

    expect(await store.executeTabSql(id, sql, page)).toBe(!lost);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe(lost ? "session-lost" : undefined);
    expect(mocks.recordConnectionLostError).not.toHaveBeenCalled();
    if (lost) {
      expect(tab.result).toBe(displayed);
      expect(await store.executeTabSql(id, sql, page)).toBe(false);
      expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
    } else {
      expect(tab.result?.has_more).toBe(false);
      expect(tab.resultSessionId).toBeUndefined();
    }
  });

  it.each([
    { manualTransaction: false, lost: true },
    { manualTransaction: true, lost: true },
    { manualTransaction: false, lost: false },
  ])("distinguishes a legacy Oracle missing cursor when jumping to a page (%j)", async ({ manualTransaction, lost }) => {
    const connectionId = "oracle-legacy-jump";
    const sql = "SELECT id FROM T";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({ sqlToExecute: sql, pageLimit: pagination.limit, pageOffset: pagination.offset, useAgentResultSession: true }));
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1 };
    const execute = manualTransaction ? mocks.executeInManualTransaction : mocks.executeMulti;
    execute
      .mockResolvedValueOnce([{ ...firstPage }])
      .mockResolvedValueOnce([{ ...firstPage, session_id: "jump-cursor", has_more: true }])
      .mockResolvedValueOnce([{ ...firstPage, columns: lost ? [] : ["id"], rows: [], session_id: null, has_more: false }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "T", "query");
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    if (manualTransaction) {
      tab.autoCommit = false;
      tab.txnSessionId = "jump-txn";
    }
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const displayed = tab.result!;
    const page = { pagination: { limit: 2, offset: 2 }, preservePageOnFailure: true, preserveResultDuringExecution: true };

    expect(await store.executeTabSql(id, sql, page)).toBe(!lost);
    expect(execute).toHaveBeenCalledTimes(3);
    if (manualTransaction) expect(execute.mock.calls.map((call) => call[7])).toEqual([undefined, undefined, "jump-cursor"]);
    else expect(execute.mock.calls.map((call) => call[5]?.resultSessionId)).toEqual([undefined, undefined, "jump-cursor"]);
    expect(mocks.recordConnectionLostError).not.toHaveBeenCalled();
    if (lost) {
      expect(tab.result).toBe(displayed);
      expect(tab.result?.rows).toEqual([[1], [2]]);
      expect(resultPaginationFailures.get(displayed)?.kind).toBe("session-lost");
      expect(mocks.closeQuerySession.mock.calls).toEqual([manualTransaction ? [connectionId, "app", "jump-cursor", undefined, undefined, "jump-txn"] : [connectionId, "app", "jump-cursor", id, undefined]]);
      expect(await store.executeTabSql(id, sql, page)).toBe(false);
      expect(execute).toHaveBeenCalledTimes(3);
    } else {
      expect(tab.result?.rows).toEqual([]);
      expect(tab.result?.columns).toEqual(["id"]);
      expect(resultPaginationFailures.get(tab.result!)).toBeUndefined();
      expect(mocks.closeQuerySession).not.toHaveBeenCalled();
    }
  });

  it.each([
    { message: "deadline_exceeded", kind: "failed" },
    { message: "connection reset by peer", kind: "disconnected" },
  ] as const)("retains rows and classifies a page response containing $message", async ({ message, kind }) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data");
    const sql = "SELECT id FROM users";
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1 };
    mocks.executeMulti
      .mockResolvedValueOnce([firstPage])
      .mockResolvedValueOnce([{ ...firstPage, execution_error: true, rows: [[message]] }])
      .mockResolvedValueOnce([{ ...firstPage, rows: [[3]] }]);
    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const nextPage = { pagination: { limit: 2, offset: 2 }, preservePageOnFailure: true, preserveResultDuringExecution: true };

    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe(kind);
    expect(mocks.recordConnectionLostError).toHaveBeenCalledTimes(kind === "disconnected" ? 1 : 0);
    await store.executeTabSql(tabId, sql, nextPage);
    expect(tab.result?.rows).toEqual([[3]]);
  });

  it.each([
    { detail: "ORA-03113", category: "protocol", kind: "disconnected" },
    { detail: "Oracle driver closed the session", vendorCode: 3114, category: "connection", kind: "disconnected" },
    { detail: "ORA-03113: end-of-file on communication channel\nORA-02063: preceding line from REMOTE", vendorCode: 3113, category: "connection", kind: "failed" },
    { detail: "Socket read timed out", category: "timeout", kind: "failed" },
  ] as const)("retains Oracle cursor rows after a structured error: $detail", async ({ detail, category, kind, ...diagnostics }) => {
    const connectionId = "oracle-page-test";
    const sql = "SELECT id FROM users";
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor", has_more: true };
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({
      sqlToExecute: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));
    mocks.executeMulti
      .mockResolvedValueOnce([firstPage])
      .mockRejectedValueOnce({ version: 1, code: "DBX-JDBC-5001", messageKey: "backendErrors.jdbc.protocolFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown", detail, diagnostics: { ...diagnostics, stage: "fetch", category } })
      .mockResolvedValueOnce([{ ...firstPage, rows: [[3]], session_id: undefined, has_more: false }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab(connectionId, "app", "users", "query");
    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const displayedResult = tab.result;
    const nextPage = {
      pagination: { limit: 2, offset: 2, sessionId: "cursor", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
      appendResult: { maxRows: 100 },
    };

    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(tab.result).toBe(displayedResult);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe(kind);
    expect(mocks.recordConnectionLostError).toHaveBeenCalledTimes(kind === "disconnected" ? 1 : 0);

    if (kind === "failed") {
      expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(true);
      expect(tab.result?.rows).toEqual([[1], [2], [3]]);
      expect(tab.result?.has_more).toBe(false);
      expect(resultPaginationFailures.get(tab.result!)).toBeUndefined();
    }
  });
});
