import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import {
  connectionDisplayName,
  connectionGroupDisplayName,
  executionSummaryItems,
  formatConnectionDisplayName,
  middleEllipsis,
  queryResultAmbiguousIncompleteForFullExport,
  queryResultBaseSql,
  queryResultExecutionSql,
  queryResultHasAmbiguousSource,
  queryResultSqlWithPreamble,
  resultGridCacheKey,
  resultGridColumnWidthCacheKey,
  resultGridInstanceKey,
  resultRunItems,
  resultSourceRange,
  runningStatementElapsedMs,
  statementExecutionMarkers,
  tabColorStyle,
  tabConnectionColor,
  tabDatabaseIconType,
  findTabWithSameTitleSuffix,
  tabDisplayTitle,
  tabDisplayTitleParts,
  tabDisplayTitles,
  syncTabTitleNumbers,
  tabIconClass,
  tabModeLabel,
  tabTooltipLines,
  tabularResultItems,
  dirtyTabTitleStyle,
} from "@/lib/tabs/tabPresentation";
import { sqlTextFingerprint } from "@/lib/sql/sqlTextFingerprint";
import type { ConnectionConfig, QueryResult, QueryResultRun, QueryTab } from "@/types/database";

const translations: Record<string, string> = {
  "tabs.tooltipConnection": "Connection:",
  "tabs.tooltipGroup": "Group:",
  "tabs.tooltipDatabase": "Database:",
  "tabs.tooltipSchema": "Schema:",
  "tabs.tooltipTable": "Table:",
  "tabs.tooltipTableComment": "Table Comment:",
  "tree.events": "Events",
  "connectionGroup.ungroupedLabel": "Ungrouped",
  "editor.noDatabase": "No database",
  "databaseSearch.title": "Search Database",
};

const translate = (key: string) => translations[key] ?? key;

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: vi.fn((key: string) => values.delete(key)),
  });
  setActivePinia(createPinia());
  // Compact titles are the shipped default now (#12310); pin the flag so these
  // assertions keep describing full titles and compact cases opt in themselves.
  useSettingsStore().editorSettings.compactTabTitle = false;
});

function queryTab(overrides: Partial<QueryTab>): QueryTab {
  return {
    id: "tab-1",
    title: "SQL",
    connectionId: "conn-1",
    database: "db",
    sql: "SELECT * FROM dbo.first;\nSELECT * FROM dbo.second;",
    originalSql: "",
    isExecuting: false,
    isCancelling: false,
    isExplaining: false,
    mode: "query",
    ...overrides,
  } as QueryTab;
}

describe("query result SQL selection", () => {
  it("uses the active result source statement for multi-result query actions", () => {
    const tab = queryTab({
      resultBaseSql: "SELECT * FROM dbo.first;\nSELECT * FROM dbo.second;",
      result: {
        columns: ["id"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceStatement: "SELECT * FROM dbo.second",
      },
    });

    expect(queryResultBaseSql(tab)).toBe("SELECT * FROM dbo.second");
    expect(queryResultExecutionSql(tab)).toBe("SELECT * FROM dbo.second");
  });

  it("prefers the sorted SQL when the active result is sorted", () => {
    const tab = queryTab({
      resultSortedSql: "SELECT * FROM dbo.second ORDER BY id DESC",
      result: {
        columns: ["id"],
        rows: [[2]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceStatement: "SELECT * FROM dbo.second",
      },
    });

    expect(queryResultBaseSql(tab)).toBe("SELECT * FROM dbo.second");
    expect(queryResultExecutionSql(tab)).toBe("SELECT * FROM dbo.second ORDER BY id DESC");
  });

  it("uses lastExecutedSql when a data tab has no editor SQL", () => {
    const tab = queryTab({ mode: "data", sql: "", lastExecutedSql: "SELECT * FROM users", result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } });

    expect(queryResultBaseSql(tab)).toBe("SELECT * FROM users");
    expect(queryResultExecutionSql(tab)).toBe("SELECT * FROM users");
  });

  it("prepends SQL Server DECLARE/SET sourcePreamble for grid base and execution SQL while keeping sourceStatement clean", () => {
    const preamble = "DECLARE @so_num VARCHAR(50) = '07SO2608280001';\nSET @so_num = LTRIM(@so_num);";
    const statement = "SELECT * FROM esoitem WHERE SO_NUM = @so_num";
    const tab = queryTab({
      resultBaseSql: `${preamble}\nSELECT * FROM esomaster WHERE SO_NUM = @so_num;\n${statement};`,
      result: {
        columns: ["SO_NUM"],
        rows: [["07SO2608280001"]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceStatement: statement,
        sourcePreamble: preamble,
      },
    });

    expect(queryResultSqlWithPreamble(tab.result)).toBe(`${preamble}\n${statement}`);
    expect(queryResultBaseSql(tab)).toBe(`${preamble}\n${statement}`);
    expect(queryResultExecutionSql(tab)).toBe(`${preamble}\n${statement}`);
  });

  it.each(["DECLARE @id bigint = NEXT VALUE FOR dbo.ids;", "DECLARE @id int = 1\nDISABLE TRIGGER dbo.audit ON dbo.items;"])("旧快照含危险前置语句时禁止回退到排序 SQL 或整批 SQL（%s）", (sourcePreamble) => {
    const sourceStatement = "SELECT id FROM items WHERE id = @id";
    const result = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourcePreamble, sourceStatement, truncated: true };
    const tab = queryTab({ result, resultBaseSql: `${sourcePreamble} ${sourceStatement}`, resultSortedSql: `${sourcePreamble} ${sourceStatement} ORDER BY id` });

    expect(queryResultSqlWithPreamble(result)).toBeUndefined();
    expect(queryResultHasAmbiguousSource(tab)).toBe(true);
    expect(queryResultBaseSql(tab)).toBe("");
    expect(queryResultExecutionSql(tab)).toBe("");
    expect(queryResultAmbiguousIncompleteForFullExport(result)).toBe(true);
  });

  it("withholds replay SQL for an unattributed multi-statement batch result", () => {
    const fullScript = "SELECT id, n FROM dbo.items;\nUPDATE dbo.items SET n = n + 1;\nGO\nSELECT * FROM dbo.missing_object;";
    const tab = queryTab({
      resultBaseSql: fullScript,
      sql: fullScript,
      result: { columns: ["id", "n"], rows: [[1, 2]], affected_rows: 0, execution_time_ms: 1, sourceStatementAmbiguous: true },
    });

    expect(queryResultHasAmbiguousSource(tab)).toBe(true);
    expect(queryResultBaseSql(tab)).toBe("");
    expect(queryResultExecutionSql(tab)).toBe("");
  });

  it("only treats incomplete ambiguous results as unsafe for full export", () => {
    const base = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourceStatementAmbiguous: true as const };
    expect(queryResultAmbiguousIncompleteForFullExport(base)).toBe(false);
    expect(queryResultAmbiguousIncompleteForFullExport({ ...base, truncated: true })).toBe(true);
    expect(queryResultAmbiguousIncompleteForFullExport({ ...base, has_more: true })).toBe(true);
    expect(queryResultAmbiguousIncompleteForFullExport({ ...base, page_has_more: true })).toBe(true);
    expect(queryResultAmbiguousIncompleteForFullExport({ ...base, large_value_cells: [{ row_index: 0, column_index: 0, original_bytes: 10 }] })).toBe(true);
    expect(queryResultAmbiguousIncompleteForFullExport({ ...base, large_value_refs: ["ref"] })).toBe(true);
    expect(queryResultAmbiguousIncompleteForFullExport({ ...base, sourceStatement: "SELECT 1", truncated: true })).toBe(false);
  });
});

describe("query result labels", () => {
  it("excludes tagged server messages without renumbering storage indexes", () => {
    const message: QueryResult = { columns: ["Message"], rows: [["notice"]], affected_rows: 0, execution_time_ms: 1, server_message: true };
    const data: QueryResult = { columns: ["Message"], rows: [["real data"]], affected_rows: 0, execution_time_ms: 1 };
    const empty: QueryResult = { ...data, rows: [] };
    const results = [message, data, message, empty, data];

    expect(tabularResultItems(results).map(({ index, n }) => ({ index, n }))).toEqual([
      { index: 1, n: 1 },
      { index: 3, n: 2 },
      { index: 4, n: 3 },
    ]);
    expect(tabularResultItems([message])).toEqual([]);
    expect(results).toHaveLength(5);
  });

  it("preserves both ends when shortening long source labels", () => {
    expect(middleEllipsis("easy_manager_tool.tool_monitor_data_index_item")).toBe("easy_manage...index_item");
    expect(middleEllipsis("aaa.apis")).toBe("aaa.apis");
    expect(middleEllipsis("abcdef", 4)).toBe("a...");
  });

  it("uses the full source label as the result tab tooltip", () => {
    const [item] = tabularResultItems([
      {
        columns: ["id"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceLabel: "app.users",
        sourceStatement: "SELECT * FROM users",
      },
    ]);

    expect(item?.label).toBe("app.users");
    expect(item?.displayLabel).toBe("app.users");
    expect(item?.labelTruncated).toBe(false);
    expect(item?.title).toBe("app.users");
  });

  it("exposes a middle-shortened display label while retaining the full tooltip", () => {
    const [item] = tabularResultItems([
      {
        columns: ["id"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceLabel: "easy_manager_tool.tool_monitor_data_index_item",
        sourceStatement: "SELECT * FROM tool_monitor_data_index_item",
      },
    ]);

    expect(item?.displayLabel).toBe("easy_manage...index_item");
    expect(item?.labelTruncated).toBe(true);
    expect(item?.title).toBe("easy_manager_tool.tool_monitor_data_index_item");
  });

  it("does not expose SQL text as a visible fallback label", () => {
    const [item] = tabularResultItems([
      {
        columns: ["value"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceStatement: "SELECT 1",
      },
    ]);

    expect(item?.label).toBeUndefined();
    expect(item?.title).toBe("SELECT 1");
  });

  it("bounds the SQL fallback tooltip for results without a source object", () => {
    const longSql = `SELECT * FROM (${Array.from({ length: 40 }, (_, i) => `SELECT ${i + 1} AS value`).join(" UNION ALL ")}) AS combined`;
    const [item] = tabularResultItems([
      {
        columns: ["value"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceStatement: longSql,
      },
    ]);

    const expected = `${longSql.replace(/\s+/g, " ").trim().slice(0, 160)}…`;
    expect(item?.label).toBeUndefined();
    expect(item?.title).toBe(expected);
    expect(item?.title!.length).toBe(161);
  });

  it("collapses multiline SQL fallback tooltips onto a single line", () => {
    const [item] = tabularResultItems([
      {
        columns: ["id"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceStatement: "SELECT *\n  FROM (SELECT id\n          FROM users)",
      },
    ]);

    expect(item?.title).toBe("SELECT * FROM (SELECT id FROM users)");
  });

  it("shows only the object name when result set names exclude the database", () => {
    const results = [
      {
        columns: ["id"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
        sourceLabel: "cosimulation2.0.data_monitor",
        sourceQualifier: "cosimulation2.0",
        sourceName: "data_monitor",
        sourceStatement: "SELECT * FROM data_monitor",
      },
    ];

    const [withDatabase] = tabularResultItems(results);
    const [withoutDatabase] = tabularResultItems(results, { includeSourceDatabase: false });

    expect(withDatabase?.label).toBe("cosimulation2.0.data_monitor");
    expect(withoutDatabase?.label).toBe("data_monitor");
    expect(withoutDatabase?.displayLabel).toBe("data_monitor");
    // 完整名称（含库名）仍保留在悬浮提示中
    expect(withoutDatabase?.title).toBe("cosimulation2.0.data_monitor");
  });

  it("uses a custom result name in comment mode even when the database is hidden", () => {
    const [item] = tabularResultItems(
      [
        {
          columns: ["id"],
          rows: [[1]],
          affected_rows: 0,
          execution_time_ms: 1,
          sourceLabel: "My weekly report",
          sourceLabelKind: "comment",
          sourceQualifier: "app",
          sourceName: "users",
          sourceStatement: "SELECT * FROM users",
        },
      ],
      { includeSourceDatabase: false, namingMode: "comment" },
    );

    expect(item?.label).toBe("My weekly report");
    expect(item?.title).toBe("My weekly report");
  });

  it("uses the source table in source mode when a SQL comment also names the result", () => {
    const [item] = tabularResultItems(
      [
        {
          columns: ["id"],
          rows: [[1]],
          affected_rows: 0,
          execution_time_ms: 1,
          sourceLabel: "My weekly report",
          sourceLabelKind: "comment",
          sourceQualifier: "app",
          sourceName: "users",
        },
      ],
      { namingMode: "source", preferComments: false },
    );

    expect(item?.label).toBe("app.users");
  });

  it("respects %s naming with preferComments=%s and includeSourceDatabase=%s", () => {
    for (const [namingMode, preferComments, includeSourceDatabase, expected] of [
      ["source", undefined, true, "Weekly report"],
      ["source", true, false, "Weekly report"],
      ["source", false, true, "app.users"],
      ["source", false, false, "users"],
      ["comment", false, true, "Weekly report"],
      ["ordinal", true, true, undefined],
    ] as const) {
      const result: QueryResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourceLabel: "Weekly report", sourceLabelKind: "comment", sourceQualifier: "app", sourceName: "users" };
      expect(tabularResultItems([result], { namingMode, preferComments, includeSourceDatabase })[0]?.label).toBe(expected);
    }
  });

  it("uses the explicit label kind for comment mode and keeps legacy source labels out", () => {
    const comment = tabularResultItems(
      [
        {
          columns: ["id"],
          rows: [[1]],
          affected_rows: 0,
          execution_time_ms: 1,
          sourceLabel: "Weekly report",
          sourceLabelKind: "comment",
        },
      ],
      { namingMode: "comment" },
    )[0];
    const legacySource = tabularResultItems(
      [
        {
          columns: ["id"],
          rows: [[1]],
          affected_rows: 0,
          execution_time_ms: 1,
          sourceLabel: "app.users",
        },
      ],
      { namingMode: "comment" },
    )[0];

    expect(comment?.label).toBe("Weekly report");
    expect(legacySource?.label).toBeUndefined();
  });
});

describe("query result grid identity", () => {
  it("separates rerun payloads while retaining run and result-set identity", () => {
    const first = queryTab({ activeResultRunId: "run-1", activeResultIndex: 2, resultGridRevision: "execution-1" });
    const rerun = queryTab({ activeResultRunId: "run-2", activeResultIndex: 2, resultGridRevision: "execution-2" });

    expect(resultGridInstanceKey(first)).toBe("tab-1-run-1-2-execution-1");
    expect(resultGridInstanceKey(rerun)).not.toBe(resultGridInstanceKey(first));
    expect(resultGridInstanceKey({ ...first, activeResultIndex: 1 })).toBe("tab-1-run-1-1-execution-1");
    expect(resultGridCacheKey(rerun)).not.toBe(resultGridCacheKey(first));
    expect(resultGridColumnWidthCacheKey(rerun)).toBe(resultGridColumnWidthCacheKey(first));
    expect(resultGridColumnWidthCacheKey({ ...first, activeResultIndex: 1 })).not.toBe(resultGridColumnWidthCacheKey(first));
  });

  it("identifies external SQL file tabs stably across different tab IDs and normalizes paths", () => {
    const tab1 = queryTab({ id: "tab-uuid-1", externalSqlPath: "/workspace/query.sql", activeResultIndex: 0 });
    const tab2 = queryTab({ id: "tab-uuid-2", externalSqlPath: "\\workspace\\query.sql", activeResultIndex: 0 });
    const tabOtherResult = queryTab({ id: "tab-uuid-3", externalSqlPath: "/workspace/query.sql", activeResultIndex: 1 });

    expect(resultGridColumnWidthCacheKey(tab1)).toBe("result-column-width-file-/workspace/query.sql-0");
    expect(resultGridColumnWidthCacheKey(tab2)).toBe(resultGridColumnWidthCacheKey(tab1));
    expect(resultGridColumnWidthCacheKey(tabOtherResult)).toBe("result-column-width-file-/workspace/query.sql-1");
  });

  it("identifies saved SQL queries stably across different tab IDs", () => {
    const tab1 = queryTab({ id: "tab-uuid-1", savedSqlId: "saved-sql-42", activeResultIndex: 0 });
    const tab2 = queryTab({ id: "tab-uuid-2", savedSqlId: "saved-sql-42", activeResultIndex: 0 });
    const tabOtherResult = queryTab({ id: "tab-uuid-3", savedSqlId: "saved-sql-42", activeResultIndex: 2 });

    expect(resultGridColumnWidthCacheKey(tab1)).toBe("result-column-width-saved-saved-sql-42-0");
    expect(resultGridColumnWidthCacheKey(tab2)).toBe(resultGridColumnWidthCacheKey(tab1));
    expect(resultGridColumnWidthCacheKey(tabOtherResult)).toBe("result-column-width-saved-saved-sql-42-2");
  });
});

describe("result run labels", () => {
  // 与 store 真实创建批次的方式保持一致：默认标题是 `Run N`，只有重命名/多库执行才标记 customTitle
  const run = (id: string, sequence: number, result?: QueryResult, overrides: Partial<QueryResultRun> = {}): QueryResultRun => ({ id, title: `Run ${sequence}`, sequence, sql: "SELECT * FROM users", createdAt: sequence, result, ...overrides });
  const sourceResult = (label: string, qualifier: string, name: string): QueryResult => ({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourceLabel: label, sourceQualifier: qualifier, sourceName: name }) as QueryResult;

  it("names result runs after their source table instead of the run ordinal", () => {
    const items = resultRunItems(
      queryTab({
        resultRuns: [run("run-1", 1, sourceResult("app.users", "app", "users")), run("run-2", 2, sourceResult("app.orders", "app", "orders"))],
      }) as QueryTab,
    );

    expect(items.map((item) => item.sourceLabel)).toEqual(["app.users", "app.orders"]);
  });

  it("suffixes repeated sources and follows the database-name setting", () => {
    const tab = queryTab({
      resultRuns: [run("run-1", 1, sourceResult("cosimulation2.0.users", "cosimulation2.0", "users")), run("run-2", 2, sourceResult("cosimulation2.0.users", "cosimulation2.0", "users")), run("run-3", 3)],
    }) as QueryTab;

    expect(resultRunItems(tab).map((item) => item.sourceLabel)).toEqual(["cosimulation2.0.users", "cosimulation2.0.users (2)", undefined]);
    expect(resultRunItems(tab, { includeSourceDatabase: false }).map((item) => item.sourceLabel)).toEqual(["users", "users (2)", undefined]);
  });

  it("keeps a renamed run title ahead of the source label", () => {
    const items = resultRunItems(queryTab({ resultRuns: [run("run-1", 1, sourceResult("app.users", "app", "users"), { title: "报表", customTitle: true })] }) as QueryTab);

    expect(items[0]?.title).toBe("报表");
    expect(items[0]?.sourceLabel).toBe("app.users");
  });

  it("replaces the default Run N title with the source label", () => {
    const items = resultRunItems(queryTab({ resultRuns: [run("run-1", 1, sourceResult("app.users", "app", "users"))] }) as QueryTab);

    expect(items[0]?.title).toBe("");
    expect(items[0]?.sourceLabel).toBe("app.users");
  });

  it("falls back to the run SQL for runs created before source labels were stored", () => {
    const items = resultRunItems(queryTab({ resultRuns: [run("run-1", 1)] }) as QueryTab, { database: "cosimulation2.0", databaseType: "mysql" });

    expect(items[0]?.sourceLabel).toBe("cosimulation2.0.users");
  });

  it("uses explicit comment labels while ignoring legacy source labels in comment mode", () => {
    const commentRun = run("run-1", 1, { ...sourceResult("Weekly report", "app", "users"), sourceLabelKind: "comment", sourceName: undefined });
    const legacySourceRun = run("run-2", 2, { ...sourceResult("app.orders", "app", "orders"), sourceLabelKind: undefined });

    expect(resultRunItems(queryTab({ resultRuns: [commentRun, legacySourceRun] }) as QueryTab, { namingMode: "comment" }).map((item) => item.sourceLabel)).toEqual(["Weekly report", undefined]);
    expect(resultRunItems(queryTab({ resultRuns: [commentRun] }) as QueryTab, { namingMode: "ordinal" })[0]?.sourceLabel).toBeUndefined();
  });

  it("uses the source table for a commented run in source mode", () => {
    const commentRun = run("run-1", 1, { ...sourceResult("Weekly report", "app", "users"), sourceLabelKind: "comment" });

    expect(resultRunItems(queryTab({ resultRuns: [commentRun] }) as QueryTab, { namingMode: "source", preferComments: false }).map((item) => item.sourceLabel)).toEqual(["app.users"]);
  });

  it("switches comment preference after the run payload is evicted (%s)", () => {
    for (const preferComments of [false, true]) {
      const commentRun = run("run-1", 1, undefined, { sourceLabel: "Weekly report", sourceLabelKind: "comment", sourceName: "users" });
      const tab = queryTab({ resultRuns: [commentRun] }) as QueryTab;
      expect(resultRunItems(tab, { database: "app", databaseType: "mysql", preferComments })[0]?.sourceLabel).toBe(preferComments ? "Weekly report" : "app.users");
      expect(resultRunItems(tab, { database: "app", databaseType: "mysql", preferComments, includeSourceDatabase: false })[0]?.sourceLabel).toBe(preferComments ? "Weekly report" : "users");
      expect(resultRunItems(tab, { namingMode: "comment", preferComments })[0]?.sourceLabel).toBe("Weekly report");
      expect(resultRunItems(tab, { namingMode: "ordinal", preferComments })[0]?.sourceLabel).toBeUndefined();
    }
  });

  it("prefers comments by default for stored runs without a result payload", () => {
    const commentRun = run("run-1", 1, undefined, { sourceLabel: "Weekly report", sourceLabelKind: "comment" });
    expect(resultRunItems(queryTab({ resultRuns: [commentRun] }) as QueryTab)[0]?.sourceLabel).toBe("Weekly report");
  });
});

describe("tab group presentation", () => {
  // 编号由 store 在标签列表变化时分配，渲染函数只读结果；这里把两步串起来，
  // 与真实调用顺序保持一致（#9938）。
  const titlesWithNumbers = (tabs: QueryTab[]) => {
    syncTabTitleNumbers(tabs, translate);
    return tabDisplayTitles(tabs, translate);
  };

  it("numbers colliding query tab titles so several tabs stay distinguishable", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    const tabs = [queryTab({ id: "tab-1" }), queryTab({ id: "tab-2" }), queryTab({ id: "tab-3" })];

    const titles = titlesWithNumbers(tabs);
    expect([...titles.values()]).toEqual(["PostgreSQL@db 1", "PostgreSQL@db 2", "PostgreSQL@db 3"]);
  });

  it("keeps the remaining numbers when a tab in the middle is closed", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    const tabs = [queryTab({ id: "tab-1" }), queryTab({ id: "tab-2" }), queryTab({ id: "tab-3" })];
    titlesWithNumbers(tabs);

    const titles = titlesWithNumbers(tabs.filter((tab) => tab.id !== "tab-2"));
    expect(titles.get("tab-1")).toBe("PostgreSQL@db 1");
    expect(titles.get("tab-3")).toBe("PostgreSQL@db 3");
  });

  it("keeps the number on the last surviving tab of a closed group", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    const tabs = [queryTab({ id: "tab-1" }), queryTab({ id: "tab-2" })];
    titlesWithNumbers(tabs);

    expect(titlesWithNumbers([tabs[0]!]).get("tab-1")).toBe("PostgreSQL@db 1");
  });

  it("continues after the highest number still in use when a new tab opens", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    const tabs = [queryTab({ id: "tab-1" }), queryTab({ id: "tab-2" }), queryTab({ id: "tab-3" })];
    titlesWithNumbers(tabs);

    const next = [...tabs.filter((tab) => tab.id !== "tab-2"), queryTab({ id: "tab-4" })];
    const titles = titlesWithNumbers(next);
    expect(titles.get("tab-1")).toBe("PostgreSQL@db 1");
    expect(titles.get("tab-3")).toBe("PostgreSQL@db 3");
    expect(titles.get("tab-4")).toBe("PostgreSQL@db 4");
  });

  it("drops the number of a tab whose title stops colliding", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    const tabs = [queryTab({ id: "tab-1" }), queryTab({ id: "tab-2" })];
    titlesWithNumbers(tabs);

    tabs[1]!.database = "other";
    const titles = titlesWithNumbers(tabs);
    expect(titles.get("tab-1")).toBe("PostgreSQL@db 1");
    expect(titles.get("tab-2")).toBe("PostgreSQL@other");
  });

  it("leaves tab titles untouched while they are unique", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    const tabs = [queryTab({ id: "tab-1" }), queryTab({ id: "tab-2", database: "other" }), queryTab({ id: "tab-3", customTitle: true, title: "orders.sql", savedSqlId: "sql-1" })];

    const titles = titlesWithNumbers(tabs);
    expect(titles.get("tab-1")).toBe("PostgreSQL@db");
    expect(titles.get("tab-2")).toBe("PostgreSQL@other");
    expect(titles.get("tab-3")).toBe("orders.sql");
  });

  it("numbers duplicate custom titles in strip order and skips preview tabs", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig, { id: "conn-preview", name: "[Preview] PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    const tabs = [queryTab({ id: "tab-1", customTitle: true, title: "orders.sql", savedSqlId: "sql-1" }), queryTab({ id: "tab-preview", connectionId: "conn-preview" }), queryTab({ id: "tab-2", customTitle: true, title: "orders.sql", savedSqlId: "sql-2" })];

    const titles = titlesWithNumbers(tabs);
    expect(titles.get("tab-1")).toBe("orders.sql 1");
    expect(titles.get("tab-2")).toBe("orders.sql 2");
    expect(titles.get("tab-preview")).toBe("SQL");
  });

  it("does not collide query tabs with object browser or table data tabs sharing the same title", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    useSettingsStore().editorSettings.compactTabTitle = true;

    // In compact mode, object tab displays "test" (schema), data tab displays "test" (tableName), query tab displays "test" (custom title)
    const objectTab = queryTab({ id: "tab-obj", mode: "objects", title: "test", database: "test", objectBrowser: { schema: "test" } });
    const dataTab = queryTab({ id: "tab-data", mode: "data", title: "test", tableMeta: { schema: "public", tableName: "test", columns: [], primaryKeys: [] } });
    const queryTab1 = queryTab({ id: "tab-query-1", mode: "query", title: "test", customTitle: true });
    const queryTab2 = queryTab({ id: "tab-query-2", mode: "query", title: "test", customTitle: true });

    const titles = titlesWithNumbers([objectTab, dataTab, queryTab1, queryTab2]);
    // Object and table tabs are not in query mode, so they must not be numbered or affected by query tabs
    expect(titles.get("tab-obj")).toBe("test");
    expect(titles.get("tab-data")).toBe("test");
    // Multiple query tabs with the same title still collide with each other and receive numeric suffixes
    expect(titles.get("tab-query-1")).toBe("test 1");
    expect(titles.get("tab-query-2")).toBe("test 2");
  });

  describe("duplicate tab title mode", () => {
    const dataTab = (id: string, connectionId: string, overrides: Partial<QueryTab> = {}) => queryTab({ id, connectionId, mode: "data", title: "users", tableMeta: { schema: "public", tableName: "users", columns: [], primaryKeys: [] }, ...overrides });

    beforeEach(() => {
      useConnectionStore().connections = [{ id: "conn-prod", name: "prod-db", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig, { id: "conn-stage", name: "staging-db", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
      // Compact titles make the base just the object name ("users"), which is
      // where duplicate tabs across connections are most common.
      useSettingsStore().editorSettings.compactTabTitle = true;
    });

    it("uses numbers by default so existing tab strips are unchanged", () => {
      const tabs = [dataTab("tab-1", "conn-prod"), dataTab("tab-2", "conn-stage")];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("users 1");
      expect(titles.get("tab-2")).toBe("users 2");
    });

    it("shows the connection name instead of a number when the mode is connection", () => {
      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      const tabs = [dataTab("tab-1", "conn-prod"), dataTab("tab-2", "conn-stage")];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("users prod-db");
      expect(titles.get("tab-2")).toBe("users staging-db");
    });

    it("switches the suffix without renumbering the tabs", () => {
      const tabs = [dataTab("tab-1", "conn-prod"), dataTab("tab-2", "conn-stage")];
      syncTabTitleNumbers(tabs, translate);
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users 1");

      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users prod-db");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users staging-db");

      // The stored numbers must survive the switch so going back restores the labels.
      expect(tabs[0]!.titleNumber).toBe(1);
      useSettingsStore().editorSettings.duplicateTabTitleMode = "ordinal";
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users 1");
    });

    it("falls back to numbers when duplicate tabs share one connection", () => {
      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      const tabs = [dataTab("tab-1", "conn-prod"), dataTab("tab-2", "conn-prod"), dataTab("tab-3", "conn-prod")];

      expect([...titlesWithNumbers(tabs).values()]).toEqual(["users 1", "users 2", "users 3"]);
    });

    it("falls back to numbers when the base title already contains the connection name", () => {
      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      useSettingsStore().editorSettings.compactTabTitle = false;
      const tabs = [queryTab({ id: "query-1", connectionId: "conn-prod" }), queryTab({ id: "query-2", connectionId: "conn-prod" })];

      // Full titles are "prod-db@db"; appending "prod-db" again would read "prod-db@db prod-db".
      const titles = titlesWithNumbers(tabs);
      expect(titles.get("query-1")).toBe("prod-db@db 1");
      expect(titles.get("query-2")).toBe("prod-db@db 2");
    });

    it("leaves unique titles and custom suffixes untouched", () => {
      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      const tabs = [dataTab("tab-1", "conn-prod", { titleSuffix: "pending" }), dataTab("tab-2", "conn-stage", { tableMeta: { schema: "public", tableName: "orders", columns: [], primaryKeys: [] } })];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("users pending");
      expect(titles.get("tab-2")).toBe("orders");
    });

    it("splits the connection name into the untruncated suffix part and detects suffix collisions", () => {
      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      const tabs = [dataTab("tab-1", "conn-prod"), dataTab("tab-2", "conn-stage")];
      syncTabTitleNumbers(tabs, translate);

      expect(tabDisplayTitleParts(tabs, translate).get("tab-1")).toEqual({ base: "users", suffix: "prod-db" });
      expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, "prod-db", translate)?.id).toBe("tab-1");
      expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, "1", translate)).toBeUndefined();
    });

    it("omits automatic suffixes when the mode is none while preserving custom suffixes and stored numbers", () => {
      const tabs = [dataTab("tab-1", "conn-prod"), dataTab("tab-2", "conn-stage"), dataTab("tab-3", "conn-prod", { titleSuffix: "custom" })];
      syncTabTitleNumbers(tabs, translate);
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users 1");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users 2");

      useSettingsStore().editorSettings.duplicateTabTitleMode = "none";
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users");
      expect(tabDisplayTitles(tabs, translate).get("tab-3")).toBe("users custom");
      expect(tabDisplayTitleParts(tabs, translate).get("tab-1")).toEqual({ base: "users", suffix: "" });

      // Automatic numbers are hidden, so custom suffix collision checks do not match hidden numbers,
      // while colliding with another explicit custom suffix is still detected.
      expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, "1", translate)).toBeUndefined();
      expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, "custom", translate)?.id).toBe("tab-3");

      // Stored numbers survive switching to "none" and back.
      expect(tabs[0]!.titleNumber).toBe(1);
      expect(tabs[1]!.titleNumber).toBe(2);
      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users prod-db");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users staging-db");
      useSettingsStore().editorSettings.duplicateTabTitleMode = "ordinal";
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users 1");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users 2");
    });

    it("keeps minting numbers in the background while mode is none so switching back distinguishes tabs", () => {
      useSettingsStore().editorSettings.duplicateTabTitleMode = "none";
      const tabs = [dataTab("tab-1", "conn-prod"), dataTab("tab-2", "conn-stage")];
      syncTabTitleNumbers(tabs, translate);

      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users");

      useSettingsStore().editorSettings.duplicateTabTitleMode = "connection";
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users prod-db");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users staging-db");

      useSettingsStore().editorSettings.duplicateTabTitleMode = "ordinal";
      expect(tabDisplayTitles(tabs, translate).get("tab-1")).toBe("users 1");
      expect(tabDisplayTitles(tabs, translate).get("tab-2")).toBe("users 2");
    });
  });

  describe("connection tab title format", () => {
    beforeEach(() => {
      useConnectionStore().connections = [
        { id: "conn-dev", name: "order-db", username: "dev_user", db_type: "mysql", database: "orders" } as ConnectionConfig,
        { id: "conn-test", name: "order-db", username: "test_user", db_type: "mysql", database: "orders" } as ConnectionConfig,
        { id: "conn-prefixed", name: "ops@order-db", username: "ops", db_type: "mysql", database: "orders" } as ConnectionConfig,
        { id: "conn-sqlite", name: "local-sqlite", username: "", db_type: "sqlite", database: "main" } as ConnectionConfig,
        { id: "conn-redis-no-user", name: "cache-redis", username: "   ", db_type: "redis", database: "" } as ConnectionConfig,
        { id: "conn-redis-acl", name: "cache-redis", username: "acl_reader", db_type: "redis", database: "" } as ConnectionConfig,
        { id: "conn-mqtt", name: "broker", username: "", db_type: "mqtt", external_config: { auth: { kind: "password", username: "iot_dev" } } } as ConnectionConfig,
      ];
    });

    it("keeps only the connection name by default so existing tabs stay unchanged", () => {
      useSettingsStore().editorSettings.compactTabTitle = true;
      const tabs = [queryTab({ id: "tab-dev", connectionId: "conn-dev", database: "orders" }), queryTab({ id: "tab-test", connectionId: "conn-test", database: "orders" })];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-dev")).toBe("order-db 1");
      expect(titles.get("tab-test")).toBe("order-db 2");
    });

    it("formats database connection tabs as username@connection and resolves collisions without numbering", () => {
      const settings = useSettingsStore().editorSettings;
      settings.compactTabTitle = true;
      const tabs = [queryTab({ id: "tab-dev", connectionId: "conn-dev", database: "orders" }), queryTab({ id: "tab-test", connectionId: "conn-test", database: "orders" }), queryTab({ id: "tab-custom", connectionId: "conn-dev", database: "orders", customTitle: true, title: "orders.sql" })];
      // Start in default mode where both tabs collide and receive numbers.
      expect(titlesWithNumbers(tabs).get("tab-dev")).toBe("order-db 1");

      settings.connectionTabTitleFormat = "user-at-connection";
      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-dev")).toBe("dev_user@order-db");
      expect(titles.get("tab-test")).toBe("test_user@order-db");
      expect(titles.get("tab-custom")).toBe("orders.sql");

      // Full mode preserves database/schema scope after the user@connection label.
      settings.compactTabTitle = false;
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-dev", database: "orders", schema: "public" }), translate)).toBe("dev_user@order-db@orders.public");
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-dev", mode: "databases" }), translate)).toBe("tabs.databases@dev_user@order-db");
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-dev", mode: "users" }), translate)).toBe("tabs.users@dev_user@order-db");
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-mqtt", mode: "mqtt" }), translate)).toBe("iot_dev@broker - connection.mqttConsoleTitle");
    });

    it("gracefully falls back to the connection name when username is empty and avoids duplicate prefixes", () => {
      const settings = useSettingsStore().editorSettings;
      settings.compactTabTitle = true;
      settings.connectionTabTitleFormat = "user-at-connection";

      expect(tabDisplayTitle(queryTab({ connectionId: "conn-sqlite", database: "main" }), translate)).toBe("local-sqlite");
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-redis-no-user", database: "" }), translate)).toBe("cache-redis");
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-redis-acl", database: "" }), translate)).toBe("acl_reader@cache-redis");
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-prefixed", database: "orders" }), translate)).toBe("ops@order-db");
      expect(connectionDisplayName("missing-conn")).toBe("missing-conn");
      expect(formatConnectionDisplayName(undefined, "detached-name", "user-at-connection")).toBe("detached-name");

      settings.compactTabTitle = false;
      expect(tabDisplayTitle(queryTab({ connectionId: "conn-sqlite", database: "main" }), translate)).toBe("local-sqlite@main");
    });

    it("disambiguates duplicate object tabs across same-name connections with different users and keeps tooltips consistent", () => {
      const settings = useSettingsStore().editorSettings;
      settings.compactTabTitle = true;
      settings.duplicateTabTitleMode = "connection";
      const dataTabs = [
        queryTab({ id: "data-dev", connectionId: "conn-dev", mode: "data", title: "users", tableMeta: { schema: "public", tableName: "users", columns: [], primaryKeys: [] } }),
        queryTab({ id: "data-test", connectionId: "conn-test", mode: "data", title: "users", tableMeta: { schema: "public", tableName: "users", columns: [], primaryKeys: [] } }),
      ];

      // Under default format both connections share "order-db", so duplicate tabs fall back to numbers.
      expect([...titlesWithNumbers(dataTabs).values()]).toEqual(["users 1", "users 2"]);

      // Under user-at-connection the connection labels are distinct, so the connection suffix applies cleanly.
      settings.connectionTabTitleFormat = "user-at-connection";
      expect([...titlesWithNumbers(dataTabs).values()]).toEqual(["users dev_user@order-db", "users test_user@order-db"]);

      // Tooltips stay consistent with the active connection display format and fallback cleanly for SQLite.
      expect(tabTooltipLines(queryTab({ connectionId: "conn-dev", database: "orders" }), translate)).toContainEqual({ label: "Connection:", value: "dev_user@order-db" });
      expect(tabTooltipLines(queryTab({ connectionId: "conn-sqlite", database: "main" }), translate)).toContainEqual({ label: "Connection:", value: "local-sqlite" });
    });
  });

  describe("custom title suffix", () => {
    const dataTab = (id: string, overrides: Partial<QueryTab> = {}) => queryTab({ id, mode: "data", title: "ticket_bug", tableMeta: { schema: "feedback_v2", tableName: "ticket_bug", columns: [], primaryKeys: [] }, ...overrides });

    function seedConnection() {
      useConnectionStore().connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];
    }

    it("shows the custom suffix instead of the automatic number", () => {
      seedConnection();
      const tabs = [dataTab("tab-1", { titleSuffix: "pending" }), dataTab("tab-2")];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("ticket_bug@db.feedback_v2 pending");
      // The custom tab leaves the numbered pool, so the other tab is alone in it
      // and keeps its plain title rather than becoming "… 1".
      expect(titles.get("tab-2")).toBe("ticket_bug@db.feedback_v2");
    });

    it("keeps numbering the remaining tabs when only some have a custom suffix", () => {
      seedConnection();
      const tabs = [dataTab("tab-1", { titleSuffix: "pending" }), dataTab("tab-2"), dataTab("tab-3")];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("ticket_bug@db.feedback_v2 pending");
      expect(titles.get("tab-2")).toBe("ticket_bug@db.feedback_v2 1");
      expect(titles.get("tab-3")).toBe("ticket_bug@db.feedback_v2 2");
    });

    it("splits the label into base and suffix so the suffix can be rendered untruncated", () => {
      seedConnection();
      const tabs = [dataTab("tab-1", { titleSuffix: "pending" }), dataTab("tab-2"), dataTab("tab-3")];
      syncTabTitleNumbers(tabs, translate);

      const parts = tabDisplayTitleParts(tabs, translate);
      expect(parts.get("tab-1")).toEqual({ base: "ticket_bug@db.feedback_v2", suffix: "pending" });
      expect(parts.get("tab-2")).toEqual({ base: "ticket_bug@db.feedback_v2", suffix: "1" });
    });

    it("falls back to a number when the custom suffix is cleared", () => {
      seedConnection();
      const tabs = [dataTab("tab-1", { titleSuffix: "pending" }), dataTab("tab-2")];
      titlesWithNumbers(tabs);

      delete tabs[0]!.titleSuffix;
      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("ticket_bug@db.feedback_v2 1");
      expect(titles.get("tab-2")).toBe("ticket_bug@db.feedback_v2 2");
    });

    it("treats a blank custom suffix as no suffix", () => {
      seedConnection();
      const tabs = [dataTab("tab-1", { titleSuffix: "   " }), dataTab("tab-2")];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("ticket_bug@db.feedback_v2 1");
    });

    it("does not mint an automatic number that another tab already claimed as a custom suffix", () => {
      seedConnection();
      const tabs = [dataTab("tab-1", { titleSuffix: "1" }), dataTab("tab-2"), dataTab("tab-3")];

      const titles = titlesWithNumbers(tabs);
      expect(titles.get("tab-1")).toBe("ticket_bug@db.feedback_v2 1");
      expect(titles.get("tab-2")).toBe("ticket_bug@db.feedback_v2 2");
      expect(titles.get("tab-3")).toBe("ticket_bug@db.feedback_v2 3");
    });

    it("applies the custom suffix in compact mode too", () => {
      seedConnection();
      useSettingsStore().editorSettings.compactTabTitle = true;
      const tabs = [dataTab("tab-1", { titleSuffix: "pending" }), dataTab("tab-2")];

      expect(titlesWithNumbers(tabs).get("tab-1")).toBe("ticket_bug pending");
    });

    it("lists the full custom suffix in the tab tooltip, because the strip may ellipsize it", () => {
      seedConnection();
      const withSuffix = tabTooltipLines(dataTab("tab-1", { titleSuffix: "客服待处理单" }), translate);
      expect(withSuffix[0]).toEqual({ label: "tabs.tooltipSuffix", value: "客服待处理单" });

      const without = tabTooltipLines(dataTab("tab-2"), translate);
      expect(without.some((line) => line.label === "tabs.tooltipSuffix")).toBe(false);
    });

    describe("findTabWithSameTitleSuffix", () => {
      it("finds another tab that already shows the same custom suffix", () => {
        seedConnection();
        const tabs = [dataTab("tab-1", { titleSuffix: "pending" }), dataTab("tab-2")];
        syncTabTitleNumbers(tabs, translate);

        expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, "pending", translate)?.id).toBe("tab-1");
        expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, " pending ", translate)?.id).toBe("tab-1");
      });

      it("also finds a tab whose automatic number equals the requested suffix", () => {
        seedConnection();
        const tabs = [dataTab("tab-1"), dataTab("tab-2"), dataTab("tab-3")];
        syncTabTitleNumbers(tabs, translate);

        expect(findTabWithSameTitleSuffix(tabs, tabs[2]!, "1", translate)?.id).toBe("tab-1");
      });

      it("ignores the tab being edited, different tables, empty suffixes and unused suffixes", () => {
        seedConnection();
        const tabs = [dataTab("tab-1", { titleSuffix: "pending" }), dataTab("tab-2"), dataTab("tab-3", { tableMeta: { schema: "feedback_v2", tableName: "other", columns: [], primaryKeys: [] } })];
        syncTabTitleNumbers(tabs, translate);

        expect(findTabWithSameTitleSuffix(tabs, tabs[0]!, "pending", translate)).toBeUndefined();
        expect(findTabWithSameTitleSuffix(tabs, tabs[2]!, "pending", translate)).toBeUndefined();
        expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, "", translate)).toBeUndefined();
        expect(findTabWithSameTitleSuffix(tabs, tabs[1]!, "done", translate)).toBeUndefined();
      });

      it("ignores tabs of a different mode sharing the same base title and suffix", () => {
        seedConnection();
        const data = dataTab("tab-data", { titleSuffix: "pending" });
        const query = queryTab({ id: "tab-query", mode: "query", customTitle: true, title: tabDisplayTitle(data, translate) });
        syncTabTitleNumbers([data, query], translate);

        expect(findTabWithSameTitleSuffix([data, query], query, "pending", translate)).toBeUndefined();
      });
    });
  });

  it("does not expose the internal objects mode in object browser tab titles", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "app" } as ConnectionConfig];

    expect(tabDisplayTitle(queryTab({ mode: "objects", title: "app objects" }), translate)).toBe("db");
    expect(tabDisplayTitle(queryTab({ mode: "objects", title: "public objects", objectBrowser: { schema: "public" } }), translate)).toBe("public@db");
  });

  it("uses the selected MySQL event name for event editor tabs", () => {
    expect(tabDisplayTitle(queryTab({ mode: "objects", objectBrowser: { objectType: "tables", initialObjectFilter: "events", eventName: "cleanup_sessions" } }), translate)).toBe("cleanup_sessions@db");
    expect(tabDisplayTitle(queryTab({ mode: "objects", objectBrowser: { objectType: "tables", initialObjectFilter: "events" } }), translate)).toBe("Events@db");
  });

  it("formats database-search tab titles with database and schema scope", () => {
    expect(tabDisplayTitle(queryTab({ mode: "database-search", database: "shop", schema: "public" }), translate)).toBe("Search Database@shop.public");
    expect(tabDisplayTitle(queryTab({ mode: "database-search", database: "shop" }), translate)).toBe("Search Database@shop");
    expect(tabModeLabel(queryTab({ mode: "database-search" }), translate)).toBe("Search Database");

    const settings = useSettingsStore();
    settings.editorSettings.compactTabTitle = true;
    expect(tabDisplayTitle(queryTab({ mode: "database-search", database: "shop" }), translate)).toBe("Search Database");
    settings.editorSettings.compactTabTitle = false;
  });

  it("formats query tab titles with database, schema, and catalog scope", () => {
    const store = useConnectionStore();
    store.connections = [
      { id: "conn-1", name: "PostgreSQL", db_type: "postgres", database: "app" } as ConnectionConfig,
      { id: "conn-oracle", name: "Oracle", db_type: "oracle", database: "" } as ConnectionConfig,
      { id: "conn-doris", name: "Doris", db_type: "doris", database: "analytics" } as ConnectionConfig,
    ];

    expect(tabDisplayTitle(queryTab({ connectionId: "conn-1", database: "app", schema: "public" }), translate)).toBe("PostgreSQL@app.public");
    expect(tabDisplayTitle(queryTab({ connectionId: "conn-1", database: "app", schema: "tenant_a" }), translate)).toBe("PostgreSQL@app.tenant_a");
    expect(tabDisplayTitle(queryTab({ connectionId: "conn-oracle", database: "", schema: "SCOTT" }), translate)).toBe("Oracle@SCOTT");
    expect(tabDisplayTitle(queryTab({ connectionId: "conn-doris", database: "analytics", catalog: "internal", schema: "dim" }), translate)).toBe("Doris@internal.analytics.dim");
    expect(tabDisplayTitle(queryTab({ connectionId: "conn-1", database: "app", schema: "app" }), translate)).toBe("PostgreSQL@app");
  });

  it("includes schema in tab tooltips when schema is present", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", database: "app" } as ConnectionConfig];
    store.sidebarLayout = { groups: [], order: [{ type: "connection", id: "conn-1" }] };

    const queryTabLines = tabTooltipLines(queryTab({ connectionId: "conn-1", database: "app", schema: "public" }), translate);
    expect(queryTabLines).toContainEqual({ label: "Schema:", value: "public" });

    const dataTabLines = tabTooltipLines(queryTab({ connectionId: "conn-1", mode: "data", database: "app", tableMeta: { schema: "analytics", tableName: "events", columns: [], primaryKeys: [] } }), translate);
    expect(dataTabLines).toContainEqual({ label: "Schema:", value: "analytics" });

    const sameSchemaLines = tabTooltipLines(queryTab({ connectionId: "conn-1", database: "app", schema: "app" }), translate);
    expect(sameSchemaLines.some((line) => line.label === "Schema:")).toBe(false);
  });

  it("uses the live database and branch context for Dolt version control tabs", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "Production Dolt", db_type: "mysql", driver_profile: "dolt", database: "app" } as ConnectionConfig];

    expect(tabDisplayTitle(queryTab({ mode: "dolt-version-control", title: "Dolt Version Control", workspaceBranch: "feature/orders" }), translate)).toBe("Production Dolt VCS@db.feature/orders");
    expect(tabDisplayTitle(queryTab({ mode: "dolt-version-control", title: "Dolt Version Control" }), translate)).toBe("Production Dolt VCS@db");
  });

  it("adds the full, live group path to tab tooltips", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", database: "app" } as ConnectionConfig];
    store.sidebarLayout = {
      groups: [
        { id: "project", name: "Project", collapsed: false },
        { id: "staging", name: "Staging", collapsed: false },
      ],
      order: [
        {
          type: "group",
          id: "project",
          children: [{ type: "group", id: "staging", children: [{ type: "connection", id: "conn-1" }] }],
        },
      ],
    };

    expect(connectionGroupDisplayName("conn-1", translate)).toBe("Project / Staging");
    expect(tabTooltipLines(queryTab({ database: "app" }), translate)).toEqual([
      { label: "Connection:", value: "PostgreSQL" },
      { label: "Group:", value: "Project / Staging" },
      { label: "Database:", value: "app" },
    ]);
  });

  it("omits the database row from tooltips for connections without a database target", () => {
    const store = useConnectionStore();
    store.sidebarLayout = {
      groups: [],
      order: [{ type: "connection", id: "conn-1" }],
    };

    for (const dbType of ["dynamodb", "elasticsearch", "easysearch", "meilisearch", "solr", "qdrant", "weaviate", "chromadb", "etcd", "zookeeper", "nacos", "consul", "mq", "mqtt", "victoriametrics"] as const) {
      store.connections = [{ id: "conn-1", name: "Local", db_type: dbType, database: "default" } as ConnectionConfig];

      const lines = tabTooltipLines(queryTab({ database: "default" }), translate);

      expect(lines, dbType).toContainEqual({ label: "Connection:", value: "Local" });
      expect(lines, dbType).toContainEqual({ label: "Group:", value: "Ungrouped" });
      expect(lines, dbType).not.toContainEqual({ label: "Database:", value: "default" });
    }
  });

  it("shows a database row for plugin tabs only when the tab or connection has a database", () => {
    const store = useConnectionStore();
    store.sidebarLayout = {
      groups: [],
      order: [{ type: "connection", id: "conn-1" }],
    };
    store.connections = [{ id: "conn-1", name: "SSH server", db_type: "plugin" } as ConnectionConfig];

    const tab = queryTab({ mode: "plugin-workbench", database: "" });
    expect(tabTooltipLines(tab, translate)).toEqual([
      { label: "Connection:", value: "SSH server" },
      { label: "Group:", value: "Ungrouped" },
    ]);

    store.connections = [{ id: "conn-1", name: "Database plugin", db_type: "plugin", database: "analytics" } as ConnectionConfig];
    expect(tabTooltipLines(tab, translate)).toContainEqual({ label: "Database:", value: "analytics" });
    expect(tabTooltipLines(queryTab({ mode: "plugin-workbench", database: "reporting" }), translate)).toContainEqual({ label: "Database:", value: "reporting" });
  });

  it("labels a top-level connection as ungrouped", () => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "PostgreSQL", db_type: "postgres", database: "app" } as ConnectionConfig];
    store.sidebarLayout = {
      groups: [],
      order: [{ type: "connection", id: "conn-1" }],
    };

    expect(connectionGroupDisplayName("conn-1", translate)).toBe("Ungrouped");
  });

  it("shows a bounded table comment only when it is non-empty", () => {
    const lines = tabTooltipLines(
      queryTab({
        mode: "data",
        tableComment: `  ${"表".repeat(55)}\narchive  `,
        tableMeta: { schema: "public", tableName: "users", columns: [], primaryKeys: [] },
      }),
      translate,
    );
    const comment = lines.find((line) => line.label === "Table Comment:")?.value;

    expect(Array.from(comment || "")).toHaveLength(50);
    expect(comment?.endsWith("…")).toBe(true);
    expect(tabTooltipLines(queryTab({ mode: "data", tableComment: "   ", tableMeta: { schema: "public", tableName: "users", columns: [], primaryKeys: [] } }), translate).some((line) => line.label === "Table Comment:")).toBe(false);
  });
});

describe("query result source ranges", () => {
  it("prefers the preserved editor range for a selected duplicate statement", () => {
    const sql = "SELECT * FROM users;\nSELECT * FROM users;";
    const from = sql.lastIndexOf("SELECT");

    expect(resultSourceRange(sql, { sourceStatement: "SELECT * FROM users", sourceFrom: from, sourceTo: sql.length - 1 }, 0, "mysql")).toEqual({
      from,
      to: sql.length - 1,
      sql: "SELECT * FROM users",
    });
  });

  it("uses the result index to distinguish repeated statements", () => {
    const sql = "SELECT * FROM users;\nSELECT * FROM users;";
    const range = resultSourceRange(sql, { sourceStatement: "SELECT * FROM users" }, 1, "mysql");

    expect(range).toEqual({
      from: sql.lastIndexOf("SELECT"),
      to: sql.length - 1,
      sql: "SELECT * FROM users",
    });
  });

  it("resolves newline-separated MongoDB commands with the Mongo shell parser", () => {
    const sql = "db.model_field_group.find({})\n\ndb.model_info.find({})";
    const sourceStatement = "db.model_info.find({})";
    const range = resultSourceRange(sql, { sourceStatement }, 1, "mongodb");

    expect(range).toEqual({
      from: sql.indexOf(sourceStatement),
      to: sql.length,
      sql: sourceStatement,
    });
  });

  it("resolves newline-separated Redis commands with the Redis parser", () => {
    const sql = "GET first\n\nGET second";
    const sourceStatement = "GET second";
    const range = resultSourceRange(sql, { sourceStatement }, 1, "redis");

    expect(range).toEqual({
      from: sql.indexOf(sourceStatement),
      to: sql.length,
      sql: sourceStatement,
    });
  });

  it("does not highlight a stale or ambiguous statement", () => {
    expect(resultSourceRange("SELECT * FROM users;", { sourceStatement: "SELECT * FROM orders" }, 0, "mysql")).toBeUndefined();
    expect(resultSourceRange("SELECT * FROM users; SELECT * FROM users;", { sourceStatement: "SELECT * FROM users" }, undefined, "mysql")).toBeUndefined();
  });
});

describe("execution summary", () => {
  it("uses the explicit execution marker instead of the result column name", () => {
    const successfulAlias = { columns: ["Error"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 };
    const markedFailure = { columns: ["Error"], rows: [["failed"]], affected_rows: 0, execution_time_ms: 1, execution_error: true as const };

    expect(executionSummaryItems({ results: [successfulAlias, markedFailure] }).map(({ status, isError }) => ({ status, isError }))).toEqual([
      { status: "success", isError: false },
      { status: "error", isError: true },
    ]);
  });

  it("maps out-of-order results to their explicit statement indexes", () => {
    const items = executionSummaryItems({
      results: [
        { columns: ["value"], rows: [["third"]], affected_rows: 0, execution_time_ms: 3, statement_index: 2 },
        { columns: ["value"], rows: [["first"]], affected_rows: 0, execution_time_ms: 1, statement_index: 0 },
      ],
      batchSqlExecution: {
        executionId: "run-out-of-order",
        submittedSql: "SELECT 'first'; SELECT 'second'; SELECT 'third'",
        editorFingerprint: "fingerprint",
        sourceOffset: 0,
        completed: 2,
        total: 3,
        startedAt: 1,
        items: [
          { statementIndex: 0, sql: "SELECT 'first'", from: 0, to: 14, status: "success" },
          { statementIndex: 1, sql: "SELECT 'second'", from: 16, to: 31, status: "skipped" },
          { statementIndex: 2, sql: "SELECT 'third'", from: 33, to: 47, status: "success" },
        ],
      },
    });

    expect(items.map((item) => [item.statementIndex, item.result?.rows[0]?.[0]])).toEqual([
      [0, "first"],
      [1, undefined],
      [2, "third"],
    ]);
  });

  it("does not report the previous run's duration for a statement that is still running", () => {
    // The previous result stays mounted while the replacement query runs (#10008),
    // so `results` here is the stale payload from the last execution.
    const staleResult = { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 43_400 };
    const items = executionSummaryItems({
      results: [staleResult],
      batchSqlExecution: {
        executionId: "run-2",
        submittedSql: "SELECT SLEEP(120)",
        editorFingerprint: "fingerprint",
        sourceOffset: 0,
        completed: 0,
        total: 1,
        startedAt: Date.now(),
        items: [{ statementIndex: 0, sql: "SELECT SLEEP(120)", from: 0, to: 16, status: "running" }],
      },
    });

    expect(items[0].status).toBe("running");
    expect(items[0].executionTimeMs).toBe(0);
  });

  it("still falls back to the backend time for a settled statement without a progress event", () => {
    const items = executionSummaryItems({
      results: [{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 12 }],
      batchSqlExecution: {
        executionId: "run-3",
        submittedSql: "SELECT 1",
        editorFingerprint: "fingerprint",
        sourceOffset: 0,
        completed: 1,
        total: 1,
        startedAt: 1,
        items: [{ statementIndex: 0, sql: "SELECT 1", from: 0, to: 8, status: "success" }],
      },
    });

    expect(items[0].executionTimeMs).toBe(12);
  });
});

describe("running statement elapsed", () => {
  // No statement records its own `startedAt` here, so these cases pin the
  // batch-start fallback for state from before statements carried one.
  const batch = {
    startedAt: 1_000,
    items: [
      { statementIndex: 0, sql: "SELECT 1", from: 0, to: 8, status: "success" as const, executionTimeMs: 400 },
      { statementIndex: 1, sql: "SELECT 2", from: 10, to: 18, status: "running" as const },
    ],
  };

  it("counts from the batch start for the first statement", () => {
    expect(runningStatementElapsedMs(batch, 0, 1_500)).toBe(500);
  });

  it("subtracts the settled statements' durations for a later statement", () => {
    expect(runningStatementElapsedMs(batch, 1, 1_500)).toBe(100);
  });

  it("never reports a negative duration", () => {
    expect(runningStatementElapsedMs(batch, 1, 900)).toBe(0);
  });

  it("counts a resumed statement from its own start, not from the first run", () => {
    // prepareBatchSqlRecovery keeps the batch-level `startedAt` of the run that
    // stopped, so deriving from it would add the first run to the retried statement.
    const resumed = {
      startedAt: 1_000,
      items: [
        { statementIndex: 0, sql: "SELECT 1", from: 0, to: 8, status: "success" as const, executionTimeMs: 200 },
        { statementIndex: 1, sql: "SELECT 2", from: 10, to: 18, status: "running" as const, startedAt: 10_000 },
      ],
    };

    expect(runningStatementElapsedMs(resumed, 1, 10_100)).toBe(100);
    expect(runningStatementElapsedMs(resumed, 1, 9_900)).toBe(0);
  });

  it("keeps the time of statements settled without a duration off the running one", () => {
    // The backend coalesces consecutive successes, so such a statement carries no
    // `executionTimeMs`; counted as zero, its time used to land on the next one.
    const coalesced = {
      startedAt: 1_000,
      items: [
        { statementIndex: 0, sql: "SELECT 1", from: 0, to: 8, status: "success" as const },
        { statementIndex: 1, sql: "SELECT 2", from: 10, to: 18, status: "running" as const, startedAt: 10_000 },
      ],
    };

    expect(runningStatementElapsedMs(coalesced, 1, 10_100)).toBe(100);
  });
});

describe("statement execution markers", () => {
  it("renders a live marker for a single statement", () => {
    const sql = "SELECT 1";
    expect(
      statementExecutionMarkers(sql, undefined, "mysql", sql, "", {
        executionId: "run-single",
        submittedSql: sql,
        editorFingerprint: sqlTextFingerprint(sql),
        sourceOffset: 0,
        completed: 0,
        total: 1,
        startedAt: 1,
        items: [{ statementIndex: 0, sql, from: 0, to: sql.length, status: "running" }],
      }),
    ).toEqual([{ from: 0, status: "running", successCount: 0, errorCount: 0, runningCount: 1 }]);
  });

  it("renders running and completed markers from live batch state", () => {
    const sql = "SELECT 1;\nSELECT 2;\nSELECT 3;";
    const secondFrom = sql.indexOf("SELECT 2");
    const thirdFrom = sql.indexOf("SELECT 3");
    expect(
      statementExecutionMarkers(sql, undefined, "sqlite", sql, "", {
        executionId: "run-1",
        submittedSql: sql,
        editorFingerprint: sqlTextFingerprint(sql),
        sourceOffset: 0,
        completed: 1,
        total: 3,
        startedAt: 1,
        items: [
          { statementIndex: 0, sql: "SELECT 1", from: 0, to: 8, status: "success" },
          { statementIndex: 1, sql: "SELECT 2", from: secondFrom, to: secondFrom + 8, status: "running" },
          { statementIndex: 2, sql: "SELECT 3", from: thirdFrom, to: thirdFrom + 8, status: "pending" },
        ],
      }),
    ).toEqual([
      { from: 0, status: "success", successCount: 1, errorCount: 0 },
      { from: secondFrom, status: "running", successCount: 0, errorCount: 0, runningCount: 1 },
    ]);
  });

  it("projects explicit statement indexes to current editor lines", () => {
    const sql = "SELECT 1;\nSELECT * FROM missing;\nSELECT 3;";
    const secondFrom = sql.indexOf("SELECT *");
    const markers = statementExecutionMarkers(
      sql,
      [
        { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, sourceStatement: "SELECT 1", sourceFrom: 0, sourceTo: 8 },
        { columns: ["Error"], rows: [["no such table"]], affected_rows: 0, execution_time_ms: 1, execution_error: true, statement_index: 1, sourceStatement: "SELECT * FROM missing", sourceFrom: secondFrom, sourceTo: secondFrom + "SELECT * FROM missing".length },
      ],
      "sqlite",
      sql,
    );

    expect(markers).toEqual([
      { from: 0, status: "success", successCount: 1, errorCount: 0 },
      { from: secondFrom, status: "error", successCount: 0, errorCount: 1 },
    ]);
  });

  it("projects unindexed %s selection results using preserved editor ranges", () => {
    for (const databaseType of ["oracle", "mysql", "postgres", "sqlite", "dameng", "db2", "sqlserver", "turso", "cloudflare-d1"] as const) {
      const sql = "SELECT 0;\nSELECT 1;\nSELECT bad;\nSELECT 3;";
      const first = sql.indexOf("SELECT 1");
      const second = sql.indexOf("SELECT bad");
      const submitted = sql.slice(first, sql.indexOf("SELECT 3"));
      expect(
        statementExecutionMarkers(
          sql,
          [
            { columns: ["Error"], rows: [["failed"]], affected_rows: 0, execution_time_ms: 1, execution_error: true, sourceStatement: "SELECT bad", sourceFrom: second, sourceTo: second + "SELECT bad".length },
            { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourceStatement: "SELECT 1", sourceFrom: first, sourceTo: first + "SELECT 1".length },
            { columns: ["message"], rows: [["server output"]], affected_rows: 0, execution_time_ms: 1, server_message: true, sourceStatement: "SELECT 1", sourceFrom: first, sourceTo: first + "SELECT 1".length },
          ],
          databaseType,
          submitted,
        ),
      ).toEqual([
        { from: first, status: "success", successCount: 1, errorCount: 0 },
        { from: second, status: "error", successCount: 0, errorCount: 1 },
      ]);
    }
  });

  it("keeps duplicate unindexed statements on the selected occurrence", () => {
    const sql = "SELECT 1;\nSELECT 1;\nSELECT 2;";
    const from = sql.lastIndexOf("SELECT 1");
    expect(statementExecutionMarkers(sql, [{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourceStatement: "SELECT 1", sourceFrom: from, sourceTo: from + "SELECT 1".length }], "oracle", sql.slice(from))).toEqual([
      { from, status: "success", successCount: 1, errorCount: 0 },
    ]);
  });

  it("does not guess a selection's document position from a relative statement index", () => {
    const sql = "SELECT 1;\nSELECT 1;\nSELECT 2;";
    expect(statementExecutionMarkers(sql, [{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, sourceStatement: "SELECT 1" }], "oracle", sql.slice(sql.lastIndexOf("SELECT 1")))).toEqual([]);
  });

  it("omits unindexed results without a valid matching editor range: %j", () => {
    for (const range of [{}, { sourceFrom: -1, sourceTo: 7 }, { sourceFrom: NaN, sourceTo: 8 }, { sourceFrom: 0, sourceTo: 7 }, { sourceFrom: 0, sourceTo: 100 }]) {
      const sql = "SELECT 1;\nSELECT 2;";
      expect(statementExecutionMarkers(sql, [{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourceStatement: "SELECT 1", ...range }], "oracle", sql)).toEqual([]);
    }
  });

  it("omits ranges whose statement was not submitted", () => {
    const sql = "SELECT 0;\nSELECT 1;\nSELECT 2;";
    expect(statementExecutionMarkers(sql, [{ columns: ["value"], rows: [[0]], affected_rows: 0, execution_time_ms: 1, sourceStatement: "SELECT 0", sourceFrom: 0, sourceTo: 8 }], "oracle", sql.slice(sql.indexOf("SELECT 1")))).toEqual([]);
  });

  it("omits unindexed query-level errors and legacy single-statement results without live state", () => {
    expect(statementExecutionMarkers("SELECT 1; SELECT 2;", [{ columns: ["Error"], rows: [["pool failed"]], affected_rows: 0, execution_time_ms: 1, execution_error: true }], "mysql", "SELECT 1; SELECT 2;")).toEqual([]);
    expect(statementExecutionMarkers("SELECT 1", [{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, sourceStatement: "SELECT 1", sourceFrom: 0, sourceTo: 8 }], "mysql", "SELECT 1")).toEqual([]);
  });

  it("keeps duplicate statements scoped by preserved absolute ranges", () => {
    const sql = "SELECT * FROM users;\nSELECT * FROM users;";
    const from = sql.lastIndexOf("SELECT");

    expect(statementExecutionMarkers(sql, [{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 1, sourceStatement: "SELECT * FROM users", sourceFrom: from, sourceTo: sql.length - 1 }], "mysql", sql)).toEqual([
      { from, status: "success", successCount: 1, errorCount: 0 },
    ]);
  });

  it("aggregates same-line statements with error precedence", () => {
    const sql = "SELECT 1; SELECT bad;";
    expect(
      statementExecutionMarkers(
        sql,
        [
          { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, sourceStatement: "SELECT 1", sourceFrom: 0, sourceTo: 8 },
          { columns: ["Error"], rows: [["bad"]], affected_rows: 0, execution_time_ms: 1, execution_error: true, statement_index: 1, sourceStatement: "SELECT bad", sourceFrom: 10, sourceTo: 20 },
        ],
        "mysql",
        sql,
      ),
    ).toEqual([{ from: 0, status: "error", successCount: 1, errorCount: 1 }]);
  });

  it("invalidates every marker after the editor document changes", () => {
    const executedSql = "SELECT 1;\nSELECT 2;";
    expect(statementExecutionMarkers(`-- edited\n${executedSql}`, [{ columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, statement_index: 0, sourceStatement: "SELECT 1" }], "mysql", "stale-editor-fingerprint", executedSql)).toEqual([]);
  });
});

describe("shared tab presentation helpers", () => {
  it("classifies tab icon colors without MQ special-casing", () => {
    expect(tabIconClass(queryTab({}))).toBe("text-blue-400");
    expect(tabIconClass(queryTab({ mode: "data" }))).toContain("text-green-500");
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "dynamodb-1", name: "DynamoDB", db_type: "dynamodb", driver_profile: "dynamodb", color: "" } as ConnectionConfig];
    expect(tabIconClass(queryTab({ connectionId: "dynamodb-1", mode: "data" }))).toContain("text-amber-500");
    expect(tabIconClass(queryTab({ mode: "mq" }))).toBe("");
    expect(tabIconClass(queryTab({ externalSqlFileMissing: true }))).toContain("text-amber-600");
    expect(tabIconClass(queryTab({ mode: "users" }))).toBe("text-primary");
    expect(tabIconClass(queryTab({ mode: "objects", objectBrowser: { objectType: "tables", initialObjectFilter: "events", eventName: "cleanup_sessions" } }))).toBe("text-orange-400");
  });

  it("uses logical Redis database labels instead of the connection title", () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "redis-1", name: "Redis", db_type: "redis", driver_profile: "redis", color: "" } as ConnectionConfig];
    expect(tabDisplayTitle(queryTab({ connectionId: "redis-1", database: "0", mode: "redis", sql: "" }), translate)).toBe("db0");
    expect(tabDisplayTitle(queryTab({ connectionId: "redis-1", database: "1", mode: "redis", sql: "" }), translate)).toBe("db1");
    expect(tabDisplayTitle(queryTab({ connectionId: "redis-1", database: "0", customTitle: true, savedSqlId: "sql-1", title: "Redis查询.sql" }), translate)).toBe("Redis查询.sql");
    expect(tabDisplayTitle(queryTab({ connectionId: "redis-1", database: "0", customTitle: true, externalSqlPath: "/tmp/redis.sql", title: "redis.sql" }), translate)).toBe("redis.sql");
  });

  it("keeps source tab colors aligned with the sidebar object palette", () => {
    const colors = [
      ["PROCEDURE", "text-blue-500"],
      ["FUNCTION", "text-amber-500"],
      ["SEQUENCE", "text-emerald-500"],
      ["SYNONYM", "text-sky-500"],
      ["PACKAGE", "text-cyan-500"],
      ["PACKAGE_BODY", "text-cyan-400"],
      ["TYPE", "text-violet-500"],
      ["TYPE_BODY", "text-violet-400"],
    ] as const;
    for (const [objectType, color] of colors) {
      expect(tabIconClass(queryTab({ objectSource: { name: "object", objectType } }))).toContain(color);
    }
  });

  it("builds active/inactive color styles for classic and non-classic layouts", () => {
    useSettingsStore().editorSettings.colorizeConnectionTabs = false;
    // Node has no window/CSS globals: pin both to modern-engine answers.
    vi.stubGlobal("CSS", { supports: () => true });
    vi.stubGlobal("window", {
      matchMedia: (query: string) => ({
        media: query,
        matches: true,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    try {
      const activeClassic = tabColorStyle(queryTab({}), true, true);
      expect(activeClassic?.boxShadow).toContain("var(--foreground)");
      const inactiveModern = tabColorStyle(queryTab({}), false, false);
      expect(inactiveModern?.borderColor).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restricts connection tab coloring to active tab when scope is active (#12955)", () => {
    const settings = useSettingsStore().editorSettings;
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "conn-1", name: "One", db_type: "mysql", color: "#3b82f6" }] as ConnectionConfig[];
    const tab = queryTab({ connectionId: "conn-1" });

    settings.colorizeConnectionTabs = true;
    settings.colorizeConnectionTabsScope = "all";
    const activeAll = tabColorStyle(tab, true, false);
    const inactiveAll = tabColorStyle(tab, false, false);
    expect(activeAll?.["--app-tab-background"]).toBe("rgba(59, 130, 246, 0.24)");
    expect(activeAll?.borderColor).toBe("rgba(59, 130, 246, 0.72)");
    expect(inactiveAll?.["--app-tab-background"]).toBe("rgba(59, 130, 246, 0.09)");
    expect(inactiveAll?.borderColor).toBe("rgba(59, 130, 246, 0.18)");

    settings.colorizeConnectionTabsScope = "active";
    const activeScope = tabColorStyle(tab, true, false);
    const inactiveScope = tabColorStyle(tab, false, false);
    expect(activeScope?.["--app-tab-background"]).toBe("rgba(59, 130, 246, 0.24)");
    expect(activeScope?.borderColor).toBe("rgba(59, 130, 246, 0.72)");
    expect(inactiveScope?.borderColor).toBeUndefined();
    expect(inactiveScope?.["--app-tab-background"]).toBeUndefined();
  });

  it("swaps inline color-mix tab colors for concrete rgba on legacy WebViews", () => {
    useSettingsStore().editorSettings.colorizeConnectionTabs = false;
    // WebKit without color-mix() invalidates the inline values at computed-value
    // time, which left the active tab with no background at all (macOS 12); and
    // it cannot substitute var() inside inline custom properties, so the legacy
    // branch resolves the token to concrete rgb. Node has no document: the
    // helper falls back to the default theme's foreground (10, 10, 10).
    vi.stubGlobal("CSS", { supports: () => false });
    try {
      const pill = tabColorStyle(queryTab({}), true, false);
      expect(pill?.["--app-tab-background"]).toBe("rgba(10, 10, 10, 0.18)");
      expect(pill?.borderColor).toBe("var(--ring)");
      const classic = tabColorStyle(queryTab({}), true, true);
      expect(classic?.["--app-tab-background"]).toBe("rgba(10, 10, 10, 0.18)");
      expect(classic?.boxShadow).toBe("inset 0 -2px 0 rgba(10, 10, 10, 0.72)");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("assigns stable palette colors to unconfigured connections", () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      { id: "conn-1", name: "One", db_type: "mysql", color: "" },
      { id: "conn-2", name: "Two", db_type: "mysql", color: "#abcdef" },
    ] as ConnectionConfig[];
    expect(tabConnectionColor("conn-1")).toBe(tabConnectionColor("conn-1"));
    expect(tabConnectionColor("conn-1")).not.toBe("");
    expect(tabConnectionColor("conn-1")).not.toBe(tabConnectionColor("conn-3"));
    expect(tabConnectionColor("conn-2")).toBe("#abcdef");
  });

  it("does not use an MQ icon for a %s tab without a connection", () => {
    for (const mode of ["query", "plugin-workbench", "plugin-filesystem"] as const) {
      expect(tabDatabaseIconType(queryTab({ connectionId: "", mode }))).toBe("unknown");
      expect(tabDatabaseIconType(queryTab({ connectionId: "deleted-connection", mode }))).toBe("unknown");
    }
  });

  it("preserves the MQ fallback for an MQ tab without a connection", () => {
    expect(tabDatabaseIconType(queryTab({ connectionId: "deleted-mq", mode: "mq" }))).toBe("mq");
  });

  it("resolves the %s MQ driver icon from the connection store", () => {
    for (const driver of ["kafka", "rabbitmq", "rocketmq", "pulsar"]) {
      const connectionStore = useConnectionStore();
      connectionStore.connections = [
        {
          id: "mq-1",
          name: "MQ",
          db_type: "mq",
          driver_profile: driver,
          color: "",
        } as ConnectionConfig,
      ];
      expect(tabDatabaseIconType(queryTab({ connectionId: "mq-1", mode: "mq" }))).toBe(driver);
    }
  });

  it("returns a dirty-title style only when the tab is dirty", () => {
    expect(dirtyTabTitleStyle(false)).toBeUndefined();
    expect(dirtyTabTitleStyle(true)?.fontStyle).toBe("italic");
    expect(dirtyTabTitleStyle(true)?.fontWeight).toBe(700);
  });
});
