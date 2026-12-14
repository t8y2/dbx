import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  ensureConnected: vi.fn(),
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  executeQuery: vi.fn(),
  getColumns: vi.fn(),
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
  // 后台元数据分析（表格列）不是本 spec 的关注点；缺少导出会让整个执行 Promise
  // 因未处理的 rejection 永久挂起。
  getColumns: mocks.getColumns,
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
    editorSettings: { autoCalculateTotalRows: false, pageSize: 100, continueOnErrorOnBatch: false, defaultAutoKeepResults: false },
  }),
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

/** 每次调用都返回新的 result 对象：复用同一批对象会让“名字被重新回填”的断言假通过。 */
function resultRows(rows: unknown[][]) {
  return { columns: ["value"], rows, affected_rows: rows.length, execution_time_ms: 1, statement_index: 0 };
}

/** 模拟部分后端不为同语句的多个结果集回填 statement_index。 */
function unindexedResultRows(rows: unknown[][]) {
  return { columns: ["value"], rows, affected_rows: rows.length, execution_time_ms: 1 };
}

function sameStatementPair(firstRows: unknown[][], secondRows: unknown[][]) {
  return [
    { ...resultRows(firstRows), statement_index: 0 },
    { ...resultRows(secondRows), statement_index: 0 },
  ];
}

async function createStore() {
  const { useQueryStore } = await import("@/stores/queryStore");
  const store = useQueryStore();
  const tabId = store.createTab("mysql-1", "app", "Query");
  return { store, tabId };
}

const refreshOptions = { preserveResultDuringExecution: true, refreshActiveResultRun: true };

describe("queryStore result-set custom name (#16715)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mocks.tabResultSnapshots.clear();
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.cancelQuery.mockResolvedValue(true);
    mocks.getColumns.mockResolvedValue([]);
    mocks.getConnectionConfig.mockReturnValue({ id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app", query_timeout_secs: 30 });
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options: { sql: string }) => ({
      sqlToExecute: options.sql,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "multiple-statements" });
    mocks.executeMultiWithProgress.mockImplementation(async (connectionId: string, database: string, sql: string, onProgress: (progress: Record<string, unknown>) => void, schema: string | undefined, options: { executionId?: string } = {}) => {
      const results = await mocks.executeMulti(connectionId, database, sql, schema, options.executionId, options);
      const total = results.length;
      results.forEach((result: { statement_index?: number; execution_error?: boolean; execution_time_ms?: number; affected_rows?: number; error?: unknown }, index: number) => {
        const statementIndex = result.statement_index ?? index;
        const success = result.execution_error !== true;
        onProgress({
          executionId: options.executionId,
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

  it("renames one result set without touching its automatic source label", async () => {
    mocks.executeMulti.mockResolvedValue([resultRows([[1]])]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "-- 工单头表\nSELECT value FROM t");

    expect(store.renameResultSet(tabId, 0, "  自定义名称  ")).toBe(true);
    const tab = store.tabs.find((item) => item.id === tabId)!;
    // 单语句执行只保存 tab.result（tab.results 仅在多结果集时存在）
    expect(tab.result?.customLabel).toBe("自定义名称");
    expect(tab.result?.sourceLabel).toBe("工单头表");

    // 空标题（或纯空白）恢复自动命名
    expect(store.renameResultSet(tabId, 0, "   ")).toBe(true);
    expect(tab.result?.customLabel).toBeUndefined();
    expect(tab.result?.sourceLabel).toBe("工单头表");
  }, 60_000);

  it("addresses result sets by display index inside a multi-result batch", async () => {
    mocks.executeMulti.mockResolvedValue([...sameStatementPair([[1]], [[2]]), { ...resultRows([[3]]), statement_index: 1 }]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "CALL p();\nSELECT 3");

    // 同一条语句返回多个结果集：下标必须是显示顺序，而不是 statement_index
    expect(store.renameResultSet(tabId, 2, "第二条语句")).toBe(true);
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => result.customLabel)).toEqual([undefined, undefined, "第二条语句"]);
    expect(tab.results?.[2]?.statement_index).toBe(1);
  }, 60_000);

  it("rejects out-of-range result indexes", async () => {
    mocks.executeMulti.mockResolvedValue([resultRows([[1]])]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "SELECT value FROM t");

    expect(store.renameResultSet(tabId, 5, "x")).toBe(false);
    expect(store.renameResultSet(tabId, -1, "x")).toBe(false);
    expect(store.renameResultSet(tabId, 0.5, "x")).toBe(false);
    expect(store.renameResultSet("missing-tab", 0, "x")).toBe(false);
  }, 60_000);

  it("keeps the custom name when the active run is evicted to the cache and restored", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultRows([[1]])]).mockResolvedValueOnce([resultRows([[2]])]);
    const { store, tabId } = await createStore();
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "SELECT value FROM t");
    const firstRunId = store.tabs.find((item) => item.id === tabId)!.activeResultRunId!;
    await store.executeTabSql(tabId, "SELECT value FROM t");
    const secondRunId = store.tabs.find((item) => item.id === tabId)!.activeResultRunId!;
    expect(firstRunId).not.toBe(secondRunId);

    expect(store.renameResultSet(tabId, 0, "报表")).toBe(true);
    // 单结果集的批次把结果存在 run.result 上
    expect(store.tabs.find((item) => item.id === tabId)!.resultRuns?.find((run) => run.id === secondRunId)?.result?.customLabel).toBe("报表");

    // 切走会淘汰当前批次负载，切回必须从快照恢复出用户命名
    expect(await store.setActiveResultRun(tabId, firstRunId)).toBe(true);
    expect(await store.setActiveResultRun(tabId, secondRunId)).toBe(true);

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[2]]);
    expect(tab.result?.customLabel).toBe("报表");
  }, 60_000);

  it("keeps distinct names for several result sets of the same statement across a refresh", async () => {
    // CALL 每次刷新仍返回两个 statement_index 相同的普通结果集
    mocks.executeMulti.mockImplementation(async () => sameStatementPair([[1]], [[2]]));
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    // 仅按 statement_index 记忆会让两个名字互相串用，这里必须保持各自的名字
    expect(tab.results?.map((result) => result.customLabel)).toEqual(["结果集 A", "结果集 B"]);
  }, 60_000);

  it("keeps a partial rename off the unnamed sibling result set across a refresh", async () => {
    mocks.executeMulti.mockImplementation(async () => sameStatementPair([[1]], [[2]]));
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    // 未命名的结果集也占用语句内序号，名字不能整体前移
    expect(tab.results?.map((result) => result.customLabel)).toEqual([undefined, "结果集 B"]);
  }, 60_000);

  it("keeps names for result sets the backend returns without statement_index", async () => {
    // 后端不给单语句多结果集回填 statement_index：必须按“语句 + 序号”而不是索引定位
    mocks.executeMulti.mockImplementation(async () => [unindexedResultRows([[1]]), unindexedResultRows([[2]])]);
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => result.customLabel)).toEqual(["结果集 A", "结果集 B"]);
  }, 60_000);

  it("keeps names when the backend starts or stops returning statement_index", async () => {
    mocks.executeMulti
      .mockImplementationOnce(async () => sameStatementPair([[1]], [[2]]))
      .mockImplementationOnce(async () => [unindexedResultRows([[3]]), unindexedResultRows([[4]])])
      .mockImplementationOnce(async () => sameStatementPair([[5]], [[6]]));
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    // 索引用法的两种切换方向都不能让名字失效
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => result.customLabel)).toEqual(["结果集 A", "结果集 B"]);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => result.customLabel)).toEqual(["结果集 A", "结果集 B"]);
  }, 60_000);

  it("does not move a sibling's name onto an unnamed active result", async () => {
    mocks.executeMulti.mockImplementationOnce(async () => sameStatementPair([[1]], [[2]])).mockImplementationOnce(async () => [resultRows([[9]])]);
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    store.setActiveResultIndex(tabId, 1);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);

    // 组内单结果集刷新的响应就是活动结果集本身：它没有名字就应保持无名
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql, replaceActiveResultInGroup: true, preserveActiveResultIndex: true });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => [result.rows, result.customLabel])).toEqual([
      [[[1]], "结果集 A"],
      [[[9]], undefined],
    ]);
  }, 60_000);

  it("does not inherit the active result's name when a group refresh returns a single result", async () => {
    mocks.executeMulti.mockImplementationOnce(async () => sameStatementPair([[1]], [[2]])).mockImplementationOnce(async () => [resultRows([[9]])]);
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    store.setActiveResultIndex(tabId, 1);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    // 整组刷新（不是组内单结果替换）只回传一个结果：不能把活动结果集的名字挪给它
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[9]]);
    expect(tab.result?.customLabel).toBeUndefined();
  }, 60_000);

  it("keeps every result-set name when a failed group refresh is retried", async () => {
    mocks.executeMulti
      .mockImplementationOnce(async () => sameStatementPair([[1]], [[2]]))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockImplementationOnce(async () => sameStatementPair([[11]], [[12]]));
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    store.setActiveResultIndex(tabId, 1);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    // 刷新失败：错误结果只占据显示位置，原结果组的名称记忆必须保留
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.customLabel).toBe("结果集 B");

    // 重试成功后每个结果集拿回自己的名字
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => [result.rows, result.customLabel])).toEqual([
      [[[11]], "结果集 A"],
      [[[12]], "结果集 B"],
    ]);
  }, 60_000);

  it("keeps an unnamed same-text sibling unnamed when results reorder or shrink", async () => {
    const sql = "CALL p();\nCALL p()";
    // 两条文本相同的独立语句：显式 statement_index 区分身份
    const pair = (firstRows: unknown[][], secondRows: unknown[][]) => [
      { ...resultRows(firstRows), statement_index: 0 },
      { ...resultRows(secondRows), statement_index: 1 },
    ];
    mocks.executeMulti
      .mockImplementationOnce(async () => pair([[1]], [[2]]))
      .mockImplementationOnce(async () => [
        { ...resultRows([[12]]), statement_index: 1 },
        { ...resultRows([[11]]), statement_index: 0 },
      ])
      .mockImplementationOnce(async () => [{ ...resultRows([[22]]), statement_index: 1 }]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, sql);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);

    // 整组刷新顺序反转：名字必须跟随语句 0，而不是“带名字的那条文本”
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => [result.rows, result.customLabel])).toEqual([
      [[[12]], undefined],
      [[[11]], "结果集 A"],
    ]);

    // 只剩未命名的那个结果集：它不能继承同文本兄弟的名字
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[22]]);
    expect(tab.result?.customLabel).toBeUndefined();
  }, 60_000);

  it("keeps a rename made after a failed partial refresh when the group refresh is retried", async () => {
    mocks.executeMulti
      .mockImplementationOnce(async () => sameStatementPair([[1]], [[2]]))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockImplementationOnce(async () => sameStatementPair([[11]], [[12]]));
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    store.setActiveResultIndex(tabId, 1);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    // 只刷新活动结果集失败：错误结果只占住第 2 个位置，第 1 个结果仍可见
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql, replaceActiveResultInGroup: true, preserveActiveResultIndex: true });
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.results).toHaveLength(2);

    // 失败期间用户改名：重试必须采用最新名称，而不是失败前的快照
    expect(store.renameResultSet(tabId, 0, "新名称")).toBe(true);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => [result.rows, result.customLabel])).toEqual([
      [[[11]], "新名称"],
      [[[12]], "结果集 B"],
    ]);
  }, 60_000);

  it("keeps a name cleared after a failed partial refresh cleared when the group refresh is retried", async () => {
    mocks.executeMulti
      .mockImplementationOnce(async () => sameStatementPair([[1]], [[2]]))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockImplementationOnce(async () => sameStatementPair([[11]], [[12]]));
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    store.setActiveResultIndex(tabId, 1);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql, replaceActiveResultInGroup: true, preserveActiveResultIndex: true });

    // 失败期间用户恢复自动命名：重试后不能把旧名字找回来
    expect(store.renameResultSet(tabId, 0, "")).toBe(true);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.results?.map((result) => [result.rows, result.customLabel])).toEqual([
      [[[11]], undefined],
      [[[12]], "结果集 B"],
    ]);
  }, 60_000);

  it("does not turn a table source label into a SQL comment across a refresh", async () => {
    let execution = 0;
    mocks.executeMulti.mockImplementation(async () => [resultRows([[++execution]])]);
    const { store, tabId } = await createStore();
    const sql = "SELECT value FROM t";
    await store.executeTabSql(tabId, sql);
    expect(store.tabs.find((item) => item.id === tabId)!.result?.sourceLabelKind).toBe("source");

    expect(store.renameResultSet(tabId, 0, "报表")).toBe(true);
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[2]]);
    expect(tab.result?.customLabel).toBe("报表");
    // 自动来源是表名，不能被刷新改写成“注释”分类，否则命名设置会失效
    expect(tab.result?.sourceLabel).toBe("app.t");
    expect(tab.result?.sourceLabelKind).toBe("source");

    // 恢复自动命名后依旧回落为来源表名
    expect(store.renameResultSet(tabId, 0, "")).toBe(true);
    const restored = store.tabs.find((item) => item.id === tabId)!;
    expect(restored.result?.customLabel).toBeUndefined();
    expect(restored.result?.sourceLabel).toBe("app.t");
    expect(restored.result?.sourceLabelKind).toBe("source");
  }, 60_000);

  it("keeps the name when a grid refresh replaces only the active result set in the group", async () => {
    mocks.executeMulti.mockImplementationOnce(async () => sameStatementPair([[1]], [[2]])).mockImplementationOnce(async () => [resultRows([[9]])]);
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    expect(store.setActiveResultIndex(tabId, 1)).toBeUndefined();
    expect(store.tabs.find((item) => item.id === tabId)!.activeResultIndex).toBe(1);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    // 翻页/排序只重放活动结果集，响应也只有一个结果
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql, replaceActiveResultInGroup: true, preserveActiveResultIndex: true });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    // 未刷新到的兄弟结果集保持内容与名字，被替换的那个沿用活动结果集的名字
    expect(tab.results?.map((result) => [result.rows, result.customLabel])).toEqual([
      [[[1]], "结果集 A"],
      [[[9]], "结果集 B"],
    ]);
    expect(tab.activeResultIndex).toBe(1);
  }, 60_000);

  it("keeps both names when an in-group refresh returns the whole result group again", async () => {
    mocks.executeMulti.mockImplementationOnce(async () => sameStatementPair([[1]], [[2]])).mockImplementationOnce(async () => sameStatementPair([[11]], [[12]]));
    const { store, tabId } = await createStore();
    const sql = "CALL p()";
    await store.executeTabSql(tabId, sql);
    store.setActiveResultIndex(tabId, 1);
    expect(store.renameResultSet(tabId, 0, "结果集 A")).toBe(true);
    expect(store.renameResultSet(tabId, 1, "结果集 B")).toBe(true);

    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql, replaceActiveResultInGroup: true, preserveActiveResultIndex: true });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    // 整组发布：两个结果集都是新对象，名字必须各归各位（不能整体前移）
    expect(tab.results?.map((result) => [result.rows, result.customLabel])).toEqual([
      [[[11]], "结果集 A"],
      [[[12]], "结果集 B"],
    ]);
  }, 60_000);

  it("keeps the name across a refresh but does not leak it into a new execution", async () => {
    // 每次执行返回新对象：若复用同一个 result 实例，"恢复自动命名"的断言会假通过
    mocks.executeMulti
      .mockImplementationOnce(async () => [resultRows([[1]])])
      .mockImplementationOnce(async () => [resultRows([[2]])])
      .mockImplementationOnce(async () => [resultRows([[3]])]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "SELECT value FROM t");
    expect(store.renameResultSet(tabId, 0, "报表")).toBe(true);

    await store.executeTabSql(tabId, "SELECT value FROM t", { ...refreshOptions, resultBaseSql: "SELECT value FROM t" });
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[2]]);
    expect(tab.result?.customLabel).toBe("报表");

    // 显式重新执行是新的结果视图，不应继承旧名字
    await store.executeTabSql(tabId, "SELECT value FROM t");
    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[3]]);
    expect(tab.result?.customLabel).toBeUndefined();
  }, 60_000);

  it("keeps the name through a failed refresh and a retry", async () => {
    mocks.executeMulti
      .mockImplementationOnce(async () => [resultRows([[1]])])
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockImplementationOnce(async () => [resultRows([[3]])]);
    const { store, tabId } = await createStore();
    const sql = "SELECT value FROM t";
    await store.executeTabSql(tabId, sql);
    expect(store.renameResultSet(tabId, 0, "报表")).toBe(true);

    // 刷新失败：错误结果替换显示位置，名字不能被丢掉
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.customLabel).toBe("报表");

    // 重试成功后沿用同一个名字
    await store.executeTabSql(tabId, sql, { ...refreshOptions, resultBaseSql: sql });
    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.result?.rows).toEqual([[3]]);
    expect(tab.result?.customLabel).toBe("报表");
  }, 60_000);
});
