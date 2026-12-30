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
