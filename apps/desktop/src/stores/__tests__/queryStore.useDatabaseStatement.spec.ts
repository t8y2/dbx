import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import type { QueryResult } from "@/types/database";

const mocks = vi.hoisted(() => ({
  executeMulti: vi.fn(),
  executeQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  cancelQuery: vi.fn(),
  saveOpenTabsState: vi.fn(),
  preparePaginationPlan: vi.fn(),
  getConfig: vi.fn(),
  ensureConnected: vi.fn(),
  reportTransaction: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  executeMulti: mocks.executeMulti,
  executeQuery: mocks.executeQuery,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  cancelQuery: mocks.cancelQuery,
  saveOpenTabsState: mocks.saveOpenTabsState,
  prepareQueryPaginationExecutionPlan: mocks.preparePaginationPlan,
}));

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/tabs/tabWindowOwnership", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabWindowOwnership")>()),
  reportTabWindowTransactionState: mocks.reportTransaction,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: mocks.getConfig,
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
const lostSessionError = {
  version: 1,
  source: "legacyBackend",
  origin: { subsystem: "backend", adapter: "legacy" },
  code: "DBX-LEGACY-0001",
  messageKey: "backendErrors.legacy",
  messageParams: {},
  operationOutcome: "unknown",
  detail: "MYSQL_CLIENT_SESSION_LOST: The original MySQL session was lost. This statement was not executed.",
};
const nativeSqlError = {
  version: 1,
  source: "jdbcAgent",
  origin: { subsystem: "database", adapter: "native" },
  code: "DBX-JDBC-4001",
  messageKey: "backendErrors.jdbc.sqlFailed",
  messageParams: { stage: "execute" },
  operationOutcome: "unknown",
  detail: "Server error: ERROR 1146 (42S02): Table 'dbx.missing' doesn't exist",
};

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
    mocks.executeMulti.mockResolvedValue([okResult]);
    mocks.executeQuery.mockResolvedValue(okResult);
    mocks.closeClientConnectionSession.mockResolvedValue(true);
    mocks.cancelQuery.mockResolvedValue(true);
    mocks.saveOpenTabsState.mockResolvedValue(undefined);
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.reportTransaction.mockResolvedValue("idle");
    mocks.preparePaginationPlan.mockImplementation(async (options: { sql: string }) => ({ sqlToExecute: options.sql }));
  });

  it("follows a successful USE statement in the tab's database", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "dbx", "Query", "query");
    mocks.executeMulti.mockResolvedValue([{ ...okResult, auto_commit_open_transaction: false }]);

    await store.executeTabSql(tabId, "USE dbx_dup;");

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(store.tabs.find((tab) => tab.id === tabId)?.database).toBe("dbx_dup");
    expect(mocks.closeClientConnectionSession).not.toHaveBeenCalled();
    await store.executeTabSql(tabId, "SET @probe = 12345;");
    await store.executeTabSql(tabId, "SELECT @probe;");
    expect(mocks.executeMulti.mock.calls.map((call) => call[1])).toEqual(["dbx", "dbx_dup", "dbx_dup"]);
    expect(new Set(mocks.executeMulti.mock.calls.map((call) => call[5].clientSessionId)).size).toBe(1);
  });

  it("keeps the tab on its database when the USE statement fails", async () => {
    mocks.executeMulti.mockResolvedValue([{ ...okResult, execution_error: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "dbx", "Query", "query");

    await store.executeTabSql(tabId, "USE missing_db;");

    expect(store.tabs.find((tab) => tab.id === tabId)?.database).toBe("dbx");
  });

  it("keeps the workspace open until MySQL reports whether the running script opened a transaction", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    let finish!: (result: QueryResult[]) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise<QueryResult[]>((resolve) => {
        finish = resolve;
      }),
    );
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const running = store.executeTabSql(id, "START TRANSACTION");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledOnce());
    expect(await store.settleWorkspaceTransactions()).toBe(false);
    expect(store.hasPendingWorkspaceTransaction()).toBe(true);
    finish([{ ...okResult, auto_commit_open_transaction: true }]);
    await running;
    expect(store.hasPendingWorkspaceTransaction()).toBe(true);
  });

  it("guards a moved MySQL tab before dispatch and clears the guard only from the backend receipt", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    let arm!: () => void;
    mocks.reportTransaction.mockImplementationOnce(
      () =>
        new Promise<"idle">((resolve) => {
          arm = () => resolve("idle");
        }),
    );
    let finish!: (results: QueryResult[]) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    const running = store.executeTabSql(id, "START TRANSACTION");
    await vi.waitFor(() => expect(mocks.reportTransaction).toHaveBeenCalledExactlyOnceWith(id, "inFlight"));
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    arm();
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledOnce());
    expect(mocks.reportTransaction).toHaveBeenCalledTimes(1);
    finish([{ ...okResult, auto_commit_open_transaction: false }]);
    await running;
    await vi.waitFor(() =>
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [id, "inFlight"],
        [id, "idle"],
      ]),
    );
  });

  it("keeps a transaction when a business error quotes the lost-session marker and final status says it is open", async () => {
    mocks.executeMulti.mockResolvedValueOnce([
      {
        ...okResult,
        execution_error: true,
        columns: ["Error"],
        rows: [["Server error: `ERROR 1644 (45000): MYSQL_CLIENT_SESSION_LOST: custom SQL message`"]],
        auto_commit_open_transaction: true,
      },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.autoCommitOpenTransaction = true;
    store.reserveTabWindowTransfer([tab])?.();

    await store.executeTabSql(id, "CALL failing_procedure()");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    expect(mocks.reportTransaction).not.toHaveBeenCalledWith(id, "idle");
  });

  it("does not treat native SQL error detail as a lost-session envelope without a final receipt", async () => {
    mocks.executeMulti.mockRejectedValueOnce({
      ...lostSessionError,
      source: "jdbcAgent",
      origin: { subsystem: "database", adapter: "native" },
      code: "DBX-JDBC-4001",
      messageKey: "backendErrors.jdbc.sqlFailed",
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.autoCommitOpenTransaction = true;
    store.reserveTabWindowTransfer([tab])?.();

    await store.executeTabSql(id, "SIGNAL SQLSTATE '45000'");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    expect(mocks.reportTransaction).toHaveBeenCalledExactlyOnceWith(id, "inFlight");
  });

  it("never dispatches a moved tab's SQL when the desktop guard cannot be armed", async () => {
    mocks.reportTransaction.mockRejectedValueOnce(new Error("IPC interrupted"));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();

    await store.executeTabSql(id, "START TRANSACTION");
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.result?.execution_error).toBe(true);
  });

  it("restores the previous guard if the toolbar target changes before SQL dispatch", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    let arm!: () => void;
    mocks.reportTransaction.mockImplementationOnce(
      () =>
        new Promise<"idle">((resolve) => {
          arm = () => resolve("idle");
        }),
    );

    const running = store.executeTabSql(id, "START TRANSACTION");
    await vi.waitFor(() => expect(mocks.reportTransaction).toHaveBeenCalledExactlyOnceWith(id, "inFlight"));
    expect(store.updateDatabase(id, "latest_database")).toBe(true);
    arm();
    expect(await running).toBe(false);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [id, "inFlight"],
        [id, "idle"],
      ]),
    );
  });

  it.each([false, true])("keeps the MySQL transaction receipt after Stop clears displayed execution (cancel acknowledged=%s)", async (acknowledged) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.cancelQuery.mockResolvedValueOnce(acknowledged);
    let finish!: (result: QueryResult[]) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    vi.useFakeTimers();
    try {
      const running = store.executeTabSql(id, "START TRANSACTION");
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.executeMulti).toHaveBeenCalledOnce();
      expect(await store.cancelTabExecution(id)).toBe(acknowledged);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(tab.executionId).toBeUndefined();
      expect(await store.settleWorkspaceTransactions()).toBe(false);
      expect(await store.executeTabSql(id, "COMMIT")).toBe(false);
      expect(mocks.executeMulti).toHaveBeenCalledOnce();
      finish([{ ...okResult, auto_commit_open_transaction: true }]);
      expect(await running).toBe(false);
      expect(tab.autoCommitOpenTransaction).toBe(true);
      expect(tab.result?.auto_commit_open_transaction).toBeUndefined();
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [id, "inFlight"],
        [id, "open"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("undoes the guard if Stop clears the displayed execution before SQL can be dispatched", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    let arm!: () => void;
    let completeUndo!: () => void;
    mocks.reportTransaction
      .mockImplementationOnce(
        () =>
          new Promise<"idle">((resolve) => {
            arm = () => resolve("idle");
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<"inFlight">((resolve) => {
            completeUndo = () => resolve("inFlight");
          }),
      );
    mocks.cancelQuery.mockResolvedValueOnce(false);
    const running = store.executeTabSql(id, "START TRANSACTION");
    await vi.waitFor(() => expect(mocks.reportTransaction).toHaveBeenCalledExactlyOnceWith(id, "inFlight"));
    expect(await store.cancelTabExecution(id)).toBe(false);
    expect(tab.executionId).toBeUndefined();
    expect(await store.executeTabSql(id, "START TRANSACTION")).toBe(false);
    arm();
    await vi.waitFor(() =>
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [id, "inFlight"],
        [id, "idle"],
      ]),
    );
    expect(await store.executeTabSql(id, "START TRANSACTION")).toBe(false);
    completeUndo();
    expect(await running).toBe(false);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });

  it.each(["connection", "client", "client prefixed with a BOM"] as const)("does not apply a transaction receipt from a different MySQL %s", async (different) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    tab.autoCommitOpenTransaction = true;
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, auto_commit_open_transaction: false }]);

    const foreignClientId = different === "client" ? "other-client" : `\uFEFF${id}`;
    await store.executeTabSql(id, "SELECT 1", different === "connection" ? { executionTarget: { connectionId: "mysql-other", database: "dbx" } } : { pagination: { limit: 100, offset: 0, clientSessionId: foreignClientId } });
    expect(mocks.executeMulti).toHaveBeenCalledOnce();
    expect(tab.autoCommitOpenTransaction).toBe(true);
    expect(mocks.reportTransaction).not.toHaveBeenCalled();
  });

  it("adopts the physical session receipt from a frozen target and keeps the visible database", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "visible_database", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, auto_commit_open_transaction: true }]);

    await store.executeTabSql(id, "USE another_database", { executionTarget: { connectionId: "mysql-1", database: "frozen_database" } });
    expect(mocks.executeMulti.mock.calls[0]?.slice(0, 2)).toEqual(["mysql-1", "frozen_database"]);
    expect(tab.database).toBe("visible_database");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    expect(mocks.reportTransaction.mock.calls).toEqual([
      [id, "inFlight"],
      [id, "open"],
    ]);
  });

  it.each([" ", "\u0085"])("matches the tab's client ID using the native workload pool's normalization (padding=%j)", async (padding) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, auto_commit_open_transaction: false }]);

    const clientSessionId = `${padding}${id}${padding}`;
    await store.executeTabSql(id, "SELECT 1", { pagination: { limit: 100, offset: 0, clientSessionId } });
    expect(mocks.executeMulti.mock.calls[0]?.[5].clientSessionId).toBe(clientSessionId);
    expect(mocks.reportTransaction.mock.calls).toEqual([
      [id, "inFlight"],
      [id, "idle"],
    ]);
  });

  it("keeps the workspace open if a stopped MySQL request gives no transaction receipt", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.cancelQuery.mockResolvedValueOnce(false);
    let finish!: (result: QueryResult[]) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const running = store.executeTabSql(id, "START TRANSACTION");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledOnce());
    expect(await store.cancelTabExecution(id)).toBe(false);
    finish([okResult]);
    expect(await running).toBe(false);
    expect(tab.txnStatus).toBe("unknown");
    expect(await store.settleWorkspaceTransactions()).toBe(false);
    expect(mocks.reportTransaction).toHaveBeenCalledExactlyOnceWith(id, "inFlight");
  });

  it.each(["commit", "rollback"] as const)("settles a preserved explicit transaction on its original client before closing the workspace (%s)", async (choice) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useTransactionChoiceStore } = await import("@/stores/transactionChoiceStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, auto_commit_open_transaction: true }]);
    await store.executeTabSql(id, "START TRANSACTION");
    const cancel = store.settleWorkspaceTransactions();
    useTransactionChoiceStore().choose("cancel");
    expect(await cancel).toBe(false);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    const close = store.settleWorkspaceTransactions();
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, auto_commit_open_transaction: false }]);
    useTransactionChoiceStore().choose(choice);
    expect(await close).toBe(true);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
    const [start, end] = mocks.executeMulti.mock.calls;
    expect(end[2]).toBe(choice.toUpperCase());
    expect(end[5].clientSessionId).toBe(start[5].clientSessionId);
  });

  it("allows a new choice after a late MySQL receipt confirms the first commit never started", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useTransactionChoiceStore } = await import("@/stores/transactionChoiceStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.autoCommitOpenTransaction = true;
    let rejectReceipt!: (reason: unknown) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectReceipt = reject;
      }),
    );
    vi.useFakeTimers();
    try {
      const pending = store.settleWorkspaceTransactions();
      useTransactionChoiceStore().choose("commit");
      await vi.advanceTimersByTimeAsync(3000);
      expect(await pending).toBe(false);
      expect(tab.txnStatus).toBe("unknown");
      rejectReceipt({ version: 1, source: "legacyBackend", code: "DBX-TXN-1008", messageKey: "backendErrors.transaction.controlConflict", messageParams: {}, operationOutcome: "not_started" });
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.txnStatus).toBeUndefined();
      expect(tab.autoCommitOpenTransaction).toBe(true);
      const retry = store.settleWorkspaceTransactions();
      expect(useTransactionChoiceStore().pending).toBeTruthy();
      useTransactionChoiceStore().choose("cancel");
      expect(await retry).toBe(false);
      expect(mocks.executeMulti).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps tracking a timed-out MySQL write until the server reports the explicit transaction", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useTransactionChoiceStore } = await import("@/stores/transactionChoiceStore");
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql", write_timeout_secs: 1 });
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    let finish!: (rows: QueryResult[]) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise<QueryResult[]>((resolve) => {
        finish = resolve;
      }),
    );
    vi.useFakeTimers();
    try {
      const running = store.executeTabSql(id, "START TRANSACTION");
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.executeMulti).toHaveBeenCalledOnce();
      expect(store.updateDatabase(id, "latest_database")).toBe(true);
      await vi.advanceTimersByTimeAsync(1200);
      await running;
      expect(store.tabs.find((tab) => tab.id === id)?.isExecuting).toBe(false);
      expect(await store.settleWorkspaceTransactions()).toBe(false);
      expect(await store.executeTabSql(id, "DELETE FROM demo")).toBe(false);
      finish([{ ...okResult, auto_commit_open_transaction: true }]);
      await vi.advanceTimersByTimeAsync(0);
      const closing = store.settleWorkspaceTransactions();
      expect(useTransactionChoiceStore().pending).toBeTruthy();
      useTransactionChoiceStore().choose("cancel");
      expect(await closing).toBe(false);
      expect(mocks.executeMulti).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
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

  it.each([lostSessionError, { ...lostSessionError, mysqlSessionState: "lost" }])("clears the old transaction on an authoritative lost-session envelope", async (error) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === tabId)!;
    tab.autoCommitOpenTransaction = true;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.executeMulti.mockRejectedValue(new BackendErrorException(error));
    await store.executeTabSql(tabId, "COMMIT;");
    expect(tab.autoCommitOpenTransaction).toBe(false);
    expect(tab.result?.execution_error).toBe(true);
    expect(JSON.stringify(tab.result?.rows)).toContain("MYSQL_CLIENT_SESSION_LOST");
    await vi.waitFor(() =>
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [tabId, "inFlight"],
        [tabId, "idle"],
      ]),
    );
  });

  it.each(["idle", "open"] as const)("uses a verified %s session receipt on a rejected native statement", async (mysqlSessionState) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.executeMulti.mockRejectedValueOnce(new BackendErrorException({ ...nativeSqlError, mysqlSessionState }));

    await store.executeTabSql(id, "SELECT * FROM missing");
    expect(tab.result?.execution_error).toBe(true);
    expect(JSON.stringify(tab.result?.rows)).toContain("Table 'dbx.missing' doesn't exist");
    expect(tab.autoCommitOpenTransaction).toBe(mysqlSessionState === "open");
    expect(store.hasPendingWorkspaceTransaction()).toBe(mysqlSessionState === "open");
    expect(mocks.reportTransaction.mock.calls).toEqual([
      [id, "inFlight"],
      [id, mysqlSessionState],
    ]);
  });

  it.each(["navicat_mysql", "sqlyog_mysql"] as const)("clears the guard after the %s backend reports a stateless request", async (protocol) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql", transport_layers: [{ type: "http_tunnel", id: "tunnel-1", protocol }] });
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.executeMulti.mockResolvedValueOnce([{ ...okResult, mysql_session_state: "no_session" }]);

    await store.executeTabSql(id, "SELECT 1");
    expect(tab.txnStatus).toBeUndefined();
    expect(store.hasPendingWorkspaceTransaction()).toBe(false);
    expect(mocks.reportTransaction.mock.calls).toEqual([
      [id, "inFlight"],
      [id, "idle"],
    ]);
  });

  it.each([
    { label: "unknown transport result", error: new Error("Backend request failed") },
    {
      label: "checkout failure before dispatch",
      error: new BackendErrorException({ ...nativeSqlError, code: "DBX-JDBC-2001", messageKey: "backendErrors.jdbc.operationTimedOut", operationOutcome: "not_started" }),
    },
  ])("keeps the workspace and tab guarded after $label", async ({ error }) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.executeMulti.mockRejectedValueOnce(error);

    await store.executeTabSql(id, "START TRANSACTION");
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.txnStatus).toBe("unknown");
    expect(store.hasPendingWorkspaceTransaction()).toBe(true);
    expect(await store.settleWorkspaceTransactions()).toBe(false);
    expect(mocks.reportTransaction).toHaveBeenCalledExactlyOnceWith(id, "inFlight");
  });

  it("restores the open guard when the backend rejects before dispatch", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.autoCommitOpenTransaction = true;
    store.reserveTabWindowTransfer([tab])?.();
    mocks.reportTransaction.mockResolvedValueOnce("open");
    mocks.executeMulti.mockRejectedValueOnce({ ...nativeSqlError, mysqlSessionState: "not_started" });

    await store.executeTabSql(id, "COMMIT");
    expect(tab.autoCommitOpenTransaction).toBe(true);
    expect(tab.txnStatus).toBeUndefined();
    expect(mocks.reportTransaction.mock.calls).toEqual([
      [id, "inFlight"],
      [id, "open"],
    ]);
  });

  it("clears the lost transaction without publishing errors to the new toolbar target", async () => {
    let reject!: (error: unknown) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.autoCommitOpenTransaction = true;
    const pending = store.executeTabSql(id, "COMMIT");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalled());
    expect(store.updateDatabase(id, "new_database")).toBe(true);
    reject(lostSessionError);
    expect(await pending).toBe(false);
    expect(tab.autoCommitOpenTransaction).toBe(false);
    expect(tab.result).toBeUndefined();
  });

  it.each([false, true])("does not clear a newer transaction when the previous physical session reports back (throws=%s)", async (throws) => {
    let finish!: (results: QueryResult[]) => void;
    let reject!: (error: unknown) => void;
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
    store.releaseConnectionTabs("mysql-1");
    tab.autoCommitOpenTransaction = true;
    if (throws) reject(lostSessionError);
    else finish([{ ...okResult, auto_commit_open_transaction: false }]);
    await pending;
    expect(tab.autoCommitOpenTransaction).toBe(true);
  });

  it.each([
    { sql: "USE earlier_database", wasOpen: true, isOpen: false },
    { sql: "START TRANSACTION", wasOpen: false, isOpen: true },
    { sql: "COMMIT", wasOpen: true, isOpen: false },
  ])("applies the $sql transaction receipt without overwriting the newer toolbar target", async ({ sql, wasOpen, isOpen }) => {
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
    tab.autoCommitOpenTransaction = wasOpen;
    const pending = store.executeTabSql(id, sql);
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalled());
    store.updateDatabase(id, "latest_database");
    finish([{ ...okResult, columns: ["stale"], rows: [[123]], auto_commit_open_transaction: isOpen }]);
    expect(await pending).toBe(false);
    expect(tab.database).toBe("latest_database");
    expect(tab.result).toBeUndefined();
    expect(tab.autoCommitOpenTransaction).toBe(isOpen);
    expect(mocks.closeClientConnectionSession).not.toHaveBeenCalled();
  });

  it("ignores a transaction receipt after the tab's MySQL session is replaced", async () => {
    let finish!: (results: QueryResult[]) => void;
    mocks.executeMulti.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "dbx", "Query", "query");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    tab.autoCommitOpenTransaction = false;
    const pending = store.executeTabSql(id, "START TRANSACTION");
    await vi.waitFor(() => expect(mocks.executeMulti).toHaveBeenCalledOnce());
    // Disconnecting resets the session without replacing the tab or logical client ID.
    store.releaseConnectionTabs("mysql-1");
    expect(mocks.closeClientConnectionSession).toHaveBeenCalledWith("mysql-1", "dbx", id);
    finish([{ ...okResult, auto_commit_open_transaction: true }]);
    expect(await pending).toBe(false);
    expect(tab.autoCommitOpenTransaction).toBe(false);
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
