import { clearTableMetadataCache } from "@/lib/metadata/tableMetadataCache";
import { buildExplainSql } from "@/lib/diagram/explainPlan";
import type { BackendError } from "@/lib/backend/errorUtils";
import i18n from "@/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { buildTabResultSnapshot } from "@/lib/query/results/resultSnapshot";
import { useQueryStore } from "../queryStore";
import { useConnectionStore } from "../connectionStore";
import { queryResultExecutionSql, resultRunItems } from "@/lib/tabs/tabPresentation";
import { restoreOpenTabsPayload, serializeOpenTabs } from "@/lib/app/openTabsPersistence";
import { createTabWindowTransfer } from "@/lib/tabs/tabWindowTransfer";
import * as cache from "@/lib/tabs/tabResultCache";
import { useSettingsStore } from "../settingsStore";

vi.mock("@/lib/diagram/explainPlan", async (load) => ({ ...(await load<typeof import("@/lib/diagram/explainPlan")>()), buildExplainSql: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  cancelQuery: vi.fn(),
  executeQuery: vi.fn(),
  getExplainInfo: vi.fn(),
  getColumns: vi.fn(),
  listIndexes: vi.fn(),
  listTables: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  executeMulti: vi.fn(),
  redisExecuteCommand: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  executeInManualTransaction: vi.fn(),
  beginManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup() {
  const store = useQueryStore();
  const id = store.createTab("original", "db");
  const tab = store.getExecutionTab(id)!;
  return { store, id, tab };
}

function emptyResult() {
  return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
}

function setupSql(dbType: "mysql" | "postgres" | "oracle" | "oceanbase-oracle" | "dameng" | "sqlserver" | "xugu" | "cassandra" = "mysql") {
  const connections = useConnectionStore();
  connections.connections.push({ id: "original", name: dbType, db_type: dbType, host: "localhost", port: 3306, username: "", password: "", query_timeout_secs: 1, write_timeout_secs: 1 });
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementation(async ({ sql }) => ({ sqlToExecute: sql, useAgentResultSession: false }));
  const ctx = setup();
  ctx.tab.autoCommit = true;
  return ctx;
}

describe("query execution ownership", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  async function startNewResultTab(autoSave = false) {
    vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
    const { store, id, tab } = setupSql();
    useConnectionStore().connections[0]!.query_timeout_secs = 30;
    const result = (n: number) => ({ ...emptyResult(), columns: ["n"], rows: [[n]] });
    tab.resultAutoSave = autoSave;
    tab.result = result(1);
    tab.resultBaseSql = "SELECT 1 AS n";
    const pending = deferred<ReturnType<typeof result>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    const running = store.executeTabSql(id, "SELECT 2 AS n", { openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeMulti).toHaveBeenCalledOnce();
    return { store, id, tab, result, pending, running };
  }

  it.each([false, true])("opens the requested result tab before its rows arrive (auto-save %s)", async (autoSave) => {
    const { store, id, tab, result, pending, running } = await startNewResultTab(autoSave);
    const [previous, active] = resultRunItems(tab);
    expect(previous?.active).toBe(false);
    expect(active).toMatchObject({ active: true, pending: true, sequence: 2 });
    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.result).toBeUndefined();
    expect(await store.setActiveResultRun(id, previous!.id)).toBe(true);
    expect(tab.result?.rows).toEqual([[1]]);
    expect(await store.setActiveResultRun(id, active!.id)).toBe(true);
    expect(tab.result).toBeUndefined();
    pending.resolve([result(2)]);
    await running;
    expect(tab.activeResultRunId).toBe(active!.id);
    expect(resultRunItems(tab).some((run) => run.pending)).toBe(false);
    expect(tab.resultRuns?.map((run) => run.result?.rows)).toEqual([[[1]], [[2]]]);
  });

  it("keeps receiving batch progress after switching back to the pending result tab", async () => {
    const { store, id, tab } = setupSql();
    tab.result = { ...emptyResult(), columns: ["n"], rows: [[1]] };
    tab.resultBaseSql = "SELECT 1 AS n";
    const pending = deferred<ReturnType<typeof emptyResult>[]>();
    const execute = vi.spyOn(api, "executeMultiWithProgress").mockReturnValueOnce(pending.promise);
    const running = store.executeTabSql(id, "SELECT 2; SELECT 3", { openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);

    const [previous, active] = resultRunItems(tab);
    expect(await store.setActiveResultRun(id, previous!.id)).toBe(true);
    expect(await store.setActiveResultRun(id, active!.id)).toBe(true);
    expect(tab.batchSqlExecution?.completed).toBe(0);
    const onProgress = execute.mock.calls[0]![3];
    onProgress({ executionId: tab.executionId!, statementIndex: 0, completed: 1, total: 2, success: true, executionTimeMs: 10, affectedRows: 0 });
    expect(tab.batchSqlExecution?.completed).toBe(1);
    expect(tab.batchSqlExecution?.items[1]?.status).toBe("running");

    pending.resolve([emptyResult(), emptyResult()]);
    await running;
  });

  it("uses the pending tab for an execution error without overwriting the previous result", async () => {
    const { tab, pending, running } = await startNewResultTab();
    const active = resultRunItems(tab)[1]!;
    pending.reject(new Error("query failed"));
    await running;
    expect(tab.activeResultRunId).toBe(active.id);
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.resultRuns?.[0]?.result?.rows).toEqual([[1]]);
    expect(resultRunItems(tab)).toHaveLength(2);
  });

  it("drops the pending tab on cancellation and ignores a late response", async () => {
    const { store, id, tab, result, pending, running } = await startNewResultTab();
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    await store.cancelTabExecution(id);
    await vi.advanceTimersByTimeAsync(2100);
    expect(api.cancelQuery).toHaveBeenCalledOnce();
    expect(resultRunItems(tab)).toMatchObject([{ active: true, sequence: 1 }]);
    pending.resolve([result(2)]);
    await running;
    expect(tab.result?.rows).toEqual([[1]]);
    expect(resultRunItems(tab)).toHaveLength(1);
  });

  it("shows the first result tab immediately and leaves no empty tab after a target switch", async () => {
    const { store, id, tab } = setupSql();
    const pending = deferred<ReturnType<typeof emptyResult>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    const running = store.executeCurrentSql("SELECT 1", { tabId: id, openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(resultRunItems(tab)).toMatchObject([{ active: true, pending: true, sequence: 1 }]);
    store.updateConnection(id, "other", "db");
    pending.resolve([emptyResult()]);
    await running;
    expect(resultRunItems(tab)).toEqual([]);
  });

  async function startWithSecondResultSelected() {
    const { store, id, tab, result, pending, running } = await startNewResultTab(true);
    pending.resolve([result(2)]);
    await running;
    const selected = tab.activeResultRunId!;
    expect(tab.resultRuns?.[1]?.id).toBe(selected);
    const next = deferred<ReturnType<typeof result>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(next.promise);
    const request = store.executeTabSql(id, "SELECT 3 AS n", { openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(resultRunItems(tab)[2]).toMatchObject({ active: true, pending: true });
    return {
      store,
      id,
      tab,
      selected,
      finish: async () => {
        next.resolve([result(3)]);
        await request;
      },
    };
  }

  it.each(["database", "connection"])("restores the selected run without publishing old rows on a %s switch", async (target) => {
    const { store, id, tab, selected, finish } = await startWithSecondResultSelected();
    if (target === "database") store.updateDatabase(id, "other");
    else store.updateConnection(id, "other", "other");
    await finish();
    expect(tab.result).toBeUndefined();
    expect(tab.activeResultRunId).toBe(selected);
    expect(resultRunItems(tab).map((run) => run.active)).toEqual([false, true]);
  });

  it("persists the last selected result while a new result is pending", async () => {
    const { tab, selected, finish } = await startWithSecondResultSelected();
    const saved = serializeOpenTabs([tab]);
    await finish();
    const restored = restoreOpenTabsPayload({ tabs: saved, activeTabId: tab.id }).tabs[0]!;
    expect(restored.activeResultRunId).toBe(selected);
    expect(restored.resultRuns).toHaveLength(2);
  });

  it("transfers the last selected result to a window that cannot resume the request", async () => {
    const { tab, selected, finish } = await startWithSecondResultSelected();
    const transfer = createTabWindowTransfer(tab, "main");
    await finish();
    const destination = useQueryStore(createPinia());
    destination.importTransferredTab(transfer.tab, transfer.liveTab);
    const imported = destination.getExecutionTab(tab.id)!;
    expect(imported.activeResultRunId).toBe(selected);
    expect(imported.result?.rows).toEqual([[2]]);
    expect(imported.pendingResultRun).toBeUndefined();
  });

  it("keeps the previous rows available for cancellation after revisiting another result", async () => {
    const { store, id, tab, selected, finish } = await startWithSecondResultSelected();
    vi.mocked(cache.writeTabResultSnapshot).mockResolvedValue(true);
    const [first, , pending] = resultRunItems(tab);
    await store.setActiveResultRun(id, first!.id);
    await vi.advanceTimersByTimeAsync(0);
    await store.setActiveResultRun(id, pending!.id);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    await store.cancelTabExecution(id);
    await vi.advanceTimersByTimeAsync(2100);
    await finish();
    expect(tab.activeResultRunId).toBe(selected);
    expect(tab.result?.rows).toEqual([[2]]);
  });

  it.each(["jdbc:odps:https://example.test/api?project=reporting", "jdbc:h2:mem:reporting"])("captures MaxCompute setup for result export on %s", async (connectionString) => {
    const connections = useConnectionStore();
    connections.connections.push({ id: "original", name: "JDBC", db_type: "jdbc", host: "", port: 0, username: "", password: "", connection_string: connectionString });
    vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
    const { store, id, tab } = setup();
    const setupStatement = "SET odps.sql.allow.fullscan = true";
    const query = "SELECT * FROM orders";
    tab.resultBaseSql = `${setupStatement}; ${query};`;
    tab.result = { ...emptyResult(), columns: ["id"], rows: [[1]], statement_index: 1, sourceStatement: query };

    const request = await store.buildQueryResultExportRequest(id, { exportId: "export", filePath: "orders.csv", format: "csv" });
    expect(request?.sql).toBe(query);
    expect(request?.setupSql).toEqual(connectionString.startsWith("jdbc:odps:") ? [setupStatement] : undefined);
  });

  it.each(["ack", "timeout", "failure"])("settles only the cancelled multi-database worker on %s", async (mode) => {
    const { store, id, tab } = setup();
    const workerId = store.createMultiDbExecutionWorker(id, { connectionId: "worker", database: "other" }, "scope")!;
    const worker = store.getExecutionTab(workerId)!;
    Object.assign(worker, { executionId: "background", isExecuting: true, queryExecutionStartedAt: 1, executingResultRunId: null });
    store.setExecutingWithId(id, "foreground");
    const cancel = vi.mocked(api.cancelQuery);
    if (mode === "ack") cancel.mockResolvedValueOnce(true);
    else if (mode === "failure") cancel.mockRejectedValueOnce(new Error("cancel failed"));
    else cancel.mockReturnValueOnce(new Promise(() => {}));
    const result = store.cancelTabExecution(workerId);
    expect(await store.cancelTabExecution(workerId)).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("background");
    await vi.advanceTimersByTimeAsync(10001);
    expect(await result).toBe(mode === "ack");
    expect(worker.isExecuting).toBe(false);
    expect(worker.isCancelling).toBe(false);
    expect(worker.executionId).toBeUndefined();
    expect(worker.executingResultRunId).toBeUndefined();
    expect(worker.queryExecutionStartedAt).toBeUndefined();
    expect(worker.cancelRequestCount).toBe(1);
    expect(worker.result?.execution_error).toBe(true);
    expect(tab.executionId).toBe("foreground");
    expect(tab.result).toBeUndefined();
  });
  it.each([
    ["f", "foreign_events", null],
    ["r", "heap_events", "heap"],
  ] as const)("uses the PostgreSQL relation kind %s when preparing a SELECT", async (relkind, table, accessMethod) => {
    clearTableMetadataCache();
    const { store, id } = setupSql("postgres");
    vi.mocked(api.getColumns).mockResolvedValue([{ name: "payload", data_type: "text", is_nullable: true, is_primary_key: false }]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.listTables).mockResolvedValue([{ name: table, table_type: "BASE TABLE" }]);
    vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["amname", "relkind"], rows: [[accessMethod, relkind]] });
    vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["payload"], rows: [["value"]] }]);

    const sql = "SELECT * FROM public." + table;
    await store.executeTabSql(id, sql);
    const sent = vi.mocked(api.executeMulti).mock.calls[0]?.[2];
    expect(sent).toBeDefined();
    if (relkind === "f") expect(sent?.trim().replace(/;$/, "")).toBe(sql);
    else expect(sent).toContain("ctid");
  });

  it("ignores an old cancellation failure after a connection switch", async () => {
    const { store, id, tab } = setup();
    const lost = vi.spyOn(useConnectionStore(), "recordConnectionLostError");
    const pending = deferred<boolean>();
    vi.mocked(api.cancelQuery).mockReturnValueOnce(pending.promise);
    store.setExecutingWithId(id, "old");
    const result = store.cancelTabExecution(id);
    store.updateConnection(id, "replacement", "db2");
    pending.reject(new Error("connection lost"));
    expect(await result).toBe(false);
    expect(lost).not.toHaveBeenCalled();
    expect(tab.result).toBeUndefined();
    expect(tab.isExecuting).toBe(false);
  });
  it("does not share pending transaction starts between different tabs with a reused ID", async () => {
    const { store, id, tab } = setup();
    tab.autoCommit = false;
    const first = deferred<string>();
    vi.mocked(api.beginManualTransaction).mockReturnValueOnce(first.promise).mockResolvedValueOnce("new-session");
    const start = store.ensureManualTransactionSession(id, "db");
    store.tabs.splice(0, 1, { ...tab, connectionId: "replacement" });
    const next = store.ensureManualTransactionSession(id, "db");
    first.resolve("orphan");
    const results = await Promise.allSettled([start, next]);
    expect(results[0].status).toBe("rejected");
    expect(results[1]).toEqual({ status: "fulfilled", value: "new-session" });
    expect(api.rollbackManualTransaction).toHaveBeenCalledWith("orphan");
    expect(store.getExecutionTab(id)?.txnSessionId).toBe("new-session");
  });
  it("does not begin a transaction on a replacement target after waiting for SQL Server commit", async () => {
    const { store, id, tab } = setup();
    tab.autoCommit = false;
    tab.txnSessionId = "sqlserver-txn-original";
    const commit = deferred<Awaited<ReturnType<typeof api.commitManualTransaction>>>();
    vi.mocked(api.commitManualTransaction).mockReturnValueOnce(commit.promise);
    vi.mocked(api.beginManualTransaction).mockResolvedValueOnce("wrong-session");
    const ending = store.commitTransaction(id);
    const start = store.ensureManualTransactionSession(id, "db");
    store.updateConnection(id, "replacement", "new-db");
    store.setAutoCommit(id, false);
    commit.resolve(emptyResult());
    await ending;
    await expect(start).rejects.toThrow();
    expect(api.beginManualTransaction).not.toHaveBeenCalled();
    expect(tab.txnSessionId).toBeUndefined();
  });
  it("releases a data refresh reservation if there is no table metadata", async () => {
    const store = useQueryStore();
    const id = store.createTab("original", "db", "table", "data");
    expect(await store.refreshDataTab(id)).toBe(false);
    expect(store.getExecutionTab(id)?.isExecuting).toBe(false);
  });
  it("ignores a delayed cancel acknowledgement after a new execution starts", async () => {
    const { store, id, tab } = setup();
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    store.setExecutingWithId(id, "first");
    await store.cancelTabExecution(id);
    store.setExecutingWithId(id, "second");
    await vi.advanceTimersByTimeAsync(2001);
    expect(tab.executionId).toBe("second");
    expect(tab.isExecuting).toBe(true);
    expect(tab.isCancelling).toBe(false);
    expect(tab.result).toBeUndefined();
  });
  it("stops a Redis batch when the tab changes targets while a command is pending", async () => {
    const { store, id, tab } = setup();
    const connections = useConnectionStore();
    connections.connections.push({ id: "original", name: "Redis", db_type: "redis", host: "localhost", port: 6379, username: "", password: "" });
    vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
    const command = deferred<Awaited<ReturnType<typeof api.redisExecuteCommand>>>();
    vi.mocked(api.redisExecuteCommand).mockReturnValueOnce(command.promise);
    const result = store.executeTabSql(id, "GET one\nGET two");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.redisExecuteCommand).toHaveBeenCalledTimes(1);
    store.updateConnection(id, "replacement", "db2");
    command.reject(new Error("old connection lost"));
    await result;
    expect(api.redisExecuteCommand).toHaveBeenCalledTimes(1);
    expect(tab.result).toBeUndefined();
    expect(tab.isExecuting).toBe(false);
  });
  it.each(["sqlserver", "postgres", "oracle"] as const)("never executes a cancelled %s plan after building SQL", async (db) => {
    const { store, id, tab } = setup();
    const build = deferred<Awaited<ReturnType<typeof buildExplainSql>>>();
    vi.mocked(buildExplainSql).mockReturnValueOnce(build.promise);
    const plan = store.explainTabSql(id, "select 1", db);
    await vi.advanceTimersByTimeAsync(0);
    expect(buildExplainSql).toHaveBeenCalledOnce();
    await store.cancelTabExplain(id);
    build.resolve({ ok: true, sql: "explain select 1" });
    await plan;
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(api.getExplainInfo).not.toHaveBeenCalled();
    expect(tab.explainSql).toBeUndefined();
    expect(tab.explainError).toBeUndefined();
  });
  it("disables SQL Server plan capture and closes its session on the original target", async () => {
    const { store, id, tab } = setup();
    tab.catalog = "old-catalog";
    vi.mocked(buildExplainSql).mockResolvedValueOnce({ ok: true, sql: "select 1" });
    const enabled = deferred<Awaited<ReturnType<typeof api.executeQuery>>>();
    vi.mocked(api.executeQuery).mockReturnValueOnce(enabled.promise);
    const plan = store.explainTabSql(id, "select 1", "sqlserver");
    await vi.advanceTimersByTimeAsync(0);
    const session = tab.explainClientSessionId;
    expect(session).toBeTruthy();
    store.updateConnection(id, "replacement", "db2");
    vi.mocked(api.closeClientConnectionSession).mockClear();
    enabled.resolve({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 });
    await plan;
    expect(api.executeMulti).not.toHaveBeenCalled();
    expect(vi.mocked(api.executeQuery).mock.calls[1]?.slice(0, 3)).toEqual(["original", "db", "SET SHOWPLAN_XML OFF;"]);
    expect(api.closeClientConnectionSession).toHaveBeenCalledWith("original", "db", session, "old-catalog");
  });
  it("does not dispatch a cancelled statement after the manual session opens", async () => {
    const { store, id, tab } = setupSql();
    tab.autoCommit = false;
    const opened = deferred<string>();
    vi.mocked(api.beginManualTransaction).mockReturnValueOnce(opened.promise);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(false);
    const result = store.executeTabSql(id, "UPDATE users SET active=1");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.beginManualTransaction).toHaveBeenCalledOnce();
    await store.cancelTabExecution(id);
    opened.resolve("manual");
    expect(await result).toBe(false);
    expect(api.executeInManualTransaction).not.toHaveBeenCalled();
    expect(api.executeMulti).not.toHaveBeenCalled();
    expect(tab.isExecuting).toBe(false);
    expect(tab.txnSessionId).toBe("manual");
  });
  it("deduplicates concurrent starts only within one live transaction target", async () => {
    const { store, id, tab } = setupSql();
    tab.autoCommit = false;
    const opened = deferred<string>();
    vi.mocked(api.beginManualTransaction).mockReturnValueOnce(opened.promise);
    const first = store.ensureManualTransactionSession(id, "db");
    const next = store.ensureManualTransactionSession(id, "db");
    opened.resolve("shared");
    expect(await Promise.all([first, next])).toEqual(["shared", "shared"]);
    expect(api.beginManualTransaction).toHaveBeenCalledOnce();
    expect(tab.txnSessionId).toBe("shared");
  });
  it.each([
    ["SELECT 1", true],
    ["UPDATE users SET active=1", false],
  ] as const)("handles the client deadline for %s", async (sql, shouldCancel) => {
    const { store, id, tab } = setupSql();
    const pending = deferred<Awaited<ReturnType<typeof api.executeMulti>>>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    const result = store.executeTabSql(id, sql);
    const executionId = tab.executionId;
    await vi.advanceTimersByTimeAsync(999);
    expect(api.executeMulti).toHaveBeenCalledOnce();
    expect(tab.isExecuting).toBe(true);
    expect(api.cancelQuery).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(tab.isExecuting).toBe(false);
    await result;
    if (shouldCancel) expect(api.cancelQuery).toHaveBeenCalledWith(executionId);
    else expect(api.cancelQuery).not.toHaveBeenCalled();
    expect(tab.result?.execution_error).toBe(true);
    const error = tab.result;
    pending.resolve([emptyResult()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.result).toBe(error);
  });
  it.each([
    ["INSERT INTO t VALUES (1)", true],
    ["INSERT INTO t VALUES (1);\nCOMMIT;", false],
    ["INSERT INTO t VALUES (1);\nCOMMIT WRITE;", false],
    ["INSERT INTO t VALUES (1);\nCOMMIT WORK WRITE NOWAIT BATCH;", false],
    ["INSERT INTO t VALUES (1);\n-- done\ncommit work;", false],
    ["INSERT INTO t VALUES (1);\nCOMMIT COMMENT 'nightly; job';", false],
    ["INSERT INTO t VALUES (1);\nROLLBACK;", false],
    ["INSERT INTO t VALUES (1);\nCOMMIT;\nSELECT 1 FROM dual;", false],
    ["INSERT INTO t VALUES (1);\nCOMMIT;\nINSERT INTO t VALUES (2);", true],
    ["INSERT INTO t VALUES (1);\nROLLBACK TO SAVEPOINT a;", true],
    ["INSERT INTO t VALUES (1);\nROLLBACK WORK TO a;", true],
    ["INSERT INTO t VALUES (1);\nCOMMIT FORCE '22.57.53';", true],
    ["BEGIN\n  INSERT INTO t VALUES (1);\n  COMMIT;\nEND;", true],
  ])("tracks uncommitted Oracle work after %j", async (sql, uncommitted) => {
    const { store, id, tab } = setupSql("oracle");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    const execute = async (script: string) => {
      const results = splitSqlStatementRanges(script, "oracle").map((statement) => ({ ...emptyResult(), ...(/^SELECT/.test(statement.sql) ? { manual_transaction_proven_read_only: true } : {}) }));
      vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce(results);
      await store.executeTabSql(id, script);
    };
    await execute(sql);
    expect(!!tab.txnPossiblyDirty).toBe(uncommitted);
    expect(tab.txnSessionId).toBe("txn");
    await execute("SELECT 1 FROM dual");
    expect(!!tab.txnPossiblyDirty).toBe(uncommitted);
    await execute("COMMIT");
    expect(!!tab.txnPossiblyDirty).toBe(false);
    await execute("DELETE FROM t");
    expect(tab.txnPossiblyDirty).toBe(true);
  });

  it("keeps partial manual-transaction results and clears the dead session on a rolled-back batch", async () => {
    const { store, id, tab } = setupSql("dameng");
    tab.autoCommit = false;
    tab.txnPossiblyDirty = true;
    const connections = useConnectionStore();
    const lost = vi.spyOn(connections, "recordConnectionLostError");
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      {
        ...emptyResult(),
        columns: ["1"],
        rows: [[1]],
        statement_index: 0,
        manual_transaction_proven_read_only: true,
        manual_transaction_session_ended: true,
        large_value_cells: [{ row_index: 0, column_index: 0, original_bytes: 1000, value_ref: "lob-ref" }],
        large_value_context: { connectionId: "original", database: "db", clientSessionId: "client", txnSessionId: "txn" },
      },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [["Statement 2 failed: invalid column [AB]. The manual transaction was rolled back."]],
        execution_error: true,
        statement_index: 1,
        manual_transaction_session_ended: true,
      },
    ]);
    await store.executeTabSql(id, "select 1 from dual;\nselect AB from dual");
    expect(vi.mocked(api.executeInManualTransaction).mock.calls[0]?.[14]).toBe(true);
    expect(tab.txnSessionId).toBeUndefined();
    expect(!!tab.txnPossiblyDirty).toBe(false);
    expect(tab.results?.length).toBe(2);
    expect(tab.results?.[0]?.rows).toEqual([[1]]);
    expect(tab.results?.[0]?.execution_error).not.toBe(true);
    // Server large values belonged to the rolled-back transaction session;
    // the preview marker stays but the dead session context is removed.
    expect(tab.results?.[0]?.large_value_cells?.length).toBe(1);
    expect(tab.results?.[0]?.large_value_context).toBeUndefined();
    expect(tab.results?.[1]?.execution_error).toBe(true);
    // An ordinary SQL error is routed through the same connection-health check
    // and must not mark the connection disconnected.
    expect(lost).toHaveBeenCalledOnce();
    expect(lost.mock.results[0]?.value).toBe(false);
  });

  it.each([
    ["DBX-TXN-1010", "backendErrors.transaction.executionFailed", "rolled_back", "Batch 2 failed: server rejected SQL. The manual transaction was rolled back."],
    ["DBX-TXN-1006", "backendErrors.transaction.rollbackFailed", "unknown", "Batch 2 failed: server rejected SQL."],
  ] as const)("keeps partial SQL Server results with %s and reports the typed rollback state", async (code, messageKey, transactionOutcome, message) => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = false;
    tab.txnPossiblyDirty = true;
    const connections = useConnectionStore();
    const lost = vi.spyOn(connections, "recordConnectionLostError");
    vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-1");
    const backendError: BackendError = {
      version: 1,
      code,
      messageKey,
      messageParams: {},
      source: "legacy_backend",
      operationOutcome: "unknown",
      detail: "server rejected SQL",
      transactionOutcome,
    };
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      { ...emptyResult(), columns: ["1"], rows: [[1]], statement_index: 0, manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [[message]],
        execution_error: true,
        statement_index: 1,
        error: backendError,
        manual_transaction_session_ended: true,
      },
    ]);
    await store.executeTabSql(id, "SELECT 1\nGO\nSELECT bad");
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.txnStatus).toBe("lost");
    expect(tab.txnNotice).toContain(i18n.global.t(messageKey));
    expect(tab.txnNotice?.endsWith(i18n.global.t("toolbar.txnRollbackConfirmed"))).toBe(transactionOutcome === "rolled_back");
    expect(!!tab.txnPossiblyDirty).toBe(false);
    expect(tab.results?.length).toBe(2);
    expect(tab.results?.[0]?.execution_error).not.toBe(true);
    expect(tab.results?.[0]?.sourceStatement).toContain("SELECT 1");
    expect(tab.results?.[1]?.execution_error).toBe(true);
    expect(tab.results?.[1]?.sourceStatement).toContain("SELECT bad");
    expect(lost).toHaveBeenCalledOnce();
    expect(lost.mock.results[0]?.value).toBe(false);
  });

  it("marks unattributed rolled-back SQL Server results as unsafe to replay", async () => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-unattributed");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      { ...emptyResult(), columns: ["id"], rows: [[1]], manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [["Batch 2 failed: server rejected SQL. The manual transaction was rolled back."]],
        execution_error: true,
        manual_transaction_session_ended: true,
      },
    ]);
    await store.executeTabSql(id, "SELECT 1; SELECT 2\nGO\nSELECT bad");
    expect(tab.results?.[0]?.sourceStatement).toBeUndefined();
    expect(tab.results?.[0]?.sourceStatementAmbiguous).toBe(true);
    expect(tab.results?.[1]?.sourceStatement).toBeUndefined();
    expect(tab.results?.[1]?.sourceStatementAmbiguous).toBe(true);
    // The ambiguity marker survives result snapshots even though the transient
    // rollback marker is excluded.
    const snapshot = buildTabResultSnapshot(tab)!;
    expect(snapshot.result?.manual_transaction_session_ended).toBeUndefined();
    expect(snapshot.result?.sourceStatementAmbiguous).toBe(true);
  });

  it("does not treat the index of a rolled-back batch without semicolons as the source of its grids", async () => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-implicit");
    const grid = { ...emptyResult(), columns: ["id"], rows: [[1]], manual_transaction_session_ended: true as const };
    // The backend counts the second GO batch as one statement and reports its index on every result.
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      { ...grid, statement_index: 0 },
      { ...grid, statement_index: 1 },
      { ...grid, columns: ["Error"], rows: [["Batch 2 failed: server rejected SQL. The manual transaction was rolled back."]], execution_error: true, statement_index: 1 },
    ]);
    const batch = "INSERT INTO dbo.audit VALUES (1)\nSELECT id FROM dbo.audit\nSELECT bad";
    await store.executeTabSql(id, `SELECT id FROM dbo.orders\nGO\n${batch}`);

    const [first, unattributed, failure] = tab.results!;
    expect(first?.sourceStatement).toBe("SELECT id FROM dbo.orders");
    expect(first?.sourceStatementAmbiguous).toBeUndefined();
    expect(unattributed?.sourceStatement).toBeUndefined();
    expect(unattributed?.sourceStatementAmbiguous).toBe(true);
    // The error still points at the batch that failed.
    expect(failure?.sourceStatement).toBe(batch);
  });

  it.each(["UPDATE dbo.counter SET n = n + 1\nSELECT id FROM dbo.many_rows", "INSERT INTO dbo.audit VALUES (1)\nSELECT id FROM dbo.many_rows", "SELECT id INTO #copy FROM dbo.many_rows\nSELECT id FROM #copy"])("never replays an unattributed auto-commit result for full export (%s)", async (sql) => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = true;
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...emptyResult(), columns: ["id"], rows: [[1]], truncated: true, has_more: false }]);
    await store.executeTabSql(id, sql);
    expect(tab.result?.sourceStatementAmbiguous).toBe(true);
    expect(tab.result?.sourceStatement).toBeUndefined();
    vi.mocked(api.executeMulti).mockClear();
    expect(store.captureQueryResultExportRequest(id)).toBeUndefined();
    await expect(store.fetchTabResultForExport(id)).rejects.toThrow(i18n.global.t("grid.resultSourceAmbiguous"));
    tab.result = buildTabResultSnapshot(tab)!.result!;
    expect(store.captureQueryResultExportRequest(id)).toBeUndefined();
    expect(api.executeMulti).not.toHaveBeenCalled();
  });

  it("exports a complete implicit batch snapshot without repeating the write", async () => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = true;
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...emptyResult(), columns: ["id"], rows: [[1]], truncated: false, has_more: false }]);
    await store.executeTabSql(id, "INSERT INTO dbo.audit VALUES (1)\nSELECT id FROM dbo.audit");
    expect(tab.result?.sourceStatementAmbiguous).toBe(true);
    vi.mocked(api.executeMulti).mockClear();
    vi.mocked(api.executeQuery).mockClear();
    expect((await store.fetchTabResultForExport(id))?.rows).toEqual([[1]]);
    expect(api.executeMulti).not.toHaveBeenCalled();
    expect(api.executeQuery).not.toHaveBeenCalled();
  });

  describe("SQL Server grids cut off by the row limit", () => {
    const grid = (truncated = true) => ({ ...emptyResult(), columns: ["id"], rows: [[1]], truncated, has_more: false });
    const count = () => ({ ...emptyResult(), affected_rows: 1 });
    const message = () => ({ ...emptyResult(), server_message: true });
    const failure = () => ({ ...grid(false), execution_error: true });
    const writes = "BEGIN TRY\n  INSERT INTO dbo.audit VALUES (1)\n  SELECT id FROM dbo.a\nEND TRY\nBEGIN CATCH\n  SELECT ERROR_MESSAGE()\nEND CATCH";
    const reads = "IF 1 = 1\nBEGIN\n  SELECT id FROM dbo.a\n  SELECT id FROM dbo.b\nEND";
    const mentions = "BEGIN\n  -- INSERT\n  SELECT [update], 'DELETE' AS note, @merge AS m FROM dbo.a\nEND";
    const temporary = "BEGIN\n  SELECT id INTO #ids FROM dbo.a\n  INSERT TOP (5) INTO @ids SELECT id FROM #ids\n  FETCH NEXT FROM c INTO @x, @y\n  CREATE UNIQUE CLUSTERED INDEX ix ON #ids (id)\n  DROP TABLE IF EXISTS #ids, #more\n  SELECT id FROM @ids\nEND";
    const mergeJoin = "SELECT a.id FROM dbo.a AS a INNER MERGE JOIN dbo.b AS b ON b.id = a.id";
    const a = "SELECT id FROM dbo.a";
    const b = "SELECT id FROM dbo.b";

    async function run(sql: string, results: ReturnType<typeof grid>[]) {
      const context = setupSql("sqlserver");
      vi.mocked(api.executeMulti).mockResolvedValueOnce(results);
      await context.store.executeTabSql(context.id, sql);
      vi.mocked(api.executeMulti).mockClear();
      return { ...context, results: context.tab.results ?? [context.tab.result!] };
    }

    // Each grid lists the only SQL that may run to complete it, or null when nothing may.
    it.each<[string, string, ReturnType<typeof grid>[], (string | null)[]]>([
      ["a single query", mergeJoin, [grid()], [mergeJoin]],
      ["queries after statements without a grid", `DECLARE @n INT;\nSELECT @n = 1;\n${a};\n${b}`, [count(), grid(), grid()], [a, b]],
      ["queries between writes to temporary tables", `SELECT id INTO #a FROM dbo.a;\n${a};\nINSERT #a SELECT 1;\n${b};\nDROP TABLE #a`, [count(), grid(), count(), grid()], [a, b]],
      ["a query in a transaction", `BEGIN TRAN;\n${a};\nCOMMIT`, [grid()], [a]],
      ["a block with two grids", reads, [grid(), grid()], [reads, null]],
      ["a block that only mentions writes", mentions, [grid()], [mentions]],
      ["a block that writes to temporary objects", temporary, [count(), grid()], [temporary]],
      ["a block that writes", writes, [count(), grid()], [null]],
      ["a block that writes after its query", `BEGIN\n  ${a}\n  DELETE dbo.audit\nEND`, [grid(), count()], [null]],
      ["a block that creates a table", `BEGIN\n  SELECT id INTO dbo.copy FROM dbo.a\n  ${a}\nEND`, [count(), grid()], [null]],
      ["a block that writes to a shared temporary table", `BEGIN\n  DELETE ##shared\n  ${a}\nEND`, [count(), grid()], [null]],
      ["a block that also drops a lasting table", `BEGIN\n  DROP TABLE #ids, dbo.copy\n  ${a}\nEND`, [grid()], [null]],
      ["a block that writes inside a query", `BEGIN\n  INSERT INTO #ids SELECT id FROM (DELETE dbo.audit OUTPUT deleted.id) AS d\n  ${a}\nEND`, [count(), grid()], [null]],
      ["a block that indexes a lasting table", `BEGIN\n  CREATE INDEX ix ON dbo.a (id)\n  ${a}\nEND`, [grid()], [null]],
      ["a write returning rows", "DELETE dbo.audit OUTPUT deleted.id", [grid()], [null]],
      ["a CTE write returning rows", "WITH c AS (SELECT id FROM dbo.a) UPDATE c SET id = 1 OUTPUT inserted.id", [grid()], [null]],
      ["a procedure that also reports a row count", "EXEC dbo.report", [count(), grid()], ["EXEC dbo.report"]],
      ["a procedure called without EXEC", `dbo.two_grids;\n${b}`, [grid(), grid(), grid()], ["dbo.two_grids", null, b]],
      ["a query between a procedure and SET", `EXEC dbo.two_grids;\n${a};\nSET NOCOUNT ON`, [grid(), grid(), grid()], ["EXEC dbo.two_grids", null, a]],
      ["a query after a procedure that returned nothing", `EXEC dbo.silent;\n${b}`, [grid()], [b]],
      ["a query after a block that writes", `${writes};\n${b}`, [count(), grid(), grid()], [null, b]],
      ["a query before a block", `${b};\n${reads}`, [grid(), grid(), grid()], [b, reads, null]],
      ["a procedure between DROP TABLE IF EXISTS and RETURN", "DROP TABLE IF EXISTS #ids;\nEXEC dbo.report;\nRETURN", [grid()], ["EXEC dbo.report"]],
      ["a procedure that the script creates first", "DROP PROCEDURE IF EXISTS dbo.report;\nGO\nCREATE PROCEDURE dbo.report AS\nBEGIN\n  SELECT id FROM dbo.a;\n  RETURN;\nEND\nGO\nEXEC dbo.report", [grid()], ["EXEC dbo.report"]],
      ["a function that the script creates first", "CREATE OR ALTER FUNCTION dbo.list(@id INT) RETURNS TABLE AS RETURN (SELECT id FROM dbo.a)\nGO\nSELECT id FROM dbo.list(1)", [grid()], ["SELECT id FROM dbo.list(1)"]],
      ["a procedure after SET without a semicolon", "SET NOCOUNT ON\nEXEC dbo.report", [grid()], ["SET NOCOUNT ON\nEXEC dbo.report"]],
      ["either of two procedures after SET without a semicolon", "SET NOCOUNT ON\nEXEC dbo.list;\nEXEC dbo.archive", [grid(), grid()], [null, null]],
      ["a procedure after several settings", "SET NOCOUNT ON\nSET XACT_ABORT ON;\nEXEC dbo.report", [grid()], ["EXEC dbo.report"]],
      ["a query that CREATE TABLE absorbs without a semicolon", `CREATE TABLE #ids (id INT)\n${a};\nEXEC dbo.silent`, [count(), grid()], [null]],
      ["a procedure after USE without a semicolon", "USE other\nEXEC dbo.silent;\nEXEC dbo.report", [message(), grid()], [null]],
      ["a procedure after USE and SET without a semicolon", "USE other\nSET NOCOUNT ON;\nEXEC dbo.report", [message(), grid()], [null]],
      ["a procedure after USE and an unknown keyword", "USE [other]\nCHECKPOINT;\nEXEC dbo.report", [message(), grid()], [null]],
      ["a block that may leave the script early", `${b};\nIF 1 = 1\nBEGIN\n  ${a};\n  RETURN;\nEND;\n${b}`, [grid(), grid()], [b, null]],
      ["a procedure after a batch that returned early", "RETURN;\nUSE other;\nGO\nEXEC dbo.report", [grid()], [null]],
      ["a block that leaves the script last", `IF 1 = 1\nBEGIN\n  ${a}\n  RETURN\nEND`, [grid()], [`IF 1 = 1\nBEGIN\n  ${a}\n  RETURN\nEND`]],
      ["queries that also return their execution plan", `${a};\nSET STATISTICS PROFILE ON;\n${b};\nEXEC dbo.report`, [grid(), grid(), grid(), grid(), grid()], [a, null, null, null, null]],
      ["queries after several statistics settings", `SET STATISTICS IO, PROFILE ON;\nEXEC dbo.silent;\n${a};\n${b}`, [grid(), grid(), grid(), grid()], [null, null, null, null]],
      ["a query after assignments from a CTE or with TOP", `EXEC dbo.report;\nWITH c AS (${a}) SELECT @n = COUNT(*) FROM c;\nSELECT TOP (1) WITH TIES /* first */ @n = id FROM dbo.a ORDER BY id;\n${b}`, [grid(), count(), count(), grid()], ["EXEC dbo.report", b]],
      ["either of two procedures", "EXEC dbo.list;\nEXEC dbo.archive", [grid()], [null]],
      ["a query between two procedures", `EXEC dbo.list;\n${a};\nEXEC dbo.archive`, [grid(), grid()], [null, null]],
      ["a query before a failed batch", `${a};\nGO\nSELECT bad`, [grid(), failure()], [a]],
      ["a grid that a procedure or a query returned before an error", `EXEC dbo.silent;\n${b};\nGO\nSELECT bad`, [grid(), failure()], [null]],
      ["a query after a block that may switch the database", `IF 1 = 1\nBEGIN\n  USE other\nEND;\n${a}`, [message(), grid()], [null]],
    ])("runs only a safe source for %s", async (_name, sql, response, expected) => {
      const { store, id, tab, results } = await run(sql, response);
      const grids = results.flatMap((result, index) => (result.columns.length && !result.execution_error ? [index] : []));
      expect(grids).toHaveLength(expected.length);
      for (const [position, index] of grids.entries()) {
        store.setActiveResultIndex(id, index);
        const source = expected[position]!;
        // Refresh, paging and sorting run this SQL.
        expect(queryResultExecutionSql(tab)).toBe(source ?? "");
        const request = await store.buildQueryResultExportRequest(id, { exportId: "x", filePath: "x.csv", format: "csv" });
        expect(request?.sql).toBe(source ?? undefined);
        if (source === null) await expect(store.fetchTabResultForExport(id)).rejects.toThrow(i18n.global.t("grid.resultSourceAmbiguous"));
      }
      expect(api.executeMulti).not.toHaveBeenCalled();
    });

    it.each([true, false])("follows USE after a statement that returned nothing (cut off: %s)", async (truncated) => {
      const { tab, results } = await run(`EXEC dbo.silent;\nUSE other;\n${a}`, [message(), grid(truncated)]);
      expect(tab.database).toBe("other");
      if (!truncated) return;
      expect(results[1]).toMatchObject({ sourceStatement: a, sourceExecutionTarget: { database: "other" } });
    });

    it("keeps the comment name of a write it will not run again", async () => {
      const { results } = await run("-- Removed rows\nDELETE dbo.audit OUTPUT deleted.id", [grid()]);
      expect(results[0]).toMatchObject({ sourceLabel: "Removed rows", sourceStatementAmbiguous: true });
      expect(results[0]!.sourceStatement).toBeUndefined();
    });

    // Counting DROP, CREATE, DECLARE or INSERT as a result would refresh that statement instead of the query.
    it.each([`DROP TABLE IF EXISTS dbo.copy;\nCREATE TABLE dbo.copy (id INT);\n${a}`, `DROP TABLE IF EXISTS #ids;\n${a};\n${b}`, `DROP TABLE IF EXISTS #ids;\nINSERT INTO dbo.audit VALUES (1);\n${a}`, `DECLARE @n INT;\nINSERT INTO dbo.audit VALUES (1);\n${mergeJoin}`])(
      "does not guess the source of complete grids in %s",
      async (sql) => {
        const { tab, results } = await run(sql, sql.includes(b) ? [grid(false), grid(false)] : [grid(false)]);
        for (const result of results) expect(result).toMatchObject({ sourceStatementAmbiguous: true });
        expect(results.some((result) => result.sourceStatement)).toBe(false);
        expect(queryResultExecutionSql(tab)).toBe("");
      },
    );

    it("leaves complete grids as they are and exports their loaded rows", async () => {
      const { store, id, results } = await run(`EXEC dbo.list;\n${a};\nDELETE dbo.audit OUTPUT deleted.id`, [grid(false), grid(false), grid(false)]);
      expect(results.map((result) => result.sourceStatement)).toEqual(["EXEC dbo.list", a, "DELETE dbo.audit OUTPUT deleted.id"]);
      expect(results.some((result) => result.sourceStatementAmbiguous)).toBe(false);
      store.setActiveResultIndex(id, 2);
      expect((await store.fetchTabResultForExport(id))?.rows).toEqual([[1]]);
      expect(api.executeMulti).not.toHaveBeenCalled();
    });
  });

  it("rejects direct full export of an ambiguous truncated SQL Server result", async () => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = false;
    const begin = vi.mocked(api.beginManualTransaction);
    begin.mockResolvedValue("sqlserver-txn-export");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      { ...emptyResult(), columns: ["id"], rows: [[1]], truncated: true, has_more: false, page_has_more: false, manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [["Batch 2 failed: server rejected SQL. The manual transaction was rolled back."]],
        execution_error: true,
        manual_transaction_session_ended: true,
      },
    ]);
    await store.executeTabSql(id, "SELECT id FROM dbo.many_rows; SELECT 1\nGO\nSELECT bad");
    tab.activeResultIndex = 0;
    tab.result = tab.results![0];
    expect(tab.result?.sourceStatementAmbiguous).toBe(true);
    expect(tab.result?.truncated).toBe(true);
    begin.mockClear();
    vi.mocked(api.executeQuery).mockClear();
    vi.mocked(api.executeMulti).mockClear();

    const guidance = i18n.global.t("grid.resultSourceAmbiguous");
    await expect(store.fetchTabResultForExport(id)).rejects.toThrow(guidance);
    expect(begin).not.toHaveBeenCalled();
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(api.executeMulti).not.toHaveBeenCalled();

    // Snapshot restoration keeps the guard even though the rollback marker is
    // excluded from snapshots.
    const snapshot = buildTabResultSnapshot(tab)!;
    tab.result = snapshot.result!;
    tab.results = snapshot.results;
    await expect(store.fetchTabResultForExport(id)).rejects.toThrow(guidance);

    // A complete ambiguous result can still be exported from cached rows
    // without starting a query or transaction.
    tab.result = { ...tab.result!, truncated: false };
    tab.results = [tab.result, ...(tab.results?.slice(1) ?? [])];
    const exported = await store.fetchTabResultForExport(id);
    expect(exported?.rows).toEqual([[1]]);
    expect(begin).not.toHaveBeenCalled();
    expect(api.executeQuery).not.toHaveBeenCalled();
  });

  it.each([
    { databaseType: "xugu", losesCursor: false },
    { databaseType: "oracle", losesCursor: false },
    { databaseType: "oceanbase-oracle", losesCursor: false },
    { databaseType: "xugu", losesCursor: true },
  ] as const)("validates a single agent cursor for $databaseType full-result exports (cursor lost: $losesCursor)", async ({ databaseType, losesCursor }) => {
    const { store, id, tab } = setupSql(databaseType);
    const sql = "SELECT id, grp FROM export_rows";
    tab.sql = sql;
    tab.lastExecutedSql = sql;
    tab.result = {
      ...emptyResult(),
      columns: ["id", "grp"],
      rows: [[1, "a"]],
      truncated: true,
      has_more: true,
      page_has_more: true,
      sourceStatementSql: sql,
      query_base_sql: sql,
    };
    tab.results = [tab.result];
    tab.resultPageLimit = 2;

    const prepare = vi.mocked(api.prepareQueryPaginationExecutionPlan);
    prepare.mockClear();
    prepare.mockImplementation(async ({ sql: requestSql, pagination, forceAgentCursor }) => ({
      sqlToExecute: requestSql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: Boolean(forceAgentCursor || pagination.sessionId),
    }));

    const executeMulti = vi.mocked(api.executeMulti);
    executeMulti.mockClear();
    executeMulti
      .mockResolvedValueOnce([
        {
          ...emptyResult(),
          columns: ["id", "grp"],
          rows: [
            [1, "a"],
            [2, "b"],
          ],
          has_more: true,
          page_has_more: true,
          session_id: `${databaseType}-export-cursor-1`,
        },
      ])
      .mockResolvedValueOnce([
        {
          ...emptyResult(),
          columns: losesCursor ? [] : ["id", "grp"],
          rows: losesCursor ? [] : [[3, "a"]],
          has_more: false,
          page_has_more: false,
        },
      ]);

    const exportResult = store.fetchTabResultForExport(id);
    if (losesCursor) {
      await expect(exportResult).rejects.toThrow(i18n.global.t("grid.exportDatabaseIncomplete"));
      expect(api.closeQuerySession).toHaveBeenCalled();
      return;
    }
    const exported = await exportResult;
    expect(exported?.rows).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "a"],
    ]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        databaseType,
        useAgentCursor: true,
        forceAgentCursor: true,
        pagination: expect.objectContaining({ offset: 0, sessionId: undefined }),
      }),
    );
    expect(prepare).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        databaseType,
        useAgentCursor: true,
        forceAgentCursor: true,
        pagination: expect.objectContaining({ offset: 2, sessionId: `${databaseType}-export-cursor-1` }),
      }),
    );
  });

  it.each([
    {
      label: "below the configured limit (not truncated)",
      rows: [
        [1, "a"],
        [2, "b"],
      ],
      truncated: false,
      expectedRows: [
        [1, "a"],
        [2, "b"],
      ],
      shouldFail: false,
    },
    {
      label: "below the configured limit (unexpected truncation)",
      rows: [
        [1, "a"],
        [2, "b"],
      ],
      truncated: true,
      expectedRows: [],
      shouldFail: true,
    },
    {
      label: "exactly at the configured limit (agent reports truncated at cap)",
      rows: [
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ],
      truncated: true,
      expectedRows: [
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ],
      shouldFail: false,
    },
    {
      label: "above the configured limit (capped at configured limit)",
      rows: [
        [1, "a"],
        [2, "b"],
        [3, "c"],
        [4, "d"],
      ],
      truncated: true,
      expectedRows: [
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ],
      shouldFail: false,
    },
  ])("handles Xugu captured file-export row limit $label", async ({ rows: sourceRows, truncated, expectedRows, shouldFail }) => {
    const settings = useSettingsStore();
    settings.editorSettings.exportRowLimitEnabled = true;
    settings.editorSettings.exportRowLimit = 3;

    const { store, id, tab } = setupSql("xugu");
    const sql = "SELECT id, grp FROM export_rows";
    tab.sql = sql;
    tab.lastExecutedSql = sql;
    tab.result = {
      ...emptyResult(),
      columns: ["id", "grp"],
      rows: [[1, "a"]],
      truncated: true,
      has_more: true,
      page_has_more: true,
      sourceStatementSql: sql,
      query_base_sql: sql,
    };
    tab.results = [tab.result];
    tab.resultPageLimit = 2;

    const prepare = vi.mocked(api.prepareQueryPaginationExecutionPlan);
    prepare.mockClear();
    prepare.mockImplementation(async ({ sql: requestSql, pagination, forceAgentCursor }) => ({
      sqlToExecute: requestSql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: Boolean(forceAgentCursor || pagination.sessionId),
    }));

    const cappedRows = sourceRows.slice(0, 3);
    const executeMulti = vi.mocked(api.executeMulti);
    executeMulti.mockClear();
    if (cappedRows.length <= 2) {
      executeMulti.mockResolvedValueOnce([
        {
          ...emptyResult(),
          columns: ["id", "grp"],
          rows: cappedRows,
          has_more: false,
          page_has_more: false,
          truncated,
        },
      ]);
    } else {
      executeMulti
        .mockResolvedValueOnce([
          {
            ...emptyResult(),
            columns: ["id", "grp"],
            rows: cappedRows.slice(0, 2),
            has_more: true,
            page_has_more: true,
            session_id: "xugu-limit-cursor-1",
          },
        ])
        .mockResolvedValueOnce([
          {
            ...emptyResult(),
            columns: ["id", "grp"],
            rows: cappedRows.slice(2),
            has_more: sourceRows.length > 3,
            page_has_more: sourceRows.length > 3,
            truncated,
          },
        ]);
    }

    const runExport = store.captureTabResultForExport(id)!;
    if (shouldFail) {
      await expect(runExport()).rejects.toThrow(i18n.global.t("grid.exportDatabaseIncomplete"));
    } else {
      const exported = await runExport();
      expect(exported?.rows).toEqual(expectedRows);
    }
  });

  it("allows an empty Cassandra continuation page with session_id and columns while rejecting invalid empty pages", async () => {
    const { store, id, tab } = setupSql("cassandra");
    const sql = "SELECT id, name FROM events";
    tab.sql = sql;
    tab.lastExecutedSql = sql;
    tab.result = {
      ...emptyResult(),
      columns: ["id", "name"],
      rows: [[1, "a"]],
      truncated: true,
      has_more: true,
      page_has_more: true,
      sourceStatementSql: sql,
      query_base_sql: sql,
    };
    tab.results = [tab.result];
    tab.resultPageLimit = 2;

    const prepare = vi.mocked(api.prepareQueryPaginationExecutionPlan);
    prepare.mockClear();
    prepare.mockImplementation(async ({ sql: requestSql, pagination }) => ({
      sqlToExecute: requestSql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));

    const executeMulti = vi.mocked(api.executeMulti);
    executeMulti.mockClear();
    executeMulti
      .mockResolvedValueOnce([
        {
          ...emptyResult(),
          columns: ["id", "name"],
          rows: [],
          has_more: true,
          page_has_more: true,
          session_id: "cass-cursor-1",
        },
      ])
      .mockResolvedValueOnce([
        {
          ...emptyResult(),
          columns: ["id", "name"],
          rows: [[2, "b"]],
          has_more: false,
          page_has_more: false,
        },
      ]);

    const exported = await store.fetchTabResultForExport(id);
    expect(exported?.rows).toEqual([[2, "b"]]);

    // Missing session_id on the empty page must still fail.
    executeMulti.mockClear();
    executeMulti.mockResolvedValueOnce([
      {
        ...emptyResult(),
        columns: ["id", "name"],
        rows: [],
        has_more: true,
        page_has_more: true,
      },
    ]);
    await expect(store.fetchTabResultForExport(id)).rejects.toThrow(i18n.global.t("grid.exportDatabaseIncomplete"));

    // Missing columns on the empty page must also still fail.
    executeMulti.mockClear();
    executeMulti.mockResolvedValueOnce([
      {
        ...emptyResult(),
        columns: [],
        rows: [],
        has_more: true,
        page_has_more: true,
        session_id: "cass-cursor-2",
      },
    ]);
    await expect(store.fetchTabResultForExport(id)).rejects.toThrow(i18n.global.t("grid.exportDatabaseIncomplete"));
  });

  it.each([
    ["confirmed rollback", "DBX-TXN-1010", "backendErrors.transaction.executionFailed", "rolled_back"],
    ["unknown rollback", "DBX-TXN-1006", "backendErrors.transaction.rollbackFailed", "unknown"],
  ] as const)("reports a late SQL Server response that ended the write session after the write deadline (%s)", async (_label, code, messageKey, transactionOutcome) => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-late");
    const pending = deferred<Awaited<ReturnType<typeof api.executeInManualTransaction>>>();
    vi.mocked(api.executeInManualTransaction).mockReturnValueOnce(pending.promise);
    const running = store.executeTabSql(id, "UPDATE users SET active = 1\nGO\nUPDATE bad SET active = 1");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeInManualTransaction).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await running).toBe(true);
    expect(tab.isExecuting).toBe(false);
    const backendError: BackendError = {
      version: 1,
      code,
      messageKey,
      messageParams: {},
      source: "legacy_backend",
      operationOutcome: "unknown",
      detail: "server rejected SQL",
      transactionOutcome,
    };
    const failureMessage = transactionOutcome === "rolled_back" ? "Batch 2 failed: server rejected SQL. The manual transaction was rolled back." : "Batch 2 failed: server rejected SQL.";
    pending.resolve([
      { ...emptyResult(), columns: ["1"], rows: [[1]], statement_index: 0, manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [[failureMessage]],
        execution_error: true,
        statement_index: 1,
        manual_transaction_session_ended: true,
        error: backendError,
      },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.txnStatus).toBe("lost");
    expect(tab.txnNotice).toContain(i18n.global.t(messageKey));
    expect(tab.txnNotice?.endsWith(i18n.global.t("toolbar.txnRollbackConfirmed"))).toBe(transactionOutcome === "rolled_back");
    expect(!!tab.txnPossiblyDirty).toBe(false);
    expect(tab.results?.some((result) => result.columns.includes("1") && result.rows?.[0]?.[0] === 1)).not.toBe(true);
  });

  it("leaves ambiguous SQL Server rolled-back batch error source attribution unset", async () => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-ambiguous");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      { ...emptyResult(), columns: ["1"], rows: [[1]], statement_index: 0, manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [["Batch 2 failed: server rejected SQL. The manual transaction was rolled back."]],
        execution_error: true,
        manual_transaction_session_ended: true,
      },
    ]);
    await store.executeTabSql(id, "SELECT 1;\nGO\nSELECT 2; SELECT bad");
    expect(tab.results?.[0]?.sourceStatement).toContain("SELECT 1");
    expect(tab.results?.[1]?.execution_error).toBe(true);
    expect(tab.results?.[1]?.statement_index).toBeUndefined();
    expect(tab.results?.[1]?.sourceStatement).toBeUndefined();
  });

  it("attributes every result set of a single-statement GO batch to the same source statement", async () => {
    const { store, id, tab } = setupSql("sqlserver");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-two-results");
    const backendError: BackendError = {
      version: 1,
      code: "DBX-TXN-1010",
      messageKey: "backendErrors.transaction.executionFailed",
      messageParams: {},
      source: "legacy_backend",
      operationOutcome: "unknown",
      detail: "server rejected SQL",
      transactionOutcome: "rolled_back",
    };
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      { ...emptyResult(), columns: ["first"], rows: [["one"]], statement_index: 0, manual_transaction_session_ended: true },
      { ...emptyResult(), columns: ["second"], rows: [["two"]], statement_index: 0, manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [["Batch 2 failed: server rejected SQL. The manual transaction was rolled back."]],
        execution_error: true,
        statement_index: 1,
        error: backendError,
        manual_transaction_session_ended: true,
      },
    ]);
    await store.executeTabSql(id, "EXEC dbo.ReturnTwoResultSets;\nGO\nSELECT RAISE_ERROR;\nGO\nSELECT 3");
    expect(tab.results?.length).toBe(3);
    expect(tab.results?.[0]?.sourceStatement).toContain("EXEC dbo.ReturnTwoResultSets");
    expect(tab.results?.[1]?.sourceStatement).toContain("EXEC dbo.ReturnTwoResultSets");
    expect(tab.results?.[2]?.sourceStatement).toContain("SELECT RAISE_ERROR");
    expect(tab.results?.[2]?.sourceStatement).not.toContain("EXEC");
    expect(tab.txnStatus).toBe("lost");
  });

  it("clears the manual session on a rejected execution with unconfirmed rollback", async () => {
    const { store, id, tab } = setupSql("dameng");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    const message = "Statement 1 failed: invalid column [AB]. The manual transaction session was discarded; rollback could not be confirmed.";
    vi.mocked(api.executeInManualTransaction).mockRejectedValueOnce(new Error(message));
    await store.executeTabSql(id, "select AB from dual");
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.rows?.[0]?.[0]).toContain("rollback could not be confirmed");
  });

  it("leaves an ordinary SQL error's connection marked connected on a rolled-back batch", async () => {
    const { store, id, tab } = setupSql("dameng");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    const connections = useConnectionStore();
    const lost = vi.spyOn(connections, "recordConnectionLostError");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([{ ...emptyResult(), columns: ["Error"], rows: [["Statement 1 failed: invalid column [AB]. The manual transaction was rolled back."]], execution_error: true, statement_index: 0, manual_transaction_session_ended: true }]);
    await store.executeTabSql(id, "select AB from dual");
    expect(lost).toHaveBeenCalledOnce();
    expect(lost.mock.results[0]?.value).toBe(false);
  });

  it("passes a connection-reset diagnostic from a rolled-back batch to connection health", async () => {
    const { store, id, tab } = setupSql("dameng");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    const connections = useConnectionStore();
    const lost = vi.spyOn(connections, "recordConnectionLostError").mockReturnValue(true);
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([
      { ...emptyResult(), columns: ["1"], rows: [[1]], statement_index: 0, manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [["Statement 2 failed: Agent RPC error (-1): connection reset by peer. The manual transaction was rolled back."]],
        execution_error: true,
        statement_index: 1,
        manual_transaction_session_ended: true,
      },
    ]);
    await store.executeTabSql(id, "select 1 from dual;\nselect 2 from dual");
    expect(lost).toHaveBeenCalledOnce();
    expect(lost.mock.calls[0]?.[0]).toBe("original");
    expect(String(lost.mock.calls[0]?.[1])).toContain("connection reset by peer");
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.results?.length).toBe(2);
  });

  it("does not disconnect a replacement connection from a stale rolled-back manual response", async () => {
    const { store, id, tab } = setupSql("dameng");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    const pending = deferred<Awaited<ReturnType<typeof api.executeInManualTransaction>>>();
    vi.mocked(api.executeInManualTransaction).mockReturnValueOnce(pending.promise);
    const lost = vi.spyOn(useConnectionStore(), "recordConnectionLostError");
    const running = store.executeTabSql(id, "select 1 from dual;\nselect 2 from dual");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeInManualTransaction).toHaveBeenCalledOnce();
    store.updateConnection(id, "replacement", "db2");
    store.updateConnection(id, "original", "db");
    pending.resolve([
      { ...emptyResult(), columns: ["1"], rows: [[1]], statement_index: 0, manual_transaction_session_ended: true },
      {
        ...emptyResult(),
        columns: ["Error"],
        rows: [["Statement 2 failed: connection reset by peer. The manual transaction was rolled back."]],
        execution_error: true,
        statement_index: 1,
        manual_transaction_session_ended: true,
      },
    ]);
    expect(await running).toBe(false);
    expect(lost).not.toHaveBeenCalled();
  });

  it("ignores stale SQL errors after disconnect and release", async () => {
    const { store, id, tab } = setupSql();
    const lost = vi.spyOn(useConnectionStore(), "recordConnectionLostError");
    const pending = deferred<Awaited<ReturnType<typeof api.executeMulti>>>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    const result = store.executeTabSql(id, "SELECT 1");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeMulti).toHaveBeenCalledOnce();
    store.releaseConnectionTabs("original");
    pending.reject(new Error("connection lost"));
    expect(await result).toBe(false);
    await vi.advanceTimersByTimeAsync(2001);
    expect(lost).not.toHaveBeenCalled();
    expect(tab.isExecuting).toBe(false);
    expect(tab.result).toBeUndefined();
  });
  it("keeps a newer plan active if a superseded builder rejects", async () => {
    const { store, id, tab } = setup();
    const old = deferred<Awaited<ReturnType<typeof buildExplainSql>>>();
    const next = deferred<Awaited<ReturnType<typeof buildExplainSql>>>();
    vi.mocked(buildExplainSql).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const first = store.explainTabSql(id, "SELECT 1", "sqlserver");
    await vi.advanceTimersByTimeAsync(0);
    const second = store.explainTabSql(id, "SELECT 2", "sqlserver");
    const secondId = tab.explainExecutionId;
    old.reject(new Error("stale builder"));
    await first;
    expect(tab.explainExecutionId).toBe(secondId);
    expect(tab.isExplaining).toBe(true);
    expect(tab.explainError).toBeUndefined();
    next.resolve({ ok: false, reason: "unsupported" });
    await second;
    expect(tab.isExplaining).toBe(false);
    expect(tab.explainError).toBe("unsupported");
  });

  it.each(["success", "failure", "cancelled"])("does not reuse an ending SQL Server session on %s", async (outcome) => {
    const { store, tab, id } = setupSql();
    useConnectionStore().connections[0]!.db_type = "sqlserver";
    tab.autoCommit = false;
    tab.txnSessionId = "sqlserver-txn-first";
    const commit = deferred<Awaited<ReturnType<typeof api.commitManualTransaction>>>();
    vi.mocked(api.commitManualTransaction).mockReturnValueOnce(commit.promise);
    vi.mocked(api.beginManualTransaction).mockResolvedValueOnce("sqlserver-txn-next");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([emptyResult()]);
    const ending = store.commitTransaction(id);
    const result = store.executeTabSql(id, "UPDATE users SET active=1");
    await vi.advanceTimersByTimeAsync(0);
    const callsBeforeCommit = vi.mocked(api.executeInManualTransaction).mock.calls.length;
    if (outcome === "cancelled") {
      vi.mocked(api.cancelQuery).mockResolvedValueOnce(false);
      await store.cancelTabExecution(id);
    }
    if (outcome === "failure") commit.reject(new Error("commit response lost"));
    else commit.resolve(emptyResult());
    await ending;
    await result;
    expect(callsBeforeCommit).toBe(0);
    expect(tab.isExecuting).toBe(false);
    if (outcome !== "success") {
      expect(api.beginManualTransaction).not.toHaveBeenCalled();
      expect(api.executeInManualTransaction).not.toHaveBeenCalled();
      if (outcome === "failure") expect(tab.txnStatus).toBe("unknown");
      return;
    }
    expect(api.executeInManualTransaction).toHaveBeenCalledOnce();
    expect(vi.mocked(api.executeInManualTransaction).mock.calls[0]?.[0]).toBe("sqlserver-txn-next");
    expect(tab.txnSessionId).toBe("sqlserver-txn-next");
  });
  it("does not publish a delayed result after switching away and back to the same connection", async () => {
    const { store, id, tab } = setupSql();
    const pending = deferred<Awaited<ReturnType<typeof api.executeMulti>>>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    const result = store.executeTabSql(id, "SELECT 1");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeMulti).toHaveBeenCalledOnce();
    store.updateConnection(id, "replacement", "db2");
    store.updateConnection(id, "original", "db");
    pending.resolve([emptyResult()]);
    expect(await result).toBe(false);
    expect(tab.isExecuting).toBe(false);
    expect(tab.result).toBeUndefined();
  });
  it("keeps an independent tab running when cancellation fails", async () => {
    const { store, id, tab } = setupSql();
    const other = store.createTab("original", "db", "second", "query", undefined, "SELECT 2", undefined, { forceNew: true });
    store.setExecutingWithId(other, "independent");
    store.setExecutingWithId(id, "cancelling");
    vi.mocked(api.cancelQuery).mockRejectedValueOnce(new Error("cancel failed"));
    expect(await store.cancelTabExecution(id)).toBe(false);
    expect(tab.isExecuting).toBe(false);
    expect(tab.result?.execution_error).toBe(true);
    expect(store.getExecutionTab(other)?.executionId).toBe("independent");
    expect(store.getExecutionTab(other)?.isExecuting).toBe(true);
  });
});
