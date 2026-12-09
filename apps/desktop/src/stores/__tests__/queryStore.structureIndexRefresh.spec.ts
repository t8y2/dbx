import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, QueryResult, TableStructureEditorDraft } from "@/types/database";

const mocks = vi.hoisted(() => ({
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  beginManualTransaction: vi.fn(),
  executeInManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  refreshDatabase: vi.fn(),
  connection: {
    id: "pg-1",
    name: "PostgreSQL",
    db_type: "postgres",
    database: "app",
    query_timeout_secs: 30,
  } as ConnectionConfig,
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/api", () => ({
  executeMulti: mocks.executeMulti,
  executeMultiWithProgress: mocks.executeMultiWithProgress,
  beginManualTransaction: mocks.beginManualTransaction,
  executeInManualTransaction: mocks.executeInManualTransaction,
  commitManualTransaction: mocks.commitManualTransaction,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
  closeClientConnectionSession: vi.fn().mockResolvedValue(undefined),
  closeQuerySession: vi.fn().mockResolvedValue(undefined),
  saveOpenTabsState: vi.fn().mockResolvedValue(undefined),
  prepareQueryPaginationExecutionPlan: vi.fn(async (options) => ({ sqlToExecute: options.sql, useAgentResultSession: false })),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: (id: string) => (id === mocks.connection.id ? mocks.connection : undefined),
    connectionStateRevision: () => 0,
    lookupLocalCompletionTables: () => [],
    recordConnectionLostError: vi.fn(),
    refreshDatabase: mocks.refreshDatabase,
  }),
}));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { pageSize: 100, autoCalculateTotalRows: false } }) }));

function emptyStructureDraft(): TableStructureEditorDraft {
  return {
    initialized: true,
    activeTab: "indexes",
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: [],
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
}

function okResult(sql: string, extra?: Partial<QueryResult>): QueryResult {
  return {
    columns: [],
    rows: [],
    affected_rows: 0,
    execution_time_ms: 1,
    sourceStatement: sql,
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  mocks.refreshDatabase.mockResolvedValue(undefined);
});

describe("queryStore structure index refresh after CREATE INDEX", () => {
  it("refreshes pre-BEGIN auto-commit indexes while discarding rolled-back ones on PostgreSQL", async () => {
    const { useQueryStore } = await import("../queryStore");
    const store = useQueryStore();
    const usersTabId = store.openTableStructure("pg-1", "app", "public", "users");
    const ordersTabId = store.openTableStructure("pg-1", "app", "public", "orders");
    const usersTab = store.tabs.find((tab) => tab.id === usersTabId)!;
    const ordersTab = store.tabs.find((tab) => tab.id === ordersTabId)!;
    usersTab.structureDraft = emptyStructureDraft();
    ordersTab.structureDraft = emptyStructureDraft();

    const s1 = "CREATE INDEX idx_users_created ON public.users (created_at)";
    const s2 = "BEGIN";
    const s3 = "CREATE INDEX idx_orders_created ON public.orders (created_at)";
    const s4 = "ROLLBACK";
    mocks.executeMultiWithProgress.mockResolvedValue([okResult(s1), okResult(s2), okResult(s3), okResult(s4)]);

    const queryTabId = store.createTab("pg-1", "app", "Query", "query", "public");
    await store.executeTabSql(queryTabId, `${s1}; ${s2}; ${s3}; ${s4};`);

    expect(usersTab.structureDraft?.indexesRefreshToken).toBeTruthy();
    expect(ordersTab.structureDraft?.indexesRefreshToken).toBeUndefined();
  });

  it("does not refresh when an auto-commit explicit transaction was rolled back by the backend", async () => {
    const { useQueryStore } = await import("../queryStore");
    const store = useQueryStore();
    const ordersTabId = store.openTableStructure("pg-1", "app", "public", "orders");
    const ordersTab = store.tabs.find((tab) => tab.id === ordersTabId)!;
    ordersTab.structureDraft = emptyStructureDraft();

    const s1 = "BEGIN";
    const s2 = "CREATE INDEX idx_orders_created ON public.orders (created_at)";
    mocks.executeMultiWithProgress.mockResolvedValue([okResult(s1), okResult(s2, { auto_commit_explicit_transaction_rolled_back: true })]);

    const queryTabId = store.createTab("pg-1", "app", "Query", "query", "public");
    await store.executeTabSql(queryTabId, `${s1}; ${s2};`);

    expect(ordersTab.structureDraft?.indexesRefreshToken).toBeUndefined();
  });

  it("defers manual transaction index refresh on PostgreSQL until commit", async () => {
    const { useQueryStore } = await import("../queryStore");
    const store = useQueryStore();
    const usersTabId = store.openTableStructure("pg-1", "app", "public", "users");
    const usersTab = store.tabs.find((tab) => tab.id === usersTabId)!;
    usersTab.structureDraft = emptyStructureDraft();

    const sql = "CREATE INDEX idx_users_created ON public.users (created_at)";
    mocks.beginManualTransaction.mockResolvedValue("txn-1");
    mocks.executeInManualTransaction.mockResolvedValue([okResult(sql)]);
    mocks.commitManualTransaction.mockResolvedValue(undefined);

    const queryTabId = store.createTab("pg-1", "app", "Query", "query", "public");
    const queryTab = store.tabs.find((tab) => tab.id === queryTabId)!;
    queryTab.autoCommit = false;

    await store.executeTabSql(queryTabId, sql);
    expect(usersTab.structureDraft?.indexesRefreshToken).toBeUndefined();

    await store.commitTransaction(queryTabId);
    expect(usersTab.structureDraft?.indexesRefreshToken).toBeTruthy();
  });
});
