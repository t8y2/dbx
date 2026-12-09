import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  executeMulti: vi.fn(),
  cancelQuery: vi.fn(),
  analyzeEditableQueryEditability: vi.fn(),
  getConnectionConfig: vi.fn(),
  lookupLocalCompletionTables: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  editorSettings: {
    pageSize: 100,
    autoCalculateTotalRows: false,
    queryResultMaxRowsEnabled: true,
    queryResultMaxRows: 100_000,
    globalQueryTimeoutSecs: 0,
  },
}));

vi.stubGlobal("localStorage", {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
});

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: apiMocks.analyzeEditableQueryEditability,
  buildDataGridCountSql: vi.fn(),
  buildSortedQuerySql: vi.fn(),
  closeClientConnectionSession: vi.fn().mockResolvedValue(false),
  closeQuerySession: vi.fn().mockResolvedValue(false),
  beginManualTransaction: vi.fn(),
  cancelQuery: apiMocks.cancelQuery,
  executeInManualTransaction: vi.fn(),
  executeMulti: apiMocks.executeMulti,
  executeQuery: apiMocks.executeQuery,
  getColumns: vi.fn().mockResolvedValue([]),
  listIndexes: vi.fn().mockResolvedValue([]),
  listObjects: vi.fn().mockResolvedValue([]),
  listTables: vi.fn().mockResolvedValue([]),
  prepareQueryPaginationExecutionPlan: apiMocks.prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: apiMocks.getConnectionConfig,
    lookupLocalCompletionTables: apiMocks.lookupLocalCompletionTables,
    recordConnectionLostError: vi.fn(),
    metadataGenerationFor: () => 0,
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings: apiMocks.editorSettings }),
}));

const SELECT_ONE = { columns: ["1"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };

describe("queryStore script timeout override", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    apiMocks.getConnectionConfig.mockReturnValue({ id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app", query_timeout_secs: 30 });
    apiMocks.lookupLocalCompletionTables.mockReturnValue([]);
    apiMocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false });
    apiMocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options: { sql: string }) => ({
      sqlToExecute: options.sql,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    apiMocks.executeQuery.mockResolvedValue(SELECT_ONE);
    apiMocks.executeMulti.mockResolvedValue([SELECT_ONE]);
    apiMocks.cancelQuery.mockResolvedValue(false);
  });

  it("passes a zero timeout to the backend when the script runner overrides it", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT 1", { timeoutSecsOverride: 0 });

    expect(apiMocks.executeMulti).toHaveBeenCalledWith("mysql-1", "app", "SELECT 1", undefined, expect.anything(), expect.objectContaining({ timeoutSecs: 0 }));
    expect(apiMocks.cancelQuery).not.toHaveBeenCalled();
  }, 10_000);

  it("still uses the connection timeout when no override is given", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT 1");

    expect(apiMocks.executeMulti).toHaveBeenCalledWith("mysql-1", "app", "SELECT 1", undefined, expect.anything(), expect.objectContaining({ timeoutSecs: 30 }));
  }, 10_000);
});
