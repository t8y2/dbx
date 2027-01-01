import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref, computed } from "vue";
import type { QueryTab } from "@/types/database";
import { createManualTransactions } from "../query/manualTransactions";
import { recordTransactionSql, transactionHistory } from "../query/manualTransactionHistory";

const api = vi.hoisted(() => ({
  add: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: api.add }) }));
vi.mock("@/stores/routineExecutionStore", () => ({ useRoutineExecutionStore: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => ({ db_type: "mysql" }) }) }));

function setup(session = "private-handle") {
  const tabs = ref<QueryTab[]>([{ id: "tab", mode: "query", connectionId: "conn", database: "db", autoCommit: false, txnSessionId: session, result: { manual_transaction_session_id: session } } as QueryTab]);
  const tab = tabs.value[0]!;
  const transactions = createManualTransactions({ tabs, defaultAutoCommitForDbTypeWithSetting: () => false, executeCurrentSql: vi.fn(), flushTransactionIndexRefresh: vi.fn(), discardTransactionIndexRefresh: vi.fn() });
  const record = (...sql: string[]) =>
    recordTransactionSql(
      tab,
      tab,
      "example",
      sql.map((sql) => ({ sql })),
    );
  return { tab, transactions, record };
}

describe("SQL editor manual transaction history", () => {
  beforeEach(() => vi.resetAllMocks());
  it("tracks actual statements, not result sets, with a searchable, non-executable commit receipt", async () => {
    const { tab, record, transactions } = setup();
    const count = computed(() => transactionHistory(tab)?.count);
    expect(count.value).toBeUndefined();
    const first = record("update a", "update b");
    expect(count.value).toBe(2);
    expect(record("update c")).toEqual(first);
    expect(count.value).toBe(3);
    expect(transactionHistory(tab)?.statements).toEqual(["update a", "update b", "update c"]);
    expect(first?.target).toMatch(/^Tx:[0-9a-f-]{36}$/);
    await transactions.commitTransaction(tab.id);
    expect(api.add).toHaveBeenCalledWith(expect.objectContaining({ target: first?.target, operation: "COMMIT", sql: "-- COMMIT " + first!.target, connection_id: "conn", database: "db" }));
    expect(JSON.stringify(api.add.mock.calls)).not.toContain("private-handle");
    expect(count.value).toBeUndefined();
  });
  it("keeps a detached rollback associated with the old session", async () => {
    const { tab, record, transactions } = setup();
    const first = record("old");
    const pending = transactions.rollbackTransaction(tab.id);
    tab.txnSessionId = "new";
    tab.database = "newdb";
    expect(record("stale")).toBeUndefined();
    tab.result!.manual_transaction_session_id = "new";
    const next = record("second");
    await pending;
    expect(api.add).toHaveBeenCalledWith(expect.objectContaining({ target: first?.target, operation: "ROLLBACK", database: "db" }));
    expect(transactionHistory(tab)?.target).toBe(next?.target);
    expect(first?.target).not.toEqual(next?.target);
  });
  it("never reports success when a commit receipt was lost", async () => {
    const { record, transactions } = setup();
    record("update x");
    api.commitManualTransaction.mockRejectedValueOnce(new Error("offline"));
    await expect(transactions.commitTransaction("tab")).rejects.toThrow("offline");
    expect(api.add).not.toHaveBeenCalled();
  });
  it("excludes auto commit, undispatched requests and statements after a failure", () => {
    const { tab, record } = setup();
    tab.autoCommit = true;
    expect(record("auto")).toBeUndefined();
    tab.autoCommit = false;
    tab.result!.manual_transaction_no_statement = true;
    expect(record("empty")).toBeUndefined();
    tab.result!.manual_transaction_no_statement = undefined;
    tab.result!.execution_error = true;
    tab.result!.statement_index = 1;
    record("one", "failed", "never sent");
    expect(transactionHistory(tab)?.statements).toEqual(["one", "failed"]);
  });
  it.each(["unknown", "rolled_back"] as const)("links detached failed statements and respects a %s rollback outcome", (transactionOutcome) => {
    const { tab, record } = setup();
    const first = record("update a");
    tab.txnSessionId = undefined;
    Object.assign(tab.result!, { manual_transaction_session_ended: true, execution_error: true, statement_index: 1, error: { transactionOutcome } });
    expect(record("insert b", "failed", "commit")?.target).toBe(first?.target);
    expect(transactionHistory(tab)).toBeUndefined();
    if (transactionOutcome === "rolled_back") expect(api.add).toHaveBeenCalledWith(expect.objectContaining({ target: first?.target, operation: "ROLLBACK" }));
    else expect(api.add).not.toHaveBeenCalled();
  });
  it("splits explicit transaction boundaries in a persistent session without treating a savepoint as a finish", () => {
    const { tab, record } = setup();
    const first = record("update a");
    expect(record("ROLLBACK TO SAVEPOINT here")?.target).toBe(first?.target);
    const next = recordTransactionSql(tab, tab, "example", [
      { sql: "/* noted */ COMMIT WORK;", from: 0 },
      { sql: "update b", from: 25 },
    ]);
    expect(next?.boundaries).toEqual([{ target: first?.target, end: 25 }]);
    expect(next?.target).not.toEqual(first?.target);
    expect(transactionHistory(tab)?.statements).toEqual(["update b"]);
    expect(record("rollback")?.target).toBe(next?.target);
    expect(transactionHistory(tab)).toBeUndefined();
    expect(api.add.mock.calls.map(([entry]) => entry.operation)).toEqual(["COMMIT", "ROLLBACK"]);
  });
  it("links a single detached failure even when the driver omits its index", () => {
    const { tab, record } = setup();
    tab.txnSessionId = undefined;
    Object.assign(tab.result!, { manual_transaction_session_ended: true, execution_error: true, error: { transactionOutcome: "rolled_back" } });
    const row = record("bad statement");
    expect(row?.target).toMatch(/^Tx:/);
    expect(api.add).toHaveBeenCalledWith(expect.objectContaining({ target: row?.target, operation: "ROLLBACK" }));
  });
  it("ignores a late detached failure from a replaced session", () => {
    const { tab, record } = setup();
    record("update a");
    tab.txnSessionId = "new";
    Object.assign(tab.result!, { manual_transaction_session_ended: true, execution_error: true, statement_index: 0, error: { transactionOutcome: "rolled_back" } });
    expect(record("failed")).toBeUndefined();
    expect(api.add).not.toHaveBeenCalled();
  });
  it.each([
    ["opengauss", "END WORK;", "COMMIT"],
    ["gaussdb", "ABORT;", "ROLLBACK"],
    ["oceanbase-oracle", "COMMIT WRITE BATCH NOWAIT;", "COMMIT"],
    ["oracle", "COMMIT COMMENT 'ok';", "COMMIT"],
  ] as const)("recognizes explicit transaction boundaries for %s", (dialect, sql, operation) => {
    const { tab, record } = setup();
    const first = record("select 1");
    expect(recordTransactionSql(tab, tab, "example", [{ sql }], dialect)?.target).toBe(first?.target);
    expect(api.add).toHaveBeenCalledWith(expect.objectContaining({ target: first?.target, operation }));
    expect(transactionHistory(tab)).toBeUndefined();
    expect(record("select 2")?.target).not.toBe(first?.target);
  });
  it("does not treat a procedural END or Oracle force command as a transaction finish", () => {
    const { tab, record } = setup();
    const first = record("select 1");
    recordTransactionSql(tab, tab, "example", [{ sql: "END;" }, { sql: "COMMIT FORCE 'other';" }], "oracle");
    expect(transactionHistory(tab)?.target).toBe(first?.target);
    expect(api.add).not.toHaveBeenCalled();
  });
  it("bounds previews independently of the count and keeps SQL Server actions linked", async () => {
    const { tab, record, transactions } = setup("sqlserver-txn-private");
    const first = record(...Array.from({ length: 110 }, (_, i) => String(i)), "a".repeat(4096));
    const group = transactionHistory(tab)!;
    expect(group.count).toBe(111);
    expect(group.statements).toHaveLength(100);
    expect(group.statements[0]).toBe("11");
    expect(group.statements.at(-1)?.length).toBe(2001);
    await transactions.rollbackTransaction(tab.id);
    expect(api.add).toHaveBeenCalledWith(expect.objectContaining({ target: first?.target, operation: "ROLLBACK" }));
  });
});
