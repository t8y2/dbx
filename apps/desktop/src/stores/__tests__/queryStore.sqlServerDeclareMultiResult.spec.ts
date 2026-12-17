import { computed } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeEditableQueryEditability } from "@/lib/sql/sqlAnalysis";
import { splitSqlServerBatchPreamble } from "@/lib/sql/sqlServerBatchPreamble";
import { resultSqlForGrid } from "@/lib/tabs/tabPresentation";
import { buildTabResultSnapshot, decodeTabResultSnapshot, encodeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
import type { QueryResult } from "@/types/database";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  buildSortedQuerySql: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  ensureConnected: vi.fn(),
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  executeQuery: vi.fn(),
  getColumns: vi.fn(),
  getConfig: vi.fn(),
  listIndexes: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  saveOpenTabsState: vi.fn(),
  clearDataGridPendingSnapshot: vi.fn(),
  clearDataGridPendingSnapshotsForTab: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
  createI18n: () => ({ install: () => {}, global: { t: (key: string) => key, locale: { value: "en" } } }),
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  buildSortedQuerySql: mocks.buildSortedQuerySql,
  cancelQuery: mocks.cancelQuery,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  deleteSchemaCachePrefix: vi.fn(),
  executeMulti: mocks.executeMulti,
  executeMultiWithProgress: mocks.executeMultiWithProgress,
  executeQuery: mocks.executeQuery,
  getColumns: mocks.getColumns,
  listIndexes: mocks.listIndexes,
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: mocks.getConfig,
    recordConnectionLostError: vi.fn(),
    metadataGenerationFor: () => 0,
    lookupLocalCompletionTables: () => [],
    connectionIdentifierQuote: () => "[",
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      autoCalculateTotalRows: false,
      pageSize: 100,
      continueOnErrorOnBatch: false,
      defaultAutoKeepResults: false,
      infiniteScroll: false,
      queryResultMaxRowsEnabled: false,
      queryResultMaxRows: 10_000,
      tableOpenPageSize: 100,
      generateSqlIncludeDatabaseName: false,
    },
  }),
}));

vi.mock("@/composables/useDataGridEditor", () => ({
  clearDataGridPendingSnapshot: mocks.clearDataGridPendingSnapshot,
  clearDataGridPendingSnapshotsForTab: mocks.clearDataGridPendingSnapshotsForTab,
  dataGridPendingChangesState: vi.fn(() => undefined),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function makeResult(columns: string[], rows: unknown[][]): QueryResult {
  return { columns, rows, affected_rows: rows.length, execution_time_ms: 1 };
}

const ISSUE_15986_SQL = [
  "DECLARE @so_num VARCHAR(50) = '07SO2608280001';",
  "",
  "SELECT * FROM esomaster WHERE SO_NUM = @so_num;",
  "SELECT * FROM esoitem WHERE SO_NUM = @so_num;",
  "SELECT * FROM einvoice WHERE LINK_SO_NUM = @so_num;",
  "SELECT * FROM einvoiceitem WHERE INVOICE_NUM = (SELECT INVOICE_NUM FROM einvoice WHERE LINK_SO_NUM = @so_num);",
].join("\n");

const ISSUE_15986_PREAMBLE = "DECLARE @so_num VARCHAR(50) = '07SO2608280001';";

describe("SQL Server DECLARE multi-result reload, database sort, and pagination (#15986)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.executeMulti.mockReset();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());

    mocks.cancelQuery.mockResolvedValue(true);
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.getConfig.mockReturnValue({
      id: "sqlserver-1",
      name: "SQL Server",
      db_type: "sqlserver",
      database: "erp",
      query_timeout_secs: 30,
    });
    mocks.getColumns.mockResolvedValue([
      { name: "ID", data_type: "int", is_nullable: false, is_primary_key: true },
      { name: "SO_NUM", data_type: "varchar(50)", is_nullable: false, is_primary_key: false },
      { name: "STATUS", data_type: "varchar(20)", is_nullable: true, is_primary_key: false },
    ]);
    mocks.listIndexes.mockResolvedValue([]);
    mocks.analyzeEditableQueryEditability.mockImplementation(async (sql: string) => analyzeEditableQueryEditability(sql));
    mocks.executeMultiWithProgress.mockImplementation(async (connectionId: string, database: string, sql: string, _onProgress: unknown, schema: string | undefined, options: { executionId?: string } = {}) => mocks.executeMulti(connectionId, database, sql, schema, options.executionId, options));
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options: { sql: string; queryBaseSql: string; databaseType?: string; pagination: { limit: number; offset: number } }) => {
      if (options.databaseType === "sqlserver") {
        const split = splitSqlServerBatchPreamble(options.sql);
        if (split) {
          const pagedQuery =
            options.pagination.offset === 0
              ? split.query.replace(/^SELECT\b/i, `SELECT TOP (${options.pagination.limit})`)
              : `SELECT * FROM (SELECT dbx_page_source.*, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS [__dbx_row_num] FROM (${split.query}) dbx_page_source) dbx_page WHERE [__dbx_row_num] > ${options.pagination.offset} AND [__dbx_row_num] <= ${options.pagination.offset + options.pagination.limit} ORDER BY [__dbx_row_num];`;
          const pageSql = `${split.preamble}\n${pagedQuery}`;
          const baseSplit = splitSqlServerBatchPreamble(options.queryBaseSql);
          const countSql = baseSplit ? `${baseSplit.preamble}\nSELECT COUNT(*) AS dbx_total_rows FROM (${baseSplit.query}) [dbx_count];` : undefined;
          return {
            sqlToExecute: pageSql,
            pageSql,
            pageLimit: options.pagination.limit,
            pageOffset: options.pagination.offset,
            countSql,
            useAgentResultSession: false,
          };
        }
      }
      return {
        sqlToExecute: options.sql,
        pageSql: undefined,
        pageLimit: undefined,
        pageOffset: undefined,
        countSql: undefined,
        useAgentResultSession: false,
      };
    });
    mocks.buildSortedQuerySql.mockImplementation(async (options: { originalSql: string; databaseType?: string; column: string; direction: "asc" | "desc" }) => {
      if (options.databaseType === "sqlserver") {
        const split = splitSqlServerBatchPreamble(options.originalSql);
        if (split) {
          return {
            ok: true,
            sql: `${split.preamble}\nSELECT * FROM (${split.query}) t([${options.column}]) ORDER BY [${options.column}] ${options.direction.toUpperCase()};`,
          };
        }
      }
      return {
        ok: true,
        sql: `SELECT * FROM (${options.originalSql}) t([${options.column}]) ORDER BY [${options.column}] ${options.direction.toUpperCase()};`,
      };
    });
  });

  it("aligns all 4 DECLARE multi-result SELECTs, keeps editability, and preserves DECLARE on post-edit reload", async () => {
    mocks.executeMulti
      .mockResolvedValueOnce([
        makeResult(["ID", "SO_NUM", "STATUS"], [[1, "07SO2608280001", "OPEN"]]),
        makeResult(["ID", "SO_NUM", "STATUS"], [[10, "07SO2608280001", "PENDING"]]),
        makeResult(["ID", "SO_NUM", "STATUS"], [[20, "07SO2608280001", "ISSUED"]]),
        makeResult(["ID", "SO_NUM", "STATUS"], [[30, "07SO2608280001", "LINE1"]]),
      ])
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM", "STATUS"], [[10, "07SO2608280001", "UPDATED"]])])
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM", "STATUS"], [[10, "07SO2608280001", "UPDATED_2"]])]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const store = useQueryStore();
    const tabId = store.createTab("sqlserver-1", "erp", "Orders");
    const tab = () => store.tabs.find((item) => item.id === tabId)!;
    const actions = useDataGridActions(computed(() => tab()));

    await store.executeTabSql(tabId, ISSUE_15986_SQL, { sourceOffset: 0 });

    expect(tab().results).toHaveLength(4);
    expect(tab().results?.map((r) => ({ sourceStatement: r.sourceStatement, sourcePreamble: r.sourcePreamble, sourceLabel: r.sourceLabel }))).toEqual([
      { sourceStatement: "SELECT * FROM esomaster WHERE SO_NUM = @so_num", sourcePreamble: ISSUE_15986_PREAMBLE, sourceLabel: "erp.esomaster" },
      { sourceStatement: "SELECT * FROM esoitem WHERE SO_NUM = @so_num", sourcePreamble: ISSUE_15986_PREAMBLE, sourceLabel: "erp.esoitem" },
      { sourceStatement: "SELECT * FROM einvoice WHERE LINK_SO_NUM = @so_num", sourcePreamble: ISSUE_15986_PREAMBLE, sourceLabel: "erp.einvoice" },
      { sourceStatement: "SELECT * FROM einvoiceitem WHERE INVOICE_NUM = (SELECT INVOICE_NUM FROM einvoice WHERE LINK_SO_NUM = @so_num)", sourcePreamble: ISSUE_15986_PREAMBLE, sourceLabel: "erp.einvoiceitem" },
    ]);

    // Switch to Result 2 (esoitem): editability must inspect the clean SELECT without DECLARE,
    // while grid reload SQL carries the DECLARE preamble outside the SELECT.
    store.setActiveResultIndex(tabId, 1);
    const activeGridSql = resultSqlForGrid(tab());
    expect(activeGridSql).toBe(`${ISSUE_15986_PREAMBLE}\nSELECT * FROM esoitem WHERE SO_NUM = @so_num`);
    await vi.waitFor(() => {
      expect(tab().tableMeta?.tableName).toBe("esoitem");
    });

    // Post-edit save reload triggered by DataGrid passes activeGridSql.
    await actions.onReloadData(tabId, activeGridSql);
    expect(mocks.executeMulti).toHaveBeenNthCalledWith(2, "sqlserver-1", "erp", `${ISSUE_15986_PREAMBLE}\nSELECT TOP (100) * FROM esoitem WHERE SO_NUM = @so_num`, undefined, expect.any(String), expect.any(Object));
    expect(tab().results).toHaveLength(4);
    expect(tab().activeResultIndex).toBe(1);
    expect(tab().result?.rows).toEqual([[10, "07SO2608280001", "UPDATED"]]);
    expect(tab().result?.sourceStatement).toBe("SELECT * FROM esoitem WHERE SO_NUM = @so_num");
    expect(tab().result?.sourcePreamble).toBe(ISSUE_15986_PREAMBLE);
    expect(tab().result?.sourceLabel).toBe("erp.esoitem");
    expect(tab().resultBaseSql).toBe(ISSUE_15986_SQL);

    // Even if a caller triggers reload with bare sourceStatement, onReloadData still prepends sourcePreamble.
    await actions.onReloadData(tabId, "SELECT * FROM esoitem WHERE SO_NUM = @so_num");
    expect(mocks.executeMulti).toHaveBeenNthCalledWith(3, "sqlserver-1", "erp", `${ISSUE_15986_PREAMBLE}\nSELECT TOP (100) * FROM esoitem WHERE SO_NUM = @so_num`, undefined, expect.any(String), expect.any(Object));
    expect(tab().result?.rows).toEqual([[10, "07SO2608280001", "UPDATED_2"]]);
  });

  it("preserves DECLARE preamble across database sort, sorted post-edit reload, sort clear, pagination, and full refresh", async () => {
    mocks.executeMulti
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM"], [[1, "07SO2608280001"]]), makeResult(["ID", "SO_NUM"], [[2, "07SO2608280001"]]), makeResult(["ID", "SO_NUM"], [[3, "07SO2608280001"]]), makeResult(["ID", "SO_NUM"], [[4, "07SO2608280001"]])])
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM"], [[30, "07SO2608280001"]])])
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM"], [[31, "07SO2608280001"]])])
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM"], [[32, "07SO2608280001"]])])
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM"], [[33, "07SO2608280001"]])])
      .mockResolvedValueOnce([makeResult(["ID", "SO_NUM"], [[100, "07SO2608280001"]]), makeResult(["ID", "SO_NUM"], [[200, "07SO2608280001"]]), makeResult(["ID", "SO_NUM"], [[300, "07SO2608280001"]]), makeResult(["ID", "SO_NUM"], [[400, "07SO2608280001"]])]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const store = useQueryStore();
    const tabId = store.createTab("sqlserver-1", "erp", "Orders");
    const tab = () => store.tabs.find((item) => item.id === tabId)!;
    const actions = useDataGridActions(computed(() => tab()));

    await store.executeTabSql(tabId, ISSUE_15986_SQL);
    store.setActiveResultIndex(tabId, 2);

    // 1. Database sort on Result 3 (einvoice)
    await actions.onSort(tabId, "SO_NUM", 1, "desc", undefined, "database");
    expect(mocks.buildSortedQuerySql).toHaveBeenCalledWith(
      expect.objectContaining({
        originalSql: `${ISSUE_15986_PREAMBLE}\nSELECT * FROM einvoice WHERE LINK_SO_NUM = @so_num`,
        databaseType: "sqlserver",
        column: "SO_NUM",
        direction: "desc",
      }),
    );
    const sortedExecutedSql = mocks.executeMulti.mock.calls[1]?.[2] as string;
    expect(sortedExecutedSql).toContain(`${ISSUE_15986_PREAMBLE}\nSELECT TOP (100) * FROM (SELECT * FROM einvoice WHERE LINK_SO_NUM = @so_num)`);
    expect(sortedExecutedSql).not.toContain("FROM (DECLARE");
    expect(tab().results).toHaveLength(4);
    expect(tab().activeResultIndex).toBe(2);
    expect(tab().result?.sourcePreamble).toBe(ISSUE_15986_PREAMBLE);

    // 2. Post-edit reload while sorted keeps the multi-result group, sort order, and DECLARE preamble
    await actions.onReloadData(tabId, resultSqlForGrid(tab()));
    const sortedReloadSql = mocks.executeMulti.mock.calls[2]?.[2] as string;
    expect(sortedReloadSql).toBe(sortedExecutedSql);
    expect(tab().results).toHaveLength(4);
    expect(tab().activeResultIndex).toBe(2);
    expect(tab().result?.rows).toEqual([[31, "07SO2608280001"]]);

    // 3. Paginate to Page 2 while sorted keeps DECLARE outside ROW_NUMBER() wrapper
    await actions.onPaginate(tabId, 100, 100);
    const page2Sql = mocks.executeMulti.mock.calls[3]?.[2] as string;
    expect(page2Sql.startsWith(`${ISSUE_15986_PREAMBLE}\nSELECT * FROM (SELECT dbx_page_source.*, ROW_NUMBER()`)).toBe(true);
    expect(page2Sql).not.toContain("FROM (DECLARE");
    expect(tab().results).toHaveLength(4);
    expect(tab().activeResultIndex).toBe(2);

    // 4. Clear sort re-runs DECLARE + einvoice SELECT
    await actions.onSort(tabId, "SO_NUM", 1, null, undefined, "database");
    const clearSortSql = mocks.executeMulti.mock.calls[4]?.[2] as string;
    expect(clearSortSql).toBe(`${ISSUE_15986_PREAMBLE}\nSELECT TOP (100) * FROM einvoice WHERE LINK_SO_NUM = @so_num`);
    expect(tab().results).toHaveLength(4);

    // 5. Toolbar full refresh re-runs the entire original multi-result batch
    await actions.onReloadData(tabId, resultSqlForGrid(tab()), undefined, undefined, undefined, undefined, undefined, "refresh");
    expect(mocks.executeMulti.mock.calls[5]?.[2]).toBe(ISSUE_15986_SQL);
    expect(tab().results).toHaveLength(4);
    expect(tab().activeResultIndex).toBe(2);
  });

  it("supports single-result DECLARE + SELECT editability, hidden-key preparation, and tab snapshot cache persistence", async () => {
    const singleSql = "DECLARE @so_num VARCHAR(50) = '07SO2608280001';\nSELECT SO_NUM, STATUS FROM esomaster WHERE SO_NUM = @so_num;";
    mocks.executeMulti.mockResolvedValueOnce([makeResult(["SO_NUM", "STATUS", "__DBX_PK_0"], [["07SO2608280001", "OPEN", 1]])]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("sqlserver-1", "erp", "Single");
    const tab = () => store.tabs.find((item) => item.id === tabId)!;

    await store.executeTabSql(tabId, singleSql);

    // Hidden PK projection must be injected into the SELECT while keeping DECLARE outside.
    const executed = mocks.executeMulti.mock.calls[0]?.[2] as string;
    expect(executed.startsWith(`${ISSUE_15986_PREAMBLE}\nSELECT TOP (100)`)).toBe(true);
    expect(executed).toContain("[__DBX_PK_0]");
    expect(tab().result?.sourceStatement).toBe("SELECT SO_NUM, STATUS FROM esomaster WHERE SO_NUM = @so_num");
    expect(tab().result?.sourcePreamble).toBe(ISSUE_15986_PREAMBLE);
    await vi.waitFor(() => {
      expect(tab().tableMeta?.tableName).toBe("esomaster");
    });

    // Tab result cache round-trip preserves sourcePreamble.
    const snapshot = buildTabResultSnapshot(tab());
    const restored = decodeTabResultSnapshot(encodeTabResultSnapshot(snapshot));
    expect(restored.result?.sourceStatement).toBe("SELECT SO_NUM, STATUS FROM esomaster WHERE SO_NUM = @so_num");
    expect(restored.result?.sourcePreamble).toBe(ISSUE_15986_PREAMBLE);
  });

  it("does not add sourcePreamble to ordinary non-DECLARE SQL Server or MySQL multi-result queries", async () => {
    mocks.executeMulti.mockResolvedValueOnce([makeResult(["ID"], [[1]]), makeResult(["ID"], [[2]])]).mockResolvedValueOnce([makeResult(["ID"], [[3]]), makeResult(["ID"], [[4]])]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();

    const mssqlTabId = store.createTab("sqlserver-1", "erp", "Plain MSSQL");
    await store.executeTabSql(mssqlTabId, "SELECT * FROM esomaster;\nSELECT * FROM esoitem;");
    const mssqlTab = store.tabs.find((item) => item.id === mssqlTabId)!;
    expect(mssqlTab.results?.map((r) => ({ sourceStatement: r.sourceStatement, sourcePreamble: r.sourcePreamble }))).toEqual([
      { sourceStatement: "SELECT * FROM esomaster", sourcePreamble: undefined },
      { sourceStatement: "SELECT * FROM esoitem", sourcePreamble: undefined },
    ]);

    mocks.getConfig.mockReturnValue({ id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app", query_timeout_secs: 30 });
    const mysqlTabId = store.createTab("mysql-1", "app", "Plain MySQL");
    await store.executeTabSql(mysqlTabId, "SELECT * FROM users;\nSELECT * FROM orders;");
    const mysqlTab = store.tabs.find((item) => item.id === mysqlTabId)!;
    expect(mysqlTab.results?.map((r) => ({ sourceStatement: r.sourceStatement, sourcePreamble: r.sourcePreamble }))).toEqual([
      { sourceStatement: "SELECT * FROM users", sourcePreamble: undefined },
      { sourceStatement: "SELECT * FROM orders", sourcePreamble: undefined },
    ]);
  });
});
