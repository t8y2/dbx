import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { splitMongoCommandRanges } from "@/lib/mongo/mongoShellCommand";

const mocks = vi.hoisted(() => ({
  ensureConnected: vi.fn(),
  getConnectionConfig: vi.fn(),
  mongoFindDocuments: vi.fn(),
  mongoExplainFind: vi.fn(),
  cancelQuery: vi.fn(),
  mongoParseShellCommand: vi.fn(),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    mongoFindDocuments: mocks.mongoFindDocuments,
    mongoExplainFind: mocks.mongoExplainFind,
    cancelQuery: mocks.cancelQuery,
    mongoParseShellCommand: mocks.mongoParseShellCommand,
  };
});

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: mocks.getConnectionConfig,
    recordConnectionLostError: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { autoCalculateTotalRows: false, pageSize: 100, continueOnErrorOnBatch: false, queryResultMaxRowsEnabled: false, queryResultMaxRows: 0 },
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

describe("queryStore MongoDB execution summary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.getConnectionConfig.mockReturnValue({
      id: "mongo-1",
      name: "MongoDB",
      db_type: "mongodb",
      database: "app",
    });
    mocks.mongoParseShellCommand.mockImplementation(async (source: string) => splitMongoCommandRanges(source)[0]!.command);
  });

  it("marks a successful find command as success with the returned row count, instead of leaving it stuck at 'skipped'", async () => {
    mocks.mongoFindDocuments.mockResolvedValue({
      documents: [
        { _id: "1", name: "alice" },
        { _id: "2", name: "bob" },
        { _id: "3", name: "carol" },
      ],
      extended_documents: [],
      total: 3,
      total_is_exact: true,
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");

    await store.executeTabSql(tabId, "db.users.find()");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toHaveLength(3);
    expect(tab.result?.client_request_wait_ms).toEqual(expect.any(Number));
    expect(tab.result?.client_result_ms).toEqual(expect.any(Number));
    expect(tab.result?.timing_page_count).toBe(1);
    expect(tab.batchSqlExecution).toMatchObject({
      total: 1,
      completed: 1,
      items: [{ status: "success", statementIndex: 0 }],
    });
    expect(tab.batchSqlExecution?.items[0]?.status).not.toBe("skipped");
  });

  it("skips the total count when an explicit limit fits in the first page", async () => {
    mocks.mongoFindDocuments.mockResolvedValue({
      documents: [{ _id: "1" }, { _id: "2" }],
      extended_documents: [],
      total: 2,
      total_is_exact: false,
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");

    await store.executeTabSql(tabId, "db.events.find({ type: 0 }).sort({ eventTime: -1 }).limit(50)");

    expect(mocks.mongoFindDocuments).toHaveBeenCalledWith("mongo-1", "app", "events", 0, 50, expect.any(String), undefined, expect.any(String), undefined, expect.any(String), false);
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toHaveLength(2);
    expect(tab.result?.truncated).toBe(false);
    expect(tab.resultTotalRowCount).toBe(2);
  });

  it("keeps counting when an explicit limit spans more than one page", async () => {
    mocks.mongoFindDocuments.mockResolvedValue({ documents: [{ _id: "1" }], extended_documents: [], total: 500, total_is_exact: true });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");

    await store.executeTabSql(tabId, "db.events.find({ type: 0 }).limit(150)");

    expect(mocks.mongoFindDocuments).toHaveBeenCalledWith("mongo-1", "app", "events", 0, 100, expect.any(String), undefined, undefined, undefined, expect.any(String), true);
  });

  it("marks a failing mongo command as error instead of leaving it stuck at 'skipped'", async () => {
    mocks.mongoFindDocuments.mockRejectedValue(new Error("collection not found"));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");

    await store.executeTabSql(tabId, "db.missing.find()");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.batchSqlExecution).toMatchObject({
      total: 1,
      completed: 1,
      items: [{ status: "error", statementIndex: 0 }],
    });
  });

  it("reconciles each command in a multi-command mongo batch by position", async () => {
    mocks.mongoFindDocuments.mockResolvedValue({ documents: [{ _id: "1" }], extended_documents: [], total: 1, total_is_exact: true });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");

    await store.executeTabSql(tabId, "db.users.find();\ndb.orders.find()");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.batchSqlExecution).toMatchObject({
      total: 2,
      completed: 2,
      items: [
        { status: "success", statementIndex: 0 },
        { status: "success", statementIndex: 1 },
      ],
    });
  });

  it("executes the authoritative inDatabase wrapper against the sibling database and restores the session database", async () => {
    mocks.mongoFindDocuments.mockResolvedValue({ documents: [{ _id: "1" }], extended_documents: [], total: 1, total_is_exact: true });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");

    await store.executeTabSql(tabId, 'db.getSiblingDB("reports").events.find();\ndb.users.find()');

    expect(mocks.mongoFindDocuments).toHaveBeenNthCalledWith(1, "mongo-1", "reports", "events", expect.any(Number), expect.any(Number), "{}", undefined, undefined, undefined, expect.any(String), true);
    expect(mocks.mongoFindDocuments).toHaveBeenNthCalledWith(2, "mongo-1", "app", "users", expect.any(Number), expect.any(Number), "{}", undefined, undefined, undefined, expect.any(String), true);
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.batchSqlExecution).toMatchObject({
      total: 2,
      completed: 2,
      items: [
        { status: "success", statementIndex: 0 },
        { status: "success", statementIndex: 1 },
      ],
    });
  });

  it("keeps a custom result-set name when a mongo find refresh rebuilds the result", async () => {
    mocks.mongoFindDocuments
      .mockResolvedValueOnce({ documents: [{ _id: "1" }], extended_documents: [], total: 1, total_is_exact: true })
      .mockResolvedValueOnce({ documents: [{ _id: "2" }], extended_documents: [], total: 1, total_is_exact: true })
      .mockResolvedValueOnce({ documents: [{ _id: "3" }], extended_documents: [], total: 1, total_is_exact: true });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");
    const sql = "db.users.find()";
    await store.executeTabSql(tabId, sql);
    expect(store.renameResultSet(tabId, 0, "用户")).toBe(true);

    // 刷新确实重新发布了结果（行值变化），名字跟随同一个结果集
    await store.executeTabSql(tabId, sql, { resultBaseSql: sql, preserveResultDuringExecution: true, refreshActiveResultRun: true });
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([["2"]]);
    expect(tab.result?.customLabel).toBe("用户");

    // 排序会重放改写过的命令文本（追加 .sort()），名称仍跟随显示中的那个结果集
    await store.executeTabSql(tabId, `${sql}.sort({ _id: 1 })`, {
      resultBaseSql: sql,
      preserveResultDuringExecution: true,
      refreshActiveResultRun: true,
      replaceActiveResultInGroup: true,
    });
    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([["3"]]);
    expect(tab.result?.customLabel).toBe("用户");
    expect(mocks.mongoFindDocuments).toHaveBeenCalledTimes(3);
  });

  it("forwards the active execution ID to a pending explain and its cancellation", async () => {
    let rejectExplain!: (reason: Error) => void;
    mocks.mongoExplainFind.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectExplain = reject;
        }),
    );
    mocks.cancelQuery.mockImplementation(async () => {
      rejectExplain(new Error("Query canceled"));
      return true;
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mongo-1", "app", "Query");
    const execution = store.executeTabSql(tabId, 'db.users.find({}).explain("executionStats")');

    await vi.waitFor(() => expect(mocks.mongoExplainFind).toHaveBeenCalledOnce());
    const executionId = store.tabs.find((tab) => tab.id === tabId)!.executionId;
    try {
      expect(executionId).toEqual(expect.any(String));
      expect(mocks.mongoExplainFind).toHaveBeenCalledWith("mongo-1", "app", "users", expect.objectContaining({ verbosity: "executionStats" }), executionId);
      await expect(store.cancelTabExecution(tabId)).resolves.toBe(true);
      expect(mocks.cancelQuery).toHaveBeenCalledWith(executionId);
    } finally {
      rejectExplain(new Error("Query canceled"));
      await execution;
    }
    expect(store.tabs.find((tab) => tab.id === tabId)).toMatchObject({ isExecuting: false, executionId: undefined });
  });
});
