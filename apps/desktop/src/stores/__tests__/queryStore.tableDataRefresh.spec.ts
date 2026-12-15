import { createPinia, setActivePinia } from "pinia";
import { effectScope, nextTick } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDataGridStructuredFilterStates, loadDataGridStructuredFilterState, saveDataGridStructuredFilterState } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
import { clearDataGridSortBuilderMemoryCache, useDataGridSortBuilder } from "@/composables/useDataGridSortBuilder";
import { resetRowIdLocatorStateForTests, rowIdLocatorUnsupported } from "@/lib/table/tableRowIdSupport";
import { canGoNextDataGridPage } from "@/lib/dataGrid/dataGridPagination";
import { resultPaginationFailures } from "@/lib/query/queryResultError";
import type { TableColumnsLoadResult } from "@/lib/metadata/tableMetadataCache";
import { analyzeEditableQueryEditability } from "@/lib/sql/sqlAnalysis";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  buildTableSelectSql: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  executeMulti: vi.fn(),
  executeInManualTransaction: vi.fn(),
  getConnectionConfig: vi.fn(),
  recordConnectionLostError: vi.fn(),
  saveOpenTabsState: vi.fn(),
  loadTableColumns: vi.fn(),
  loadTableMetadata: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  metadataGeneration: 0,
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  buildTableSelectSql: mocks.buildTableSelectSql,
  cancelQuery: mocks.cancelQuery,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  executeMulti: mocks.executeMulti,
  executeInManualTransaction: mocks.executeInManualTransaction,
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: mocks.getConnectionConfig,
    recordConnectionLostError: mocks.recordConnectionLostError,
    metadataGenerationFor: () => mocks.metadataGeneration,
  }),
}));

vi.mock("@/lib/metadata/tableMetadataCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/metadata/tableMetadataCache")>();
  return {
    ...actual,
    loadTableColumns: mocks.loadTableColumns,
    loadTableMetadata: mocks.loadTableMetadata,
  };
});

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { pageSize: 1000 },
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

describe("queryStore table data refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    clearDataGridStructuredFilterStates();
    clearDataGridSortBuilderMemoryCache();
    resetRowIdLocatorStateForTests();
    setActivePinia(createPinia());
    mocks.metadataGeneration = 0;
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "complex-query" });
    mocks.prepareQueryPaginationExecutionPlan.mockResolvedValue({ useAgentResultSession: false });
    mocks.executeInManualTransaction.mockReset();
    mocks.closeQuerySession.mockResolvedValue(true);
    mocks.getConnectionConfig.mockReturnValue({
      id: "pg-1",
      name: "Postgres",
      db_type: "postgres",
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT id, status FROM public.users WHERE status = 'ACTIVE' ORDER BY created_at DESC LIMIT 25 OFFSET 50");
    mocks.executeMulti.mockReset().mockResolvedValue([
      {
        columns: ["id", "status"],
        rows: [],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);
  });

  it.each([
    { offset: 0, returnedRows: 55, hasMore: false },
    { offset: 0, returnedRows: 56, hasMore: true },
    { offset: 55, returnedRows: 55, hasMore: false },
  ])("probes MySQL data pages without publishing the extra row: %j", async ({ offset, returnedRows, hasMore }) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql", database: "app" });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "apis", "data");
    const baseSql = "SELECT id FROM apis WHERE id > 0 ORDER BY id";
    const sql = `${baseSql} LIMIT 55${offset ? ` OFFSET ${offset}` : ""};`;
    const probeSql = `${baseSql} LIMIT 56 OFFSET ${offset};`;
    mocks.prepareQueryPaginationExecutionPlan.mockResolvedValue({ pageProbeSql: probeSql, useAgentResultSession: false });
    mocks.executeMulti.mockResolvedValue([
      {
        columns: ["id"],
        rows: Array.from({ length: returnedRows }, (_, index) => [offset + index + 1]),
        affected_rows: 0,
        execution_time_ms: 1,
        has_more: false,
      },
    ]);

    await store.executeTabSql(id, sql, { pagination: { limit: 55, offset } });

    expect(mocks.prepareQueryPaginationExecutionPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: baseSql,
        queryBaseSql: sql,
        pagination: { limit: 55, offset },
        useAgentCursor: false,
      }),
    );
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe(probeSql);
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    expect(tab.result?.rows).toHaveLength(55);
    expect(tab.result?.rows[0]).toEqual([offset + 1]);
    expect(tab.result?.page_has_more).toBe(hasMore);
    expect(tab.resultPageLimit).toBe(55);
    expect(tab.resultPageOffset).toBe(offset);
    expect(tab.resultTotalRowCount).toBe(hasMore ? undefined : offset + 55);
  });

  it.each(["query", "data"] as const)("keeps MySQL %s pages bounded when no lookahead is offered (#13211)", async (mode) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql", database: "app" });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql-1", "app", "dates", mode);
    const baseSql = "SELECT * FROM table1 a, table2 b WHERE a.id = b.id AND REPLACE(SUBSTR(b.ymd, 1, 7), '-', '') < a.ym";
    let returnedRows = 1000;
    let offset = 0;
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async () => ({
      sqlToExecute: `${baseSql} LIMIT 1000${offset ? ` OFFSET ${offset}` : ""};`,
      pageSql: `${baseSql} LIMIT 1000${offset ? ` OFFSET ${offset}` : ""};`,
      pageLimit: 1000,
      pageOffset: offset,
      useAgentResultSession: false,
    }));
    mocks.executeMulti.mockImplementation(async () => [
      {
        columns: ["id"],
        rows: Array.from({ length: returnedRows }, (_, index) => [offset + index + 1]),
        affected_rows: 0,
        execution_time_ms: 1,
        has_more: false,
      },
    ]);

    await store.executeTabSql(id, mode === "data" ? `${baseSql} LIMIT 1000;` : baseSql, { pagination: { limit: 1000, offset } });

    expect(mocks.executeMulti).toHaveBeenLastCalledWith("mysql-1", "app", `${baseSql} LIMIT 1000;`, undefined, expect.any(String), expect.objectContaining({ maxRows: 1000 }));
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    expect(tab.result?.rows).toHaveLength(1000);
    expect(tab.result?.page_has_more).toBeUndefined();
    expect(tab.resultTotalRowCount).toBeUndefined();
    expect(canGoNextDataGridPage({ rowCount: tab.result!.rows.length, pageSize: 1000, pageHasMore: tab.result?.page_has_more, totalRowCount: tab.resultTotalRowCount })).toBe(true);

    offset = 1000;
    returnedRows = 0;
    await store.executeTabSql(id, mode === "data" ? `${baseSql} LIMIT 1000 OFFSET 1000;` : baseSql, { pagination: { limit: 1000, offset } });

    expect(mocks.executeMulti.mock.calls[1]?.[2]).toBe(`${baseSql} LIMIT 1000 OFFSET 1000;`);
    expect(tab.result?.rows).toHaveLength(0);
    expect(canGoNextDataGridPage({ rowCount: tab.result!.rows.length, pageSize: 1000, pageOffset: offset, pageHasMore: tab.result?.page_has_more, totalRowCount: tab.resultTotalRowCount })).toBe(false);
  });

  it("loads a duplicated data tab with its filter, database sort and page without sharing results", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(id, {
      database: "app",
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const original = store.tabs.find((tab) => tab.id === id)!;
    original.whereInput = "status = 'ACTIVE'";
    original.orderByInput = "id DESC";
    original.resultSortColumn = "id";
    original.resultSortDirection = "desc";
    original.resultSortMode = "database";
    original.resultPageLimit = 25;
    original.resultPageOffset = 50;
    original.result = { columns: ["id"], rows: [[99]], affected_rows: 0, execution_time_ms: 1 };
    mocks.executeMulti.mockResolvedValue([{ columns: ["id"], rows: [[42]], affected_rows: 0, execution_time_ms: 1 }]);

    store.duplicateTab(id);
    const copy = store.tabs[1];
    await vi.waitFor(() => expect(copy.result?.rows).toEqual([[42]]));

    expect(copy.id).not.toBe(id);
    expect(copy.mode).toBe("data");
    expect(copy.connectionId).toBe("pg-1");
    expect(copy.database).toBe("app");
    expect(copy.schema).toBe("public");
    expect(store.activeTabId).toBe(copy.id);
    expect(store.groups[0].tabIds).toEqual([id, copy.id]);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        whereInput: "status = 'ACTIVE'",
        orderBy: "id DESC",
        limit: 25,
        offset: 50,
      }),
    );
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(original.result?.rows).toEqual([[99]]);
    expect(copy.result).not.toBe(original.result);
  });

  it.each(["filter", "sort"] as const)("duplicates the %s builder state separately from manual SQL inputs (#11609)", async (kind) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(id, {
      database: "app",
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "status", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const original = store.tabs.find((tab) => tab.id === id)!;
    original.whereInput = "(status = 'ACTIVE') AND (id > 10) AND (status <> 'DELETED')";
    original.orderByInput = "status ASC";
    original.structuredOrderByInput = "id DESC";
    const filterState = {
      scopeKey: "filter-scope",
      manualWhereInput: "status = 'ACTIVE'",
      appliedWhereInput: "id > 10",
      rules: [{ id: "filter-1", columnName: "id", mode: "greater-than" as const, rawValue: "10", rawEndValue: "", conjunction: "AND" as const }],
      serverColumnFilters: { 1: { condition: "status <> 'DELETED'", keys: ["active"], labels: ["ACTIVE"] } },
    };
    saveDataGridStructuredFilterState(id, filterState);
    const scope = effectScope();
    try {
      const source = scope.run(() => useDataGridSortBuilder({ columns: ["id", "status"], cacheKey: id, scopeKey: "sort-scope" }))!;
      source.setOpen(true);
      source.updateRule(source.rules.value[0].id, { columnName: "id", direction: "desc" });
      source.addRule();
      source.updateRule(source.rules.value[1].id, { columnName: "status", direction: "asc", disabled: true });
      source.markApplied("id DESC");
      await nextTick();
      store.duplicateTab(id);
      const copy = store.tabs[1];
      await vi.waitFor(() => expect(copy.result).toBeDefined());
      expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ whereInput: original.whereInput, orderBy: "status ASC, id DESC" }));
      if (kind === "filter") {
        const copied = loadDataGridStructuredFilterState(copy.id, "filter-scope");
        expect(copied).toEqual(filterState);
        copied!.rules[0].rawValue = "100";
        copied!.serverColumnFilters[1].labels.push("CHANGED");
        saveDataGridStructuredFilterState(copy.id, copied!);
        expect(loadDataGridStructuredFilterState(id, "filter-scope")).toEqual(filterState);
      } else {
        const target = scope.run(() => useDataGridSortBuilder({ columns: ["id", "status"], cacheKey: copy.id, scopeKey: "sort-scope" }))!;
        expect(target.rules.value).toEqual(source.rules.value);
        expect(target.appliedOrderByInput.value).toBe("id DESC");
        target.updateRule(target.rules.value[0].id, { direction: "asc" });
        await nextTick();
        expect(source.rules.value[0].direction).toBe("desc");
      }
    } finally {
      scope.stop();
    }
  });

  it("refreshes only matching data tabs after a table mutation", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();

    const publicTabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(publicTabId, {
      database: "analytics",
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "status", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        { name: "created_at", data_type: "timestamp", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const publicTab = store.tabs.find((tab) => tab.id === publicTabId)!;
    publicTab.whereInput = "status = 'ACTIVE'";
    publicTab.orderByInput = "created_at DESC";
    publicTab.resultPageLimit = 25;
    publicTab.resultPageOffset = 50;

    const archiveTabId = store.createTab("pg-1", "app", "users", "data", "archive");
    store.setTableMeta(archiveTabId, {
      schema: "archive",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });

    const refreshed = await store.refreshDataTabsForTable({
      connectionId: "pg-1",
      database: "app",
      schema: "public",
      name: "users",
    });

    expect(refreshed).toBe(1);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith({
      databaseType: "postgres",
      identifierQuote: undefined,
      database: "analytics",
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      catalog: undefined,
      columns: ["id", "status", "created_at"],
      columnTypes: ["integer", "text", "timestamp"],
      primaryKeys: ["id"],
      largeValuePreviewSize: 8192,
      includeRowId: false,
      whereInput: "status = 'ACTIVE'",
      guardUnboundedScan: true,
      orderBy: "created_at DESC",
      limit: 25,
      offset: 50,
    });
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(store.tabs.find((tab) => tab.id === publicTabId)?.result?.rows).toEqual([]);
    expect(store.tabs.find((tab) => tab.id === archiveTabId)?.result).toBeUndefined();
  });

  it("does not build batch INSERT metadata while data-tab metadata is pending", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const result = {
      columns: ["id"],
      rows: [[1]],
      sourceStatement: "SELECT * FROM public.users",
    };
    tab.tableMeta = {
      database: "app",
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [],
      primaryKeys: [],
    };
    tab.tableMetaPending = true;
    tab.result = result;
    tab.results = [result];

    await expect(store.resolveResultMetadataForBatch(tabId, tab.result!)).resolves.toBeUndefined();
  });

  it("maps active aliased query results to their source columns", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "Query", "query");
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const result = {
      columns: ["id"],
      rows: [["root"]],
      sourceStatement: "SELECT name AS id FROM users",
    };
    tab.tableMeta = {
      database: "app",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "name", data_type: "text", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    };
    tab.result = result;
    tab.results = [result];

    const metadata = await store.resolveResultMetadataForBatch(tabId, tab.result!);

    expect(metadata?.queryAnalysis?.selectStar).toBe(false);
    expect(metadata?.querySourceColumns).toEqual(["name"]);
  });

  it("waits for an active query result's table metadata before batch INSERT mapping", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    mocks.getConnectionConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql", database: "app" });
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query", "query");
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const sourceStatement = "SELECT name AS label FROM users";
    tab.results = [{ columns: ["label"], rows: [["Ada"]], sourceStatement }];
    const columns = [{ name: "name", data_type: "varchar", is_nullable: false, column_default: null, is_primary_key: false, extra: null }];
    const tableMetadata = { columns, tableName: "users", tableType: "TABLE", cachedAt: Date.now() };
    let resolveColumns!: (metadata: TableColumnsLoadResult) => void;
    mocks.loadTableColumns.mockReturnValueOnce(new Promise<TableColumnsLoadResult>((resolve) => (resolveColumns = resolve)));
    mocks.loadTableMetadata.mockResolvedValueOnce({ metadata: { ...tableMetadata, indexes: [], primaryKeys: [] }, cacheStatus: "miss", ageMs: 0 });
    mocks.analyzeEditableQueryEditability.mockResolvedValueOnce(analyzeEditableQueryEditability(sourceStatement));

    store.setActiveResultIndex(tabId, 0);
    await vi.waitFor(() => expect(mocks.loadTableColumns).toHaveBeenCalled());
    expect(tab.tableMeta).toBeUndefined();
    const batchMetadata = store.resolveResultMetadataForBatch(tabId, tab.result!);
    resolveColumns({ ...tableMetadata, cacheStatus: "miss", ageMs: 0 });

    await expect(batchMetadata).resolves.toMatchObject({
      tableMeta: { database: "app", tableName: "users", primaryKeys: [] },
      querySourceColumns: ["name"],
    });
  });

  it("uses JDBC ResultSet offset pagination for Caché data tabs", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "cache-1",
      name: "Caché 2016",
      db_type: "jdbc",
      database: "USER",
      connection_string: "jdbc:Cache://localhost:1972/USER",
      query_timeout_secs: 30,
    });
    mocks.buildTableSelectSql.mockResolvedValue('SELECT * FROM "SS"."SS_User" ORDER BY "ID" ASC');
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cache-1", "USER", "SS_User", "data", "SS");
    store.setTableMeta(tabId, {
      schema: "SS",
      tableName: "SS_User",
      tableType: "TABLE",
      columns: [{ name: "ID", data_type: "%Library.Integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["ID"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.orderByInput = '"ID" ASC';
    tab.resultPageLimit = 100;
    tab.resultPageOffset = 100;

    await store.refreshDataTab(tabId);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseType: "iris",
        limit: 100,
        offset: 100,
        useDriverRowOffset: true,
      }),
    );
    expect(mocks.executeMulti).toHaveBeenCalledWith("cache-1", "USER", 'SELECT * FROM "SS"."SS_User" ORDER BY "ID" ASC', undefined, expect.any(String), expect.objectContaining({ maxRows: 100, fetchSize: 100, rowOffset: 100 }));
  });

  it("uses JDBC ResultSet offset pagination for dialects that cannot paginate in SQL", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "sybase-1",
      name: "Sybase ASE 16",
      db_type: "jdbc",
      database: "app",
      connection_string: "jdbc:sybase:Tds:db.example.com:5000/app",
      query_timeout_secs: 30,
    });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT * FROM dbo.users ORDER BY id ASC");
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("sybase-1", "app", "users", "data", "dbo");
    store.setTableMeta(tabId, {
      schema: "dbo",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.orderByInput = "id ASC";
    tab.resultPageLimit = 100;
    tab.resultPageOffset = 100;

    await store.refreshDataTab(tabId);

    // Generic JDBC emits a bare SELECT, so the agent has to skip the offset;
    // otherwise page 2 re-renders page 1 (#9015).
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseType: "jdbc",
        limit: 100,
        offset: 100,
        useDriverRowOffset: true,
      }),
    );
    expect(mocks.executeMulti).toHaveBeenCalledWith("sybase-1", "app", "SELECT * FROM dbo.users ORDER BY id ASC", undefined, expect.any(String), expect.objectContaining({ maxRows: 100, fetchSize: 100, rowOffset: 100 }));
  });

  it("keeps YashanDB JDBC tabs on server-side pagination", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "yasdb-1",
      name: "YashanDB",
      db_type: "jdbc",
      database: "app",
      connection_string: "jdbc:yasdb://localhost:1688/app",
      query_timeout_secs: 30,
    });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT * FROM app.users");
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("yasdb-1", "app", "users", "data");
    store.setTableMeta(tabId, {
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.resultPageLimit = 100;
    tab.resultPageOffset = 100;

    await store.refreshDataTab(tabId);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.not.objectContaining({ useDriverRowOffset: true }));
    expect(mocks.executeMulti).toHaveBeenCalledWith("yasdb-1", "app", "SELECT * FROM app.users", undefined, expect.any(String), expect.not.objectContaining({ rowOffset: expect.anything() }));
  });

  it("continues and restarts Cassandra table cursors without duplicating page one", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "cassandra-1",
      name: "Cassandra",
      db_type: "cassandra",
      database: "app",
      query_timeout_secs: 30,
    });
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-1", has_more: true }])
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[3], [4]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-1", has_more: true }])
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-2", has_more: true }])
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[3], [4]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-2", has_more: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const sql = 'SELECT * FROM "paged_rows";';

    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    let tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(tab.resultSessionId).toBe("cursor-1");
    expect(tab.resultClientSessionId).toBe(tabId);

    await store.executeTabSql(tabId, sql, {
      pagination: { limit: 2, offset: 2, sessionId: "cursor-1", clientSessionId: tab.resultClientSessionId },
    });
    tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.result?.rows).toEqual([[3], [4]]);
    expect(mocks.closeQuerySession).not.toHaveBeenCalled();

    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(mocks.closeQuerySession).toHaveBeenCalledWith("cassandra-1", "app", "cursor-1", tabId);

    await store.executeTabSql(tabId, sql, {
      pagination: { limit: 2, offset: 2, sessionId: "cursor-2", clientSessionId: tab.resultClientSessionId },
    });
    expect(store.tabs.find((candidate) => candidate.id === tabId)?.result?.rows).toEqual([[3], [4]]);
    expect(mocks.executeMulti.mock.calls.map((call) => call[5])).toEqual([
      expect.objectContaining({ maxRows: 2_147_483_647, fetchSize: 2, pageSize: 2, resultSessionId: undefined, clientSessionId: tabId }),
      expect.objectContaining({ maxRows: 2_147_483_647, fetchSize: 2, pageSize: 2, resultSessionId: "cursor-1", clientSessionId: tabId }),
      expect.objectContaining({ maxRows: 2_147_483_647, fetchSize: 2, pageSize: 2, resultSessionId: undefined, clientSessionId: tabId }),
      expect.objectContaining({ maxRows: 2_147_483_647, fetchSize: 2, pageSize: 2, resultSessionId: "cursor-2", clientSessionId: tabId }),
    ]);
  });

  it("replays Cassandra table cursors to direct, last, and exact-boundary pages", async () => {
    mocks.getConnectionConfig.mockReturnValue({ id: "cassandra-1", name: "Cassandra", db_type: "cassandra", database: "app" });
    const page = (rows: number[], sessionId?: string) => ({
      columns: ["id"],
      rows: rows.map((value) => [value]),
      affected_rows: 0,
      execution_time_ms: rows.length,
      session_id: sessionId,
      has_more: !!sessionId,
      query_timings_ms: { agent_total: rows.length },
    });
    mocks.executeMulti
      .mockResolvedValueOnce([page([1, 2], "cursor-last")])
      .mockResolvedValueOnce([page([3, 4], "cursor-last")])
      .mockResolvedValueOnce([page([5])]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const sql = 'SELECT * FROM "paged_rows";';

    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 4 } });

    let tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.result?.rows).toEqual([[5]]);
    expect(tab.result?.execution_time_ms).toBe(5);
    expect(tab.result?.timing_page_count).toBe(3);
    expect(tab.resultPageOffset).toBe(4);
    expect(tab.resultTotalRowCount).toBe(5);
    expect(mocks.executeMulti.mock.calls.map((call) => call[5]?.resultSessionId)).toEqual([undefined, "cursor-last", "cursor-last"]);

    mocks.executeMulti.mockReset();
    mocks.executeMulti.mockResolvedValueOnce([page([1, 2], "cursor-boundary")]).mockResolvedValueOnce([page([3, 4])]);
    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 4 } });

    tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.result?.rows).toEqual([]);
    expect(tab.result?.has_more).toBe(false);
    expect(tab.resultPageOffset).toBe(4);
    expect(tab.resultTotalRowCount).toBeUndefined();
    expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
  });

  it.each(["before offset", "at offset"])("advances through empty Cassandra cursor pages %s", async (emptyPagePosition) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "cassandra-1", name: "Cassandra", db_type: "cassandra", database: "app" });
    const page = (rows: number[]) => ({ columns: ["id"], rows: rows.map((id) => [id]), affected_rows: 0, execution_time_ms: 1, session_id: "cursor-empty", has_more: true });
    const pages = emptyPagePosition === "before offset" ? [[], [1, 2], [3, 4]] : [[1, 2], [], [3, 4]];
    for (const rows of pages) mocks.executeMulti.mockResolvedValueOnce([page(rows)]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });

    await store.executeTabSql(tabId, 'SELECT * FROM "paged_rows";', { pagination: { limit: 2, offset: 2 } });

    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.result?.rows).toEqual([[3], [4]]);
    expect(tab.result?.timing_page_count).toBe(3);
    expect(tab.resultPageOffset).toBe(2);
    expect(mocks.executeMulti.mock.calls.map((call) => call[5]?.resultSessionId)).toEqual([undefined, "cursor-empty", "cursor-empty"]);
    expect(mocks.closeQuerySession).not.toHaveBeenCalled();
  });

  it("closes a Cassandra replay cursor when a later page fails", async () => {
    mocks.getConnectionConfig.mockReturnValue({ id: "cassandra-1", name: "Cassandra", db_type: "cassandra", database: "app" });
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-lost", has_more: true }]).mockRejectedValueOnce(new Error("query session not found: cursor-lost"));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });

    await store.executeTabSql(tabId, 'SELECT * FROM "paged_rows";', { pagination: { limit: 2, offset: 2 } });

    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.resultSessionId).toBeUndefined();
    expect(mocks.closeQuerySession).toHaveBeenCalledWith("cassandra-1", "app", "cursor-lost", tabId, undefined);
  });

  it.each([false, true])("keeps the loaded page and stops using an expired OceanBase cursor (append=%s)", async (append) => {
    const connectionId = "ob-page-test";
    const sql = "SELECT id FROM users";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oceanbase-oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({
      sqlToExecute: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));
    mocks.executeMulti
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-lost", has_more: true }])
      .mockRejectedValueOnce({ version: 1, code: "DBX-JDBC-5001", messageKey: "backendErrors.jdbc.protocolFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown", detail: "Query session not found", diagnostics: { stage: "fetch", category: "protocol" } })
      .mockResolvedValueOnce([{ columns: ["id"], rows: [[3]], affected_rows: 0, execution_time_ms: 1, session_id: "fresh", has_more: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab(connectionId, "app", "users", "query");
    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const loadedResult = tab.result;
    const nextPage = {
      pagination: { limit: 2, offset: 2, sessionId: "cursor-lost", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
      ...(append ? { appendResult: { maxRows: 100 } } : {}),
    };

    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(tab.result).toBe(loadedResult);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(tab.resultPageOffset).toBe(0);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe("session-lost");
    expect(mocks.recordConnectionLostError).not.toHaveBeenCalled();
    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
    store.sortTabResultLocally(tabId, "id", 0, "desc");
    expect(tab.result?.rows).toEqual([[2], [1]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe("session-lost");
    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(2);

    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    expect(tab.result?.rows).toEqual([[3]]);
    expect(tab.resultSessionId).toBe("fresh");
    expect(resultPaginationFailures.get(tab.result!)).toBeUndefined();
  });

  it.each([
    { delayResponse: false, manualTransaction: false, responseCursor: "cursor-1" },
    { delayResponse: true, manualTransaction: false, responseCursor: "cursor-2" },
    { delayResponse: true, manualTransaction: true, responseCursor: "cursor-2" },
  ])("keeps the old page and closes discarded response cursors after cancellation (%j)", async ({ delayResponse, manualTransaction, responseCursor }) => {
    const connectionId = "ob-cancel-test";
    const sql = "SELECT id FROM users";
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-1", has_more: true };
    const nextResponse = Promise.withResolvers<(typeof firstPage)[]>();
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oceanbase-oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({
      sqlToExecute: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));
    const execute = manualTransaction ? mocks.executeInManualTransaction : mocks.executeMulti;
    execute.mockResolvedValueOnce([firstPage]).mockReturnValueOnce(nextResponse.promise);
    mocks.cancelQuery.mockResolvedValueOnce(true);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "users", "query");
    const tab = store.tabs.find((item) => item.id === id)!;
    if (manualTransaction) {
      tab.autoCommit = false;
      tab.txnSessionId = "source-txn";
    }
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const loadedResult = tab.result;
    const next = store.executeTabSql(id, sql, {
      pagination: { limit: 2, offset: 2, sessionId: "cursor-1", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));

    vi.useFakeTimers();
    try {
      await expect(store.cancelTabExecution(id)).resolves.toBe(true);
      const closeCalls: Array<Array<string | undefined>> = manualTransaction ? [[connectionId, "app", "cursor-1", undefined, undefined, "source-txn"]] : [[connectionId, "app", "cursor-1", id]];
      if (delayResponse) {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(tab.isExecuting).toBe(false);
      }
      if (manualTransaction) tab.txnSessionId = "replacement-txn";
      nextResponse.resolve([{ ...firstPage, rows: [[3]], session_id: responseCursor }]);
      await expect(next).resolves.toBe(false);
      expect(tab.result).toBe(loadedResult);
      expect(tab.result?.rows).toEqual([[1], [2]]);
      expect(tab.resultPageOffset).toBe(0);
      expect(tab.resultSessionId).toBeUndefined();
      expect(resultPaginationFailures.get(tab.result!)?.kind).toBe("session-lost");
      if (responseCursor !== "cursor-1") closeCalls.push([connectionId, "app", responseCursor, manualTransaction ? undefined : id, undefined, manualTransaction ? "source-txn" : undefined]);
      expect(mocks.closeQuerySession.mock.calls).toEqual(closeCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { message: "Statement 1 failed: Agent RPC error (-32000): Query session not found: q. The manual transaction was rolled back.", connectionLost: false },
    { message: "Transaction session not found or expired; it may have been auto-rolled back due to inactivity", connectionLost: false },
    { message: "Statement 1 failed: Agent RPC error (-32000): ORA-03113. The manual transaction was rolled back.", connectionLost: true },
    { message: "Statement 1 failed: Agent RPC error (-32000): ORA-03113\nORA-02063: preceding line from REMOTE. The manual transaction was rolled back.", connectionLost: false },
  ])("retains the page and blocks reads on a rolled-back Oracle cursor: $message", async ({ message, connectionLost }) => {
    const connectionId = "oracle-txn-page";
    const sql = "SELECT id FROM T";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({ sqlToExecute: sql, pageLimit: pagination.limit, pageOffset: pagination.offset, useAgentResultSession: true }));
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "q", has_more: true };
    mocks.executeInManualTransaction.mockResolvedValueOnce([firstPage]).mockRejectedValueOnce(new Error(message));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "T", "query");
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    tab.autoCommit = false;
    tab.txnSessionId = "txn-1";
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const loaded = tab.result!;
    const page = { pagination: { limit: 2, offset: 2, sessionId: "q" }, preservePageOnFailure: true, preserveResultDuringExecution: true };

    expect(await store.executeTabSql(id, sql, page)).toBe(false);
    expect(tab.result).toBe(loaded);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(loaded)?.kind).toBe("session-lost");
    expect(mocks.recordConnectionLostError).toHaveBeenCalledTimes(connectionLost ? 1 : 0);
    expect(await store.executeTabSql(id, sql, page)).toBe(false);
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2);
    expect(tab.txnSessionId).toBeUndefined();
  });

  it.each([
    { append: false, columns: [], lost: true },
    { append: true, columns: [], lost: true },
    { append: true, columns: ["id"], lost: false },
  ])("distinguishes a legacy Oracle missing cursor from normal exhaustion (%j)", async ({ append, columns, lost }) => {
    const connectionId = "oracle-legacy-page";
    const sql = "SELECT id FROM T";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({ sqlToExecute: sql, pageLimit: pagination.limit, pageOffset: pagination.offset, useAgentResultSession: true }));
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "q", has_more: true };
    mocks.executeMulti.mockResolvedValueOnce([firstPage]).mockResolvedValueOnce([{ ...firstPage, columns, rows: [], session_id: null, has_more: false }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "T", "query");
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const displayed = tab.result!;
    const page = {
      pagination: { limit: 2, offset: 2, sessionId: "q", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
      ...(append ? { appendResult: { maxRows: 100 } } : {}),
    };

    expect(await store.executeTabSql(id, sql, page)).toBe(!lost);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe(lost ? "session-lost" : undefined);
    expect(mocks.recordConnectionLostError).not.toHaveBeenCalled();
    if (lost) {
      expect(tab.result).toBe(displayed);
      expect(await store.executeTabSql(id, sql, page)).toBe(false);
      expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
    } else {
      expect(tab.result?.has_more).toBe(false);
      expect(tab.resultSessionId).toBeUndefined();
    }
  });

  it.each([
    { manualTransaction: false, lost: true },
    { manualTransaction: true, lost: true },
    { manualTransaction: false, lost: false },
  ])("distinguishes a legacy Oracle missing cursor when jumping to a page (%j)", async ({ manualTransaction, lost }) => {
    const connectionId = "oracle-legacy-jump";
    const sql = "SELECT id FROM T";
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({ sqlToExecute: sql, pageLimit: pagination.limit, pageOffset: pagination.offset, useAgentResultSession: true }));
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1 };
    const execute = manualTransaction ? mocks.executeInManualTransaction : mocks.executeMulti;
    execute
      .mockResolvedValueOnce([{ ...firstPage }])
      .mockResolvedValueOnce([{ ...firstPage, session_id: "jump-cursor", has_more: true }])
      .mockResolvedValueOnce([{ ...firstPage, columns: lost ? [] : ["id"], rows: [], session_id: null, has_more: false }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab(connectionId, "app", "T", "query");
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    if (manualTransaction) {
      tab.autoCommit = false;
      tab.txnSessionId = "jump-txn";
    }
    await store.executeTabSql(id, sql, { pagination: { limit: 2, offset: 0 } });
    const displayed = tab.result!;
    const page = { pagination: { limit: 2, offset: 2 }, preservePageOnFailure: true, preserveResultDuringExecution: true };

    expect(await store.executeTabSql(id, sql, page)).toBe(!lost);
    expect(execute).toHaveBeenCalledTimes(3);
    if (manualTransaction) expect(execute.mock.calls.map((call) => call[7])).toEqual([undefined, undefined, "jump-cursor"]);
    else expect(execute.mock.calls.map((call) => call[5]?.resultSessionId)).toEqual([undefined, undefined, "jump-cursor"]);
    expect(mocks.recordConnectionLostError).not.toHaveBeenCalled();
    if (lost) {
      expect(tab.result).toBe(displayed);
      expect(tab.result?.rows).toEqual([[1], [2]]);
      expect(resultPaginationFailures.get(displayed)?.kind).toBe("session-lost");
      expect(mocks.closeQuerySession.mock.calls).toEqual([manualTransaction ? [connectionId, "app", "jump-cursor", undefined, undefined, "jump-txn"] : [connectionId, "app", "jump-cursor", id, undefined]]);
      expect(await store.executeTabSql(id, sql, page)).toBe(false);
      expect(execute).toHaveBeenCalledTimes(3);
    } else {
      expect(tab.result?.rows).toEqual([]);
      expect(tab.result?.columns).toEqual(["id"]);
      expect(resultPaginationFailures.get(tab.result!)).toBeUndefined();
      expect(mocks.closeQuerySession).not.toHaveBeenCalled();
    }
  });

  it.each([
    { message: "deadline_exceeded", kind: "failed" },
    { message: "connection reset by peer", kind: "disconnected" },
  ] as const)("retains rows and classifies a page response containing $message", async ({ message, kind }) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data");
    const sql = "SELECT id FROM users";
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1 };
    mocks.executeMulti
      .mockResolvedValueOnce([firstPage])
      .mockResolvedValueOnce([{ ...firstPage, execution_error: true, rows: [[message]] }])
      .mockResolvedValueOnce([{ ...firstPage, rows: [[3]] }]);
    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const nextPage = { pagination: { limit: 2, offset: 2 }, preservePageOnFailure: true, preserveResultDuringExecution: true };

    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe(kind);
    expect(mocks.recordConnectionLostError).toHaveBeenCalledTimes(kind === "disconnected" ? 1 : 0);
    await store.executeTabSql(tabId, sql, nextPage);
    expect(tab.result?.rows).toEqual([[3]]);
  });

  it.each([
    { detail: "ORA-03113", category: "protocol", kind: "disconnected" },
    { detail: "Oracle driver closed the session", vendorCode: 3114, category: "connection", kind: "disconnected" },
    { detail: "ORA-03113: end-of-file on communication channel\nORA-02063: preceding line from REMOTE", vendorCode: 3113, category: "connection", kind: "failed" },
    { detail: "Socket read timed out", category: "timeout", kind: "failed" },
  ] as const)("retains Oracle cursor rows after a structured error: $detail", async ({ detail, category, kind, ...diagnostics }) => {
    const connectionId = "oracle-page-test";
    const sql = "SELECT id FROM users";
    const firstPage = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor", has_more: true };
    mocks.getConnectionConfig.mockReturnValue({ id: connectionId, db_type: "oracle", database: "app" });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ pagination }) => ({
      sqlToExecute: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: true,
    }));
    mocks.executeMulti
      .mockResolvedValueOnce([firstPage])
      .mockRejectedValueOnce({ version: 1, code: "DBX-JDBC-5001", messageKey: "backendErrors.jdbc.protocolFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown", detail, diagnostics: { ...diagnostics, stage: "fetch", category } })
      .mockResolvedValueOnce([{ ...firstPage, rows: [[3]], session_id: undefined, has_more: false }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab(connectionId, "app", "users", "query");
    await store.executeTabSql(tabId, sql, { pagination: { limit: 2, offset: 0 } });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const displayedResult = tab.result;
    const nextPage = {
      pagination: { limit: 2, offset: 2, sessionId: "cursor", clientSessionId: tab.resultClientSessionId },
      preservePageOnFailure: true,
      preserveResultDuringExecution: true,
      appendResult: { maxRows: 100 },
    };

    expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(false);
    expect(tab.result).toBe(displayedResult);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    expect(resultPaginationFailures.get(tab.result!)?.kind).toBe(kind);
    expect(mocks.recordConnectionLostError).toHaveBeenCalledTimes(kind === "disconnected" ? 1 : 0);

    if (kind === "failed") {
      expect(await store.executeTabSql(tabId, sql, nextPage)).toBe(true);
      expect(tab.result?.rows).toEqual([[1], [2], [3]]);
      expect(tab.result?.has_more).toBe(false);
      expect(resultPaginationFailures.get(tab.result!)).toBeUndefined();
    }
  });

  it.each(["cancellation", "supersession"] as const)("does not dispatch another Cassandra replay page after %s", async (interruption) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "cassandra-1", name: "Cassandra", db_type: "cassandra", database: "app" });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    mocks.executeMulti.mockImplementationOnce(async () => {
      const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
      if (interruption === "cancellation") {
        tab.isCancelling = true;
        tab.cancelRequestCount = (tab.cancelRequestCount ?? 0) + 1;
      } else {
        tab.executionId = "replacement-execution";
      }
      return [{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-cancel", has_more: true }];
    });

    await store.executeTabSql(tabId, 'SELECT * FROM "paged_rows";', { pagination: { limit: 2, offset: 4 } });

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(mocks.closeQuerySession).toHaveBeenCalledWith("cassandra-1", "app", "cursor-cancel", tabId, undefined);
  });

  it("exports Cassandra table data by advancing one Agent cursor", async () => {
    mocks.getConnectionConfig.mockReturnValue({ id: "cassandra-1", name: "Cassandra", db_type: "cassandra", database: "app" });
    mocks.buildTableSelectSql.mockResolvedValue('SELECT * FROM "paged_rows";');
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 2, session_id: "export-cursor", has_more: true }]).mockResolvedValueOnce([{ columns: ["id"], rows: [[3]], affected_rows: 0, execution_time_ms: 1, has_more: false }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.result = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 2 };

    const exported = await store.fetchTabResultForExport(tabId);

    expect(exported?.rows).toEqual([[1], [2], [3]]);
    expect(exported?.execution_time_ms).toBe(3);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledTimes(2);
    expect(mocks.executeMulti.mock.calls.map((call) => call[5])).toEqual([
      expect.objectContaining({ maxRows: 2_147_483_647, fetchSize: 10_000, pageSize: 10_000, resultSessionId: undefined, clientSessionId: `${tabId}:export` }),
      expect.objectContaining({ maxRows: 2_147_483_647, fetchSize: 10_000, pageSize: 10_000, resultSessionId: "export-cursor", clientSessionId: `${tabId}:export` }),
    ]);
    expect(mocks.closeClientConnectionSession).toHaveBeenCalledWith("cassandra-1", "app", `${tabId}:export`);
  });

  it("stops Cassandra table export when continuation has no session", async () => {
    mocks.getConnectionConfig.mockReturnValue({ id: "cassandra-1", name: "Cassandra", db_type: "cassandra", database: "app" });
    mocks.buildTableSelectSql.mockResolvedValue('SELECT * FROM "paged_rows";');
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1, has_more: true }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.result = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1 };

    await expect(store.fetchTabResultForExport(tabId)).rejects.toThrow("Result session ended before table export completed");
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(mocks.closeClientConnectionSession).toHaveBeenCalledWith("cassandra-1", "app", `${tabId}:export`);
  });

  it.each([{ has_more: undefined }, { has_more: false, truncated: true }, { has_more: true, session_id: " " }])("rejects incomplete Cassandra export continuation %j and cleans its active cursor", async (malformed) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "cassandra-1", name: "Cassandra", db_type: "cassandra", database: "app" });
    mocks.buildTableSelectSql.mockResolvedValue('SELECT * FROM "paged_rows";');
    mocks.executeMulti.mockResolvedValueOnce([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, session_id: "active-cursor", has_more: true }]).mockResolvedValueOnce([{ columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, ...malformed }]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("cassandra-1", "app", "paged_rows", "data");
    store.setTableMeta(tabId, {
      tableName: "paged_rows",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.result = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
    await expect(store.fetchTabResultForExport(tabId)).rejects.toThrow(/export/);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(2);
    expect(mocks.closeQuerySession).toHaveBeenCalledWith("cassandra-1", "app", "active-cursor", `${tabId}:export`, undefined);
    expect(mocks.closeClientConnectionSession).toHaveBeenCalledWith("cassandra-1", "app", `${tabId}:export`);
  });

  it("executes Doris external catalog data tabs against the catalog database, not the connection default database", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "doris-1",
      name: "Doris",
      db_type: "doris",
      database: "yunye",
      query_timeout_secs: 30,
    });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT * FROM `ice`.`mydb`.`tt2` LIMIT 100");
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("doris-1", "mydb", "tt2", "data", undefined, undefined, "ice");
    store.setTableMeta(tabId, {
      catalog: "ice",
      tableName: "tt2",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "int", is_nullable: true, column_default: null, is_primary_key: false, extra: null }],
      primaryKeys: [],
    });

    await store.refreshDataTab(tabId);

    // The backend switches catalog first and then runs USE <database>, so the
    // connection's internal default database ("yunye") would fail with 1049.
    expect(mocks.executeMulti).toHaveBeenCalledWith("doris-1", "mydb", "SELECT * FROM `ice`.`mydb`.`tt2` LIMIT 100", undefined, expect.any(String), expect.objectContaining({ catalog: "ice" }));
  });

  it("refreshes one targeted tab while preserving its query context", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const firstTabId = store.createTab("pg-1", "app", "users", "data", "public");
    const secondTabId = store.createTab("pg-1", "app", "users-copy", "data", "public");
    for (const tabId of [firstTabId, secondTabId]) {
      store.setTableMeta(tabId, {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "created_at", data_type: "timestamp", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
        ],
        primaryKeys: ["id"],
      });
    }
    const firstTab = store.tabs.find((tab) => tab.id === firstTabId)!;
    firstTab.whereInput = "status = 'ACTIVE'";
    firstTab.resultSortColumn = "created_at";
    firstTab.resultSortDirection = "desc";
    firstTab.resultPageLimit = 25;
    firstTab.resultPageOffset = 50;

    const refreshed = await store.refreshDataTab(firstTabId);

    expect(refreshed).toBe(true);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        whereInput: "status = 'ACTIVE'",
        orderBy: '"created_at" DESC',
        limit: 25,
        offset: 50,
      }),
    );
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(store.tabs.find((tab) => tab.id === firstTabId)?.result?.rows).toEqual([]);
    expect(store.tabs.find((tab) => tab.id === secondTabId)?.result).toBeUndefined();
  });

  it("rebuilds the structured sort from persisted tab state on refresh", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "status", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        { name: "created_at", data_type: "timestamp", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((tab) => tab.id === tabId)!;
    tab.orderByInput = '"status" ASC';
    tab.structuredOrderByInput = '"created_at" DESC';

    const refreshed = await store.refreshDataTab(tabId);

    expect(refreshed).toBe(true);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: '"status" ASC, "created_at" DESC' }));
  });

  it("deduplicates identical orderByInput and structuredOrderByInput when refreshing a persisted data tab (#16814)", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "pg-1",
      name: "Postgres",
      db_type: "postgres",
      database: "app",
      query_timeout_secs: 30,
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((tab) => tab.id === tabId)!;
    tab.orderByInput = '"id" DESC';
    tab.structuredOrderByInput = '"id" DESC';

    const refreshed = await store.refreshDataTab(tabId);

    expect(refreshed).toBe(true);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: '"id" DESC' }));
  });

  it("keeps the configured MySQL page size when results contain large-value previews", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "mysql-1",
      name: "MySQL",
      db_type: "mysql",
      database: "app",
      query_timeout_secs: 30,
    });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "users", "data");
    store.setTableMeta(tabId, {
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "payload", data_type: "longtext", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.resultPageLimit = 100;
    tab.resultPageOffset = 0;
    mocks.executeMulti.mockResolvedValueOnce([
      {
        columns: ["id", "payload"],
        rows: Array.from({ length: 100 }, (_, index) => [String(index + 1), "preview..."]),
        large_value_cells: Array.from({ length: 100 }, (_, index) => ({ row_index: index, column_index: 1, original_bytes: 1_000_000 })),
        affected_rows: 100,
        execution_time_ms: 1,
      },
    ]);

    await expect(store.refreshDataTab(tabId)).resolves.toBe(true);

    expect(tab.result?.rows).toHaveLength(100);
    expect(tab.resultPageLimit).toBe(100);
    expect(mocks.executeMulti).toHaveBeenCalledWith(
      "mysql-1",
      "app",
      expect.any(String),
      undefined,
      expect.any(String),
      expect.objectContaining({
        maxRows: 100,
        fetchSize: 100,
        maxResultBytes: 32 * 1024 * 1024,
        resultKeyColumns: ["id"],
      }),
    );
  });

  it("enables bounded DB2 BLOB previews for table refreshes", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "db2-1",
      name: "DB2",
      db_type: "db2",
      database: "MAXIMO",
      query_timeout_secs: 60,
    });
    mocks.buildTableSelectSql.mockResolvedValue('SELECT "MAFAPPDATAID", SUBSTR("APP", 1, 8193) AS "APP" FROM "MAXIMO"."MAFAPPDATA";');
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("db2-1", "MAXIMO", "MAFAPPDATA", "data", "MAXIMO");
    store.setTableMeta(tabId, {
      database: "MAXIMO",
      schema: "MAXIMO",
      tableName: "MAFAPPDATA",
      tableType: "TABLE",
      columns: [
        { name: "MAFAPPDATAID", data_type: "BIGINT", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "APP", data_type: "BLOB", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["MAFAPPDATAID"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.resultPageLimit = 100;
    tab.resultPageOffset = 0;

    await expect(store.refreshDataTab(tabId)).resolves.toBe(true);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseType: "db2",
        columnTypes: ["BIGINT", "BLOB"],
        largeValuePreviewSize: 8 * 1024,
      }),
    );
    expect(mocks.executeMulti).toHaveBeenCalledWith(
      "db2-1",
      "MAXIMO",
      expect.any(String),
      undefined,
      expect.any(String),
      expect.objectContaining({
        maxRows: 100,
        fetchSize: 100,
        maxResultBytes: 32 * 1024 * 1024,
        resultKeyColumns: ["MAFAPPDATAID"],
        tableDataPreview: true,
        timeoutSecs: 60,
      }),
    );
  });

  it("keeps a MySQL table refresh unqualified in the selected database context", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "mysql-1",
      name: "MySQL Proxy",
      db_type: "mysql",
      database: "yf_db",
      query_timeout_secs: 30,
    });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT * FROM `zcyy_write_off_record` LIMIT 100;");
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "yf_db", "zcyy_write_off_record", "data");
    store.setTableMeta(tabId, {
      database: "yf_db",
      schema: undefined,
      tableName: "zcyy_write_off_record",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });

    await expect(store.refreshDataTab(tabId)).resolves.toBe(true);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "mysql", database: "yf_db", schema: undefined, tableName: "zcyy_write_off_record" }));
    expect(store.tabs.find((tab) => tab.id === tabId)?.sql).toBe("SELECT * FROM `zcyy_write_off_record` LIMIT 100;");
  });

  it("clears a structured sort when refreshed table metadata no longer contains its column", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "old_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.whereInput = "id > 0";
    tab.orderByInput = '"old_name" ASC';
    tab.structuredOrderByInput = '"old_name" DESC';
    tab.resultSortColumn = "old_name";
    tab.resultSortColumnIndex = 1;
    tab.resultSortDirection = "asc";
    tab.resultSortMode = "database";
    tab.resultSortedSql = 'SELECT * FROM public.users ORDER BY "old_name" ASC';
    tab.resultLocalSortOriginalRows = [[1, "alpha"]];
    tab.resultLocalSortOriginalLargeValueCells = [{ row_index: 0, column_index: 1, original_bytes: 1_000_000 }];
    tab.resultLocalSortOriginalMongoDocuments = [{ id: 1, old_name: "alpha" }];
    tab.resultLocalSortOriginalMongoCopyDocuments = [{ id: 1, old_name: "alpha" }];
    tab.resultPageLimit = 25;
    tab.resultPageOffset = 50;

    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });

    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.resultSortColumnIndex).toBeUndefined();
    expect(tab.resultSortDirection).toBeUndefined();
    expect(tab.resultSortMode).toBeUndefined();
    expect(tab.resultSortedSql).toBeUndefined();
    expect(tab.resultLocalSortOriginalRows).toBeUndefined();
    expect(tab.resultLocalSortOriginalLargeValueCells).toBeUndefined();
    expect(tab.resultLocalSortOriginalMongoDocuments).toBeUndefined();
    expect(tab.resultLocalSortOriginalMongoCopyDocuments).toBeUndefined();
    expect(tab.orderByInput).toBeUndefined();
    expect(tab.structuredOrderByInput).toBeUndefined();
    expect(tab.whereInput).toBe("id > 0");
    expect(tab.resultPageLimit).toBe(25);
    expect(tab.resultPageOffset).toBe(50);
  });

  it("preserves manual conditions when metadata changes without an invalid structured sort", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.whereInput = "id > 0";
    tab.orderByInput = "LOWER(name) ASC";

    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });

    expect(tab.whereInput).toBe("id > 0");
    expect(tab.orderByInput).toBe("LOWER(name) ASC");
  });

  it("preserves a manual order when only residual structured sort state is invalid", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.resultSortColumn = "old_name";
    tab.resultSortColumnIndex = 1;
    tab.resultSortDirection = "asc";
    tab.resultSortMode = "database";
    tab.orderByInput = "LOWER(new_name) ASC";

    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });

    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.resultSortDirection).toBeUndefined();
    expect(tab.orderByInput).toBe("LOWER(new_name) ASC");
  });

  it("clears quoted sorts after a case-only column rename", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.resultSortColumn = "DisplayName";
    tab.resultSortColumnIndex = 1;
    tab.resultSortDirection = "asc";
    tab.resultSortMode = "database";
    tab.orderByInput = '"DisplayName" ASC';

    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "displayname", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });

    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.resultSortDirection).toBeUndefined();
    expect(tab.orderByInput).toBeUndefined();
  });

  it("drops restored stale sort state before building a table refresh query", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.resultSortColumn = "old_name";
    tab.resultSortColumnIndex = 1;
    tab.resultSortDirection = "asc";
    tab.resultSortMode = "database";
    tab.orderByInput = '"old_name" ASC';

    await expect(store.refreshDataTab(tabId)).resolves.toBe(true);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: undefined }));
    expect(tab.resultSortColumn).toBeUndefined();
    expect(tab.resultSortDirection).toBeUndefined();
    expect(tab.orderByInput).toBeUndefined();
  });

  it("drops a stale generated order even when the structured sort state was already cleared", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.orderByInput = '"old_name" ASC';

    await expect(store.refreshDataTab(tabId)).resolves.toBe(true);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ orderBy: undefined }));
    expect(tab.orderByInput).toBeUndefined();
  });

  it("uses the table-open default when a refreshed data tab has no saved pagination", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });

    await expect(store.refreshDataTab(tabId)).resolves.toBe(true);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 100,
        offset: 0,
      }),
    );
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(store.tabs.find((tab) => tab.id === tabId)?.resultPageLimit).toBe(100);
  });

  it("rejects a repeated refresh while SQL construction is in progress", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    let resolveSql!: (sql: string) => void;
    mocks.buildTableSelectSql.mockReturnValueOnce(new Promise((resolve) => (resolveSql = resolve)));

    const firstRefresh = store.refreshDataTab(tabId);
    expect(store.tabs.find((tab) => tab.id === tabId)?.isExecuting).toBe(true);
    await expect(store.refreshDataTab(tabId)).resolves.toBe(false);
    expect(mocks.buildTableSelectSql).toHaveBeenCalledTimes(1);
    expect(mocks.executeMulti).not.toHaveBeenCalled();

    resolveSql("SELECT id FROM public.users LIMIT 100 OFFSET 0");
    await expect(firstRefresh).resolves.toBe(true);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
  });

  it.each(["new execution", "closed tab"] as const)("abandons a pending row-id fallback after the tab is owned by a %s", async (supersedingAction) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "value", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null }],
      primaryKeys: [],
    });
    const locatorSql = 'SELECT tableoid::text AS "__DBX_ROWID", * FROM public.users';
    const fallbackSql = "SELECT * FROM public.users";
    let releaseFallbackSql!: (sql: string) => void;
    mocks.buildTableSelectSql.mockResolvedValueOnce(locatorSql).mockReturnValueOnce(
      new Promise((resolve) => {
        releaseFallbackSql = resolve;
      }),
    );
    mocks.executeMulti.mockRejectedValueOnce(new Error("column tableoid does not exist"));

    const refresh = store.refreshDataTab(tabId);
    await vi.waitFor(() => expect(mocks.buildTableSelectSql).toHaveBeenCalledTimes(2));

    if (supersedingAction === "new execution") {
      store.updateSql(tabId, "SELECT 'newer'");
      mocks.executeMulti.mockResolvedValueOnce([{ columns: ["newer"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
      await store.executeTabSql(tabId, "SELECT 'newer'");
    } else {
      store.closeTab(tabId, { force: true });
    }

    releaseFallbackSql(fallbackSql);
    await expect(refresh).resolves.toBe(false);

    expect(mocks.executeMulti).toHaveBeenCalledTimes(supersedingAction === "new execution" ? 2 : 1);
    if (supersedingAction === "new execution") {
      const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
      expect(tab.sql).toBe("SELECT 'newer'");
      expect(tab.result?.columns).toEqual(["newer"]);
    } else {
      expect(store.tabs.some((candidate) => candidate.id === tabId)).toBe(false);
    }
    expect(rowIdLocatorUnsupported("pg-1")).toBe(false);
  });

  it("returns false for SQL build failures, stores an error result, and clears the busy state", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [],
      primaryKeys: [],
    });
    mocks.buildTableSelectSql.mockRejectedValueOnce(new Error("failed to build refresh SQL"));

    await expect(store.refreshDataTab(tabId)).resolves.toBe(false);

    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.isExecuting).toBe(false);
    expect(tab.executionId).toBeUndefined();
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.result?.rows).toEqual([["failed to build refresh SQL"]]);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });

  it("keeps the bulk refresh supersede and count behavior for busy matching tabs", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    tab.isExecuting = true;
    tab.executionId = "previous-execution";

    await expect(
      store.refreshDataTabsForTable({
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        name: "users",
      }),
    ).resolves.toBe(1);

    expect(mocks.buildTableSelectSql).toHaveBeenCalledTimes(1);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(tab.isExecuting).toBe(false);
    expect(tab.executionId).toBeUndefined();
  });

  it.each([{ pendingDataChangeCount: 1 }, { hasPendingDataEditorDraft: true }])("preserves unsaved edits during an import refresh: %j", async (pending) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    mocks.getConnectionConfig.mockReturnValue({ id: "mysql-1", db_type: "mysql", database: "app" });
    mocks.buildTableSelectSql.mockResolvedValue("SELECT id FROM users LIMIT 100");
    mocks.executeMulti.mockResolvedValue([{ columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 1 }]);
    const createDataTab = (database: string) => {
      const id = store.createTab("mysql-1", database, "users", "data", undefined, undefined, undefined, { forceNew: true });
      store.setTableMeta(id, {
        tableName: "users",
        tableType: "TABLE",
        columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
        primaryKeys: ["id"],
      });
      const tab = store.tabs.find((candidate) => candidate.id === id)!;
      tab.result = { columns: ["id"], rows: [], affected_rows: 0, execution_time_ms: 1 };
      tab.resultTotalRowCount = 0;
      return tab;
    };
    const edited = createDataTab("app");
    Object.assign(edited, pending);
    const clean = createDataTab("app");
    const unrelated = createDataTab("other");

    await expect(store.refreshDataTabsForTable({ connectionId: "mysql-1", database: "app", schema: "app", schemaCandidates: [undefined, "app"], name: "users" }, { skipPendingChanges: true })).resolves.toBe(1);
    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(clean.result?.rows).toEqual([[1], [2]]);
    expect(clean.resultTotalRowCount).toBe(2);
    expect(edited.result?.rows).toEqual([]);
    expect(edited).toMatchObject(pending);
    expect(unrelated.result?.rows).toEqual([]);
  });

  it("keeps bulk SQL build failures observable to callers", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [],
      primaryKeys: [],
    });
    mocks.buildTableSelectSql.mockRejectedValueOnce(new Error("bulk refresh SQL failed"));

    await expect(
      store.refreshDataTabsForTable({
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        name: "users",
      }),
    ).rejects.toThrow("bulk refresh SQL failed");

    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab.isExecuting).toBe(false);
    expect(tab.result?.execution_error).toBe(true);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });

  it("rebuilds table metadata from the new connection before the first reload after a reconnect boundary", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    // 断链前的旧结构：只有 [id]
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    // 外部 ALTER TABLE ... ADD age：DBX 断开→重连。disconnect 会 bump 连接代次
    // 并清 freshness 戳（staleConnectionDataTabMetadata），此处等价模拟：
    // 旧代次(0)的 tableMeta 已与新代次(1)失配，reload 必须重建结构
    mocks.metadataGeneration = 1;
    tab.tableMetaUpdatedAt = undefined;
    mocks.loadTableMetadata.mockResolvedValue({
      metadata: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        database: "app",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "age", data_type: "integer", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        indexes: [],
        primaryKeys: ["id"],
        cachedAt: Date.now(),
      },
      cacheStatus: "miss",
      ageMs: 0,
    });

    await store.refreshDataTab(tabId);

    // 重建从新连接源头强制拉取（force），不再使用旧显式列列表
    expect(mocks.loadTableMetadata).toHaveBeenCalledTimes(1);
    expect(mocks.loadTableMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        tableName: "users",
        force: true,
      }),
    );
    // 重建后的新列 [id, age] 进入 SQL 构建并写回 tab
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id", "age"] }));
    expect(tab.tableMeta?.columns.map((column) => column.name)).toEqual(["id", "age"]);
    expect(tab.tableMetaUpdatedAt).toBeDefined();
    expect(tab.tableMetaGeneration).toBe(1);
  });

  it("does not rebuild metadata on a warm reload in the same connection generation", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });

    await store.refreshDataTab(tabId);

    // 同代次（0）内正常刷新：直接复用 tab 元数据，不重新拉取结构
    expect(mocks.loadTableMetadata).not.toHaveBeenCalled();
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id"] }));
  });

  it("abandons a forced metadata rebuild when generation changes mid-flight", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "users", "data", "public");
    store.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
      primaryKeys: ["id"],
    });
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    mocks.metadataGeneration = 1;
    tab.tableMetaUpdatedAt = undefined;
    let resolveMetadata!: (value: Awaited<ReturnType<typeof mocks.loadTableMetadata>>) => void;
    mocks.loadTableMetadata.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveMetadata = resolve;
      }),
    );

    const refresh = store.refreshDataTab(tabId);
    await vi.waitFor(() => expect(mocks.loadTableMetadata).toHaveBeenCalledTimes(1));
    mocks.metadataGeneration = 2;
    resolveMetadata({
      metadata: {
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        database: "app",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "age", data_type: "integer", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        indexes: [],
        primaryKeys: ["id"],
        cachedAt: Date.now(),
      },
      cacheStatus: "miss",
      ageMs: 0,
    });
    await expect(refresh).resolves.toBe(false);

    expect(tab.tableMeta?.columns.map((column) => column.name)).toEqual(["id"]);
    expect(tab.tableMetaUpdatedAt).toBeUndefined();
    expect(mocks.buildTableSelectSql).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
  });
});
