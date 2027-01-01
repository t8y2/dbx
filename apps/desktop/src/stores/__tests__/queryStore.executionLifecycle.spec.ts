import { resetRowIdLocatorStateForTests } from "@/lib/table/tableRowIdSupport";
import { useToast } from "@/composables/useToast";
import { analyzeEditableQueryEditability } from "@/lib/sql/sqlAnalysis";
import { clearTableMetadataCache } from "@/lib/metadata/tableMetadataCache";
import { buildExplainSql } from "@/lib/diagram/explainPlan";
import type { BackendError } from "@/lib/backend/errorUtils";
import i18n from "@/i18n";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { buildTabResultSnapshot } from "@/lib/query/results/resultSnapshot";
import { firstCompilerErrorPosition } from "@/lib/query/routineCompilation";
import { useQueryStore } from "../queryStore";
import { useConnectionStore } from "../connectionStore";
import { resultRunItems } from "@/lib/tabs/tabPresentation";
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

function setupSql(dbType: "mysql" | "hive" | "postgres" | "oracle" | "oceanbase-oracle" | "dameng" | "sqlserver" | "xugu" | "cassandra" = "mysql") {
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
  describe("smart transactions on a query tab", () => {
    it.each(["commit", "rollback"] as const)("keeps reads in a pending edit and returns to automatic reads after explicit %s", async (end) => {
      const { store, id, tab } = setupSql();
      vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["n"], rows: [[1]] }]);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("tx");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([{ ...emptyResult(), affected_rows: 1 }]);
      store.toggleSmartTransaction(id);
      await store.executeCurrentSql("SELECT 1 AS n", { tabId: id });
      expect(api.executeMulti).toHaveBeenCalledOnce();
      expect(api.beginManualTransaction).not.toHaveBeenCalled();
      await store.executeCurrentSql("UPDATE orders SET n = 2 WHERE id = 1", { tabId: id });
      expect(tab.txnSessionId).toBe("tx");
      expect(serializeOpenTabs([tab])[0]?.autoCommit).toBe(true);
      store.toggleSmartTransaction(id);
      expect(store.isSmartTransaction(tab)).toBe(true);
      await store.executeCurrentSql("SELECT n FROM orders", { tabId: id });
      expect(api.beginManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeInManualTransaction).toHaveBeenCalledTimes(2);
      expect(api.commitManualTransaction).not.toHaveBeenCalled();
      expect(api.rollbackManualTransaction).not.toHaveBeenCalled();
      tab.txnNotice = "previous failure";
      if (end === "commit") await store.commitTransaction(id);
      else await store.rollbackTransaction(id);
      expect(end === "commit" ? api.commitManualTransaction : api.rollbackManualTransaction).toHaveBeenCalledWith("tx");
      expect(tab.txnNotice).toBeUndefined();
      expect(tab.autoCommit).toBe(true);
      await store.executeCurrentSql("SELECT 3 AS n", { tabId: id });
      expect(api.executeMulti).toHaveBeenCalledTimes(2);
      expect(tab.txnSessionId).toBeUndefined();
    });

    it.each(["commit", "rollback"] as const)("routes grid reads and writes from manual preference through a smart %s", async (end) => {
      const { store, id, tab } = setupSql("sqlserver");
      const sql = "SELECT 1 AS n";
      vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["n"], rows: [[1]] }]);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("tx");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      vi.spyOn(api, "buildSortedQuerySql").mockResolvedValue({ ok: true, sql: sql + " ORDER BY n" });
      store.setAutoCommit(id, false);
      store.toggleSmartTransaction(id);
      expect(serializeOpenTabs([tab])[0]?.autoCommit).toBe(false);
      await store.executeTabSql(id, sql, { refreshActiveResultRun: true });
      expect(api.executeMulti).toHaveBeenCalledOnce();
      expect(api.beginManualTransaction).not.toHaveBeenCalled();
      await store.executeTabSql(id, "UPDATE orders SET n = 2 WHERE id = 1");
      await store.executeTabSql(id, sql, { pagination: { limit: 10, offset: 10 } });
      expect(api.executeInManualTransaction).toHaveBeenCalledTimes(2);
      expect(vi.mocked(api.executeInManualTransaction).mock.calls[1]?.[0]).toBe("tx");
      tab.txnNotice = "previous failure";
      if (end === "commit") await store.commitTransaction(id);
      else await store.rollbackTransaction(id);
      expect(tab.autoCommit).toBe(true);
      expect(tab.txnNotice).toBeUndefined();
      await store.executeTabSql(id, sql, { querySort: { resultColumns: ["n"], columnIndex: 0, column: "n", direction: "asc" } });
      await store.executeTabSql(id, sql, { pagination: { limit: 10, offset: 10 } });
      expect(api.executeMulti).toHaveBeenCalledTimes(3);
      expect(api.beginManualTransaction).toHaveBeenCalledOnce();
      store.toggleSmartTransaction(id);
      expect(tab.autoCommit).toBe(false);
      await store.executeTabSql(id, sql);
      expect(api.beginManualTransaction).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])("keeps the smart transaction state when a SQL Server refresh is not confirmed (active: %s)", async (active) => {
      const { store, id, tab } = setupSql("sqlserver");
      const sql = "UPDATE orders SET n = 2 WHERE id = 1";
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-1");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      vi.mocked(api.prepareQueryPaginationExecutionPlan).mockResolvedValue({ sqlToExecute: sql, useAgentResultSession: false, changesData: true });
      if (active) await store.executeTabSql(id, sql);
      const notice = tab.txnNotice;
      await store.executeTabSql(id, sql, { refreshActiveResultRun: true });
      expect(api.executeMulti).not.toHaveBeenCalled();
      expect(api.executeInManualTransaction).toHaveBeenCalledTimes(active ? 1 : 0);
      expect(api.beginManualTransaction).toHaveBeenCalledTimes(active ? 1 : 0);
      expect(tab.txnSessionId).toBe(active ? "sqlserver-txn-1" : undefined);
      expect(tab.txnStatus).toBe(active ? "active" : undefined);
      expect(tab.txnNotice).toBe(notice);
      expect(tab.autoCommit).toBe(!active);
    });

    it("does not dispatch a prepared write outside the smart transaction that owned it", async () => {
      const { store, id, tab } = setupSql();
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("tx");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      vi.mocked(api.executeMulti).mockResolvedValue([emptyResult()]);
      const sql = "UPDATE orders SET n = 2 WHERE id = 1";
      await store.executeTabSql(id, sql);
      const plan = deferred<Awaited<ReturnType<typeof api.prepareQueryPaginationExecutionPlan>>>();
      vi.mocked(api.prepareQueryPaginationExecutionPlan).mockReturnValueOnce(plan.promise);
      const next = store.executeTabSql(id, sql);
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.txnSessionId).toBe("tx");
      await store.commitTransaction(id);
      plan.resolve({ sqlToExecute: sql, useAgentResultSession: false });
      expect(await next).toBe(false);
      expect(api.executeMulti).not.toHaveBeenCalled();
      expect(api.beginManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeInManualTransaction).toHaveBeenCalledOnce();
    });

    it("does not open a smart transaction on the tab connection for another target", async () => {
      const { store, id, tab } = setupSql();
      const connections = useConnectionStore();
      connections.connections.push({ ...connections.connections[0]!, id: "other", db_type: "sqlserver" });
      store.toggleSmartTransaction(id);
      const executionTarget = { connectionId: "other", database: "db" };
      expect(await store.executeTabSql(id, "SELECT n FROM orders WITH (TABLOCKX)", { executionTarget })).toBe(false);
      expect(tab.autoCommit).toBe(true);
      expect(api.beginManualTransaction).not.toHaveBeenCalled();
      expect(api.executeMulti).not.toHaveBeenCalled();
    });

    it("classifies the remaining SQL when resuming an auto-commit batch in smart mode", async () => {
      const { store, id, tab } = setupSql();
      const write = "UPDATE orders SET n = 2 WHERE id = 1";
      const error: BackendError = { version: 1, code: "DBX-JDBC-4001", messageKey: "backendErrors.jdbc.sqlFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown" };
      const batch = vi.spyOn(api, "executeMultiWithProgress").mockResolvedValue([{ ...emptyResult(), execution_error: true, error, statement_index: 0 }]);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("tx");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      await store.executeTabSql(id, "SELECT bad; " + write);
      expect(tab.batchSqlExecution?.items.map((item) => item.status)).toEqual(["error", "skipped"]);
      store.setAutoCommit(id, false);
      expect(await store.resumeBatchSql(id, "skip")).toBe(false);
      store.toggleSmartTransaction(id);
      await store.resumeBatchSql(id, "skip");
      expect(batch).toHaveBeenCalledOnce();
      expect(vi.mocked(api.executeInManualTransaction).mock.calls[0]?.slice(0, 2)).toEqual(["tx", write]);
    });

    it("leaves ordinary tabs unchanged and restores the original preference on disable or a target change", async () => {
      const { store, id, tab } = setupSql();
      vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["n"], rows: [[1]] }]);
      expect(store.isSmartTransaction(tab)).toBe(false);
      store.setAutoCommit(id, false);
      store.toggleSmartTransaction(id);
      expect(tab.autoCommit).toBe(true);
      await store.executeCurrentSql("SELECT 1 AS n", { tabId: id });
      expect(api.executeMulti).toHaveBeenCalledOnce();
      expect(serializeOpenTabs([tab])[0]?.autoCommit).toBe(false);
      expect(createTabWindowTransfer(tab, "main")?.liveTab?.autoCommit).toBe(false);
      store.toggleSmartTransaction(id);
      expect(tab.autoCommit).toBe(false);
      store.toggleSmartTransaction(id);
      await store.executeCurrentSql("SELECT 2 AS n", { tabId: id });
      store.updateDatabase(id, "other");
      expect(store.isSmartTransaction(tab)).toBe(false);
      expect(tab.autoCommit).toBe(false);
      expect(api.beginManualTransaction).not.toHaveBeenCalled();
    });

    it.each(["explicit", "manual", "unknown", "executing"] as const)("does not replace an existing %s session", (kind) => {
      const { store, id, tab } = setupSql();
      if (kind === "explicit") tab.autoCommitOpenTransaction = true;
      if (kind === "manual") {
        store.setAutoCommit(id, false);
        tab.txnSessionId = "already-open";
      }
      if (kind === "unknown") tab.txnStatus = "unknown";
      if (kind === "executing") tab.isExecuting = true;
      store.toggleSmartTransaction(id);
      expect(store.isSmartTransaction(tab)).toBe(false);
      expect(tab.autoCommit).toBe(kind !== "manual");
      expect(api.commitManualTransaction).not.toHaveBeenCalled();
      expect(api.rollbackManualTransaction).not.toHaveBeenCalled();
    });

    it.each(["SELECT 1\nUPDATE orders SET n = 2", "SELECT 1 EXEC dbo.applyEdit", "SELECT 1\nCREATE TABLE draft(n int)", "SELECT NEXT VALUE FOR orders_seq"])("keeps a delimiter-free SQL Server batch manual for %s", async (sql) => {
      const { store, id } = setupSql("sqlserver");
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("tx");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      await store.executeCurrentSql(sql, { tabId: id });
      expect(api.beginManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeInManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeMulti).not.toHaveBeenCalled();
    });

    it.each(["TABLOCKX", "SERIALIZABLE", "REPEATABLEREAD"])("keeps a SQL Server %s read in a transaction", async (hint) => {
      const { store, id } = setupSql("sqlserver");
      store.toggleSmartTransaction(id);
      vi.mocked(api.executeMulti).mockResolvedValue([emptyResult()]);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-1");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      await store.executeCurrentSql(`SELECT n FROM orders WITH (${hint})`, { tabId: id });
      expect(api.executeInManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeMulti).not.toHaveBeenCalled();
    });

    it("ignores comments and literals in a SQL Server read", async () => {
      const { store, id } = setupSql("sqlserver");
      store.toggleSmartTransaction(id);
      vi.mocked(api.executeMulti).mockResolvedValue([emptyResult()]);
      await store.executeCurrentSql("SELECT 'UPDATE TABLOCKX' AS label /* EXEC dbo.applyEdit SERIALIZABLE REPEATABLEREAD */", { tabId: id });
      expect(api.executeMulti).toHaveBeenCalledOnce();
      expect(api.beginManualTransaction).not.toHaveBeenCalled();
    });

    it("never retries a locking read through the old agent fallback", async () => {
      const { store, id } = setupSql("oracle");
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockRejectedValue(new Error("Unknown method begin_manual_transaction"));
      await store.executeCurrentSql("SELECT n FROM orders FOR UPDATE", { tabId: id });
      expect(api.beginManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeInManualTransaction).not.toHaveBeenCalled();
      expect(api.executeMulti).not.toHaveBeenCalled();
    });

    it.each(["commit", "rollback"] as const)("does not re-route a read during or after an unconfirmed %s", async (end) => {
      const { store, id, tab } = setupSql();
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("tx");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      await store.executeCurrentSql("UPDATE orders SET n = 2 WHERE id = 1", { tabId: id });
      const pending = deferred<ReturnType<typeof emptyResult>>();
      const request = end === "commit" ? api.commitManualTransaction : api.rollbackManualTransaction;
      vi.mocked(request).mockImplementation(() => pending.promise);
      const finish = end === "commit" ? store.commitTransaction(id) : store.rollbackTransaction(id);
      expect(store.canToggleSmartTransaction(tab)).toBe(false);
      expect(await store.executeCurrentSql("SELECT 1", { tabId: id })).toBe(false);
      const blockedRead = store.executeTabSql(id, "SELECT 1");
      pending.reject(new Error("lost response"));
      await expect(finish).rejects.toThrow("lost response");
      expect(await blockedRead).toBe(false);
      expect(tab.txnStatus).toBe("unknown");
      expect(tab.txnNotice).toContain("lost response");
      expect(await store.executeCurrentSql("SELECT 2", { tabId: id })).toBe(false);
      expect(await store.executeTabSql(id, "SELECT 2")).toBe(false);
      expect(api.executeInManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeMulti).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
      store.toggleSmartTransaction(id);
      expect(store.isSmartTransaction(tab)).toBe(false);
      expect(tab.txnNotice).toContain("lost response");
      expect(tab.txnStatus).toBeUndefined();
      store.toggleSmartTransaction(id);
      expect(store.isSmartTransaction(tab)).toBe(true);
    });

    it.each(["commit", "rollback"] as const)("keeps the failure notice when a smart %s reports an already expired session", async (end) => {
      const { store, id, tab } = setupSql();
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("tx");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      await store.executeCurrentSql("UPDATE orders SET n = 2 WHERE id = 1", { tabId: id });
      tab.txnNotice = "previous failure";
      const expired: BackendError = { version: 1, code: "DBX-TXN-1001", messageKey: "backendErrors.transaction.expired", messageParams: {}, source: "jdbcAgent", operationOutcome: "not_started" };
      vi.mocked(end === "commit" ? api.commitManualTransaction : api.rollbackManualTransaction).mockRejectedValueOnce(expired);
      await expect(end === "commit" ? store.commitTransaction(id) : store.rollbackTransaction(id)).rejects.toEqual(expired);
      expect(tab.txnSessionId).toBeUndefined();
      expect(tab.txnNotice).toBe("previous failure");
    });

    it("blocks a lost SQL Server session until exit and preserves the failure notice on re-entry", async () => {
      const { store, id, tab } = setupSql("sqlserver");
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockRejectedValue(new Error("begin failed"));
      await store.executeTabSql(id, "UPDATE orders SET n = 2 WHERE id = 1");
      expect(tab.txnStatus).toBe("lost");
      const notice = tab.txnNotice;
      expect(notice).toBeTruthy();
      expect(await store.executeTabSql(id, "SELECT 1")).toBe(false);
      expect(api.beginManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeMulti).not.toHaveBeenCalled();
      store.toggleSmartTransaction(id);
      expect(tab.txnStatus).toBeUndefined();
      store.toggleSmartTransaction(id);
      expect(store.isSmartTransaction(tab)).toBe(true);
      expect(tab.txnNotice).toBe(notice);
    });

    it("lets the user exit after an indeterminate SQL Server commit without resending it", async () => {
      const { store, id, tab } = setupSql("sqlserver");
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockResolvedValue("sqlserver-txn-1");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([emptyResult()]);
      await store.executeCurrentSql("UPDATE orders SET n = 2 WHERE id = 1", { tabId: id });
      vi.mocked(api.commitManualTransaction).mockRejectedValueOnce(new Error("response lost"));
      await store.commitTransaction(id);
      expect(tab.txnStatus).toBe("unknown");
      expect(await store.executeCurrentSql("SELECT 1", { tabId: id })).toBe(false);
      store.toggleSmartTransaction(id);
      expect(store.isSmartTransaction(tab)).toBe(false);
      expect(tab.txnNotice).toContain("response lost");
      expect(tab.txnStatus).toBeUndefined();
      store.toggleSmartTransaction(id);
      expect(store.isSmartTransaction(tab)).toBe(true);
      expect(api.executeMulti).not.toHaveBeenCalled();
      expect(api.commitManualTransaction).toHaveBeenCalledOnce();
      expect(api.rollbackManualTransaction).not.toHaveBeenCalled();
    });

    it.each(["UPDATE t SET n = 2", "SELECT * FROM t FOR UPDATE", "SELECT 1; UPDATE t SET n = 2", "WITH x AS (DELETE FROM t RETURNING n) SELECT n FROM x"])("does not fall through to auto-commit if manual start fails for %s", async (sql) => {
      const { store, id } = setupSql("postgres");
      store.toggleSmartTransaction(id);
      vi.mocked(api.beginManualTransaction).mockRejectedValue(new Error("begin failed"));
      await store.executeCurrentSql(sql, { tabId: id });
      expect(api.beginManualTransaction).toHaveBeenCalledOnce();
      expect(api.executeInManualTransaction).not.toHaveBeenCalled();
      expect(api.executeMulti).not.toHaveBeenCalled();
    });
  });

  describe("Oracle batch row identity (#18280)", () => {
    const a = "SELECT * FROM TEMP_IDS_A T WHERE 1=1";
    const b = "SELECT * FROM TEMP_IDS_B T WHERE 1=1";
    const batch = `${a}; -- keep this boundary\n${b};`;
    const rowId = 'ROWIDTOCHAR(ROWID) AS "__DBX_PK_0"';
    const rows = (columns: string[], statement_index?: number) => ({ ...emptyResult(), columns, statement_index, rows: [columns.map((_, index) => `value${index}`)] });
    const aRows = () => rows(["ID_A", "ID_B", "V_1", "__DBX_PK_0"], 0);
    const bRows = () => rows(["ID_B", "V_2", "__DBX_PK_0"], 1);

    function oracle() {
      clearTableMetadataCache();
      const ctx = setupSql("oracle");
      ctx.tab.schema = "APP";
      vi.spyOn(useConnectionStore(), "lookupLocalCompletionTables").mockImplementation((_id, _db, name) => (name ? [{ name, schema: "APP", type: name === "REPORT" ? "view" : "table" }] : []));
      vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
      vi.mocked(api.listIndexes).mockResolvedValue([]);
      vi.mocked(api.getColumns).mockImplementation(async (_id, _db, _schema, name) => {
        const columns = name === "TEMP_IDS_A" ? ["ID_A", "ID_B", "V_1"] : ["ID_B", "V_2"];
        return columns.map((column) => ({ name: column, data_type: "VARCHAR2", is_nullable: false, is_primary_key: name === "KEYED" && column === "ID_B", column_default: null, extra: null }));
      });
      const execute = vi.spyOn(api, "executeMultiWithProgress").mockResolvedValue([aRows(), bRows()]);
      return { ...ctx, execute };
    }

    it("binds the unqualified Oracle ROWID returned before metadata preflight finishes", async () => {
      const { store, id, tab } = oracle();
      const sql = 'SELECT rowid, t.* FROM APP.TEMP_IDS_A t ORDER BY "ID_A" DESC';
      const indexes = deferred<Awaited<ReturnType<typeof api.listIndexes>>>();
      vi.mocked(api.listIndexes).mockReturnValue(indexes.promise);
      vi.mocked(api.executeMulti).mockResolvedValue([rows(["ROWID", "ID_A", "ID_B", "V_1"])]);

      const execution = store.executeTabSql(id, sql);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2].trim().replace(/;$/, "")).toBe(sql);
      indexes.resolve([]);
      await execution;
      await vi.advanceTimersByTimeAsync(0);

      expect(api.executeMulti).toHaveBeenCalledTimes(1);
      expect(tab.queryEditabilityReason).toBeUndefined();
      expect(tab.tableMeta?.primaryKeys).toEqual(["__DBX_ROWID"]);
      expect(tab.querySourceColumns).toEqual(["__DBX_ROWID", "ID_A", "ID_B", "V_1"]);
    });

    it.each(["rowid", "t.RoWiD"])("uses explicit Oracle %s with a qualified star without appending a hidden key", async (locator) => {
      const { store, id, tab } = oracle();
      const sql = `SELECT ${locator}, t.* FROM APP.TEMP_IDS_A t ORDER BY "ID_A" DESC`;
      vi.mocked(api.executeMulti).mockResolvedValue([rows(["ROWID", "ID_A", "ID_B", "V_1"])]);

      await store.executeTabSql(id, sql);
      await vi.advanceTimersByTimeAsync(0);

      expect(api.executeMulti).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2].trim().replace(/;$/, "")).toBe(sql);
      expect(tab.queryEditabilityReason).toBeUndefined();
      expect(tab.tableMeta?.primaryKeys).toEqual(["__DBX_ROWID"]);
      expect(tab.querySourceColumns).toEqual(["__DBX_ROWID", "ID_A", "ID_B", "V_1"]);
      expect(tab.result?.hidden_column_indexes ?? []).toEqual([]);
    });

    it("keeps a physical primary key ahead of a selected Oracle ROWID", async () => {
      const { store, id, tab } = oracle();
      vi.mocked(api.executeMulti).mockResolvedValue([rows(["ROWID", "ID_B", "V_2"])]);

      await store.executeTabSql(id, "SELECT rowid, t.* FROM APP.KEYED t");
      await vi.advanceTimersByTimeAsync(0);

      expect(tab.tableMeta?.primaryKeys).toEqual(["ID_B"]);
      expect(tab.querySourceColumns).toEqual([undefined, "ID_B", "V_2"]);
    });

    it("does not bind an unqualified Oracle ROWID to either side of a join", async () => {
      const { store, id, tab } = oracle();
      vi.mocked(api.executeMulti).mockResolvedValue([rows(["ROWID", "V_1", "V_2"])]);

      await store.executeTabSql(id, "SELECT rowid, t.V_1, u.V_2 FROM APP.TEMP_IDS_A t JOIN APP.TEMP_IDS_B u ON u.ID_B = t.ID_B");
      await vi.advanceTimersByTimeAsync(0);

      expect(tab.queryEditabilityReason).toBe("primary-key-not-returned");
      expect(tab.queryWriteTargets).toBeUndefined();
    });

    it("binds a qualified Oracle ROWID across multiple qualified stars without borrowing joined columns", async () => {
      const { store, id, tab } = oracle();
      const sql = "SELECT t.ROWID AS RID, t.*, u.* FROM APP.TEMP_IDS_A t JOIN APP.TEMP_IDS_B u ON u.ID_B = t.ID_B";
      vi.mocked(api.executeMulti).mockResolvedValue([rows(["RID", "ID_A", "ID_B", "V_1", "ID_B", "V_2"])]);

      await store.executeTabSql(id, sql);
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2].trim().replace(/;$/, "")).toBe(sql);
      expect(tab.queryEditabilityReason).toBeUndefined();
      expect(tab.tableMeta?.tableName).toBe("TEMP_IDS_A");
      expect(tab.tableMeta?.primaryKeys).toEqual(["__DBX_ROWID"]);
      expect(tab.querySourceColumns).toEqual(["__DBX_ROWID", "ID_A", "ID_B", "V_1", undefined, undefined]);
      expect(tab.queryWriteTargets).toBeUndefined();
    });

    it("locates a quoted Oracle ROWID alias after the other table's star", async () => {
      const { store, id, tab } = oracle();
      vi.mocked(api.executeMulti).mockResolvedValue([rows(["ID_B", "V_2", "rid", "ID_A", "ID_B", "V_1"])]);
      await store.executeTabSql(id, 'SELECT u.*, t.rowid AS "rid", t.* FROM APP.TEMP_IDS_A t JOIN APP.TEMP_IDS_B u ON u.ID_B = t.ID_B');
      await vi.advanceTimersByTimeAsync(0);

      expect(tab.querySourceColumns).toEqual([undefined, undefined, "__DBX_ROWID", "ID_A", "ID_B", "V_1"]);
      expect(tab.queryAnalysis?.allowDelete).toBe(false);
      expect(tab.queryAnalysis?.allowInsertDelete).toBe(false);
    });

    it.each([
      { reason: "missing joined column", columns: ["RID", "ID_A", "ID_B", "V_1", "V_2"] },
      { reason: "misordered columns", columns: ["RID", "ID_B", "ID_A", "V_1", "ID_B", "V_2"] },
      { reason: "unqualified locator", locator: "ROWID" },
      { reason: "quoted physical column", locator: 't."rowid"' },
      { reason: "null locator", ids: [null] },
      { reason: "repeated target", ids: ["row1", "row1"] },
    ])("keeps Oracle joined stars read-only with a $reason", async ({ columns, locator, ids }) => {
      const { store, id, tab } = oracle();
      const result = rows(columns ?? ["RID", "ID_A", "ID_B", "V_1", "ID_B", "V_2"]);
      vi.mocked(api.executeMulti).mockResolvedValue([{ ...result, rows: (ids ?? ["row1"]).map((value) => [value, ...result.rows[0]!.slice(1)]) }]);

      await store.executeTabSql(id, `SELECT ${locator ?? "t.ROWID"} AS RID, t.*, u.* FROM APP.TEMP_IDS_A t JOIN APP.TEMP_IDS_B u ON u.ID_B = t.ID_B`);
      await vi.advanceTimersByTimeAsync(0);

      expect(tab.queryEditabilityReason).toBe("primary-key-not-returned");
      expect(tab.querySourceColumns).toBeUndefined();
      expect(tab.queryWriteTargets).toBeUndefined();
    });

    it("sends one batch, keeps source ranges and rebinds each hidden locator after refresh and pagination", async () => {
      const { store, id, tab, execute } = oracle();
      await store.executeTabSql(id, batch, { sourceOffset: 0 });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]?.[2]).toBe(batch.replaceAll("SELECT *", `SELECT T.*, ${rowId}`));
      expect(tab.results?.map((result) => result.hidden_column_indexes)).toEqual([[3], [2]]);
      expect(tab.results?.map((result) => result.sourceStatement)).toEqual([a, b]);
      expect(tab.results?.[1]?.sourceFrom).toBe(batch.indexOf(b));
      const check = async (table: string, columns: string[]) => {
        await vi.advanceTimersByTimeAsync(0);
        expect(tab.queryAnalysis?.tableName).toBe(table);
        expect(tab.tableMeta?.primaryKeys).toEqual(["__DBX_ROWID"]);
        expect(tab.querySourceColumns).toEqual([...columns, "__DBX_ROWID"]);
        expect(tab.result?.hidden_column_indexes).toEqual([columns.length]);
      };
      await check("TEMP_IDS_A", ["ID_A", "ID_B", "V_1"]);
      store.setActiveResultIndex(id, 1);
      await check("TEMP_IDS_B", ["ID_B", "V_2"]);
      const first = tab.results?.[0];
      for (const pagination of [undefined, { limit: 1, offset: 1 }]) {
        const pageHelper = pagination ? "__dbx_row_num" : undefined;
        const pageSql = (sql: string) => (pageHelper ? `SELECT * FROM (SELECT p.*, ROWNUM AS "${pageHelper}" FROM (${sql}) p WHERE ROWNUM <= 2) WHERE "${pageHelper}" > 1` : `SELECT * FROM (${sql}) WHERE ROWNUM <= 2`);
        vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementationOnce(async ({ sql }) => ({ sqlToExecute: pageSql(sql), useAgentResultSession: false, pageSql: sql, pageLimit: 1, pageOffset: pagination?.offset ?? 0, paginationRowNumberColumn: pageHelper }));
        const result = bRows();
        if (pageHelper) {
          result.columns.push(pageHelper);
          result.rows[0]!.push("2");
        }
        vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...result, statement_index: 0 }]);
        await store.executeTabSql(id, b, { resultBaseSql: b, replaceActiveResultInGroup: true, preserveResultDuringExecution: true, pagination });
        expect(vi.mocked(api.executeMulti).mock.calls.at(-1)?.[2]).toBe(pageSql(b.replace("SELECT *", `SELECT T.*, ${rowId}`)));
        expect(tab.result?.columns).toEqual(bRows().columns);
        expect(tab.result?.rows).toEqual(bRows().rows);
        expect(tab.resultPageOffset).toBe(pagination?.offset ?? 0);
        expect(tab.results?.[0]).toBe(first);
        expect(tab.result?.statement_index).toBe(1);
        await check("TEMP_IDS_B", ["ID_B", "V_2"]);
      }
      store.setActiveResultIndex(id, 0);
      await check("TEMP_IDS_A", ["ID_A", "ID_B", "V_1"]);
      store.setActiveResultIndex(id, 1);
      await check("TEMP_IDS_B", ["ID_B", "V_2"]);
    });

    it("appends a cursor page only to its owning result and retains its hidden key", async () => {
      const { store, id, tab, execute } = oracle();
      execute.mockResolvedValueOnce([{ ...aRows(), session_id: "cursor-a", has_more: true }, bRows()]);
      await store.executeTabSql(id, batch);
      await vi.advanceTimersByTimeAsync(0);
      const sibling = tab.results?.[1];
      vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementationOnce(async ({ sql }) => ({ sqlToExecute: sql, pageLimit: 1, pageOffset: 1, useAgentResultSession: true }));
      vi.mocked(api.executeMulti).mockResolvedValueOnce([aRows()]);
      await store.executeTabSql(id, a, { resultBaseSql: a, replaceActiveResultInGroup: true, preservePageOnFailure: true, pagination: { limit: 1, offset: 1, sessionId: "cursor-a" }, appendResult: { maxRows: 20 } });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(api.executeMulti).mock.calls[0]?.[5]?.resultSessionId).toBe("cursor-a");
      expect(tab.result?.rows).toHaveLength(2);
      expect(tab.results?.[1]).toBe(sibling);
      expect(tab.querySourceColumns).toEqual(["ID_A", "ID_B", "V_1", "__DBX_ROWID"]);
      expect(tab.result?.hidden_column_indexes).toEqual([3]);
    });

    it.each([false, true])("does not publish a pending page to a selected sibling (append: %s)", async (append) => {
      const { store, id, tab, execute } = oracle();
      execute.mockResolvedValueOnce([{ ...aRows(), session_id: "cursor-a", has_more: true }, bRows()]);
      await store.executeTabSql(id, batch);
      await vi.advanceTimersByTimeAsync(0);
      const first = tab.results?.[0];
      const sibling = tab.results?.[1];
      const pending = deferred<ReturnType<typeof aRows>[]>();
      const sent = deferred<void>();
      vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementationOnce(async ({ sql }) => ({ sqlToExecute: sql, pageLimit: 1, pageOffset: 1, useAgentResultSession: true }));
      vi.mocked(api.closeQuerySession).mockResolvedValue(true);
      vi.mocked(api.executeMulti).mockImplementationOnce(() => {
        sent.resolve();
        return pending.promise;
      });
      const fetching = store.executeTabSql(id, a, { resultBaseSql: a, replaceActiveResultInGroup: true, preservePageOnFailure: true, pagination: { limit: 1, offset: 1, sessionId: "cursor-a" }, ...(append ? { appendResult: { maxRows: 20 } } : {}) });
      await sent.promise;
      store.setActiveResultIndex(id, 1);
      pending.resolve([{ ...aRows(), session_id: "cursor-a", has_more: true }]);
      expect(await fetching).toBe(false);
      await vi.advanceTimersByTimeAsync(0);

      expect(tab.result).toBe(sibling);
      expect(tab.results?.[0]).toBe(first);
      expect(tab.queryAnalysis?.tableName).toBe("TEMP_IDS_B");
      expect(tab.result?.rows).toEqual(bRows().rows);
      expect(api.closeQuerySession).toHaveBeenCalledWith("original", "db", "cursor-a", id, undefined, undefined);
    });

    it("keeps user aliases visible and associates reordered responses by statement index", async () => {
      const { store, id, tab, execute } = oracle();
      const named = 'SELECT U.ID_B AS "__DBX_PK_0", U.V_2 FROM TEMP_IDS_B U';
      execute.mockResolvedValueOnce([rows(["__DBX_PK_0", "V_2", "__DBX_PK_1"], 1), aRows()]);
      await store.executeTabSql(id, `${a}; ${named}`);
      await vi.advanceTimersByTimeAsync(0);
      expect(execute.mock.calls[0]?.[2]).toContain('U.V_2, ROWIDTOCHAR(ROWID) AS "__DBX_PK_1"');
      expect(tab.result?.sourceStatement).toBe(named);
      expect(tab.result?.hidden_column_indexes).toEqual([2]);
      expect(tab.querySourceColumns).toEqual(["ID_B", "V_2", "__DBX_ROWID"]);
      const snapshot = buildTabResultSnapshot(tab)!;
      expect(snapshot.results?.[0]?.oracleRowIdProjection?.alias).toBe("__DBX_PK_1");
      expect(snapshot.results?.[1]?.oracleRowIdProjection?.alias).toBe("__DBX_PK_0");
    });

    it("does not borrow a sibling's projection or a stale analysis when the visible result changes", async () => {
      const { store, id, tab, execute } = oracle();
      const keyed = "SELECT K.ID_B, K.V_2 AS OTHER FROM KEYED K";
      execute.mockResolvedValueOnce([aRows(), rows(["ID_B", "OTHER"], 1)]);
      await store.executeTabSql(id, `${a}; ${keyed}`);
      store.setActiveResultIndex(id, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.tableMeta?.primaryKeys).toEqual(["ID_B"]);
      expect(tab.result?.hidden_column_indexes).toBeUndefined();
      const pending = deferred<ReturnType<typeof analyzeEditableQueryEditability>>();
      vi.mocked(api.analyzeEditableQueryEditability).mockReturnValueOnce(pending.promise);
      await store.executeTabSql(id, batch);
      expect(tab.result?.sourceStatement).toBe(a);
      expect(tab.queryAnalysis).toBeUndefined();
      expect(tab.tableMeta).toBeUndefined();
      expect(tab.querySourceColumns).toBeUndefined();
      store.setActiveResultIndex(id, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.queryAnalysis?.tableName).toBe("TEMP_IDS_B");
      expect(tab.querySourceColumns).toEqual(["ID_B", "V_2", "__DBX_ROWID"]);
      store.setActiveResultIndex(id, 0);
      expect(tab.tableMeta).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      pending.resolve({ editable: false, reason: "complex-source" });
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.queryAnalysis?.tableName).toBe("TEMP_IDS_A");
      expect(tab.querySourceColumns).toEqual(["ID_A", "ID_B", "V_1", "__DBX_ROWID"]);
    });

    it("leaves aggregates, views and scripts with session or write effects alone", async () => {
      const { store, id, tab, execute } = oracle();
      const rest = "SELECT COUNT(*) AS CNT FROM TEMP_IDS_B; SELECT * FROM REPORT";
      execute.mockResolvedValueOnce([aRows(), rows(["CNT"], 1), rows(["ID_B", "V_2"], 2)]);
      await store.executeTabSql(id, `${a}; ${rest}`);
      expect(execute.mock.calls[0]?.[2]).toBe(`${a.replace("SELECT *", `SELECT T.*, ${rowId}`)}; ${rest}`);
      for (const index of [1, 2]) {
        store.setActiveResultIndex(id, index);
        await vi.advanceTimersByTimeAsync(0);
        expect(tab.queryAnalysis).toBeUndefined();
        expect(tab.result?.hidden_column_indexes).toBeUndefined();
      }
      for (const other of ["ALTER SESSION SET CURRENT_SCHEMA = OTHER", "DELETE FROM TEMP_IDS_B", `${b} FOR UPDATE`]) {
        const script = `${other}; ${a}`;
        execute.mockResolvedValueOnce([emptyResult(), rows(["ID_A", "ID_B", "V_1"], 1)]);
        await store.executeTabSql(id, script);
        expect(execute.mock.calls.at(-1)?.[2]).toBe(script);
      }
    });

    it("keeps a manual batch in its transaction and classifies the original SQL", async () => {
      const { store, id, tab, execute } = oracle();
      tab.autoCommit = false;
      vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
      vi.mocked(api.executeInManualTransaction).mockResolvedValue([aRows(), bRows()].map((result) => ({ ...result, manual_transaction_proven_read_only: true })));
      await store.executeTabSql(id, batch);
      expect(execute).not.toHaveBeenCalled();
      expect(api.executeInManualTransaction).toHaveBeenCalledTimes(1);
      const call = vi.mocked(api.executeInManualTransaction).mock.calls[0]!;
      expect(call[0]).toBe("txn");
      expect(call[1]).toBe(batch.replaceAll("SELECT *", `SELECT T.*, ${rowId}`));
      expect(call[8]).toBe(batch);
      expect(tab.txnPossiblyDirty).toBeFalsy();
    });

    it("uses a single preflight budget and never dispatches late rewrites", async () => {
      const { store, id, execute } = oracle();
      const pending = deferred<Awaited<ReturnType<typeof api.getColumns>>>();
      vi.mocked(api.getColumns).mockReturnValue(pending.promise);
      execute.mockResolvedValueOnce([rows(["ID_A", "ID_B", "V_1"], 0), rows(["ID_B", "V_2"], 1)]);
      const request = store.executeTabSql(id, batch);
      await vi.advanceTimersByTimeAsync(1001);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]?.[2]).toBe(batch);
      pending.resolve([]);
      await request;
      await vi.advanceTimersByTimeAsync(0);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("rejects partial unindexed responses and ambiguous locator labels", async () => {
      const { store, id, tab, execute } = oracle();
      execute.mockResolvedValueOnce([rows(bRows().columns)]);
      await store.executeTabSql(id, batch);
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.result?.sourceStatementAmbiguous).toBe(true);
      expect(tab.queryAnalysis).toBeUndefined();
      execute.mockResolvedValueOnce([rows([...aRows().columns, "__DBX_PK_0"], 0), rows(["ID_B", "V_2"], 1)]);
      await store.executeTabSql(id, batch);
      for (const index of [0, 1]) {
        store.setActiveResultIndex(id, index);
        await vi.advanceTimersByTimeAsync(0);
        expect(tab.queryAnalysis).toBeUndefined();
        expect(tab.result?.hidden_column_indexes).toBeUndefined();
      }
    });
  });

  async function parallelReads(explicit = false, dialect: "mysql" | "oracle" | "hive" = "mysql") {
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
    const { store, id, tab } = setupSql(dialect);
    useConnectionStore().connections[0]!.query_timeout_secs = 30;
    if (dialect === "hive") vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementation(async ({ sql }) => ({ sqlToExecute: sql, useAgentResultSession: true, pageLimit: 1, pageOffset: 0 }));
    const result = (n: number) => ({ ...emptyResult(), columns: ["n"], rows: [[n]] });
    const a = deferred<ReturnType<typeof result>[]>();
    const b = deferred<ReturnType<typeof result>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = store.executeCurrentSql("SELECT 1 AS n", { tabId: id, openInNewResultTab: explicit });
    await vi.advanceTimersByTimeAsync(0);
    const second = store.executeCurrentSql("SELECT 2 AS n", { tabId: id, openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeMulti).toHaveBeenCalledTimes(2);
    const [one, two] = resultRunItems(tab);
    expect(one).toMatchObject({ sequence: 1, active: false, pending: true });
    expect(two).toMatchObject({ sequence: 2, active: true, pending: true });
    expect(store.getExecutionTab(two!.id)?.executionId).not.toBe(tab.executionId);
    expect(vi.mocked(api.executeMulti).mock.calls.map((call) => call[5]?.clientSessionId)).toEqual([id, two!.id]);
    return { store, id, tab, a, b, first, second, result, one: one!, two: two! };
  }

  it("matches ByteHouse MySQL SELECT * comments and types by returned name even when metadata is reordered", async () => {
    clearTableMetadataCache();
    const { store, id, tab } = setupSql();
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    const column = { is_nullable: false, is_primary_key: false, column_default: null, extra: null };
    vi.mocked(api.getColumns).mockResolvedValue([
      { ...column, name: "active_count", data_type: "INT", comment: "活跃会员数" },
      { ...column, name: "bizkey", data_type: "TEXT", comment: "业务标识" },
      { ...column, name: "shop_id", data_type: "BIGINT", comment: "店铺编号" },
    ]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["bizkey", "shop_id", "unknown"], rows: [["a", 1, 2]] }]);

    await store.executeCurrentSql("SELECT * FROM shop_stats", { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultColumnComments).toEqual(["业务标识", "店铺编号", undefined]);
    expect(tab.resultColumnTypeLabels).toEqual(["TEXT", "BIGINT", undefined]);
    expect(tab.queryDisplaySourceColumns?.map((ref) => ref?.sourceColumn)).toEqual(["bizkey", "shop_id", undefined]);
  });

  it.each(["", " GROUP BY a.id, b.name"])("shows qualified columns while the other table's metadata is pending%s", async (group) => {
    clearTableMetadataCache();
    const { store, id, tab } = setupSql();
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    const column = { is_nullable: false, is_primary_key: false, column_default: null, extra: null };
    const slow = deferred<Awaited<ReturnType<typeof api.getColumns>>>();
    vi.mocked(api.getColumns).mockImplementation(async (_connection, _db, _schema, table) => (table === "orders" ? slow.promise : [{ ...column, name: "name", data_type: "TEXT", comment: "customer name" }]));
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["id", "name"], rows: [[1, "test"]] }]);
    await store.executeCurrentSql("SELECT a.id, b.name FROM orders a JOIN customers b ON a.id=b.id" + group, { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultColumnComments).toEqual([undefined, "customer name"]);
    expect(tab.resultColumnTypeLabels).toEqual([undefined, "TEXT"]);
    expect(tab.queryAnalysis).toBeUndefined();
    expect(api.listIndexes).not.toHaveBeenCalled();

    slow.resolve([{ ...column, name: "id", data_type: "INT", comment: "order id" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultColumnComments).toEqual(["order id", "customer name"]);
  });

  it.each(["", " GROUP BY a.id, b.name"])("ignores a late qualified source after another JOIN source fails%s", async (group) => {
    clearTableMetadataCache();
    const { store, id, tab } = setupSql();
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    const failed = deferred<Awaited<ReturnType<typeof api.getColumns>>>();
    const slow = deferred<Awaited<ReturnType<typeof api.getColumns>>>();
    vi.mocked(api.getColumns).mockImplementation(async (_connection, _db, _schema, table) => (table === "orders" ? failed.promise : slow.promise));
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["id", "name"], rows: [[1, "test"]] }]);
    await store.executeCurrentSql("SELECT a.id, b.name FROM orders a JOIN customers b ON a.id=b.id" + group, { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(api.getColumns).mock.calls.map((args) => args[3])).toEqual(expect.arrayContaining(["orders", "customers"]));
    failed.reject(new Error("unavailable source"));
    await vi.advanceTimersByTimeAsync(0);
    const comments = tab.resultColumnComments;
    const labels = tab.resultColumnTypeLabels;
    slow.resolve([{ is_nullable: false, is_primary_key: false, column_default: null, extra: null, name: "name", data_type: "TEXT", comment: "late customer" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultColumnComments).toBe(comments);
    expect(tab.resultColumnTypeLabels).toBe(labels);
    expect(tab.resultColumnComments ?? []).not.toContain("late customer");
    expect(api.listIndexes).not.toHaveBeenCalled();
  });

  async function startParallelMetadata() {
    clearTableMetadataCache();
    const { store, id, tab } = setupSql();
    const indexes = deferred<Awaited<ReturnType<typeof api.listIndexes>>>();
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    vi.mocked(api.getColumns).mockImplementation(async (_connection, _database, _schema, table) => [
      { name: "id", data_type: "INT", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
      { name: "name", data_type: "VARCHAR", character_maximum_length: 32, is_nullable: false, is_primary_key: false, comment: table, column_default: null, extra: null },
    ]);
    vi.mocked(api.listIndexes).mockReturnValue(indexes.promise);
    const rows = (id: number) => ({ ...emptyResult(), columns: ["id", "name"], rows: [[id, "test"]] });
    const a = deferred<ReturnType<typeof rows>[]>();
    vi.mocked(api.executeMulti)
      .mockReturnValueOnce(a.promise)
      .mockResolvedValueOnce([rows(2)]);
    const first = store.executeCurrentSql("SELECT * FROM customers", { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    await store.executeCurrentSql("SELECT * FROM orders", { tabId: id, openInNewResultTab: true });
    const [one, two] = resultRunItems(tab);
    expect(store.getExecutionTab(two!.id)).toBeUndefined();
    a.resolve([rows(1)]);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    return { store, id, tab, one: one!.id, two: two!.id, indexes };
  }

  it("enriches both parallel runs after worker disposal, selection changes and cache restore", async () => {
    const snapshots = new Map<string, ReturnType<typeof buildTabResultSnapshot>>();
    vi.spyOn(cache, "writeTabResultSnapshot").mockImplementation(async (key, snapshot) => {
      if (!snapshot) return false;
      snapshots.set(key, { ...snapshot, resultRuns: snapshot.resultRuns?.map((run) => ({ ...run })) });
      return true;
    });
    vi.spyOn(cache, "readTabResultSnapshot").mockImplementation(async (key) => snapshots.get(key));
    const { store, id, tab, one, two, indexes } = await startParallelMetadata();
    expect(tab.activeResultRunId).toBe(two);
    expect(tab.resultColumnComments?.[1]).toBe("orders");
    expect(tab.resultColumnTypeLabels?.[1]).toMatch(/varchar\(32\)/i);
    expect(tab.queryAnalysis).toBeUndefined();
    expect(await store.setActiveResultRun(id, one)).toBe(true);
    expect(tab.resultColumnComments?.[1]).toBe("customers");
    indexes.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.queryAnalysis?.tableName).toBe("customers");
    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
    expect(tab.queryAnalysis?.selectStar).toBe(true);
    expect(tab.resultRuns?.[1]?.resultEvicted).toBe(true);
    expect(await store.setActiveResultRun(id, two)).toBe(true);
    expect(tab.queryAnalysis?.tableName).toBe("orders");
    expect(tab.tableMeta?.columns[1]?.comment).toBe("orders");
    expect(tab.queryDisplaySourceColumns?.[1]?.tableName).toBe("orders");
    expect(tab.queryAnalysis?.selectStar).toBe(true);
    expect(tab.result?.rows).toEqual([[2, "test"]]);
  });

  it("does not attach delayed editability to a replacement in the same slot or revive a closed run", async () => {
    vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
    vi.spyOn(cache, "deleteTabResultSnapshot").mockResolvedValue(undefined);
    const { store, id, tab, one, two, indexes } = await startParallelMetadata();
    expect(await store.removeResultRun(id, one)).toBe(true);
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...emptyResult(), columns: ["n"], rows: [[3]] }]);
    await store.executeCurrentSql("SELECT 3 AS n", { tabId: id });
    expect(tab.activeResultRunId).toBe(two);
    indexes.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultRuns?.map((run) => run.id)).toEqual([two]);
    expect(tab.resultRuns?.[0]?.tableMeta).toBeUndefined();
    expect(tab.queryAnalysis).toBeUndefined();
    expect(tab.resultColumnComments).toBeUndefined();
    expect(tab.result?.rows).toEqual([[3]]);
  });

  it("keeps the inactive original's metadata through selection while the worker remains active", async () => {
    vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
    const { store, id, tab, one, two, indexes } = await startParallelMetadata();
    indexes.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.activeResultRunId).toBe(two);
    expect(tab.queryAnalysis?.tableName).toBe("orders");
    expect(tab.resultRuns?.[0]?.queryAnalysis?.tableName).toBe("customers");
    expect(await store.setActiveResultRun(id, one)).toBe(true);
    expect(tab.tableMeta?.columns[1]?.comment).toBe("customers");
    expect(tab.queryDisplaySourceColumns?.[1]?.sourceColumn).toBe("name");
  });

  it("discards late parallel metadata after a target switch", async () => {
    vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
    const { store, id, tab, indexes } = await startParallelMetadata();
    expect(api.listIndexes).toHaveBeenCalledTimes(2);
    store.updateDatabase(id, "other");
    indexes.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.tableMeta).toBeUndefined();
    expect(tab.queryAnalysis).toBeUndefined();
    expect(tab.resultRuns?.every((run) => !run.queryAnalysis && !run.tableMeta)).toBe(true);
  });

  it.each([
    ["mysql", "CREATE TEMPORARY TABLE session_data (id INT)", false, false],
    ["mysql", "SELECT 1; SET SESSION sql_mode = 'ANSI'", false, false],
    ["mysql", "SELECT 1--1; SET SESSION sql_mode = 'ANSI'", false, false],
    ["oracle", "ALTER SESSION SET CURRENT_SCHEMA = finance", false, false],
    ["oracle", "BEGIN DBMS_SESSION.SET_IDENTIFIER('example'); END;", false, false],
    ["oracle", "SELECT 'DBMS_SESSION.SET_IDENTIFIER' FROM dual", false, true],
    ["hive", "SET hive.execution.engine=tez", false, false],
    ["hive", "CREATE TEMPORARY MACRO double_it(x INT) x * 2", false, false],
    ["hive", "ADD JAR /data/functions.jar", false, false],
    // MySQL preserves the editor session on database switch, Oracle closes it.
    ["mysql", "CREATE TEMPORARY TABLE cache (id INT)", "database", false],
    ["oracle", "ALTER SESSION SET CURRENT_SCHEMA = finance", "database", true],
    ["mysql", "CREATE TEMPORARY TABLE cache (id INT)", "session", true],
    ["mysql", "SELECT 'SET @x=3' /* CREATE TEMPORARY TABLE t */", false, true],
    ["mysql", "SELECT 'a@b--x'", false, true],
    ["mysql", "SELECT '$$' /* set */", false, true],
    ["mysql", "UPDATE customers SET score=1 WHERE id=2", false, true],
  ] as const)("respects %s session state after %s (switch %s)", async (dialect, statement, change, canRun) => {
    const { store, id, tab } = setupSql(dialect);
    vi.mocked(api.executeMulti).mockResolvedValue([emptyResult()]);
    vi.spyOn(api, "executeMultiWithProgress").mockResolvedValue([emptyResult(), emptyResult()]);
    await store.executeCurrentSql(statement, { tabId: id });
    if (change === "database") store.updateDatabase(id, "other");
    if (change === "session") store.clearReplacedConnectionTransactions(tab.connectionId);
    await vi.advanceTimersByTimeAsync(0);
    const pending = deferred<ReturnType<typeof emptyResult>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    const first = store.executeCurrentSql("SELECT 1", { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.isExecuting).toBe(true);
    expect(store.canStartParallelRead(tab, "SELECT 2")).toBe(canRun);
    pending.resolve([emptyResult()]);
    await first;
  });

  it.each([false, true])("keeps parallel SELECTs in launch order when the second finishes first (explicit %s)", async (explicit) => {
    const { store, id, tab, a, b, first, second, result, one, two } = await parallelReads(explicit);
    b.resolve([result(2)]);
    await second;
    expect(tab.isExecuting).toBe(true);
    expect(tab.result?.rows).toEqual([[2]]);
    expect(await store.executeCurrentSql("SELECT 3", { tabId: id })).toBe(false);
    expect(await store.executeTabSql(id, "SELECT 2 AS n", { refreshActiveResultRun: true })).toBe(false);
    a.resolve([result(1)]);
    await first;
    expect(tab.isExecuting).toBe(false);
    expect(tab.activeResultRunId).toBe(two.id);
    expect(tab.result?.rows).toEqual([[2]]);
    expect(tab.resultRuns?.map((run) => run.result?.rows)).toEqual([[[1]], [[2]]]);
    expect(await store.setActiveResultRun(id, one.id)).toBe(true);
    expect(tab.result?.rows).toEqual([[1]]);
    expect(store.getExecutionTab(two.id)).toBeUndefined();
  });

  it.each([false, true])("keeps the output choice with its parallel run (explicit %s)", async (explicit) => {
    const { store, id, tab } = setupSql();
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
    const result = (n: number) => ({ ...emptyResult(), columns: ["n"], rows: [[n]] });
    const a = deferred<ReturnType<typeof result>[]>();
    const b = deferred<ReturnType<typeof result>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = store.executeCurrentSql("SELECT 1 AS n", { tabId: id, openInNewResultTab: explicit, resultOutput: { statementCount: 1 } });
    let second: ReturnType<typeof store.executeCurrentSql> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      tab.resultOutput!.selectedViewWhileRunning = "summary";
      store.updateTabUiState(id, { activeOutputView: "summary" });
      second = store.executeCurrentSql("SELECT 2 AS n", { tabId: id, openInNewResultTab: true, resultOutput: { statementCount: 1 } });
      await vi.advanceTimersByTimeAsync(0);
      const [one, two] = resultRunItems(tab);
      expect(two?.active).toBe(true);
      expect(tab.resultOutput?.selectedViewWhileRunning).toBeUndefined();
      expect(await store.setActiveResultRun(id, one!.id)).toBe(true);
      expect(tab.resultOutput).toEqual({ statementCount: 1, selectedViewWhileRunning: "summary" });
      expect(tab.uiState?.activeOutputView).toBe("summary");
      b.resolve([result(2)]);
      await second;
      expect(tab.resultOutput?.selectedViewWhileRunning).toBe("summary");
    } finally {
      a.resolve([result(1)]);
      b.resolve([result(2)]);
      await Promise.all([first, second]);
    }
    expect(tab.resultOutput?.selectedViewWhileRunning).toBe("summary");
    expect(tab.resultRuns?.map((run) => run.resultOutput?.selectedViewWhileRunning)).toEqual(["summary", undefined]);
  });

  it("evicts the inactive cancellation fallback once the original read has published", async () => {
    const { store, id, tab, a, b, first, second, result, one, two } = await parallelReads(true);
    vi.mocked(cache.writeTabResultSnapshot).mockResolvedValue(true);
    b.resolve([result(2)]);
    await second;
    expect(tab.pendingResultRun?.previousRunId).toBe(two.id);
    await store.setActiveResultRun(id, one.id);
    expect(tab.resultRuns?.[0]?.result?.rows).toEqual([[2]]);
    a.resolve([result(1)]);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.result?.rows).toEqual([[1]]);
    expect(tab.resultRuns?.[1]).toMatchObject({ id: two.id, resultEvicted: true, result: undefined });
  });

  it("still evicts an inactive parallel result when metadata analysis fails", async () => {
    const { tab, a, b, first, second, result, two } = await parallelReads();
    vi.mocked(cache.writeTabResultSnapshot).mockResolvedValue(true);
    vi.mocked(api.analyzeEditableQueryEditability).mockRejectedValueOnce(new Error("metadata unavailable"));
    a.resolve([result(1)]);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultRuns?.[0]?.resultEvicted).toBe(true);
    b.resolve([result(2)]);
    await second;
    expect(tab.activeResultRunId).toBe(two.id);
    expect(tab.result?.rows).toEqual([[2]]);
  });

  it("keeps a pending sibling selectable after the first query fails", async () => {
    const { store, id, tab, a, b, first, second, result, one, two } = await parallelReads();
    a.reject(new Error("first failed"));
    await first;
    expect(tab.isExecuting).toBe(true);
    expect(tab.activeResultRunId).toBe(two.id);
    expect(tab.result).toBeUndefined();
    expect(await store.setActiveResultRun(id, one.id)).toBe(true);
    expect(tab.result?.execution_error).toBe(true);
    b.resolve([result(2)]);
    await second;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.isExecuting).toBe(false);
    await store.setActiveResultRun(id, two.id);
    expect(tab.result?.rows).toEqual([[2]]);
  });

  it.each(["first", "worker"])("does not cancel an unrelated execution from a completed %s result", async (completed) => {
    const { store, id, tab, a, b, first, second, result, one, two } = await parallelReads(true);
    const primary = completed === "first";
    (primary ? a : b).resolve([result(1)]);
    await (primary ? first : second);
    expect(await store.setActiveResultRun(id, primary ? one.id : two.id)).toBe(true);
    expect(tab.isExecuting).toBe(true);
    expect(await store.cancelTabExecution(id)).toBe(false);
    expect(api.cancelQuery).not.toHaveBeenCalled();
    (primary ? b : a).resolve([result(2)]);
    await Promise.all([first, second]);
    expect(tab.resultRuns).toHaveLength(2);
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it.each([false, true])("cancels only the selected parallel query and ignores its late result (first %s)", async (cancelFirst) => {
    const { store, id, tab, a, b, first, second, result, one, two } = await parallelReads(true);
    const target = cancelFirst ? tab.executionId : store.getExecutionTab(two.id)?.executionId;
    if (cancelFirst) await store.setActiveResultRun(id, one.id);
    vi.mocked(api.cancelQuery).mockResolvedValue(true);
    await store.cancelTabExecution(id);
    expect(api.cancelQuery).toHaveBeenCalledWith(target);
    await vi.advanceTimersByTimeAsync(2100);
    expect(tab.isExecuting).toBe(true);
    if (!cancelFirst) expect(store.getExecutionTab(two.id)).toBeUndefined();
    const kept = cancelFirst ? two : one;
    expect(resultRunItems(tab).map((run) => run.id)).toEqual([kept.id]);
    (cancelFirst ? b : a).resolve([result(7)]);
    await (cancelFirst ? second : first);
    (cancelFirst ? a : b).resolve([result(9)]);
    await Promise.all([first, second]);
    expect(tab.isExecuting).toBe(false);
    expect(tab.result?.rows).toEqual([[7]]);
    expect(tab.resultRuns?.map((run) => run.id)).toEqual([kept.id]);
  });

  it.each([
    ["oracle", ["SYS_CONTEXT('USERENV', 'SID')", "userenv /* session */ ('SESSIONID')", "SYS.DBMS_SESSION.UNIQUE_SESSION_ID", "dbms_lock.request(7)", "dbms_transaction.local_transaction_id"]],
    ["mysql", ["PS_CURRENT_THREAD_ID()", "CURRENT_ROLE()", "* FROM performance_schema.session_status", "col$tag$, CONNECTION_ID() FROM t", "1--1, CONNECTION_ID()"]],
    ["hive", ["current_database()", "logged_in_user()", "current_groups()"]],
  ] as const)("keeps %s session-dependent reads on the editor connection", async (dialect, expressions) => {
    const { store, id, tab } = setupSql(dialect);
    const pending = deferred<ReturnType<typeof emptyResult>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    const first = store.executeCurrentSql("SELECT 1", { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    for (const expression of expressions) {
      const sql = `SELECT ${expression}${dialect === "oracle" ? " FROM dual" : ""}`;
      expect(store.canStartParallelRead(tab, sql), sql).toBe(false);
      expect(await store.executeCurrentSql(sql, { tabId: id, openInNewResultTab: true }), sql).toBe(false);
    }
    expect(api.executeMulti).toHaveBeenCalledOnce();
    expect(store.canStartParallelRead(tab, "SELECT 'SYS_CONTEXT()' AS label, userenv FROM reports /* DBMS_SESSION.fn() PS_CURRENT_THREAD_ID() current_groups() */")).toBe(true);
    if (dialect === "mysql") {
      expect(store.canStartParallelRead(tab, "SELECT 'a@b--x', '$$' /* set $tag$ */")).toBe(true);
      expect(store.canStartParallelRead(tab, "SELECT 1 /*! , 1--1, CONNECTION_ID() */")).toBe(false);
    }
    pending.resolve([emptyResult()]);
    await first;
  });

  it.each(["oracle", "hive"] as const)("runs isolated %s queries and rejects session changes", async (dialect) => {
    const { store, id, tab, a, b, first, second, result } = await parallelReads(true, dialect);
    const unsafe = dialect === "oracle" ? "SELECT seq.NEXTVAL FROM dual" : "SELECT TRANSFORM(col) USING 'cat' FROM src";
    expect(await store.executeCurrentSql(unsafe, { tabId: id, openInNewResultTab: true })).toBe(false);
    b.resolve([result(2)]);
    a.resolve([result(1)]);
    await Promise.all([first, second]);
    expect(tab.resultRuns?.map((run) => run.result?.rows)).toEqual([[[1]], [[2]]]);
    expect(tab.result?.rows).toEqual([[2]]);
  });

  it.each([
    ["sqlserver", "SELECT NEXT VALUE FOR dbo.seq"],
    ["sqlserver", "SELECT * FROM t WITH (UPDLOCK)"],
    ["sqlserver", "SELECT 1\nEXEC dbo.proc"],
    ["postgres", "SELECT pg_try_advisory_lock(1)"],
  ] as const)("keeps %s statements serialized (%s)", async (dialect, sql) => {
    const { store, id } = setupSql(dialect);
    const a = deferred<ReturnType<typeof emptyResult>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(a.promise);
    const first = store.executeCurrentSql("SELECT 1", { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(await store.executeCurrentSql(sql, { tabId: id, openInNewResultTab: true })).toBe(false);
    expect(api.executeMulti).toHaveBeenCalledOnce();
    a.resolve([emptyResult()]);
    await first;
  });

  it("keeps metadata bound to each SQL Server result when a batch switches databases in a new run", async () => {
    clearTableMetadataCache();
    const { store, id, tab } = setupSql("sqlserver");
    vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    vi.mocked(api.getColumns).mockImplementation(async (_connection, database) => [{ name: "id", data_type: "INT", is_nullable: false, is_primary_key: true, column_default: null, extra: null, comment: database }]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    const rows = (value: number) => ({ ...emptyResult(), columns: ["id"], rows: [[value]] });
    vi.mocked(api.executeMulti).mockResolvedValueOnce([rows(1), rows(2)]);
    await store.executeCurrentSql("SELECT * FROM customers\nUSE archive\nSELECT * FROM customers", { tabId: id, openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.database).toBe("archive");
    expect(tab.tableMeta?.database).toBe("db");
    expect(tab.tableMeta?.columns[0]?.comment).toBe("db");
    store.setActiveResultIndex(id, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.tableMeta?.database).toBe("archive");
    expect(tab.tableMeta?.columns[0]?.comment).toBe("archive");
    store.setActiveResultIndex(id, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.tableMeta?.database).toBe("db");
    expect(tab.resultRuns?.[0]?.tableMeta?.database).toBe("db");
  });

  it("does not dispatch concurrent writes, batches, locking reads or manual transactions", async () => {
    const { store, id, tab } = setupSql();
    const pending = deferred<ReturnType<typeof emptyResult>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    const first = store.executeCurrentSql("SELECT 1", { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    for (const sql of [
      "UPDATE users SET n=1",
      "SELECT 1; SELECT 2",
      "SELECT * FROM users FOR UPDATE",
      "SELECT 1 INTO @x",
      "SELECT @x",
      "SELECT LAST_INSERT_ID(5)",
      "SELECT ROW_COUNT()",
      "SELECT CONNECTION_ID()",
      "SELECT FOUND_ROWS()",
      "SELECT SQL_CALC_FOUND_ROWS id FROM users LIMIT 1",
      "SELECT GET_LOCK('test', 0)",
      "SELECT 1 /*! INTO @x */",
      "SELECT NEXT VALUE FOR seq",
      "BEGIN",
    ]) {
      expect(await store.executeCurrentSql(sql, { tabId: id, openInNewResultTab: true })).toBe(false);
    }
    tab.autoCommitOpenTransaction = true;
    expect(await store.executeCurrentSql("SELECT 2", { tabId: id, openInNewResultTab: true })).toBe(false);
    tab.autoCommitOpenTransaction = false;
    tab.autoCommit = false;
    expect(await store.executeCurrentSql("SELECT 2", { tabId: id, openInNewResultTab: true })).toBe(false);
    expect(api.executeMulti).toHaveBeenCalledOnce();
    tab.autoCommit = true;
    pending.resolve([emptyResult()]);
    await first;
    expect(tab.resultRuns).toBeUndefined();
  });

  it.each(["database", "connection", "catalog", "schema", "session"])("retires both parallel reads when changing %s before either query returns", async (target) => {
    const { store, id, tab, a, b, first, second, result, two } = await parallelReads();
    const ids = [tab.executionId, store.getExecutionTab(two.id)?.executionId];
    vi.mocked(api.cancelQuery).mockResolvedValue(true);
    if (target === "database") store.updateDatabase(id, "other");
    else if (target === "connection") store.updateConnection(id, "other");
    else if (target === "catalog") store.updateCatalog(id, "catalog", "other");
    else if (target === "session") store.clearReplacedConnectionTransactions(tab.connectionId);
    else store.updateSchema(id, "other");
    for (const executionId of ids) expect(api.cancelQuery).toHaveBeenCalledWith(executionId);
    expect(tab.parallelResultRuns).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2100);
    expect(tab.pendingResultRun).toBeUndefined();
    expect(tab.isExecuting).toBe(false);
    expect(store.getExecutionTab(two.id)).toBeUndefined();
    a.resolve([result(1)]);
    b.resolve([result(2)]);
    await Promise.all([first, second]);
    expect(tab.result).toBeUndefined();
    expect(tab.resultRuns).toBeUndefined();
    expect(tab.isExecuting).toBe(false);
    expect(store.getExecutionTab(two.id)).toBeUndefined();
  });

  async function parallelHiveCursors() {
    const { store, id, tab, a, b, first, second, result, one, two } = await parallelReads(true, "hive");
    const metadata = deferred<ReturnType<typeof analyzeEditableQueryEditability>>();
    vi.mocked(api.analyzeEditableQueryEditability).mockReturnValueOnce(metadata.promise);
    vi.mocked(api.closeQuerySession).mockResolvedValue(true);
    vi.mocked(cache.writeTabResultSnapshot).mockResolvedValue(true);
    const primary = { ...result(1), session_id: "primary", has_more: true };
    const worker = { ...result(2), session_id: "worker", has_more: true };
    a.resolve([primary]);
    await first;
    b.resolve([worker]);
    await second;
    expect(tab.activeResultRunId).toBe(two.id);
    return { store, id, tab, result, one, two, metadata };
  }

  it("closes a retained parallel Hive cursor on the original database when delayed metadata arrives after a switch", async () => {
    const { store, id, metadata } = await parallelHiveCursors();
    store.updateDatabase(id, "other");
    metadata.resolve(analyzeEditableQueryEditability("SELECT 1 AS n"));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.closeQuerySession).toHaveBeenCalledWith("original", "db", "primary", id);
  });

  it("evicts the delayed Hive cursor without closing the editor client reused by another query", async () => {
    const { store, id, tab, result, one, two, metadata } = await parallelHiveCursors();
    const c = deferred<ReturnType<typeof result>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(c.promise);
    const third = store.executeCurrentSql("SELECT 3 AS n", { tabId: id, openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(api.executeMulti).mock.calls[2]?.[5]?.clientSessionId).toBe(id);
    expect(api.closeQuerySession).not.toHaveBeenCalledWith("original", "db", "primary", id);
    metadata.resolve(analyzeEditableQueryEditability("SELECT 1 AS n"));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultRuns?.find((run) => run.id === one.id)?.resultEvicted).toBe(true);
    expect(api.closeQuerySession).toHaveBeenCalledWith("original", "db", "primary", id);
    expect(api.closeClientConnectionSession).not.toHaveBeenCalledWith("original", "db", id);
    c.resolve([result(3)]);
    await third;
    await vi.advanceTimersByTimeAsync(0);
    expect(api.closeQuerySession).toHaveBeenCalledWith("original", "db", "worker", two.id);
    expect(api.closeClientConnectionSession).toHaveBeenCalledWith("original", "db", two.id);
    expect(tab.result?.rows).toEqual([[3]]);
  });

  it("closes late parallel Hive cursors on their original clients after a database switch", async () => {
    const { store, id, tab, a, b, first, second, result, two } = await parallelReads(true, "hive");
    vi.mocked(api.cancelQuery).mockResolvedValue(true);
    vi.mocked(api.closeQuerySession).mockResolvedValue(true);
    store.updateDatabase(id, "other");
    await vi.advanceTimersByTimeAsync(2100);
    const late = { ...result(1), session_id: "cursor", has_more: true };
    a.resolve([late]);
    b.resolve([{ ...late }]);
    await Promise.all([first, second]);
    expect(api.closeQuerySession).toHaveBeenCalledTimes(2);
    for (const client of [id, two.id]) expect(api.closeQuerySession).toHaveBeenCalledWith("original", "db", "cursor", client, undefined, undefined);
    expect(tab.result).toBeUndefined();
  });

  it.each(["first", "worker"])("cancels only the remaining read after the %s finishes, even if cancellation fails", async (completed) => {
    const { store, id, tab, a, b, first, second, result, two } = await parallelReads(true);
    const remaining = completed === "first" ? store.getExecutionTab(two.id)?.executionId : tab.executionId;
    (completed === "first" ? a : b).resolve([result(1)]);
    await (completed === "first" ? first : second);
    vi.mocked(api.cancelQuery).mockRejectedValue(new Error("connection closed"));
    store.updateDatabase(id, "other");
    expect(api.cancelQuery).toHaveBeenCalledExactlyOnceWith(remaining);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.isExecuting).toBe(false);
    expect(tab.pendingResultRun).toBeUndefined();
    expect(tab.parallelResultRuns).toBeUndefined();
    (completed === "first" ? b : a).resolve([result(2)]);
    await Promise.all([first, second]);
    expect(tab.result).toBeUndefined();
  });

  it("does not cancel a standalone new-result query as a parallel read on a database switch", async () => {
    const { store, id } = setupSql();
    const pending = deferred<ReturnType<typeof emptyResult>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(pending.promise);
    const first = store.executeCurrentSql("SELECT 1", { tabId: id, openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeMulti).toHaveBeenCalledOnce();
    store.updateDatabase(id, "other");
    expect(api.cancelQuery).not.toHaveBeenCalled();
    pending.resolve([emptyResult()]);
    await first;
  });

  it("runs a third query after the initial owner finishes and only persists completed selections", async () => {
    const { store, id, tab, a, b, first, second, result, one, two } = await parallelReads();
    const transfer = createTabWindowTransfer(tab, "main");
    const destination = useQueryStore(createPinia());
    destination.importTransferredTab(transfer.tab, transfer.liveTab);
    const imported = destination.getExecutionTab(id)!;
    expect(imported.activeResultRunId).toBeUndefined();
    expect(imported.parallelResultRuns).toBeUndefined();
    expect(resultRunItems(imported)).toEqual([]);
    a.resolve([result(1)]);
    await first;
    expect(serializeOpenTabs([tab])[0]?.activeResultRunId).toBe(one.id);
    const c = deferred<ReturnType<typeof result>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(c.promise);
    const third = store.executeCurrentSql("SELECT 3", { tabId: id, openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(resultRunItems(tab).map((run) => run.sequence)).toEqual([1, 2, 3]);
    await store.setActiveResultRun(id, two.id);
    c.reject(new Error("third failed"));
    await third;
    b.resolve([result(2)]);
    await second;
    expect(tab.result?.rows).toEqual([[2]]);
    expect(tab.resultRuns?.[2]?.result?.execution_error).toBe(true);
    expect(tab.isExecuting).toBe(false);
  });

  it("cancels every request on editor close and releases late responses", async () => {
    const { store, id, tab, a, b, first, second, result, two } = await parallelReads();
    const ids = [tab.executionId, store.getExecutionTab(two.id)?.executionId];
    vi.mocked(api.cancelQuery).mockResolvedValue(true);
    store.closeTab(id, { force: true });
    for (const executionId of ids) expect(api.cancelQuery).toHaveBeenCalledWith(executionId);
    a.resolve([result(1)]);
    b.resolve([result(2)]);
    await Promise.all([first, second]);
    expect(store.getExecutionTab(id)).toBeUndefined();
    expect(store.getExecutionTab(two.id)).toBeUndefined();
    expect(tab.resultRuns).toBeUndefined();
  });

  it.each(["UPDATE users SET n = 1", "SELECT * FROM users FOR UPDATE", "SELECT @x"])("does not promote an ineligible first statement (%s)", async (sql) => {
    const { store, id, tab } = setupSql();
    const a = deferred<ReturnType<typeof emptyResult>[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(a.promise);
    const first = store.executeCurrentSql(sql, { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(await store.executeCurrentSql("SELECT 2", { tabId: id, openInNewResultTab: true })).toBe(false);
    expect(tab.pendingResultRun).toBeUndefined();
    expect(api.executeMulti).toHaveBeenCalledOnce();
    a.resolve([emptyResult()]);
    await first;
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
    assert(transfer);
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

  function setupPostgresExternalTable(completion: boolean) {
    clearTableMetadataCache();
    const ctx = setupSql("postgres");
    vi.spyOn(api, "analyzeEditableQueryEditability").mockImplementation(async (sql) => analyzeEditableQueryEditability(sql));
    vi.spyOn(useConnectionStore(), "lookupLocalCompletionTables").mockReturnValue(completion ? [{ schema: "demo", name: "ext_orders", type: "table" }] : []);
    vi.mocked(api.getColumns).mockResolvedValue([{ name: "payload", data_type: "text", is_nullable: true, is_primary_key: false }]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.executeQuery).mockRejectedValue(new Error("permission denied"));
    vi.mocked(api.listTables).mockResolvedValue([{ name: "ext_orders", table_type: "FOREIGN TABLE" }]);
    vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["payload"], rows: [["order"]] }]);
    return { ...ctx, sql: "SELECT * FROM demo.ext_orders LIMIT 2" };
  }

  it.each([
    [false, false],
    [true, false],
    [true, true],
    [false, true],
  ])("keeps a PostgreSQL foreign SELECT read-only (completion: %s, relkind available: %s)", async (completion, probed) => {
    const { store, id, tab, sql } = setupPostgresExternalTable(completion);
    if (probed) vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["amname", "relkind"], rows: [[null, "f"]] });

    await store.executeTabSql(id, sql);
    await vi.advanceTimersByTimeAsync(0);

    expect(api.executeMulti).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2].trim().replace(/;$/, "")).toBe(sql);
    expect(api.listTables).toHaveBeenCalledTimes(probed ? 0 : 1);
    if (!probed) expect(api.listTables).toHaveBeenCalledWith("original", "db", "demo", "ext_orders");
    expect(tab.queryEditabilityReason).toBe("no-primary-key");
    expect(tab.tableMeta?.tableType).toBe("FOREIGN TABLE");
  });

  it("keeps a confirmed foreign type on refresh even after the completion cache warms", async () => {
    const { store, id, tab, sql } = setupPostgresExternalTable(false);
    await store.executeTabSql(id, sql);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.tableMeta?.tableType).toBe("FOREIGN TABLE");

    vi.mocked(useConnectionStore().lookupLocalCompletionTables).mockReturnValue([{ schema: "demo", name: "ext_orders", type: "table", tableType: "TABLE" }]);
    vi.mocked(api.listTables).mockClear();
    vi.mocked(api.executeQuery).mockClear();
    await store.executeTabSql(id, sql, { refreshActiveResultRun: true, publicationOrigin: "refresh" });
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.mocked(api.executeMulti).mock.calls[1]?.[2].trim().replace(/;$/, "")).toBe(sql);
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(api.listTables).not.toHaveBeenCalled();
    expect(tab.tableMeta?.tableType).toBe("FOREIGN TABLE");
    expect(tab.queryEditabilityReason).toBe("no-primary-key");
  });

  it("reclassifies a replaced PostgreSQL foreign table after metadata invalidation", async () => {
    const { store, id, tab, sql } = setupPostgresExternalTable(true);
    vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["amname", "relkind"], rows: [[null, "f"]] });
    await store.executeTabSql(id, sql);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.tableMeta?.tableType).toBe("FOREIGN TABLE");

    clearTableMetadataCache();
    vi.mocked(useConnectionStore().lookupLocalCompletionTables).mockReturnValue([{ schema: "demo", name: "ext_orders", type: "table", tableType: "FOREIGN TABLE" }]);
    vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["amname", "relkind"], rows: [["heap", "r"]] });
    vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["payload", "__DBX_PK_0"], rows: [["order", "42:(0,1):7"]] }]);
    await store.executeTabSql(id, sql, { refreshActiveResultRun: true, publicationOrigin: "refresh" });
    await vi.advanceTimersByTimeAsync(0);

    expect(api.executeQuery).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.executeMulti).mock.calls[1]?.[2]).toContain("ctid");
    expect(tab.tableMeta?.tableType).toBe("BASE TABLE");
    expect(tab.tableMeta?.primaryKeys).toEqual(["__DBX_ROWID"]);
  });

  it.each(["empty", "error"])("checks the exact relation after an %s PostgreSQL probe result", async (result) => {
    const { store, id, sql } = setupPostgresExternalTable(true);
    vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), execution_error: result === "error", rows: result === "error" ? [["heap", "r"]] : [] });
    await store.executeTabSql(id, sql);
    expect(api.listTables).toHaveBeenCalledWith("original", "db", "demo", "ext_orders");
    expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2].trim().replace(/;$/, "")).toBe(sql);
  });

  it("retries the original filtered SELECT once when TimescaleDB rejects the hidden locator", async ({ onTestFinished }) => {
    onTestFinished(resetRowIdLocatorStateForTests);
    const { store, id, tab } = setupPostgresExternalTable(true);
    const sql = "SELECT * FROM demo.ext_orders WHERE payload = 'order' LIMIT 2";
    vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["amname", "relkind"], rows: [["heap", "r"]] });
    vi.mocked(api.executeMulti).mockRejectedValueOnce(new Error("ERROR: transparent decompression only supports tableoid system column"));

    await store.executeTabSql(id, sql);
    await vi.advanceTimersByTimeAsync(0);

    const calls = vi.mocked(api.executeMulti).mock.calls;
    expect(calls[0]?.[2]).toContain("ctid");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[2].trim().replace(/;$/, "")).toBe(sql);
    expect(tab.result?.rows).toEqual([["order"]]);
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
  });

  it("does not restore a locator for a confirmed PostgreSQL non-heap table", async () => {
    const { store, id, sql } = setupPostgresExternalTable(true);
    vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["amname", "relkind"], rows: [["polar_duckdb", "r"]] });
    await store.executeTabSql(id, sql);
    expect(api.listTables).not.toHaveBeenCalled();
    expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2].trim().replace(/;$/, "")).toBe(sql);
  });

  it.each(["denied", "ambiguous", "generic", "unqualified", "timeout"])("does not guess a PostgreSQL base table when lookup is %s", async (failure) => {
    const { store, id, tab, sql } = setupPostgresExternalTable(true);
    const table = { name: "ext_orders", table_type: "BASE TABLE" };
    if (failure === "denied") vi.mocked(api.listTables).mockRejectedValue(new Error("permission denied"));
    if (failure === "ambiguous") vi.mocked(api.listTables).mockResolvedValue([table, table]);
    if (failure === "generic") vi.mocked(api.listTables).mockResolvedValue([{ ...table, table_type: "TABLE" }]);
    if (failure === "unqualified") vi.mocked(api.listTables).mockResolvedValue([table]);
    if (failure === "timeout") vi.mocked(api.listTables).mockReturnValue(deferred<(typeof table)[]>().promise);
    const query = failure === "unqualified" ? sql.replace("demo.", "") : sql;
    const run = store.executeTabSql(id, query);
    await vi.advanceTimersByTimeAsync(1100);
    expect(api.listTables).toHaveBeenCalledTimes(failure === "unqualified" ? 0 : 1);
    await run;
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2].trim().replace(/;$/, "")).toBe(query);
    expect(tab.queryEditabilityReason).toBe("no-primary-key");
    expect(tab.queryAnalysis).toBeUndefined();
  });

  it.each(["r", "p", "fallback"])("keeps a confirmed keyless PostgreSQL table editable via %s", async (kind) => {
    const { store, id, tab, sql } = setupPostgresExternalTable(true);
    if (kind !== "fallback") vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["amname", "relkind"], rows: [[kind === "r" ? "heap" : null, kind]] });
    vi.mocked(api.listTables).mockResolvedValue([{ name: "ext_orders", table_type: "BASE TABLE" }]);
    vi.mocked(api.executeMulti).mockResolvedValue([{ ...emptyResult(), columns: ["payload", "__DBX_PK_0"], rows: [["order", "42:(0,1):7"]] }]);
    await store.executeTabSql(id, sql);
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.mocked(api.executeMulti).mock.calls[0]?.[2]).toContain(`tableoid::text || ':' || ctid::text || ':' || xmin::text AS "__DBX_PK_0"`);
    expect(api.listTables).toHaveBeenCalledTimes(kind === "fallback" ? 1 : 0);
    expect(tab.tableMeta?.primaryKeys).toEqual(["__DBX_ROWID"]);
    expect(tab.queryAnalysis).toBeDefined();
  });

  it.each([true, false])("keeps a manual MySQL EXECUTE active until its database response (cancel accepted: %s)", async (accepted) => {
    const { store, id, tab } = setupSql("mysql");
    tab.autoCommit = false;
    useConnectionStore().connections[0]!.write_timeout_secs = 30;
    useConnectionStore().connections[0]!.query_timeout_secs = 30;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("mysql-transaction");
    const pending = deferred<Awaited<ReturnType<typeof api.executeInManualTransaction>>>();
    vi.mocked(api.executeInManualTransaction).mockReturnValueOnce(pending.promise);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(accepted);
    const running = store.executeTabSql(id, "EXECUTE archive");
    await vi.advanceTimersByTimeAsync(0);
    const executionId = tab.executionId;
    expect(executionId).toBeTruthy();
    expect(vi.mocked(api.executeInManualTransaction).mock.calls[0]?.[9]).toBe(executionId);
    vi.stubGlobal("window", { setTimeout });
    try {
      expect(await store.cancelTabExecution(id)).toBe(accepted);
      expect(api.cancelQuery).toHaveBeenCalledWith(executionId);
      await vi.advanceTimersByTimeAsync(2500);
      expect(useToast().message.value).toBe(i18n.global.t("contextMenu.tableOperationOutcomeUnknown", { name: tab.title || tab.database }));
    } finally {
      vi.unstubAllGlobals();
    }
    expect(tab.isExecuting).toBe(true);
    expect(tab.executionId).toBe(executionId);
    expect(tab.isCancelling).toBe(false);
    pending.resolve([{ ...emptyResult(), affected_rows: 4 }]);
    await running;
    expect(tab.isExecuting).toBe(false);
    expect(tab.result?.affected_rows).toBe(4);
  });

  it.each([true, false])("publishes a fast MySQL response after accepting a cancel request (success: %s)", async (success) => {
    const { store, id, tab } = setupSql("mysql");
    tab.autoCommit = false;
    vi.mocked(api.beginManualTransaction).mockResolvedValue("mysql-transaction");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([{ ...emptyResult(), affected_rows: 2 }]);
    await store.executeTabSql(id, "UPDATE t SET n = 1");
    const pending = deferred<Awaited<ReturnType<typeof api.executeInManualTransaction>>>();
    vi.mocked(api.executeInManualTransaction).mockReturnValueOnce(pending.promise);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    const running = store.executeTabSql(id, "EXECUTE archive");
    await vi.advanceTimersByTimeAsync(0);
    expect(await store.cancelTabExecution(id)).toBe(true);
    expect(tab.isCancelling).toBe(true);
    if (success) pending.resolve([{ ...emptyResult(), affected_rows: 7 }]);
    else pending.reject(new Error("MySQL statement failed while cancelling"));
    await running;
    await vi.advanceTimersByTimeAsync(2500);
    expect(tab.isExecuting).toBe(false);
    if (success) expect(tab.result?.affected_rows).toBe(7);
    else expect(JSON.stringify(tab.result)).toContain("MySQL statement failed while cancelling");
  });

  function mysqlRollbackResult(transactionOutcome: "rolled_back" | "unknown" = "rolled_back") {
    const error: BackendError = {
      version: 1,
      code: "DBX-TXN-1010",
      messageKey: "backendErrors.transaction.executionFailed",
      messageParams: {},
      source: "legacy_backend",
      operationOutcome: "unknown",
      transactionOutcome,
    };
    return {
      ...emptyResult(),
      columns: ["Error"],
      rows: [["Statement 1 failed: Query execution was interrupted."]],
      error,
      execution_error: true as const,
      manual_transaction_session_ended: true as const,
    };
  }

  it.each([true, false])("preserves the previous MySQL page while reconciling a cancelled offset fetch (transaction ended: %s)", async (ended) => {
    const { store, id, tab } = setupSql("mysql");
    tab.autoCommit = false;
    tab.txnSessionId = "mysql-transaction";
    const sql = "SELECT id FROM archive";
    vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementation(async ({ pagination }) => {
      const pageSql = `${sql} LIMIT ${pagination.limit} OFFSET ${pagination.offset}`;
      return { sqlToExecute: pageSql, pageSql, pageLimit: pagination.limit, pageOffset: pagination.offset, useAgentResultSession: false };
    });
    const firstPage = { ...emptyResult(), columns: ["id"], rows: [[1], [2]], has_more: true };
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([firstPage]);
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const displayed = tab.result;
    expect(displayed?.rows).toEqual([[1], [2]]);
    tab.txnPossiblyDirty = true;
    const pending = deferred<Awaited<ReturnType<typeof api.executeInManualTransaction>>>();
    vi.mocked(api.executeInManualTransaction).mockReturnValueOnce(pending.promise);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    const running = store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 2 }, preservePageOnFailure: true, preserveResultDuringExecution: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(api.executeInManualTransaction).mock.calls[1]?.[9]).toBe(tab.executionId);
    expect(await store.cancelTabExecution(id)).toBe(true);
    pending.resolve([ended ? mysqlRollbackResult() : { ...firstPage, rows: [[3], [4]] }]);
    expect(await running).toBe(false);
    expect(tab.result).toBe(displayed);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(tab.txnSessionId).toBe(ended ? undefined : "mysql-transaction");
    expect(!!tab.txnPossiblyDirty).toBe(!ended);
    if (ended) expect(tab.txnNotice).toContain(i18n.global.t("toolbar.txnRollbackConfirmed"));
    else expect(tab.txnNotice).toBeUndefined();
  });

  it.each([true, false])("clears only the timed-out MySQL session after a late rollback (replaced: %s)", async (replaced) => {
    const { store, id, tab } = setupSql("mysql");
    tab.autoCommit = false;
    tab.txnSessionId = "mysql-transaction";
    tab.txnPossiblyDirty = true;
    const pending = deferred<Awaited<ReturnType<typeof api.executeInManualTransaction>>>();
    vi.mocked(api.executeInManualTransaction).mockReturnValueOnce(pending.promise);
    vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    const running = store.executeTabSql(id, "SELECT id FROM archive");
    await vi.advanceTimersByTimeAsync(0);
    const executionId = tab.executionId;
    await vi.advanceTimersByTimeAsync(1200);
    await running;
    expect(api.cancelQuery).toHaveBeenCalledWith(executionId);
    expect(tab.txnSessionId).toBe("mysql-transaction");
    const displayed = tab.result;
    if (replaced) tab.txnSessionId = "replacement";
    pending.resolve([{ ...emptyResult(), affected_rows: 1, manual_transaction_session_ended: true }, mysqlRollbackResult("unknown")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.result).toBe(displayed);
    expect(tab.txnSessionId).toBe(replaced ? "replacement" : undefined);
    expect(!!tab.txnPossiblyDirty).toBe(replaced);
    expect(tab.txnNotice).toBe(replaced ? undefined : i18n.global.t("backendErrors.transaction.rollbackFailed"));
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

  it("shows Oracle procedure errors when execution returns only an informational warning", async () => {
    const { store, id, tab } = setupSql("oracle");
    tab.sql = "CREATE OR REPLACE PROCEDURE APP.P_TEST AS\nBEGIN\n  missing_proc;\nEND;";
    tab.objectSource = { schema: "APP", name: "P_TEST", objectType: "PROCEDURE" };
    const message = "The execution is complete, but with warnings";
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...emptyResult(), messages: [{ severity: "INFO", message }] }]);
    vi.mocked(api.executeQuery).mockResolvedValue({ ...emptyResult(), columns: ["ATTRIBUTE", "LINE", "POSITION", "TEXT"], rows: [["ERROR", 3, 3, "PLS-00201: missing_proc"]] });
    await store.executeTabSql(id, tab.sql);
    expect(tab.result?.messages?.[0].message).toBe(message);
    expect(tab.objectSourceCompileErrors?.messages).toContainEqual(expect.objectContaining({ line: 3, position: 3, text: "PLS-00201: missing_proc" }));
    expect(firstCompilerErrorPosition(tab.objectSourceCompileErrors)).toEqual({ line: 3, column: 3 });
    expect(tab.editorRevealRequest).toBeUndefined();
    expect(tab.uiState).toMatchObject({ activeOutputView: "messages", resultPaneOpen: true });
    expect(api.executeQuery).toHaveBeenCalledWith("original", "db", expect.stringContaining("OWNER = 'APP' AND NAME = 'P_TEST' AND TYPE = 'PROCEDURE'"), undefined, expect.any(String), expect.objectContaining({ clientSessionId: expect.any(String) }));
    vi.mocked(api.executeMulti).mockResolvedValueOnce([emptyResult()]);
    await store.executeTabSql(id, tab.sql);
    expect(tab.objectSourceCompileErrors).toBeUndefined();
    expect(api.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("opens the first real OceanBase error in the selected statement, preserving a warning", async () => {
    const { store, id, tab } = setupSql("oceanbase-oracle");
    const prefix = "select 1 from dual;\n\n";
    const ddl = 'CREATE OR REPLACE PROCEDURE "Owner"."P\'1" AS\nBEGIN\n' + "  NULL;\n".repeat(486) + "   missing_proc;\n   other_proc;\nEND;";
    tab.sql = prefix + ddl;
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...emptyResult(), messages: [{ severity: "INFO", message: "The execution is complete, but with warnings" }] }]);
    vi.mocked(api.executeQuery).mockResolvedValueOnce({
      ...emptyResult(),
      columns: ["ATTRIBUTE", "LINE", "POSITION", "TEXT"],
      rows: [
        ["WARNING", 2, 1, "earlier warning"],
        ["ERROR", 490, 4, "second error"],
        ["ERROR", "489", "4", "OBE-00942: table or view does not exist"],
      ],
    });
    await store.executeTabSql(id, ddl, { sourceOffset: prefix.length });
    expect(firstCompilerErrorPosition(tab.objectSourceCompileErrors)).toEqual({ line: 491, column: 4 });
    expect(tab.objectSourceCompileErrors?.messages.map((message) => message.line)).toEqual([491, 492, 4]);
    expect(vi.mocked(api.executeQuery).mock.calls[0]?.[2]).toContain("OWNER = 'Owner' AND NAME = 'P''1'");
    store.updateSql(id, tab.sql + "\n");
    expect(tab.objectSourceCompileErrors).toBeUndefined();
  });

  it("uses Oracle's thrown compiler detail without reading the dictionary again", async () => {
    const { store, id, tab } = setupSql("oracle");
    tab.sql = "CREATE OR REPLACE PROCEDURE P AS\nBEGIN\n  missing_proc;\nEND;";
    vi.mocked(api.executeMulti).mockRejectedValueOnce(new Error("ORA-24344: PROCEDURE APP.P was created with compilation errors:\nLine 3, column 3: PLS-00201: missing_proc"));
    await store.executeTabSql(id, tab.sql);
    expect(firstCompilerErrorPosition(tab.objectSourceCompileErrors)).toEqual({ line: 3, column: 3 });
    expect(tab.result?.execution_error).toBe(true);
    expect(api.executeQuery).not.toHaveBeenCalled();
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("keeps %s diagnostic failures outside the user's manual transaction", async (engine) => {
    const { store, id, tab } = setupSql(engine);
    tab.autoCommit = false;
    tab.sql = "CREATE OR REPLACE PROCEDURE APP.P AS BEGIN NULL; END;";
    const message = "The execution is complete, but with warnings";
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([{ ...emptyResult(), messages: [{ severity: "INFO", message }] }]);
    vi.mocked(api.executeQuery).mockRejectedValueOnce(new Error("no dictionary access"));
    await store.executeTabSql(id, tab.sql);
    expect(api.executeInManualTransaction).toHaveBeenCalledTimes(1);
    expect(api.executeQuery).toHaveBeenCalledWith("original", "db", expect.stringContaining("OWNER = 'APP'"), undefined, expect.any(String), expect.objectContaining({ clientSessionId: undefined }));
    expect(tab.txnSessionId).toBe("txn");
    expect(tab.result?.messages?.[0].message).toBe(message);
    expect(tab.objectSourceCompileErrors).toBeUndefined();
  });

  it("does not substitute a different session's current schema for an unqualified manual DDL", async () => {
    const { store, id, tab } = setupSql("oracle");
    tab.autoCommit = false;
    tab.sql = "CREATE OR REPLACE PROCEDURE P AS BEGIN NULL; END;";
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn");
    vi.mocked(api.executeInManualTransaction).mockResolvedValueOnce([{ ...emptyResult(), messages: [{ severity: "INFO", message: "The execution is complete, but with warnings" }] }]);
    await store.executeTabSql(id, tab.sql);
    expect(api.executeInManualTransaction).toHaveBeenCalledTimes(1);
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(tab.objectSourceCompileErrors).toBeUndefined();
  });

  it.each(["failed", "acknowledged"])("retains a completed DDL result when diagnostic cancellation is %s", async (outcome) => {
    const { store, id, tab } = setupSql("oceanbase-oracle");
    tab.sql = "CREATE PROCEDURE APP.P AS BEGIN NULL; END;";
    const started = deferred<void>();
    const read = deferred<Awaited<ReturnType<typeof api.executeQuery>>>();
    const message = "The execution is complete, but with warnings";
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...emptyResult(), messages: [{ severity: "INFO", message }] }]);
    vi.mocked(api.executeQuery).mockImplementationOnce(() => {
      started.resolve();
      return read.promise;
    });
    if (outcome === "failed") vi.mocked(api.cancelQuery).mockRejectedValueOnce(new Error("cancel failed"));
    else vi.mocked(api.cancelQuery).mockResolvedValueOnce(true);
    const running = store.executeTabSql(id, tab.sql);
    await started.promise;
    const completed = tab.result;
    await store.cancelTabExecution(id);
    await vi.advanceTimersByTimeAsync(2100);
    read.resolve({ ...emptyResult(), columns: ["ATTRIBUTE", "LINE", "POSITION", "TEXT"], rows: [["ERROR", 1, 1, "late error"]] });
    await running;
    expect(api.cancelQuery).toHaveBeenCalledTimes(1);
    expect(tab.result).toBe(completed);
    expect(tab.result?.messages?.[0].message).toBe(message);
    expect(tab.objectSourceCompileErrors).toBeUndefined();
    expect(tab.isExecuting).toBe(false);
  });

  it("keeps the original result if a diagnostic read fails and never replays DDL", async () => {
    const { store, id, tab } = setupSql("oceanbase-oracle");
    tab.sql = "CREATE PROCEDURE P AS BEGIN NULL; END;";
    const message = "The execution is complete, but with warnings";
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...emptyResult(), messages: [{ severity: "INFO", message }] }]);
    vi.mocked(api.executeQuery).mockRejectedValueOnce(new Error("no access"));
    await store.executeTabSql(id, tab.sql);
    expect(tab.result?.messages?.[0].message).toBe(message);
    expect(api.executeMulti).toHaveBeenCalledTimes(1);
    expect(api.executeQuery).toHaveBeenCalledTimes(1);
    expect(tab.objectSourceCompileErrors).toBeUndefined();
  });

  it("discards a late diagnostic after the editor changed and was restored", async () => {
    const { store, id, tab } = setupSql("oceanbase-oracle");
    tab.sql = "CREATE PROCEDURE P AS BEGIN NULL; END;";
    vi.mocked(api.executeMulti).mockResolvedValueOnce([emptyResult()]);
    vi.mocked(api.executeQuery).mockImplementationOnce(async () => {
      const original = tab.sql;
      store.updateSql(id, "");
      store.updateSql(id, original);
      return { ...emptyResult(), rows: [["ERROR", 1, 1, "old"]] };
    });
    await store.executeTabSql(id, tab.sql);
    expect(api.executeQuery).toHaveBeenCalledTimes(1);
    expect(tab.editorRevealRequest).toBeUndefined();
    expect(tab.objectSourceCompileErrors).toBeUndefined();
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

  it("collects a large export page and its tail without expanding rows into call arguments", async () => {
    const { store, id, tab } = setupSql("postgres");
    const sql = "SELECT id FROM export_rows ORDER BY id";
    const size = 500_000;
    tab.sql = sql;
    tab.lastExecutedSql = sql;
    tab.result = { ...emptyResult(), columns: ["id"], rows: [[0]], has_more: true, sourceStatementSql: sql, query_base_sql: sql };
    tab.results = [tab.result];
    tab.resultPageLimit = size;
    vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementation(async ({ pagination }) => ({
      sqlToExecute: `${sql} LIMIT ${pagination.limit} OFFSET ${pagination.offset}`,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: false,
    }));
    vi.mocked(api.executeMulti)
      .mockResolvedValueOnce([{ ...emptyResult(), columns: ["id"], rows: Array.from({ length: size }, (_, index) => [index]) }])
      .mockResolvedValueOnce([{ ...emptyResult(), columns: ["id"], rows: [[size]] }]);

    const exported = await store.fetchTabResultForExport(id, undefined, true);

    expect(exported?.rows).toHaveLength(size + 1);
    expect(exported?.rows[0]).toEqual([0]);
    expect(exported?.rows.slice(-2)).toEqual([[size - 1], [size]]);
    expect(api.executeMulti).toHaveBeenCalledTimes(2);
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
