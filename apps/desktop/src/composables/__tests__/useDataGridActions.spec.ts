import { computed, reactive } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridActions } from "@/composables/useDataGridActions";
import { clearTableMetadataCache } from "@/lib/metadata/tableMetadataCache";
import { removeVirtualRowIdentifier, saveVirtualRowIdentifier } from "@/lib/table/virtualRowIdentifier";
import { resetRowIdLocatorStateForTests } from "@/lib/table/tableRowIdSupport";
import { MAX_QUERY_RESULT_MAX_ROWS } from "@/lib/dataGrid/queryResultRowLimit";
import { restoredDataTabReloadFilters } from "@/lib/table/tableDataRefresh";
import type { IndexInfo, QueryTab } from "@/types/database";

const mocks = vi.hoisted(() => ({
  buildTableSelectSql: vi.fn(),
  buildSortedQuerySql: vi.fn(),
  executeTabSql: vi.fn(),
  sortTabResultLocally: vi.fn(),
  getConfig: vi.fn(),
  setExecuting: vi.fn(),
  updateSql: vi.fn(),
  getColumns: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  listIndexes: vi.fn(),
  ensureConnected: vi.fn(),
  tableOpenPageSize: 100,
  infiniteScroll: true,
  queryResultMaxRowsEnabled: true,
  queryResultMaxRows: 10_000,
  tabs: [] as QueryTab[],
  setTableMeta: vi.fn(),
  clearInvalidDataTabSort: vi.fn(),
  activeResultExecutionTarget: vi.fn(),
  lookupLocalCompletionTables: vi.fn(),
  metadataGeneration: 0,
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
  createI18n: () => ({ install: () => {}, global: { t: (key: string) => key, locale: { value: "en" } } }),
}));

vi.mock("@/lib/backend/api", () => ({
  buildSortedQuerySql: mocks.buildSortedQuerySql,
  getColumns: mocks.getColumns,
  deleteSchemaCachePrefix: mocks.deleteSchemaCachePrefix,
  listIndexes: mocks.listIndexes,
}));

vi.mock("@/lib/table/tableSelectSql", () => ({
  buildTableSelectSql: mocks.buildTableSelectSql,
  quoteTableDataIdentifier: (_databaseType: string, name: string) => `"${name}"`,
  requiresEagerTableMetadataForDataOpen: (databaseType: string | undefined) => databaseType === "mysql" || databaseType === "postgres" || databaseType === "oracle",
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: mocks.getConfig,
    ensureConnected: mocks.ensureConnected,
    metadataGenerationFor: () => mocks.metadataGeneration,
    lookupLocalCompletionTables: mocks.lookupLocalCompletionTables,
  }),
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    executeTabSql: mocks.executeTabSql,
    sortTabResultLocally: mocks.sortTabResultLocally,
    activeResultExecutionTarget: mocks.activeResultExecutionTarget,
    setExecuting: mocks.setExecuting,
    updateSql: mocks.updateSql,
    tabs: mocks.tabs,
    clearInvalidDataTabSort: mocks.clearInvalidDataTabSort.mockImplementation((id: string) => {
      const tab = mocks.tabs.find((item) => item.id === id);
      if (!tab?.tableMeta?.columns.length) return false;
      const simpleOrderColumn = tab.orderByInput?.match(/^"([^"]+)"\s+(?:ASC|DESC)$/i)?.[1];
      const staleSort = !!tab.resultSortColumn && !tab.tableMeta.columns.some((column) => column.name === tab.resultSortColumn);
      const staleOrder = !!simpleOrderColumn && !tab.tableMeta.columns.some((column) => column.name === simpleOrderColumn);
      if (!staleSort && !staleOrder) return false;
      if (staleSort) {
        tab.resultSortColumn = undefined;
        tab.resultSortColumnIndex = undefined;
        tab.resultSortDirection = undefined;
        tab.resultSortMode = undefined;
        tab.resultSortedSql = undefined;
      }
      if (staleOrder) tab.orderByInput = undefined;
      return true;
    }),
    setTableMeta: mocks.setTableMeta.mockImplementation((id: string, meta: NonNullable<QueryTab["tableMeta"]>, options: { rowIdentityPending?: boolean } = {}) => {
      const tab = mocks.tabs.find((item) => item.id === id);
      if (tab) {
        tab.tableMeta = meta;
        tab.tableMetaGeneration = mocks.metadataGeneration;
        tab.tableMetaUpdatedAt = Date.now();
        // 与真实 store 一致：仅真实元数据（columns 非空）落地才结束行标识等待
        if (options.rowIdentityPending) tab.tableMetaPending = true;
        else if (meta.columns.length > 0) tab.tableMetaPending = false;
      }
    }),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      tableOpenPageSize: mocks.tableOpenPageSize,
      infiniteScroll: mocks.infiniteScroll,
      queryResultMaxRowsEnabled: mocks.queryResultMaxRowsEnabled,
      queryResultMaxRows: mocks.queryResultMaxRows,
    },
  }),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

function tableDataTab(patch: Partial<QueryTab> = {}): QueryTab {
  return {
    id: "tab-1",
    connectionId: "postgres-1",
    database: "app",
    title: "users",
    sql: "SELECT * FROM public.users",
    result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
    mode: "data",
    isDirty: false,
    isExecuting: false,
    isCancelling: false,
    isExplaining: false,
    tableMetaUpdatedAt: Date.now(),
    tableMetaGeneration: 0,
    tableMeta: {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    },
    ...patch,
  } as QueryTab;
}

describe("useDataGridActions", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, String(value)),
        removeItem: (key: string) => storage.delete(key),
        clear: () => storage.clear(),
        key: (index: number) => [...storage.keys()][index] ?? null,
        get length() {
          return storage.size;
        },
      },
    });
    clearTableMetadataCache();
    resetRowIdLocatorStateForTests();
    vi.clearAllMocks();
    mocks.executeTabSql.mockReset();
    mocks.deleteSchemaCachePrefix.mockReset().mockResolvedValue(undefined);
    mocks.tabs.length = 0;
    mocks.tableOpenPageSize = 100;
    mocks.infiniteScroll = true;
    mocks.queryResultMaxRowsEnabled = true;
    mocks.queryResultMaxRows = 10_000;
    mocks.metadataGeneration = 0;
    mocks.getConfig.mockReturnValue({ id: "postgres-1", db_type: "postgres" });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT * FROM public.users LIMIT 100 OFFSET 0");
    mocks.buildSortedQuerySql.mockResolvedValue({ ok: true, sql: "SELECT sorted" });
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.activeResultExecutionTarget.mockReturnValue(undefined);
    mocks.lookupLocalCompletionTables.mockReturnValue([]);
    mocks.getColumns.mockResolvedValue([{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);
    mocks.listIndexes.mockResolvedValue([]);
  });

  it("manual refresh starts cache deletion without waiting and builds SQL from fresh columns", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    let release!: () => void;
    mocks.deleteSchemaCachePrefix.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    mocks.getColumns.mockResolvedValue([...tab.tableMeta!.columns, { name: "added", data_type: "text", is_nullable: true }]);
    const actions = useDataGridActions(computed(() => tab));
    const reload = actions.onReloadData(tab.id, tab.sql, "", "", "", 25, 50, "refresh");
    await vi.waitFor(() => expect(mocks.deleteSchemaCachePrefix).toHaveBeenCalledWith("object-meta:v1:postgres-1:app:public:users:"));
    // 持久缓存删除不再挡在元数据/查询前：列加载可以立即开始
    await vi.waitFor(() => expect(mocks.getColumns).toHaveBeenCalledTimes(1));
    release();
    await reload;
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id", "added"], limit: 25, offset: 50 }));
  });

  it("manual refresh keeps index discovery off the awaited path", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    let releaseIndexes!: (indexes: unknown[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));
    const reload = actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    await reload;
    // 等待段只拉列：SQL 已构建执行，listIndexes 仍未结算
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
    expect(mocks.listIndexes).toHaveBeenCalledTimes(1);
    releaseIndexes([]);
  });

  it("keeps a MySQL table editable while manual refresh index discovery is still running (#13503)", async () => {
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const tab = tableDataTab({ connectionId: "mysql-1" });
    mocks.tabs.push(tab);
    let releaseIndexes!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    // 刷新等待段只拉列；后台索引发现不得重新挂起行标识，否则
    // ContentArea 的 editable 变 false，增删/提交/回滚控件全部消失。
    await vi.waitFor(() => expect(mocks.listIndexes).toHaveBeenCalledTimes(1));
    expect(tab.tableMetaPending).toBe(false);
    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
    releaseIndexes([]);
    await vi.waitFor(() => expect(mocks.listIndexes).toHaveBeenCalledTimes(1));
    expect(tab.tableMetaPending).toBe(false);
    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
  });

  it("preserves MySQL primary keys across a manual refresh when fresh columns do not declare them (#13503)", async () => {
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const tab = tableDataTab({ connectionId: "mysql-1" });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue([{ ...tab.tableMeta!.columns[0]!, is_primary_key: false }]);
    let releaseIndexes!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    await vi.waitFor(() => expect(mocks.listIndexes).toHaveBeenCalledTimes(1));
    expect(tab.tableMetaPending).toBe(false);
    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
    releaseIndexes([{ name: "PRIMARY", columns: ["id"], is_unique: true, is_primary: true }]);
    await vi.waitFor(() => expect(tab.tableMeta?.primaryKeys).toEqual(["id"]));
    expect(tab.tableMetaPending).toBe(false);
  });

  it("manual refresh derives primary keys from fresh columns", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    // 表结构变化：旧主键 id 被删，新主键 id2
    mocks.getColumns.mockResolvedValue([{ name: "id2", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);
    const actions = useDataGridActions(computed(() => tab));
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    // 旧 PK 不在新列中：等待段不得把失效 PK 写回 tab 元数据
    expect(tab.tableMeta?.primaryKeys).toEqual(["id2"]);
  });

  it("merges the refreshed virtual key with the automatic identifier without accumulating stale columns", async () => {
    const columns = [
      { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      { name: "email", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      { name: "code", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns, primaryKeys: ["id"], automaticRowIdentifier: ["id"] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);
    const scope = { connectionId: "postgres-1", database: "app", schema: "public", tableName: "users" };
    saveVirtualRowIdentifier(scope, ["email"], columns);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["id", "email"], automaticRowIdentifier: ["id"], virtualPrimaryKeys: ["email"] });

    saveVirtualRowIdentifier(scope, ["email", "code"], columns);
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["id", "email", "code"], automaticRowIdentifier: ["id"], virtualPrimaryKeys: ["email", "code"] });

    removeVirtualRowIdentifier(scope);
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
    expect(tab.tableMeta?.automaticRowIdentifier).toEqual(["id"]);
    expect(tab.tableMeta?.virtualPrimaryKeys).toBeUndefined();
  });

  it("reads virtual keys saved under the resolved schema for unqualified PostgreSQL data tabs", async () => {
    const columns = [
      { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, resolved_schema: "public" },
      { name: "email", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, resolved_schema: "public" },
    ];
    const tab = tableDataTab({
      tableMeta: { schema: undefined, tableName: "users", tableType: "TABLE", columns, primaryKeys: ["id"], automaticRowIdentifier: ["id"] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);
    saveVirtualRowIdentifier({ connectionId: "postgres-1", database: "app", schema: "public", tableName: "users" }, ["email"], columns);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["id", "email"], automaticRowIdentifier: ["id"], virtualPrimaryKeys: ["email"] });
  });

  it("preserves MySQL automatic keys when merging a virtual key during refresh", async () => {
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const columns = [
      { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      { name: "email", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      connectionId: "mysql-1",
      tableMeta: { schema: undefined, tableName: "events", tableType: "TABLE", columns, primaryKeys: ["id"], automaticRowIdentifier: ["id"] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([]);
    saveVirtualRowIdentifier({ connectionId: "mysql-1", database: "app", schema: "app", tableName: "events" }, ["email"], columns);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["id", "email"], automaticRowIdentifier: ["id"], virtualPrimaryKeys: ["email"] });
  });

  it("keeps MySQL automatic and virtual keys when index discovery fails after refresh", async () => {
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const columns = [
      { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      { name: "email", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      connectionId: "mysql-1",
      tableMeta: { schema: undefined, tableName: "events", tableType: "TABLE", columns, primaryKeys: ["id"], automaticRowIdentifier: ["id"] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockRejectedValue(new Error("index catalog unavailable"));
    saveVirtualRowIdentifier({ connectionId: "mysql-1", database: "app", schema: "app", tableName: "events" }, ["email"], columns);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    await vi.waitFor(() => expect(mocks.listIndexes).toHaveBeenCalled());
    await vi.waitFor(() => expect(mocks.setTableMeta).toHaveBeenCalledTimes(2));
    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["id", "email"], automaticRowIdentifier: ["id"], virtualPrimaryKeys: ["email"] });
    expect(tab.tableMetaPending).toBe(false);
  });

  it("does not turn a stored virtual key into the complete identifier when MySQL index discovery fails without prior keys", async () => {
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const columns = [
      { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      { name: "email", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      connectionId: "mysql-1",
      tableMeta: { schema: undefined, tableName: "events", tableType: "TABLE", columns, primaryKeys: [] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockRejectedValue(new Error("index catalog unavailable"));
    saveVirtualRowIdentifier({ connectionId: "mysql-1", database: "app", schema: "app", tableName: "events" }, ["email"], columns);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    await vi.waitFor(() => expect(mocks.listIndexes).toHaveBeenCalled());
    await vi.waitFor(() => expect(mocks.setTableMeta).toHaveBeenCalledTimes(2));
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
    expect(tab.tableMeta?.automaticRowIdentifier).toEqual([]);
    expect(tab.tableMeta?.virtualPrimaryKeys).toBeUndefined();
    expect(tab.tableMetaPending).toBe(true);
  });

  it.each(["unique", "empty", "error"] as const)("keeps an unresolved MySQL identity pending during refresh until index discovery settles (%s)", async (outcome) => {
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const columns = [
      { name: "order_no", data_type: "varchar", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      { name: "tenant_id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      { name: "status", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      connectionId: "mysql-1",
      tableMetaPending: true,
      tableMeta: { schema: undefined, tableName: "orders", tableType: "TABLE", columns, primaryKeys: [], automaticRowIdentifier: [] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    saveVirtualRowIdentifier({ connectionId: "mysql-1", database: "app", schema: "app", tableName: "orders" }, ["tenant_id"], columns);
    let resolveIndexes!: (indexes: IndexInfo[]) => void;
    let rejectIndexes!: (error: Error) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise<IndexInfo[]>((resolve, reject) => {
        resolveIndexes = resolve;
        rejectIndexes = reject;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(mocks.executeTabSql).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(mocks.listIndexes).toHaveBeenCalledTimes(1));
    expect(tab.tableMetaPending).toBe(true);
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
    expect(tab.tableMeta?.automaticRowIdentifier).toEqual([]);
    expect(tab.tableMeta?.virtualPrimaryKeys).toBeUndefined();

    if (outcome === "unique") {
      resolveIndexes([{ name: "orders_order_no_key", columns: ["order_no"], is_unique: true, is_primary: false }]);
      await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
      expect(tab.tableMeta).toMatchObject({ primaryKeys: ["order_no", "tenant_id"], automaticRowIdentifier: ["order_no"], virtualPrimaryKeys: ["tenant_id"] });
    } else if (outcome === "empty") {
      resolveIndexes([]);
      await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
      expect(tab.tableMeta).toMatchObject({ primaryKeys: ["tenant_id"], automaticRowIdentifier: [], virtualPrimaryKeys: ["tenant_id"] });
    } else {
      rejectIndexes(new Error("index catalog unavailable"));
      await vi.waitFor(() => expect(mocks.setTableMeta).toHaveBeenCalledTimes(2));
      expect(tab.tableMetaPending).toBe(true);
      expect(tab.tableMeta?.primaryKeys).toEqual([]);
      expect(tab.tableMeta?.automaticRowIdentifier).toEqual([]);
      expect(tab.tableMeta?.virtualPrimaryKeys).toBeUndefined();
    }
  });

  it("keeps a non-MySQL table pending during refresh until index discovery restores automatic and virtual keys", async () => {
    const columns = [
      { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      { name: "email", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns, primaryKeys: ["id"], automaticRowIdentifier: ["id"] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    saveVirtualRowIdentifier({ connectionId: "postgres-1", database: "app", schema: "public", tableName: "users" }, ["email"], columns);
    let resolveIndexes!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise<IndexInfo[]>((resolve) => {
        resolveIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(tab.tableMetaPending).toBe(true);
    expect(tab.tableMeta).toMatchObject({ primaryKeys: [], automaticRowIdentifier: [] });
    expect(tab.tableMeta?.virtualPrimaryKeys).toBeUndefined();
    resolveIndexes([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);
    await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["id", "email"], automaticRowIdentifier: ["id"], virtualPrimaryKeys: ["email"] });
  });

  it("keeps keyless virtual keys after a confirmed keyless refresh", async () => {
    const columns = [
      { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      { name: "email", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns, primaryKeys: [] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    saveVirtualRowIdentifier({ connectionId: "postgres-1", database: "app", schema: "public", tableName: "users" }, ["email"], columns);
    let resolveIndexes!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise<IndexInfo[]>((resolve) => {
        resolveIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    // The awaited columns-only pass already knows the keyless virtual identity;
    // the background full metadata pass only holds tableMetaPending until its
    // index discovery confirms there is no automatic key.
    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["email"], automaticRowIdentifier: [], virtualPrimaryKeys: ["email"] });
    resolveIndexes([]);
    await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
    expect(tab.tableMeta).toMatchObject({ primaryKeys: ["email"], automaticRowIdentifier: [], virtualPrimaryKeys: ["email"] });
  });

  it("keeps Kingbase table editable after manual refresh when primary keys are populated (#13128)", async () => {
    mocks.getConfig.mockReturnValue({ id: "kingbase-1", db_type: "kingbase" });
    const tab = tableDataTab({
      connectionId: "kingbase-1",
      tableMeta: {
        schema: "lhxzztb",
        tableName: "basestr",
        tableType: "TABLE",
        columns: [{ name: "id", data_type: "bigint", is_nullable: false, column_default: "nextval('lhxzztb.basestr_id_seq'::regclass)", is_primary_key: true, extra: null }],
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue([{ name: "id", data_type: "bigint", is_nullable: false, column_default: "nextval('lhxzztb.basestr_id_seq'::regclass)", is_primary_key: true, extra: null }]);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
    await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
  });

  it("keeps a table editable after manual refresh when index metadata fails but its columns declare the key (#13473)", async () => {
    mocks.getConfig.mockReturnValue({ id: "kingbase-1", db_type: "kingbase" });
    const idColumn = { name: "TitleId", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null };
    const tab = tableDataTab({
      connectionId: "kingbase-1",
      tableMeta: { schema: "dbo", tableName: "Title", tableType: "TABLE", columns: [idColumn], primaryKeys: ["TitleId"] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue([idColumn]);
    mocks.listIndexes.mockRejectedValue(new Error("index catalog unavailable"));
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    // The background index refresh runs after the reload returns; let it settle first.
    await vi.waitFor(() => expect(mocks.listIndexes).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(tab.tableMeta?.primaryKeys).toEqual(["TitleId"]);
    expect(tab.tableMetaPending).toBe(false);
  });

  it("keeps a keyless MySQL table editable after manual refresh while index discovery is still running (#13503)", async () => {
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const keylessColumn = { name: "id", data_type: "int", is_nullable: true, column_default: null, is_primary_key: false, extra: null };
    const tab = tableDataTab({
      connectionId: "mysql-1",
      tableMeta: { schema: undefined, tableName: "events", tableType: "TABLE", columns: [keylessColumn], primaryKeys: [] },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue([keylessColumn]);
    let resolveIndexes!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise<IndexInfo[]>((resolve) => {
        resolveIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    // MySQL edits keyless rows through the keyless predicate, so an empty key
    // set is already a resolved identity and must not block the edit controls.
    expect(tab.tableMetaPending).toBe(false);
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
    expect(mocks.listIndexes).toHaveBeenCalledTimes(1);

    resolveIndexes([]);
    await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
  });

  it.each([true, false])("keeps a surviving old key read-only until index discovery settles (success=%s)", async (success) => {
    const tab = reactive(tableDataTab());
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue([{ ...tab.tableMeta!.columns[0], is_primary_key: false }]);
    let resolveIndexes!: (indexes: IndexInfo[]) => void;
    let rejectIndexes!: (error: Error) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise<IndexInfo[]>((resolve, reject) => {
        resolveIndexes = resolve;
        rejectIndexes = reject;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(mocks.executeTabSql).toHaveBeenCalledOnce();
    expect(tab.tableMetaPending).toBe(true);
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
    if (success) {
      resolveIndexes([]);
      await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
    } else {
      rejectIndexes(new Error("index discovery failed"));
      await vi.waitFor(() => expect(mocks.setTableMeta).toHaveBeenCalledTimes(2));
      expect(tab.tableMetaPending).toBe(true);
      await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "auto-refresh");
      await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
      expect(mocks.listIndexes).toHaveBeenCalledTimes(2);
    }
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
  });

  it("uses a freshly discovered unique index only after discovery finishes", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue([{ ...tab.tableMeta!.columns[0], is_primary_key: false }]);
    let resolveIndexes!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise<IndexInfo[]>((resolve) => {
        resolveIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    expect(tab.tableMetaPending).toBe(true);
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
    resolveIndexes([{ name: "users_id_unique", columns: ["id"], is_unique: true, is_primary: false }]);
    await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
    expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
  });

  it.each(["TABLE", "VIEW", "MATERIALIZED_VIEW"])("preserves Oracle synthetic projection only for eligible tables (%s)", async (tableType) => {
    mocks.getConfig.mockReturnValue({ id: "oracle-1", db_type: "oracle" });
    const tab = tableDataTab({ connectionId: "oracle-1" });
    tab.tableMeta!.tableType = tableType;
    tab.tableMeta!.columns[0].is_primary_key = false;
    tab.tableMeta!.primaryKeys = tableType === "TABLE" ? ["__DBX_ROWID"] : [];
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(tab.tableMeta!.columns);
    let resolveIndexes!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise<IndexInfo[]>((resolve) => {
        resolveIndexes = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(mocks.executeTabSql).toHaveBeenCalledOnce();
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        includeRowId: tableType === "TABLE",
        primaryKeys: tableType === "TABLE" ? ["__DBX_ROWID"] : [],
      }),
    );
    expect(tab.tableMetaPending).toBe(true);
    resolveIndexes([]);
    await vi.waitFor(() => expect(tab.tableMetaPending).toBe(false));
    expect(tab.tableMeta?.primaryKeys).toEqual(tableType === "TABLE" ? ["__DBX_ROWID"] : []);
  });

  it("keeps old metadata read-only when fresh columns fail", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    mocks.getColumns.mockRejectedValueOnce(new Error("columns failed"));
    const actions = useDataGridActions(computed(() => tab));

    await expect(actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh")).rejects.toThrow("columns failed");
    expect(tab.tableMetaPending).toBe(true);
    expect(mocks.executeTabSql).not.toHaveBeenCalled();
  });

  it("preserves rows when cache deletion fails and still executes", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    const result = tab.result;
    mocks.deleteSchemaCachePrefix.mockRejectedValueOnce(new Error("cache deletion failed"));
    const actions = useDataGridActions(computed(() => tab));
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    expect(tab.result).toBe(result);
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
  });

  it("waits for fresh columns and suppresses a duplicate refresh", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    let release!: (columns: unknown[]) => void;
    mocks.getColumns.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));
    const reload = actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    await vi.waitFor(() => expect(mocks.getColumns).toHaveBeenCalledTimes(1));
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    expect(mocks.buildTableSelectSql).not.toHaveBeenCalled();
    release([{ ...tab.tableMeta!.columns[0], name: "renamed", data_type: "bigint" }]);
    await reload;
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["renamed"] }));
    expect(tab.tableMeta!.columns[0].data_type).toBe("bigint");
  });

  it("does not execute after the tab is replaced during metadata loading", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    let release!: (columns: unknown[]) => void;
    mocks.getColumns.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));
    const reload = actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    await vi.waitFor(() => expect(mocks.getColumns).toHaveBeenCalledTimes(1));
    mocks.tabs.splice(0, 1, tableDataTab());
    release(tab.tableMeta!.columns);
    await reload;
    expect(mocks.setTableMeta).not.toHaveBeenCalled();
    expect(mocks.executeTabSql).not.toHaveBeenCalled();
  });

  it("does not execute old SQL or clear a replacement tab's loading state after SQL generation", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    let release!: (sql: string) => void;
    mocks.buildTableSelectSql.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));
    const reload = actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    await vi.waitFor(() => expect(mocks.buildTableSelectSql).toHaveBeenCalledTimes(1));
    mocks.tabs.splice(0, 1, tableDataTab({ isExecuting: true }));
    mocks.setExecuting.mockClear();
    release("SELECT old_target");
    await reload;
    expect(mocks.updateSql).not.toHaveBeenCalled();
    expect(mocks.executeTabSql).not.toHaveBeenCalled();
    expect(mocks.setExecuting).not.toHaveBeenCalled();
  });

  it.each(["closed", "retargeted", "reconnected"] as const)("abandons SQL prepared for a %s tab", async (change) => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    let release!: (sql: string) => void;
    mocks.buildTableSelectSql.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));
    const reload = actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    await vi.waitFor(() => expect(mocks.buildTableSelectSql).toHaveBeenCalledTimes(1));
    if (change === "closed") mocks.tabs.length = 0;
    if (change === "retargeted") tab.tableMeta!.tableName = "other_table";
    if (change === "reconnected") mocks.metadataGeneration++;
    release("SELECT stale_target");
    await reload;
    expect(mocks.updateSql).not.toHaveBeenCalled();
    expect(mocks.executeTabSql).not.toHaveBeenCalled();
  });

  it("does not let an older background metadata read overwrite manual refresh", async () => {
    const tab = tableDataTab({ tableMetaUpdatedAt: 1 });
    mocks.tabs.push(tab);
    const oldColumns = tab.tableMeta!.columns;
    let release!: (columns: unknown[]) => void;
    mocks.getColumns.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "auto-refresh");
    await vi.waitFor(() => expect(mocks.getColumns).toHaveBeenCalledTimes(1));
    mocks.getColumns.mockResolvedValueOnce([...oldColumns, { ...oldColumns[0], name: "added" }]);
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    expect(tab.tableMeta!.columns.map((column) => column.name)).toEqual(["id", "added"]);
    release(oldColumns);
    // Drain the old metadata promise and its consumers.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tab.tableMeta!.columns.map((column) => column.name)).toEqual(["id", "added"]);
  });

  it("uses the configured table-data default when toolbar reload has no saved pagination", async () => {
    mocks.tableOpenPageSize = 250;
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT * FROM public.users LIMIT 250 OFFSET 0");
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "refresh");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 250,
        offset: 0,
      }),
    );
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT * FROM public.users LIMIT 250 OFFSET 0", expect.objectContaining({ pagination: { limit: 250, offset: 0 } }));
    expect(mocks.executeTabSql.mock.calls[0]?.[2]).not.toHaveProperty("preserveTotalRowCountDuringExecution");
  });

  it("repairs a restored Oracle view type before building paginated SQL", async () => {
    mocks.getConfig.mockReturnValue({ id: "oracle-1", db_type: "oracle", default_schema: "REPORTING" });
    mocks.lookupLocalCompletionTables.mockReturnValue([{ name: "REPORT_ROWS", schema: "REPORTING", type: "view" }]);
    mocks.buildTableSelectSql.mockResolvedValueOnce('SELECT "ID" FROM "REPORTING"."REPORT_ROWS"');
    const tab = tableDataTab({
      connectionId: "oracle-1",
      database: "XEPDB1",
      title: "REPORT_ROWS",
      tableMeta: {
        schema: "REPORTING",
        tableName: "REPORT_ROWS",
        tableType: "TABLE",
        columns: [{ name: "ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: ["__DBX_ROWID"],
      },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 100, "refresh");

    expect(tab.tableMeta?.tableType).toBe("VIEW");
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        tableName: "REPORT_ROWS",
        tableType: "VIEW",
        includeRowId: false,
        limit: 100,
        offset: 100,
      }),
    );
  });

  it("executes the WHERE apply SQL on the emitting tab (#8216)", async () => {
    // ContentArea 的 executeSql 事件契约是 (tabId, sql)，App.vue 按此顺序透传；
    // 签名若仍是 sql-first，resolveActionTab 会拿 SQL 文本当 tab id 匹配失败，
    // 数据页筛选应用就静默不执行任何查询（只剩手动刷新可用）。
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onExecuteSql(tab.id, "SELECT * FROM public.users WHERE (status = 'active')");

    expect(mocks.updateSql).toHaveBeenCalledWith("tab-1", "SELECT * FROM public.users WHERE (status = 'active')");
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT * FROM public.users WHERE (status = 'active')", { preserveResultDuringExecution: true });
  });

  it("keeps the restored filter and sort when the no-data placeholder refresh runs (#7963)", async () => {
    // 重启后恢复的数据标签页没有 result，刷新走的是 ContentArea 空态占位符那条
    // 不带参数的入口；它必须回带标签页自身的 whereInput/orderByInput，
    // 否则刷新会重新加载整张表。
    const tab = tableDataTab({
      result: undefined,
      whereInput: "status = 'active'",
      orderByInput: '"name" DESC',
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
          { name: "status", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    const { whereInput, orderBy } = restoredDataTabReloadFilters(tab);
    // ContentArea's empty-placeholder refresh emits the owning tabId first
    // (tabId-first contract), so the filters land in the whereInput/orderBy slots.
    await actions.onReloadData(tab.id, undefined, undefined, whereInput, orderBy);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ whereInput: "status = 'active'", orderBy: '"name" DESC' }));
    expect(tab.whereInput).toBe("status = 'active'");
    expect(tab.orderByInput).toBe('"name" DESC');
  });

  it("preserves a restored data tab's source database when rebuilding stale metadata", async () => {
    mocks.getConfig.mockReturnValue({ id: "dameng-1", db_type: "dameng" });
    const tab = tableDataTab({
      connectionId: "dameng-1",
      database: "SERVICE_DB",
      schema: "APP_OWNER",
      title: "ORDERS",
      sql: "SELECT * FROM APP_OWNER.ORDERS",
      tableMetaUpdatedAt: undefined,
      tableMeta: {
        database: "APP_OWNER",
        schema: "APP_OWNER",
        tableName: "ORDERS",
        tableType: "TABLE",
        columns: [{ name: "ID", data_type: "INTEGER", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
        primaryKeys: ["ID"],
      },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, undefined, undefined, "", "");

    expect(mocks.getColumns).toHaveBeenCalledWith("dameng-1", "APP_OWNER", "APP_OWNER", "ORDERS", undefined);
    expect(mocks.setTableMeta).toHaveBeenCalledWith("tab-1", expect.objectContaining({ database: "APP_OWNER", schema: "APP_OWNER", tableName: "ORDERS" }));
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ database: "APP_OWNER", schema: "APP_OWNER", tableName: "ORDERS" }));
  });

  it("still clears the stored filter when a mounted grid refreshes with an emptied WHERE input", async () => {
    // 对照：DataGrid 的 currentWhereInput() 在用户清空筛选时返回 undefined，
    // 所以 onReloadData 里不能无条件回退到 tab.whereInput。
    const tab = tableDataTab({ whereInput: "status = 'active'" });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", undefined, undefined, undefined, undefined, "refresh");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ whereInput: undefined, orderBy: undefined }));
    expect(tab.whereInput).toBe("");
  });

  it("preserves the toolbar page segment and offset for table-data refresh", async () => {
    const tab = tableDataTab({
      resultPageLimit: 25,
      resultPageOffset: 50,
    });
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT * FROM public.users LIMIT 25 OFFSET 50");
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 25, 50, "refresh");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ limit: 25, offset: 50 }));
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT * FROM public.users LIMIT 25 OFFSET 50", expect.objectContaining({ pagination: { limit: 25, offset: 50 } }));
    expect(mocks.executeTabSql.mock.calls[0]?.[2]).not.toHaveProperty("preserveTotalRowCountDuringExecution");
  });

  it("keeps infinite-scroll appends for ordinary table-data pages", async () => {
    const tab = tableDataTab({
      result: {
        columns: ["id"],
        rows: Array.from({ length: 100 }, (_, index) => [index + 1]),
        affected_rows: 0,
        execution_time_ms: 1,
      },
    });
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT * FROM public.users LIMIT 100 OFFSET 100");
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 100, 100);

    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT * FROM public.users LIMIT 100 OFFSET 100", expect.objectContaining({ appendResult: { maxRows: 10_000 } }));
  });

  it("budgets a load-all large-value preview against the rows the table still has", async () => {
    const columns = [
      { name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      ...Array.from({ length: 10 }, (_, index) => ({ name: `payload_${index}`, data_type: "varchar(64)", is_nullable: true, column_default: null, is_primary_key: false, extra: null })),
    ];
    const tab = tableDataTab({
      resultTotalRowCount: 506,
      resultPageLimit: 100,
      resultPageOffset: 0,
      result: {
        columns: ["id", "payload_0"],
        rows: Array.from({ length: 100 }, (_, index) => [index + 1, "19999386"]),
        affected_rows: 0,
        execution_time_ms: 1,
      },
      tableMeta: { schema: "ads", tableName: "ads_platform_order_receiver", tableType: "TABLE", columns, primaryKeys: ["id"] },
    });
    mocks.buildTableSelectSql.mockResolvedValueOnce('SELECT * FROM "ads"."ads_platform_order_receiver" LIMIT 99900 OFFSET 100;');
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    // "Load all" asks for the whole remaining table; the preview budget has to be
    // spread over the 406 rows that can still arrive, not over the 99_900 asked for.
    await actions.onPaginate(tab.id, 100, 99_900, "", undefined, true);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ limit: 99_900, offset: 100, largeValuePreviewSize: 1033 }));
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", expect.any(String), expect.objectContaining({ pagination: { offset: 100, limit: 99_900, sessionId: undefined, clientSessionId: undefined } }));
  });

  it("allows load-all to append rows past the continuous query result cap", async () => {
    mocks.queryResultMaxRows = 100_000;
    const tab = tableDataTab({
      id: "tab-large",
      resultTotalRowCount: 260_000,
      resultPageLimit: 100,
      resultPageOffset: 0,
      result: {
        columns: ["id"],
        rows: Array.from({ length: 100_000 }, (_, index) => [index + 1]),
        affected_rows: 0,
        execution_time_ms: 1,
      },
    });
    mocks.buildTableSelectSql.mockResolvedValueOnce('SELECT * FROM "public"."users" LIMIT 100000 OFFSET 100000;');
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 100_000, 100_000, "", undefined, true);

    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      "tab-large",
      expect.any(String),
      expect.objectContaining({
        appendResult: {
          maxRows: MAX_QUERY_RESULT_MAX_ROWS,
        },
      }),
    );
  });

  it("continues the matching Cassandra table cursor and client session", async () => {
    mocks.infiniteScroll = false;
    mocks.getConfig.mockReturnValue({ id: "cassandra-1", db_type: "cassandra" });
    mocks.buildTableSelectSql.mockResolvedValueOnce('SELECT * FROM "paged_rows";');
    const active = tableDataTab({ id: "tab-a" });
    const target = tableDataTab({
      id: "tab-b",
      connectionId: "cassandra-1",
      resultPageLimit: 100,
      resultPageOffset: 0,
      resultClientSessionId: "tab-b",
      result: {
        columns: ["id"],
        rows: Array.from({ length: 100 }, (_, index) => [index]),
        affected_rows: 0,
        execution_time_ms: 1,
        session_id: "cassandra-page-1",
        has_more: true,
      },
    });
    mocks.tabs.push(active, target);
    const actions = useDataGridActions(computed(() => active));

    await actions.onPaginate(target.id, 100, 100);

    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      "tab-b",
      'SELECT * FROM "paged_rows";',
      expect.objectContaining({
        pagination: { offset: 100, limit: 100, sessionId: "cassandra-page-1", clientSessionId: "tab-b" },
      }),
    );
  });

  it("restarts Cassandra table cursors for jumps and page-size changes", async () => {
    mocks.infiniteScroll = false;
    mocks.getConfig.mockReturnValue({ id: "cassandra-1", db_type: "cassandra" });
    mocks.buildTableSelectSql.mockResolvedValue('SELECT * FROM "paged_rows";');
    const tab = tableDataTab({
      connectionId: "cassandra-1",
      resultPageLimit: 100,
      resultPageOffset: 0,
      resultClientSessionId: "tab-1",
      result: {
        columns: ["id"],
        rows: Array.from({ length: 100 }, (_, index) => [index]),
        affected_rows: 0,
        execution_time_ms: 1,
        session_id: "cassandra-page-1",
        has_more: true,
      },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 300, 100);
    await actions.onPaginate(tab.id, 100, 50);

    expect(mocks.executeTabSql.mock.calls.map((call) => call[2].pagination)).toEqual([
      { offset: 300, limit: 100, sessionId: undefined, clientSessionId: undefined },
      { offset: 100, limit: 50, sessionId: undefined, clientSessionId: undefined },
    ]);
  });

  it("ignores a stale structured order when its column was renamed", async () => {
    const tab = tableDataTab({
      resultSortColumn: "old_name",
      resultSortColumnIndex: 1,
      resultSortDirection: "asc",
      resultSortMode: "database",
      orderByInput: '"old_name" ASC',
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", '"old_name" ASC', undefined, undefined, "refresh");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: undefined }));
    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.resultSortDirection).toBeUndefined();
    expect(tab.orderByInput).toBeUndefined();
  });

  it("ignores a stale order emitted by a mounted grid after the stored sort was cleared", async () => {
    const tab = tableDataTab({
      orderByInput: undefined,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", '"old_name" ASC', undefined, undefined, "refresh");

    expect(mocks.clearInvalidDataTabSort).toHaveReturnedWith(false);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: undefined }));
    expect(tab.orderByInput).toBeUndefined();
  });

  it("keeps a manual order when only residual structured sort state is stale", async () => {
    const tab = tableDataTab({
      resultSortColumn: "old_name",
      resultSortColumnIndex: 1,
      resultSortDirection: "asc",
      resultSortMode: "database",
      orderByInput: "LOWER(new_name) ASC",
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "LOWER(new_name) ASC", undefined, undefined, "refresh");

    expect(mocks.clearInvalidDataTabSort).toHaveReturnedWith(true);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: "LOWER(new_name) ASC" }));
    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.orderByInput).toBe("LOWER(new_name) ASC");
  });

  it("keeps the active column sort when a refresh rebuilds the same columns", async () => {
    // issue #13350 的期望行为：列头排序后点刷新，只要排序列仍在重建后的表结构里，
    // ORDER BY 必须原样下推，排序状态原样保留，数据继续按该列有序。
    const columns = [
      { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      { name: "create_time", data_type: "timestamp", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      resultSortColumn: "create_time",
      resultSortColumnIndex: 1,
      resultSortDirection: "asc",
      resultSortMode: "database",
      orderByInput: '"create_time" ASC',
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns,
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", '"create_time" ASC', undefined, undefined, "refresh");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: '"create_time" ASC' }));
    expect(tab.resultSortColumn).toBe("create_time");
    expect(tab.resultSortDirection).toBe("asc");
    expect(tab.orderByInput).toBe('"create_time" ASC');
  });

  it("clears the header sort state when a refresh drops the incoming order", async () => {
    // 不变量（issue #13350 的用户可见症状）：刷新一旦移除 ORDER BY，列头排序图标
    // 必须同步熄灭，否则出现「图标亮、数据无序」的错位。构造 grid 发来的 orderBy
    // 引用了已不存在的列，而标签页排序状态仍指向存活的 create_time —— 元数据
    // 重建不会清理它，移除 ORDER BY 后排序状态必须一并清理。
    const columns = [
      { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      { name: "create_time", data_type: "timestamp", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];
    const tab = tableDataTab({
      resultSortColumn: "create_time",
      resultSortColumnIndex: 1,
      resultSortDirection: "asc",
      resultSortMode: "database",
      orderByInput: '"create_time" ASC',
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns,
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    mocks.getColumns.mockResolvedValue(columns);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", '"ghost_col" ASC', undefined, undefined, "refresh");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: undefined }));
    expect(tab.orderByInput).toBeUndefined();
    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.resultSortColumnIndex).toBeUndefined();
    expect(tab.resultSortDirection).toBeUndefined();
    expect(tab.resultSortMode).toBeUndefined();
  });

  it("keeps SQL result toolbar reload free of table pagination defaults", async () => {
    const tab = {
      id: "tab-1",
      connectionId: "postgres-1",
      database: "app",
      title: "Query",
      sql: "SELECT 1",
      result: { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab;
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "refresh");

    expect(mocks.buildTableSelectSql).not.toHaveBeenCalled();
    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      "tab-1",
      "SELECT 1",
      expect.objectContaining({
        resultBaseSql: "SELECT 1",
        resultSortedSql: undefined,
        preserveResultDuringExecution: true,
        refreshActiveResultRun: true,
      }),
    );
  });

  it("does not mark explicit executions as in-place result refreshes", async () => {
    const tab = {
      id: "tab-1",
      connectionId: "postgres-1",
      database: "app",
      title: "Query",
      sql: "SELECT 1",
      result: { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab;
    const actions = useDataGridActions(computed(() => tab));

    await actions.onExecuteSql(tab.id, "SELECT 2");

    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT 2", expect.objectContaining({ preserveResultDuringExecution: true }));
    expect(mocks.executeTabSql.mock.calls[0]![2]).not.toHaveProperty("refreshActiveResultRun");
  });

  it("marks row identity pending and refreshes metadata when real columns are missing, despite fallback result columns", async () => {
    // 恢复的占位身份：真实 tableMeta.columns 为空，但存在（失败）结果列。
    // tableMetaForDataTab 会用结果列合成 columns，不得据此跳过刷新
    const tab = tableDataTab({
      tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns: [], primaryKeys: [] },
      tableMetaUpdatedAt: Date.now(),
      result: { columns: ["Error"], rows: [["boom"]], affected_rows: 0, execution_time_ms: 1 },
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "refresh");

    // Explicit refresh waits for actual metadata rather than projecting fallback error columns.
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id"] }));
    await vi.waitFor(() => {
      expect(mocks.getColumns).toHaveBeenCalled();
      expect(mocks.setTableMeta).toHaveBeenCalledWith("tab-1", expect.objectContaining({ primaryKeys: ["id"] }));
      expect(tab.tableMetaPending).toBe(false);
    });
  });

  it("reuses an in-flight metadata refresh when a later reload can apply the result", async () => {
    const tab = tableDataTab({
      tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns: [], primaryKeys: [] },
      tableMetaUpdatedAt: Date.now(),
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    // 第一轮：stale-tab 早退（tabs 里找不到匹配项时 refreshDataTabTableMeta 直接返回）
    mocks.tabs.length = 0;
    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "auto-refresh");
    await vi.waitFor(() => expect(mocks.getColumns).toHaveBeenCalledTimes(1));
    expect(mocks.setTableMeta).not.toHaveBeenCalled();
    expect(tab.tableMetaPending).toBe(true);

    // 第二轮：真实 columns 仍为空，新的消费者加入同一在途请求；共享缓存应
    // 去重后端调用，但本轮仍要在目标恢复后落地结果
    mocks.tabs.push(tab);
    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "auto-refresh");
    await vi.waitFor(() => {
      expect(mocks.getColumns).toHaveBeenCalledTimes(1);
      expect(mocks.setTableMeta).toHaveBeenCalledWith("tab-1", expect.objectContaining({ primaryKeys: ["id"] }));
    });
  });

  it("defers the Dameng metadata refresh until after the reload query", async () => {
    mocks.getConfig.mockReturnValue({ id: "dameng-1", db_type: "dameng" });
    const callOrder: string[] = [];
    const tab = tableDataTab({
      connectionId: "dameng-1",
      tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns: [], primaryKeys: [] },
      tableMetaUpdatedAt: Date.now(),
    });
    mocks.executeTabSql.mockImplementationOnce(async () => {
      callOrder.push("query");
      // 查询执行期间：元数据尚未启动，行标识等待保持
      expect(tab.tableMetaPending).toBe(true);
    });
    mocks.getColumns.mockImplementationOnce(async () => {
      callOrder.push("metadata");
      return [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }];
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "auto-refresh");

    // Dameng 元数据必须排在数据查询之后（串行约束，同 useSidebarDataOpenRuntime）；
    // 真实元数据落地后结束行标识等待
    await vi.waitFor(() => {
      expect(callOrder).toEqual(["query", "metadata"]);
      expect(tab.tableMetaPending).toBe(false);
      expect(tab.tableMeta?.primaryKeys).toEqual(["id"]);
    });
  });

  it("starts the deferred Dameng metadata refresh even when the reload query rejects", async () => {
    mocks.getConfig.mockReturnValue({ id: "dameng-1", db_type: "dameng" });
    mocks.executeTabSql.mockRejectedValueOnce(new Error("query failed"));
    const tab = tableDataTab({
      connectionId: "dameng-1",
      tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns: [], primaryKeys: [] },
      tableMetaUpdatedAt: Date.now(),
    });
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    // 查询 reject 仍会重新抛出，但元数据刷新必须已启动，标签页可恢复
    await expect(actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "auto-refresh")).rejects.toThrow("query failed");
    await vi.waitFor(() => {
      expect(mocks.getColumns).toHaveBeenCalled();
      expect(tab.tableMetaPending).toBe(false);
    });
  });

  it("rebuilds table metadata before the first toolbar reload after a reconnect boundary", async () => {
    const tab = tableDataTab({
      tableMetaUpdatedAt: undefined,
      tableMetaGeneration: 0,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
        primaryKeys: ["id"],
      },
    });
    mocks.tabs.push(tab);
    mocks.metadataGeneration = 1;
    mocks.getColumns.mockResolvedValueOnce([
      { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      { name: "age", data_type: "integer", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ]);
    mocks.listIndexes.mockResolvedValueOnce([]);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "refresh");

    expect(mocks.getColumns).toHaveBeenCalledTimes(1);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id", "age"] }));
    expect(tab.tableMeta?.columns.map((column) => column.name)).toEqual(["id", "age"]);
    expect(tab.tableMetaGeneration).toBe(1);
    expect(tab.tableMetaUpdatedAt).toBeDefined();
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
  });

  it("rebuilds table metadata on the first toolbar reload after a dead-pool reconnect", async () => {
    const tab = tableDataTab({
      tableMetaGeneration: 0,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "old_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: [],
      },
    });
    mocks.tabs.push(tab);
    mocks.ensureConnected.mockImplementationOnce(async () => {
      mocks.metadataGeneration = 1;
    });
    mocks.getColumns.mockResolvedValueOnce([{ name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null }]);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "refresh");

    expect(mocks.ensureConnected).toHaveBeenCalled();
    expect(mocks.getColumns).toHaveBeenCalledTimes(1);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["new_name"] }));
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
  });

  it("does not refetch metadata on a warm automatic reload in the same generation", async () => {
    const tab = tableDataTab();
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "auto-refresh");

    expect(mocks.getColumns).not.toHaveBeenCalled();
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id"] }));
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
  });

  it("drops an in-flight toolbar metadata write after disconnect bumps generation", async () => {
    const tab = tableDataTab({
      tableMetaUpdatedAt: undefined,
      tableMetaGeneration: 0,
    });
    mocks.tabs.push(tab);
    mocks.metadataGeneration = 0;
    let resolveColumns!: (columns: Array<{ name: string; data_type: string; is_nullable: boolean; column_default: null; is_primary_key: boolean; extra: null }>) => void;
    mocks.getColumns.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveColumns = resolve;
      }),
    );
    const actions = useDataGridActions(computed(() => tab));
    const reload = actions.onReloadData(tab.id, tab.sql, "", "", "", undefined, undefined, "refresh");
    await vi.waitFor(() => expect(mocks.getColumns).toHaveBeenCalledTimes(1));

    mocks.metadataGeneration = 1;
    tab.tableMetaUpdatedAt = undefined;
    resolveColumns([{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);
    await reload;

    expect(mocks.setTableMeta).not.toHaveBeenCalled();
    expect(tab.tableMeta?.columns.map((column) => column.name)).toEqual(["id"]);
    expect(tab.tableMetaUpdatedAt).toBeUndefined();
    expect(tab.tableMetaGeneration).toBe(0);
    expect(mocks.buildTableSelectSql).not.toHaveBeenCalled();
    expect(mocks.executeTabSql).not.toHaveBeenCalled();
  });

  it("excludes hidden primary keys and remaps the selected column for database sorting", async () => {
    const tab = {
      id: "tab-1",
      connectionId: "postgres-1",
      database: "app",
      title: "Query",
      sql: "SELECT name, email FROM users",
      resultBaseSql: "SELECT name, email FROM users",
      result: {
        columns: ["name", "__DBX_PK_0", "email"],
        hidden_column_indexes: [1],
        rows: [["Alice", 7, "alice@example.com"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab;
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "email", 2, "asc");

    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      "tab-1",
      "SELECT name, email FROM users",
      expect.objectContaining({
        resultBaseSql: "SELECT name, email FROM users",
        refreshActiveResultRun: true,
        querySort: {
          resultColumns: ["name", "email"],
          columnIndex: 1,
          column: "email",
          direction: "asc",
        },
      }),
    );
  });

  it("sorts MongoDB results without overwriting the editor script (#16040)", async () => {
    mocks.getConfig.mockReturnValue({ id: "mongo-1", db_type: "mongodb", driver_profile: "mongodb-legacy" });
    const script = ["db.users.find({})", 'db.orders.find({status: "paid"})', 'db.logs.find({level: "error"})'].join("\n\n");
    const executed = 'db.logs.find({level: "error"})';
    const tab = {
      id: "tab-1",
      connectionId: "mongo-1",
      database: "app",
      title: "Saved queries",
      sql: script,
      savedSqlId: "saved-1",
      lastExecutedSql: executed,
      resultBaseSql: executed,
      result: {
        columns: ["createTime"],
        rows: [["2026-01-01"]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceStatement: executed,
      },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab;
    const actions = useDataGridActions(computed(() => tab));
    const sortedSql = 'db.logs.find({level: "error"}).sort({"createTime":-1})';

    await actions.onSort(tab.id, "createTime", 0, "desc");

    // 结果排序只更新结果集状态，编辑器中的多语句脚本必须原样保留。
    expect(mocks.updateSql).not.toHaveBeenCalled();
    expect(tab.sql).toBe(script);
    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      tab.id,
      sortedSql,
      expect.objectContaining({
        resultBaseSql: executed,
        resultSortedSql: sortedSql,
        replaceActiveResultInGroup: true,
      }),
    );
  });

  it("advances Elasticsearch cursors when jumping across pages", async () => {
    mocks.infiniteScroll = false;
    mocks.getConfig.mockReturnValue({ id: "elasticsearch-1", db_type: "elasticsearch" });
    const tab = reactive({
      id: "tab-1",
      connectionId: "elasticsearch-1",
      database: "",
      title: "Query",
      sql: "SELECT * FROM `dbx-app-logs-v1` AS dalv",
      resultBaseSql: "SELECT * FROM `dbx-app-logs-v1` AS dalv",
      resultPageLimit: 100,
      resultPageOffset: 0,
      resultSessionId: "cursor-1",
      resultClientSessionId: "client-1",
      result: {
        columns: ["message"],
        rows: [["page-1"]],
        affected_rows: 100_000,
        execution_time_ms: 1,
        session_id: "cursor-1",
        has_more: true,
      },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab);
    mocks.executeTabSql.mockImplementation(async (_id, _sql, options) => {
      const pagination = options.pagination as { offset: number };
      expect(tab.resultPageJumpProgress).toEqual({
        completedRequests: pagination.offset / 100 - 1,
        totalRequests: 3,
        targetPage: 4,
      });
      if (options.retainDisplayedResult) {
        expect(tab.resultPageOffset).toBe(0);
        tab.resultSessionId = `cursor-${pagination.offset / 100 + 1}`;
        return;
      }
      tab.resultPageOffset = pagination.offset;
      tab.resultSessionId = `cursor-${pagination.offset / 100 + 1}`;
      tab.result = {
        columns: ["message"],
        rows: [[`page-${pagination.offset / 100 + 1}`]],
        affected_rows: 100_000,
        execution_time_ms: 1,
        session_id: `cursor-${pagination.offset / 100 + 1}`,
        has_more: true,
      };
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 300, 100);

    expect(mocks.executeTabSql.mock.calls.map((call) => call[2].pagination)).toEqual([
      { offset: 100, limit: 100, sessionId: "cursor-1", clientSessionId: "client-1" },
      { offset: 200, limit: 100, sessionId: "cursor-2", clientSessionId: "client-1" },
      { offset: 300, limit: 100, sessionId: "cursor-3", clientSessionId: "client-1" },
    ]);
    expect(mocks.executeTabSql.mock.calls.map((call) => call[2].retainDisplayedResult)).toEqual([true, true, undefined]);
    expect(mocks.executeTabSql.mock.calls.map((call) => call[2].refreshActiveResultRun)).toEqual([true, true, true]);
    expect(tab.resultPageOffset).toBe(300);
    expect(tab.resultPageJumpProgress).toBeUndefined();
  });

  it("does not reuse an exhausted Elasticsearch cursor for a new page", async () => {
    mocks.infiniteScroll = false;
    mocks.getConfig.mockReturnValue({ id: "elasticsearch-1", db_type: "elasticsearch" });
    const tab = reactive({
      id: "tab-1",
      connectionId: "elasticsearch-1",
      database: "",
      title: "Query",
      sql: "SELECT * FROM `dbx-app-logs-v1` AS dalv",
      resultBaseSql: "SELECT * FROM `dbx-app-logs-v1` AS dalv",
      resultPageLimit: 100,
      resultPageOffset: 0,
      resultSessionId: "exhausted-cursor",
      resultClientSessionId: "client-1",
      result: {
        columns: ["message"],
        rows: [["page-1"]],
        affected_rows: 1,
        execution_time_ms: 1,
        session_id: "exhausted-cursor",
        has_more: false,
      },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 100, 100);

    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      "tab-1",
      tab.sql,
      expect.objectContaining({
        pagination: { offset: 100, limit: 100, sessionId: undefined },
      }),
    );
    expect(mocks.executeTabSql.mock.calls[0]?.[2]).not.toHaveProperty("retainDisplayedResult");
  });

  it("uses the active multi-database result target for pagination", async () => {
    const tab = {
      id: "tab-1",
      connectionId: "source-1",
      database: "source_db",
      title: "Query",
      sql: "SELECT * FROM users",
      resultBaseSql: "SELECT * FROM users",
      resultPageLimit: 100,
      resultPageOffset: 0,
      result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isExplaining: false,
    } as QueryTab;
    const target = { connectionId: "target-2", database: "reporting", schema: "audit" };
    mocks.activeResultExecutionTarget.mockReturnValue(target);
    mocks.getConfig.mockImplementation((id: string) => ({ id, db_type: "postgres" }));
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 100, 100);

    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      "tab-1",
      "SELECT * FROM users",
      expect.objectContaining({
        executionTarget: target,
        targetContext: { scope: "database", database: "reporting", schema: "audit" },
        pagination: { offset: 100, limit: 100, sessionId: undefined },
      }),
    );
  });

  it("database-sorts a paginated table from the first page instead of reordering the current page", async () => {
    const fullRows = [...Array.from({ length: 10 }, (_, index) => [50 + index]), ...Array.from({ length: 20 }, (_, index) => [index + 1])];
    const tab = tableDataTab({
      result: { columns: ["sort_value"], rows: fullRows.slice(0, 10), affected_rows: 30, execution_time_ms: 1 },
      resultPageLimit: 10,
      resultPageOffset: 10,
      whereInput: "status = 'active'",
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "sort_value", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: [],
      },
    });
    mocks.infiniteScroll = false;
    mocks.buildTableSelectSql.mockImplementationOnce(async (options) => {
      expect(options).toMatchObject({ orderBy: '"sort_value" ASC', whereInput: "status = 'active'", limit: 10, offset: 0 });
      return 'SELECT "sort_value" FROM public.users WHERE (status = \'active\') ORDER BY "sort_value" ASC LIMIT 10 OFFSET 0';
    });
    mocks.executeTabSql.mockImplementationOnce(async (_id, _sql, options) => {
      expect(options.pagination).toEqual({ limit: 10, offset: 0 });
      const sortedRows = [...fullRows].sort((left, right) => Number(left[0]) - Number(right[0]));
      tab.result = { ...tab.result!, rows: sortedRows.slice(0, 10) };
      tab.resultPageLimit = options.pagination.limit;
      tab.resultPageOffset = options.pagination.offset;
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "sort_value", 0, "asc", "status = 'active'");

    expect(tab.result?.rows.map((row) => row[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(tab.orderByInput).toBe('"sort_value" ASC');
    expect(mocks.sortTabResultLocally).not.toHaveBeenCalled();
    expect(mocks.executeTabSql).toHaveBeenCalledWith(
      "tab-1",
      expect.any(String),
      expect.objectContaining({
        pagination: { limit: 10, offset: 0 },
        preserveTotalRowCountDuringExecution: true,
      }),
    );
  });

  it.each([
    ["asc", '"sort_value" ASC'],
    ["desc", '"sort_value" DESC'],
  ] as const)("immediately executes paginated table %s sorting with its page size", async (direction, orderBy) => {
    const tab = tableDataTab({
      resultPageLimit: 7,
      resultPageOffset: 14,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "sort_value", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: [],
      },
    });
    mocks.infiniteScroll = false;
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT sorted");
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "sort_value", 0, direction, "status = 'active'", "database");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy, whereInput: "status = 'active'", limit: 7, offset: 0 }));
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT sorted", expect.objectContaining({ pagination: { limit: 7, offset: 0 }, preserveTotalRowCountDuringExecution: true }));
    expect(tab.resultSortMode).toBe("database");
  });

  it("keeps the tab ORDER BY input untouched when the grid supplies the effective ORDER BY", async () => {
    const tab = tableDataTab({
      resultPageLimit: 7,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [
          { name: "sort_value", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
          { name: "created_at", data_type: "timestamp", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
        ],
        primaryKeys: [],
      },
    });
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT sorted");
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "sort_value", 0, "asc", undefined, "database", '"sort_value" ASC, "created_at" DESC');

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: '"sort_value" ASC, "created_at" DESC', limit: 7, offset: 0 }));
    // The grid already mirrored this sort into the tab's update events; writing the
    // header clause here too would duplicate it on refresh/restore (#16782/#16758).
    expect(tab.orderByInput).toBeUndefined();
  });

  it("keeps the mirrored grid sort single-valued when the tab already holds both fields", async () => {
    const tab = tableDataTab({
      orderByInput: "",
      structuredOrderByInput: '"sort_value" ASC',
      resultPageLimit: 7,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "sort_value", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: [],
      },
    });
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT sorted");
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "sort_value", 0, "asc", undefined, "database", '"sort_value" ASC');

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: '"sort_value" ASC' }));
    expect(tab.orderByInput).toBe("");
    expect(restoredDataTabReloadFilters(tab)).toEqual({ whereInput: undefined, orderBy: '"sort_value" ASC' });
  });

  it("does not mirror a structured column sort into orderByInput and preserves it across pagination (#16814)", async () => {
    const tab = tableDataTab({
      result: { columns: ["id"], rows: Array.from({ length: 10 }, (_, index) => [index + 1]), affected_rows: 30, execution_time_ms: 1 },
      resultPageLimit: 10,
      resultPageOffset: 0,
      structuredOrderByInput: '"id" DESC',
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
        primaryKeys: ["id"],
      },
    });
    mocks.infiniteScroll = false;
    mocks.buildTableSelectSql.mockResolvedValue("SELECT sorted");
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "id", 0, "desc", undefined, "database", '"id" DESC');

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: '"id" DESC', limit: 10, offset: 0 }));
    expect(tab.orderByInput).toBeUndefined();
    expect(tab.structuredOrderByInput).toBe('"id" DESC');

    await actions.onPaginate(tab.id, 10, 10);
    expect(mocks.buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: '"id" DESC', limit: 10, offset: 10 }));
  });

  it("clears stale structuredOrderByInput when switching a data tab sort to local mode (#16814)", async () => {
    const tab = tableDataTab({
      result: { columns: ["id"], rows: [[2], [1]], affected_rows: 2, execution_time_ms: 1 },
      structuredOrderByInput: '"id" DESC',
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
        primaryKeys: ["id"],
      },
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "id", 0, "asc", undefined, "local");

    expect(tab.orderByInput).toBeUndefined();
    expect(tab.structuredOrderByInput).toBeUndefined();
  });

  it("clears paginated table sorting by querying the first page without the generated order", async () => {
    const tab = tableDataTab({
      resultSortColumn: "sort_value",
      resultSortColumnIndex: 0,
      resultSortDirection: "desc",
      resultSortMode: "database",
      orderByInput: '"sort_value" DESC',
      resultPageLimit: 10,
      resultPageOffset: 20,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "sort_value", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: [],
      },
    });
    mocks.infiniteScroll = false;
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT unsorted");
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "sort_value", 0, null, "status = 'active'", "database");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: undefined, whereInput: "status = 'active'", limit: 10, offset: 0 }));
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT unsorted", expect.objectContaining({ pagination: { limit: 10, offset: 0 }, preserveTotalRowCountDuringExecution: true }));
    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.resultSortDirection).toBeUndefined();
    expect(tab.resultSortMode).toBeUndefined();
    expect(tab.orderByInput).toBeUndefined();
  });

  it("keeps the database order and WHERE clause when fetching the next page", async () => {
    const tab = tableDataTab({
      result: { columns: ["sort_value"], rows: Array.from({ length: 10 }, (_, index) => [index + 1]), affected_rows: 30, execution_time_ms: 1 },
      resultSortColumn: "sort_value",
      resultSortColumnIndex: 0,
      resultSortDirection: "asc",
      resultSortMode: "database",
      orderByInput: '"sort_value" ASC',
      resultPageLimit: 10,
      resultPageOffset: 0,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "sort_value", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: [],
      },
    });
    mocks.infiniteScroll = false;
    mocks.buildTableSelectSql.mockResolvedValueOnce("SELECT sorted page 2");
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 10, 10, "status = 'active'");

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: '"sort_value" ASC', whereInput: "status = 'active'", limit: 10, offset: 10 }));
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT sorted page 2", expect.objectContaining({ pagination: { offset: 10, limit: 10 }, preserveTotalRowCountDuringExecution: true }));
  });

  it("keeps explicit local sorting local without issuing a database request", async () => {
    const tab = tableDataTab({
      result: { columns: ["sort_value"], rows: [[50], [60], [70]], affected_rows: 30, execution_time_ms: 1 },
      resultPageLimit: 10,
      resultPageOffset: 10,
      tableMeta: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "sort_value", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null }],
        primaryKeys: [],
      },
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "sort_value", 0, "asc", "status = 'active'", "local");

    expect(mocks.sortTabResultLocally).toHaveBeenCalledWith("tab-1", "sort_value", 0, "asc");
    expect(mocks.buildTableSelectSql).not.toHaveBeenCalled();
    expect(mocks.executeTabSql).not.toHaveBeenCalled();
    expect(tab.orderByInput).toBeUndefined();
  });

  it("adds the result's primary key as a tie-breaker when sorting a SQL query result in the database", async () => {
    const tab = {
      id: "tab-1",
      connectionId: "postgres-1",
      database: "app",
      title: "Query",
      sql: "SELECT * FROM sales ORDER BY id DESC",
      resultBaseSql: "SELECT * FROM sales ORDER BY id DESC",
      result: { columns: ["id", "kdrq", "spmc"], rows: [[1, "2026-10-01", "a"]], affected_rows: 0, execution_time_ms: 1 },
      tableMeta: { schema: "public", tableName: "sales", columns: [], primaryKeys: ["id"] },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as unknown as QueryTab;
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "kdrq", 1, "asc", undefined, "database");

    expect(mocks.buildSortedQuerySql).toHaveBeenCalledWith(expect.objectContaining({ resultColumns: ["id", "kdrq", "spmc"], columnIndex: 1, tieBreakerColumnIndexes: [0] }));
  });

  it("does not add a tie-breaker when the result lacks part of the primary key", async () => {
    const tab = {
      id: "tab-1",
      connectionId: "postgres-1",
      database: "app",
      title: "Query",
      sql: "SELECT order_id, kdrq FROM order_lines",
      resultBaseSql: "SELECT order_id, kdrq FROM order_lines",
      result: { columns: ["order_id", "kdrq"], rows: [[1, "2026-10-01"]], affected_rows: 0, execution_time_ms: 1 },
      querySourceColumns: ["order_id", "kdrq"],
      tableMeta: { schema: "public", tableName: "order_lines", columns: [], primaryKeys: ["order_id", "line_no"] },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as unknown as QueryTab;
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "kdrq", 1, "asc", undefined, "database");

    expect(mocks.buildSortedQuerySql).toHaveBeenCalledWith(expect.objectContaining({ columnIndex: 1, tieBreakerColumnIndexes: [] }));
  });

  it("keeps SQL query result database sorting on the first page when the result is paginated", async () => {
    const tab = {
      id: "tab-1",
      connectionId: "postgres-1",
      database: "app",
      title: "Query",
      sql: "SELECT sort_value FROM users",
      resultBaseSql: "SELECT sort_value FROM users",
      resultPageLimit: 10,
      resultPageOffset: 20,
      result: { columns: ["sort_value"], rows: [[50]], affected_rows: 30, execution_time_ms: 1 },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab;
    mocks.buildSortedQuerySql.mockResolvedValueOnce({ ok: true, sql: "SELECT sorted" });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "sort_value", 0, "desc", undefined, "database");

    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", "SELECT sorted", expect.objectContaining({ pagination: { limit: 10, offset: 0 }, preserveTotalRowCountDuringExecution: true }));
  });

  it("retries a failed keyless-table load without the row-id locator and remembers the connection (#12647)", async () => {
    const keylessColumn = { name: "id", data_type: "integer", is_nullable: true, column_default: null, is_primary_key: false, extra: null };
    // refresh 意图会用 getColumns 重建元数据：保持重建后仍然无主键
    mocks.getColumns.mockResolvedValue([keylessColumn]);
    const tab = tableDataTab({
      tableMeta: {
        schema: "public",
        tableName: "events",
        tableType: "TABLE",
        columns: [keylessColumn],
        primaryKeys: [],
      },
    });
    mocks.tabs.push(tab);
    const locatorSql = `SELECT tableoid::text || ':' || ctid::text || ':' || xmin::text AS "__DBX_ROWID", * FROM "public"."events" LIMIT 100 OFFSET 0;`;
    const fallbackSql = `SELECT * FROM "public"."events" LIMIT 100 OFFSET 0;`;
    mocks.buildTableSelectSql.mockImplementation(({ includeRowId }: { includeRowId?: boolean }) => Promise.resolve(includeRowId ? locatorSql : fallbackSql));
    mocks.executeTabSql.mockImplementation(async (_id: string, sql: string) => {
      tab.result = sql.includes("__DBX_ROWID")
        ? ({ columns: ["Error"], rows: [["ERROR: Variable tableoid ... can't be found in query translation"]], affected_rows: 0, execution_time_ms: 1, execution_error: true } as QueryTab["result"])
        : ({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } as QueryTab["result"]);
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    // 首次带定位器失败 → 降级重试一次成功
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(2);
    expect(mocks.executeTabSql).toHaveBeenNthCalledWith(2, "tab-1", fallbackSql, expect.objectContaining({ pagination: { limit: 100, offset: 0 } }));
    expect(mocks.buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ includeRowId: false }));
    expect(tab.result?.execution_error).toBeUndefined();
    // 连接已记忆：后续加载不再注入定位器
    mocks.executeTabSql.mockClear();
    mocks.buildTableSelectSql.mockClear();
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ includeRowId: false }));
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", fallbackSql, expect.anything());
  });

  it("restores the locator when the fallback retry also fails so the real error stays visible (#12647)", async () => {
    const keylessColumn = { name: "id", data_type: "integer", is_nullable: true, column_default: null, is_primary_key: false, extra: null };
    mocks.getColumns.mockResolvedValue([keylessColumn]);
    const tab = tableDataTab({
      tableMeta: {
        schema: "public",
        tableName: "events",
        tableType: "TABLE",
        columns: [keylessColumn],
        primaryKeys: [],
      },
    });
    mocks.tabs.push(tab);
    const errorResult = { columns: ["Error"], rows: [["ERROR: relation does not exist"]], affected_rows: 0, execution_time_ms: 1, execution_error: true } as QueryTab["result"];
    mocks.buildTableSelectSql.mockImplementation(({ includeRowId }: { includeRowId?: boolean }) => Promise.resolve(includeRowId ? `SELECT ... AS "__DBX_ROWID", * FROM t` : `SELECT * FROM t`));
    mocks.executeTabSql.mockImplementation(async () => {
      tab.result = errorResult;
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");

    expect(mocks.executeTabSql).toHaveBeenCalledTimes(2);
    // 重试也失败：标记还原，后续仍按原行为注入定位器
    mocks.buildTableSelectSql.mockClear();
    await actions.onReloadData(tab.id, tab.sql, "", "", "", 100, 0, "refresh");
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ includeRowId: true }));
  });

  it("retries a failed keyless-table database sort without the row-id locator and remembers the connection (Greenplum AO, #14922)", async () => {
    const keylessColumn = { name: "payload", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null };
    const tab = tableDataTab({
      resultPageLimit: 100,
      result: { columns: ["payload"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      tableMeta: {
        schema: "public",
        tableName: "events",
        tableType: "TABLE",
        columns: [keylessColumn],
        primaryKeys: [],
      },
    });
    mocks.tabs.push(tab);
    const locatorSql = `SELECT tableoid::text || ':' || ctid::text || ':' || xmin::text AS "__DBX_ROWID", * FROM "public"."events" ORDER BY "payload" ASC LIMIT 100 OFFSET 0;`;
    const fallbackSql = `SELECT * FROM "public"."events" ORDER BY "payload" ASC LIMIT 100 OFFSET 0;`;
    mocks.buildTableSelectSql.mockImplementation(({ includeRowId }: { includeRowId?: boolean }) => Promise.resolve(includeRowId ? locatorSql : fallbackSql));
    mocks.executeTabSql.mockImplementation(async (_id: string, sql: string) => {
      tab.result = sql.includes("__DBX_ROWID")
        ? ({ columns: ["Error"], rows: [["ERROR: Invalid attnum: -3"]], affected_rows: 0, execution_time_ms: 1, execution_error: true } as QueryTab["result"])
        : ({ columns: ["payload"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } as QueryTab["result"]);
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "payload", 0, "asc");

    // 首次带定位器的排序失败 → 降级重试一次成功，表仍可排序浏览（只读）
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(2);
    expect(mocks.executeTabSql).toHaveBeenNthCalledWith(2, "tab-1", fallbackSql, expect.objectContaining({ pagination: { limit: 100, offset: 0 } }));
    expect(mocks.buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ includeRowId: false }));
    expect(tab.result?.execution_error).toBeUndefined();
    // 连接已记忆：后续排序不再注入定位器
    mocks.executeTabSql.mockClear();
    mocks.buildTableSelectSql.mockClear();
    await actions.onSort(tab.id, "payload", 0, "desc");
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ includeRowId: false }));
    expect(mocks.executeTabSql).toHaveBeenCalledTimes(1);
    expect(mocks.executeTabSql).toHaveBeenCalledWith("tab-1", fallbackSql, expect.anything());
  });

  it("restores the locator when the sort fallback retry also fails so the real error stays visible (#14922)", async () => {
    const keylessColumn = { name: "payload", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null };
    const tab = tableDataTab({
      resultPageLimit: 100,
      tableMeta: {
        schema: "public",
        tableName: "events",
        tableType: "TABLE",
        columns: [keylessColumn],
        primaryKeys: [],
      },
    });
    mocks.tabs.push(tab);
    const errorResult = { columns: ["Error"], rows: [["ERROR: relation does not exist"]], affected_rows: 0, execution_time_ms: 1, execution_error: true } as QueryTab["result"];
    mocks.buildTableSelectSql.mockImplementation(({ includeRowId }: { includeRowId?: boolean }) => Promise.resolve(includeRowId ? `SELECT ... AS "__DBX_ROWID", * FROM t` : `SELECT * FROM t`));
    mocks.executeTabSql.mockImplementation(async () => {
      tab.result = errorResult;
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onSort(tab.id, "payload", 0, "asc");

    expect(mocks.executeTabSql).toHaveBeenCalledTimes(2);
    // 重试也失败：标记还原，后续仍按原行为注入定位器
    mocks.buildTableSelectSql.mockClear();
    await actions.onSort(tab.id, "payload", 0, "asc");
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ includeRowId: true }));
  });

  it("retries a failed DataGrid WHERE/ORDER BY execute-sql query without the locator and remembers Hologres connection-wide (#15066)", async () => {
    const { rowIdLocatorUnsupported } = await import("@/lib/table/tableRowIdSupport");
    const keylessColumn = { name: "payload", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null };
    const tab = tableDataTab({
      whereInput: "payload = 'a'",
      resultPageLimit: 100,
      tableMeta: {
        schema: "public",
        tableName: "holo_events",
        tableType: "TABLE",
        columns: [keylessColumn],
        primaryKeys: [],
      },
    });
    mocks.tabs.push(tab);
    const locatorSql = `SELECT tableoid::text || ':' || ctid::text || ':' || xmin::text AS "__DBX_ROWID", * FROM "public"."holo_events" WHERE (payload = 'a') LIMIT 100;`;
    const fallbackSql = `SELECT * FROM "public"."holo_events" WHERE (payload = 'a') LIMIT 100;`;
    mocks.buildTableSelectSql.mockResolvedValue(fallbackSql);
    mocks.executeTabSql.mockImplementation(async (_id: string, sql: string) => {
      tab.result = sql.includes("__DBX_ROWID")
        ? ({
            columns: ["Error"],
            rows: [["ERROR: Variable tableoid with absolute query level 0, varno 1, varattno -7 can't be found in query translation"]],
            affected_rows: 0,
            execution_time_ms: 1,
            execution_error: true,
          } as QueryTab["result"])
        : ({ columns: ["payload"], rows: [["a"]], affected_rows: 0, execution_time_ms: 1 } as QueryTab["result"]);
    });
    const actions = useDataGridActions(computed(() => tab));

    await actions.onExecuteSql(tab.id, locatorSql);

    expect(mocks.executeTabSql).toHaveBeenCalledTimes(2);
    expect(mocks.executeTabSql).toHaveBeenNthCalledWith(2, "tab-1", fallbackSql, expect.objectContaining({ preserveResultDuringExecution: true }));
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ includeRowId: false, whereInput: "payload = 'a'" }));
    expect(tab.result?.execution_error).toBeUndefined();
    expect(rowIdLocatorUnsupported("postgres-1")).toBe(true);
  });

  it("forwards discrete SQL query page offsets past page 100 without append options (#16521)", async () => {
    mocks.infiniteScroll = false;
    mocks.queryResultMaxRowsEnabled = true;
    mocks.queryResultMaxRows = 100_000;
    mocks.getConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql" });
    const tab = {
      id: "tab-sql",
      connectionId: "mysql-1",
      database: "app",
      title: "Query",
      sql: "SELECT * FROM orders WHERE status = 'paid'",
      resultBaseSql: "SELECT * FROM orders WHERE status = 'paid'",
      resultPageLimit: 1000,
      resultPageOffset: 99_000,
      result: { columns: ["id"], rows: Array.from({ length: 1000 }, (_, index) => [99_001 + index]), affected_rows: 0, execution_time_ms: 1 },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab;
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 100_000, 1000);
    await actions.onPaginate(tab.id, 149_000, 1000);

    expect(mocks.executeTabSql).toHaveBeenNthCalledWith(
      1,
      "tab-sql",
      "SELECT * FROM orders WHERE status = 'paid'",
      expect.objectContaining({
        pagination: { offset: 100_000, limit: 1000, sessionId: undefined, clientSessionId: undefined },
        preserveResultDuringExecution: true,
        preserveTotalRowCountDuringExecution: true,
      }),
    );
    expect(mocks.executeTabSql.mock.calls[0]?.[2]).not.toHaveProperty("appendResult");
    expect(mocks.executeTabSql).toHaveBeenNthCalledWith(
      2,
      "tab-sql",
      "SELECT * FROM orders WHERE status = 'paid'",
      expect.objectContaining({
        pagination: { offset: 149_000, limit: 1000, sessionId: undefined, clientSessionId: undefined },
      }),
    );
  });

  it("forwards an explicit per-query max-rows override only when confirmed (#16273)", async () => {
    mocks.infiniteScroll = false;
    mocks.queryResultMaxRowsEnabled = true;
    mocks.queryResultMaxRows = 100_000;
    mocks.getConfig.mockReturnValue({ id: "kb-1", db_type: "kingbase" });
    const tab = {
      id: "tab-kb",
      connectionId: "kb-1",
      database: "app",
      title: "Query",
      sql: "SELECT * FROM large_table",
      resultBaseSql: "SELECT * FROM large_table",
      resultPageLimit: 100,
      resultPageOffset: 0,
      result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      mode: "query",
      isDirty: false,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    } as QueryTab;
    mocks.tabs.push(tab);
    const actions = useDataGridActions(computed(() => tab));

    await actions.onPaginate(tab.id, 0, 200_000);
    await actions.onPaginate(tab.id, 0, 200_000, undefined, undefined, false, 200_000);

    expect(mocks.executeTabSql.mock.calls[0]?.[2]).not.toHaveProperty("queryResultMaxRowsOverride");
    expect(mocks.executeTabSql).toHaveBeenNthCalledWith(
      2,
      "tab-kb",
      "SELECT * FROM large_table",
      expect.objectContaining({
        pagination: { offset: 0, limit: 200_000, sessionId: undefined, clientSessionId: undefined },
        queryResultMaxRowsOverride: 200_000,
      }),
    );
  });
});
