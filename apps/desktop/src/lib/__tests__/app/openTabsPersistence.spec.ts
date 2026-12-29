import { describe, expect, it } from "vitest";
import { MAX_PERSISTED_TAB_SQL_CHARS, collapsedTabGroupIdsFrom, createCollapsedTabGroupRevealTracker, planOpenTabSqlSpill, restorePersistedEditorGroup, serializeOpenTabs, restoreOpenTabsPayload, writeCollapsedTabGroupIds, type PersistedEditorGroup } from "@/lib/app/openTabsPersistence";
import { createSavedSqlEditorFoldSnapshot } from "@/lib/app/savedSqlEditorPosition";
import type { QueryTab } from "@/types/database";

function queryTab(overrides: Partial<QueryTab>): QueryTab {
  return {
    id: "t1",
    title: "query_1",
    connectionId: "c1",
    database: "db",
    mode: "query",
    sql: "",
    isExecuting: false,
    ...overrides,
  } as QueryTab;
}

function roundTrip(tabs: QueryTab[]) {
  const saved = serializeOpenTabs(tabs);
  return restoreOpenTabsPayload({ tabs: saved, activeTabId: tabs[0]?.id ?? null }).tabs;
}

describe("openTabsPersistence originalSql round-trip", () => {
  it("never saves or restores a routine workspace alongside normal SQL drafts", () => {
    const routine = queryTab({ id: "routine", mode: "pl-routine", pinned: true });
    const draft = queryTab({ sql: "select 1" });
    const saved = serializeOpenTabs([routine, draft]);
    expect(saved.map((tab) => tab.id)).toEqual([draft.id]);
    const restored = restoreOpenTabsPayload({ tabs: [routine, ...saved], activeTabId: routine.id });
    expect(restored.tabs.map((tab) => tab.id)).toEqual([draft.id]);
    expect(restored.activeTabId).toBe(draft.id);
  });

  it("skips pending creation targets and routines in both tab persistence and SQL spill", () => {
    const sql = "x".repeat(MAX_PERSISTED_TAB_SQL_CHARS + 1);
    const tabs = [
      queryTab({ id: "routine", mode: "pl-routine", sql }),
      queryTab({ id: "job", nativeJobCreationTargets: [], sql }),
      queryTab({ id: "query", queryCreation: { targets: [] }, sql }),
      queryTab({ id: "structure", structureCreationTargets: [], sql }),
      queryTab({ id: "selected", queryCreation: { targets: [], selected: 0 }, sql }),
    ];
    const { savedTabs, spills } = planOpenTabSqlSpill(tabs);
    expect(savedTabs.map((tab) => tab.id)).toEqual(["selected"]);
    expect(spills.map((spill) => spill.tabId)).toEqual(["selected"]);
  });

  it("persists bookmarks for drafts and clean files before file content hydrates", () => {
    const tabs = [queryTab({ sql: "a\nb\nc", editorBookmarks: [2, 3] }), queryTab({ id: "file", sql: "a\nb\nc", originalSql: "a\nb\nc", savedSqlId: "saved-example", editorBookmarks: [3] })];
    const saved = serializeOpenTabs(tabs);
    expect(saved[1].sql).toBe("");
    const restored = restoreOpenTabsPayload({ tabs: saved }).tabs;
    expect(restored.map((tab) => tab.editorBookmarks)).toEqual([[2, 3], [3]]);
  });

  it("normalizes malformed bookmark state without rejecting the saved session", () => {
    const restored = restoreOpenTabsPayload({ tabs: [{ ...queryTab({}), editorBookmarks: [3, -1, 0, 3, 1.5, "2", null, 2] }] }).tabs;
    expect(restored[0].editorBookmarks).toEqual([2, 3]);
    expect(roundTrip([queryTab({})])[0].editorBookmarks).toEqual([]);
  });

  it("preserves stable Job page scope and exact selection independently across schemas", () => {
    const tabs = ["A", "B"].map((schema) => queryTab({ id: schema, mode: "database-jobs", nativeJobPage: { schema, kind: "scheduler" }, nativeJobAdmin: { kind: "scheduler", owner: schema, name: "SAME" } }));
    const restored = roundTrip(tabs);
    expect(restored.map((tab) => tab.nativeJobPage)).toEqual([
      { schema: "A", kind: "scheduler" },
      { schema: "B", kind: "scheduler" },
    ]);
    expect(restored.map((tab) => tab.nativeJobAdmin)).toEqual(tabs.map((tab) => tab.nativeJobAdmin));
    expect(restored.map((tab) => tab.database)).toEqual(["db", "db"]);
  });
  it("restores saved SQL folds and the selected Job scope in the same session", () => {
    const sql = "SELECT\n  1\nFROM dual";
    const folds = createSavedSqlEditorFoldSnapshot(sql, [{ from: 6, to: 11 }]);
    const page = { schema: "APP", kind: "scheduler", schedulerCategory: "regular" } as const;
    const job = { kind: "scheduler", owner: "APP", name: "RUN_REPORT" } as const;
    const restored = roundTrip([
      queryTab({ id: "file", savedSqlId: "saved", sql, originalSql: sql, editorFolds: folds }),
      queryTab({ id: "jobs", mode: "database-jobs", nativeJobPage: page, nativeJobAdmin: job }),
      queryTab({ id: "create-job", mode: "database-jobs", nativeJobCreationTargets: [{ database: "db", ...page }] }),
    ]);

    expect(restored.map((tab) => tab.id)).toEqual(["file", "jobs"]);
    expect(restored[0]).toMatchObject({ savedSqlId: "saved", sql: "", editorFolds: folds });
    expect(restored[1]).toMatchObject({ nativeJobPage: page, nativeJobAdmin: job });
  });
  it("keeps session Job inputs and one-shot creation requests out of persistent navigation", () => {
    const tab = queryTab({
      mode: "database-jobs",
      nativeJobPage: { schema: "A", kind: "scheduler" },
      nativeJobCreateRequest: 1,
      nativeJobWorkspace: { snapshot: { pageIdentity: "session-page", retained: [], create: { open: true, name: "PRIVATE_SESSION_INPUT", kind: "scheduler", scheduler: { argumentContext: "runtime-context" }, legacy: {}, dameng: {} } } },
    });
    const [saved] = serializeOpenTabs([tab]);
    expect(saved).not.toHaveProperty("nativeJobWorkspace");
    expect(saved).not.toHaveProperty("nativeJobCreateRequest");
    expect(JSON.stringify(saved)).not.toContain("PRIVATE_SESSION_INPUT");
    expect(JSON.stringify(saved)).not.toContain("runtime-context");
    const [restored] = restoreOpenTabsPayload({ tabs: [{ ...saved, nativeJobWorkspace: tab.nativeJobWorkspace, nativeJobCreateRequest: 99 }], activeTabId: tab.id }).tabs;
    expect(restored.nativeJobWorkspace).toBeUndefined();
    expect(restored.nativeJobCreateRequest).toBeUndefined();
    expect(restored.nativeJobPage).toEqual({ schema: "A", kind: "scheduler" });
  });
  it("preserves retained result source connections independently of the editor connection", () => {
    const base = { title: "Result", sequence: 1, sql: "SELECT 1", createdAt: 1 };
    const [restored] = roundTrip([
      queryTab({
        connectionId: "editor",
        resultRuns: [
          { ...base, id: "ordinary", connectionId: "test" },
          { ...base, id: "multi", connectionId: "editor", multiDbExecution: { kind: "multi-db", batchId: "batch", target: { connectionId: "production", database: "app" }, status: "success" } },
          { ...base, id: "legacy" },
          { ...base, id: "explicit-undefined", connectionId: undefined },
        ],
      }),
    ]);
    expect(restored.connectionId).toBe("editor");
    expect(restored.resultRuns?.map((run) => run.connectionId)).toEqual(["test", "production", undefined, undefined]);
    expect(restored.resultRuns?.[2]).not.toHaveProperty("connectionId");
    expect(restored.resultRuns?.[3]).not.toHaveProperty("connectionId");
  });

  it("preserves per-tab output view state across a round-trip", () => {
    const [restored] = roundTrip([queryTab({ uiState: { activeOutputView: "chart", redisResultViewMode: "console", resultPaneOpen: false } })]);

    expect(restored.uiState).toEqual({ activeOutputView: "chart", redisResultViewMode: "console", resultPaneOpen: false });
  });

  it("preserves a custom title suffix across a data tab round-trip", () => {
    const [restored] = roundTrip([queryTab({ mode: "data", titleSuffix: "pending" })]);

    expect(restored.titleSuffix).toBe("pending");
  });

  it.each(["redis", "mongo", "plugin-workbench", "objects"] as const)("preserves a custom title suffix across a %s tab round-trip", (mode) => {
    const [restored] = roundTrip([queryTab({ mode, titleSuffix: "待办" })]);

    expect(restored.titleSuffix).toBe("待办");
  });

  it("does not persist an empty title suffix", () => {
    const [saved] = serializeOpenTabs([queryTab({ mode: "data", titleSuffix: "  " })]);

    expect(saved).not.toHaveProperty("titleSuffix");
  });

  it("preserves the structured sort field across a data tab round-trip", () => {
    const [restored] = roundTrip([queryTab({ mode: "data", orderByInput: '"status" ASC', structuredOrderByInput: '"created_at" DESC' })]);

    expect(restored.orderByInput).toBe('"status" ASC');
    expect(restored.structuredOrderByInput).toBe('"created_at" DESC');
  });

  it("preserves namespaced special-page state across a round-trip", () => {
    const uiState = {
      page: {
        etcd: {
          EtcdKeyBrowser: { mode: "search", searchQuery: "orders" },
          KvKeyBrowser: { selectedKey: "/orders/42", expandedGroupIds: ["group:/orders"] },
        },
      },
    };
    const [restored] = roundTrip([queryTab({ mode: "etcd", uiState })]);

    expect(restored.uiState).toEqual(uiState);
  });

  it("drops invalid per-tab output view state while restoring", () => {
    const [restored] = restoreOpenTabsPayload({
      tabs: [{ id: "t1", title: "query_1", connectionId: "c1", database: "db", mode: "query", sql: "", uiState: { activeOutputView: "invalid", resultPaneOpen: "false" } }],
      activeTabId: "t1",
    }).tabs;

    expect(restored.uiState).toBeUndefined();
  });

  it("keeps clean saved SQL tabs eligible for file hydration", () => {
    const [restored] = roundTrip([queryTab({ savedSqlId: "saved", sql: "SELECT 1", originalSql: "SELECT 1" })]);
    expect(restored.sql).toBe("");
    expect(restored.originalSql).toBeUndefined();
  });

  it("preserves read-only source intent without adding editable source metadata", () => {
    const [restored] = roundTrip([queryTab({ sourceView: true, sql: "CREATE SEQUENCE seq_users" })]);
    expect(restored.sourceView).toBe(true);
    expect(restored.objectSource).toBeUndefined();
  });

  it("preserves the DDL viewer identity needed for read-only tabs", () => {
    const ddlViewer = { schema: "public", tableName: "users", objectType: "VIEW" as const, formatDialect: "postgres" as const };
    const [restored] = roundTrip([queryTab({ sourceView: true, ddlViewer, sql: "CREATE VIEW users AS SELECT 1" })]);

    expect(restored.ddlViewer).toEqual(ddlViewer);
  });

  it("persists DDL viewer displayMode while stripping transient raw/formatted caches (#16751)", () => {
    const [restored] = roundTrip([
      queryTab({
        sourceView: true,
        ddlViewer: {
          schema: "public",
          tableName: "users",
          formatDialect: "postgres",
          displayMode: "original",
          originalSource: "CREATE TABLE users (id INT);",
          formattedSource: "CREATE TABLE users (\n  id INT\n);",
        },
        sql: "CREATE TABLE users (id INT);",
      }),
    ]);

    expect(restored.ddlViewer).toEqual({
      schema: "public",
      tableName: "users",
      formatDialect: "postgres",
      displayMode: "original",
    });
  });

  it("does not persist a pending object-source tab without its in-flight request", () => {
    const pending = queryTab({
      id: "pending-source",
      title: "Source - v_orders",
      sourceView: true,
      sourceLoad: {
        startedAt: Date.now(),
        request: { name: "v_orders", objectType: "VIEW" },
      },
    });

    expect(serializeOpenTabs([pending])).toEqual([]);
  });

  it("keeps legacy query tabs without source intent compatible", () => {
    const [restored] = roundTrip([queryTab({ sql: "SELECT 1" })]);
    expect(restored.sourceView).toBeUndefined();
  });

  it("restores a clean prefilled query tab as clean (sql === originalSql)", () => {
    const sql = 'SELECT * FROM "public"."users"';
    const [restored] = roundTrip([queryTab({ sql, originalSql: sql })]);
    expect(restored.sql).toBe(sql);
    expect(restored.originalSql).toBe(sql);
    expect(restored.sql === restored.originalSql).toBe(true);
  });

  it("restores a user-edited scratch query tab as dirty (originalSql stays empty)", () => {
    const [restored] = roundTrip([queryTab({ sql: "SELECT 1", originalSql: "" })]);
    expect(restored.sql).toBe("SELECT 1");
    expect(restored.originalSql).toBe("");
    expect(restored.sql === restored.originalSql).toBe(false);
  });

  it("restores an empty new query tab as clean", () => {
    const [restored] = roundTrip([queryTab({ sql: "", originalSql: "" })]);
    expect(restored.sql).toBe("");
    expect(restored.originalSql).toBe("");
  });

  it("falls back to empty originalSql for old saved state without the field (backward compat)", () => {
    const [restored] = restoreOpenTabsPayload({
      tabs: [{ id: "t1", title: "query_1", connectionId: "c1", database: "db", mode: "query", sql: "SELECT 1" }],
      activeTabId: "t1",
    }).tabs;
    expect(restored.sql).toBe("SELECT 1");
    expect(restored.originalSql).toBe("");
  });

  it("does not persist the transient result execution target", () => {
    const tab = queryTab({ activeResultRunId: "run-1", executingResultRunId: "run-1", isExecuting: true });
    const [saved] = serializeOpenTabs([tab]);
    const [restored] = restoreOpenTabsPayload({
      tabs: [{ ...saved, executingResultRunId: "run-1" }],
      activeTabId: tab.id,
    }).tabs;

    expect(saved).not.toHaveProperty("executingResultRunId");
    expect(restored.executingResultRunId).toBeUndefined();
    expect(restored.isExecuting).toBe(false);
  });

  it("does not resume a MONITOR stream when restoring tabs", () => {
    const tab = queryTab({ sql: "MONITOR", redisMonitorActive: true, isExecuting: true });
    const [saved] = serializeOpenTabs([tab]);
    const [restored] = roundTrip([tab]);
    expect(saved).not.toHaveProperty("redisMonitorActive");
    expect(restored.redisMonitorActive).toBe(false);
    expect(restored.isExecuting).toBe(false);
  });

  it("preserves an external Doris catalog across tab restore", () => {
    const [restored] = roundTrip([queryTab({ database: "dbx_catalog_completion", catalog: "dbx_mysql_catalog" })]);

    expect(restored.database).toBe("dbx_catalog_completion");
    expect(restored.catalog).toBe("dbx_mysql_catalog");
  });

  it("preserves external file versions and acknowledged state across tab restore", () => {
    const version = { sizeBytes: 9, modifiedNs: "100", contentHash: "original" };
    const ignoredVersion = { sizeBytes: 9, modifiedNs: "200", contentHash: "changed" };
    const [restored] = roundTrip([
      queryTab({
        sql: "SELECT 1",
        originalSql: "SELECT 1",
        externalSqlPath: "/tmp/query.sql",
        externalSqlFileVersion: version,
        externalSqlIgnoredFileVersion: ignoredVersion,
        externalSqlFileMissing: true,
      }),
    ]);

    expect(restored.externalSqlFileVersion).toEqual(version);
    expect(restored.externalSqlIgnoredFileVersion).toEqual(ignoredVersion);
    expect(restored.externalSqlFileMissing).toBe(true);
  });

  it("preserves the disk baseline for a dirty external file after an ignored change", () => {
    const version = { sizeBytes: 9, modifiedNs: "100", contentHash: "original" };
    const ignoredVersion = { sizeBytes: 9, modifiedNs: "200", contentHash: "changed" };
    const [restored] = roundTrip([
      queryTab({
        sql: "SELECT 2",
        originalSql: "SELECT 1",
        externalSqlPath: "/tmp/query.sql",
        externalSqlFileVersion: version,
        externalSqlIgnoredFileVersion: ignoredVersion,
      }),
    ]);

    expect(restored.sql).toBe("SELECT 2");
    expect(restored.originalSql).toBe("SELECT 1");
    expect(restored.externalSqlIgnoredFileVersion).toEqual(ignoredVersion);
  });

  it("preserves the disk baseline for a dirty external file acknowledged as missing", () => {
    const [restored] = roundTrip([
      queryTab({
        sql: "SELECT 2",
        originalSql: "SELECT 1",
        externalSqlPath: "/tmp/query.sql",
        externalSqlFileMissing: true,
      }),
    ]);

    expect(restored.sql).toBe("SELECT 2");
    expect(restored.originalSql).toBe("SELECT 1");
    expect(restored.externalSqlFileMissing).toBe(true);
  });

  it("preserves plugin workbench identity and connection-safe context", () => {
    const [restored] = roundTrip([
      queryTab({
        id: "plugin-tab",
        title: "Hello connection · Workbench",
        connectionId: "plugin-connection",
        database: "",
        mode: "plugin-workbench",
        pluginWorkbench: {
          pluginId: "dbx.example.hello",
          contributionId: "dbx.example.hello.main",
          context: {
            connectionId: "plugin-connection",
            providerId: "hello.connection",
            connectionType: "hello",
          },
        },
      }),
    ]);

    expect(restored.mode).toBe("plugin-workbench");
    expect(restored.pluginWorkbench).toEqual({
      pluginId: "dbx.example.hello",
      contributionId: "dbx.example.hello.main",
      context: {
        connectionId: "plugin-connection",
        providerId: "hello.connection",
        connectionType: "hello",
      },
    });
  });

  it("preserves a result-view tab's entry contribution id and result snapshot", () => {
    const [restored] = roundTrip([
      queryTab({
        id: "plugin-result-view",
        title: "Chart",
        connectionId: "plugin-connection",
        database: "dbx_test",
        mode: "plugin-workbench",
        pluginWorkbench: {
          pluginId: "dbx.example.graph",
          contributionId: "dbx.example.graph.chart",
          context: {
            connectionId: "plugin-connection",
            database: "dbx_test",
            sql: "SELECT 1",
            result: { columns: ["id"], rows: [[1]], truncated: false },
          },
        },
      }),
    ]);

    // `contributionId` names the entry contribution, not a workbench: a restored
    // result-view tab must keep its own id so the renderer can resolve it again.
    expect(restored.pluginWorkbench?.contributionId).toBe("dbx.example.graph.chart");
    expect(restored.pluginWorkbench?.context).toEqual({
      connectionId: "plugin-connection",
      database: "dbx_test",
      sql: "SELECT 1",
      result: { columns: ["id"], rows: [[1]], truncated: false },
    });
  });

  it("preserves host-owned plugin filesystem navigation", () => {
    const [restored] = roundTrip([
      queryTab({
        id: "plugin-files",
        title: "Object storage · Files",
        connectionId: "plugin-connection",
        database: "",
        mode: "plugin-filesystem",
        pluginFilesystem: {
          pluginId: "dbx.example.storage",
          providerId: "dbx.example.storage.files",
          rootUri: "s3://bucket/",
          currentUri: "s3://bucket/reports/",
        },
      }),
    ]);

    expect(restored.mode).toBe("plugin-filesystem");
    expect(restored.pluginFilesystem).toEqual({
      pluginId: "dbx.example.storage",
      providerId: "dbx.example.storage.files",
      rootUri: "s3://bucket/",
      currentUri: "s3://bucket/reports/",
    });
  });

  it("preserves database-search tab state across a round-trip", () => {
    const [restored] = roundTrip([
      queryTab({
        id: "search-tab",
        title: "Search Database",
        connectionId: "conn-1",
        database: "shop",
        schema: "public",
        mode: "database-search",
        databaseSearchState: {
          keyword: "order_123",
          perTableLimit: 25,
          progressDone: 4,
          progressTotal: 8,
          results: [
            {
              id: "orders:0",
              tableName: "orders",
              schema: "public",
              matchedColumns: ["order_no"],
              preview: "order_no: order_123",
              whereInput: "\"order_no\" = 'order_123'",
            },
          ],
        },
      }),
    ]);

    expect(restored.mode).toBe("database-search");
    expect(restored.databaseSearchState).toEqual({
      keyword: "order_123",
      perTableLimit: 25,
      progressDone: 4,
      progressTotal: 8,
      results: [
        {
          id: "orders:0",
          tableName: "orders",
          schema: "public",
          matchedColumns: ["order_no"],
          preview: "order_no: order_123",
          whereInput: "\"order_no\" = 'order_123'",
        },
      ],
    });
  });
});

describe("openTabsPersistence detached connection tabs", () => {
  it("preserves the original connection name of a kept SQL tab across a round-trip", () => {
    const [restored] = roundTrip([queryTab({ connectionId: "deleted-conn", detachedConnectionName: "prod" })]);

    expect(restored.connectionId).toBe("deleted-conn");
    expect(restored.detachedConnectionName).toBe("prod");
  });

  it("keeps a detached SQL tab even though its connection no longer exists", () => {
    const saved = serializeOpenTabs([queryTab({ id: "orphan", connectionId: "deleted-conn", detachedConnectionName: "prod" })]);

    const { tabs } = restoreOpenTabsPayload({ tabs: saved, activeTabId: "orphan" }, { validConnectionIds: ["other-conn"] });

    // SQL 页签不受 validConnectionIds 过滤，删除连接后保留下来的草稿页签才能跨重启存活。
    expect(tabs.map((tab) => tab.id)).toEqual(["orphan"]);
    expect(tabs[0].detachedConnectionName).toBe("prod");
  });

  it("keeps a detached data/structure tab even though its connection no longer exists", () => {
    // keep-all-tabs 会连同非 SQL 页签一起保留，它们带着 detachedConnectionName 等新建同名连接重绑；
    // 若恢复阶段按 validConnectionIds 丢掉，重启后 keep-all-tabs 就形同虚设。
    const saved = serializeOpenTabs([
      queryTab({ id: "orphan-data", connectionId: "deleted-conn", database: "app", title: "users", mode: "data", detachedConnectionName: "prod" }),
      queryTab({ id: "orphan-structure", connectionId: "deleted-conn", database: "app", title: "users 结构", mode: "structure", detachedConnectionName: "prod" }),
      // 没有脱离标记的非 SQL 页签仍然要按连接有效性过滤掉。
      queryTab({ id: "stray-data", connectionId: "deleted-conn", database: "app", title: "orders", mode: "data" }),
    ]);

    const { tabs } = restoreOpenTabsPayload({ tabs: saved, activeTabId: "orphan-data" }, { validConnectionIds: ["other-conn"] });

    expect(tabs.map((tab) => tab.id)).toEqual(["orphan-data", "orphan-structure"]);
    expect(tabs[0].detachedConnectionName).toBe("prod");
  });

  it("omits the detached connection name when the tab is bound to a live connection", () => {
    const [saved] = serializeOpenTabs([queryTab({})]);

    expect(saved.detachedConnectionName).toBeUndefined();
  });
});

describe("openTabsPersistence oversized SQL", () => {
  const oversizedSql = `-- head\n${"SELECT 1;\n".repeat(MAX_PERSISTED_TAB_SQL_CHARS / 10)}`;

  it("truncates an oversized editor body and records the original length", () => {
    const [saved] = serializeOpenTabs([queryTab({ sql: oversizedSql })]).map((tab) => tab as Record<string, unknown>);

    expect((saved.sql as string).length).toBe(MAX_PERSISTED_TAB_SQL_CHARS);
    expect(saved.sqlTruncated).toBe(true);
    expect(saved.sqlTruncatedChars).toBe(oversizedSql.length);
  });

  it("reports the full body as a spill and leaves small tabs alone", () => {
    const tabs = [queryTab({ id: "big", sql: oversizedSql }), queryTab({ id: "small", sql: "SELECT 1" })];

    const { savedTabs, spills } = planOpenTabSqlSpill(tabs);

    expect(spills.map((spill) => spill.tabId)).toEqual(["big"]);
    expect(spills[0].sql).toBe(oversizedSql);
    expect(savedTabs.map((tab) => tab.id)).toEqual(["big", "small"]);
    expect(savedTabs[0].sqlTruncated).toBe(true);
    expect(savedTabs[1].sql).toBe("SELECT 1");
    expect(savedTabs[1].sqlTruncated).toBeUndefined();
  });

  it("restores the truncation marker and recovery path onto the tab", () => {
    const [restored] = roundTrip([
      queryTab({
        sql: oversizedSql,
        sqlTruncated: true,
        sqlTruncatedChars: oversizedSql.length,
        sqlRecoveryPath: "/tmp/recovery/t1.sql",
      }),
    ]);

    expect(restored.sqlTruncated).toBe(true);
    expect(restored.sqlTruncatedChars).toBe(oversizedSql.length);
    expect(restored.sqlRecoveryPath).toBe("/tmp/recovery/t1.sql");
  });

  it("keeps the recovery marker sticky across a re-save", () => {
    const [restored] = roundTrip([queryTab({ sql: oversizedSql, sqlTruncated: true, sqlTruncatedChars: oversizedSql.length, sqlRecoveryPath: "/tmp/recovery/t1.sql" })]);
    const [saved] = serializeOpenTabs([restored]);

    expect(saved.sqlTruncated).toBe(true);
    expect(saved.sqlRecoveryPath).toBe("/tmp/recovery/t1.sql");
  });

  it("truncates redundant SQL copies (lastExecutedSql, resultBases, result runs)", () => {
    const [saved] = serializeOpenTabs([
      queryTab({
        sql: "SELECT 1",
        lastExecutedSql: oversizedSql,
        resultBaseSql: oversizedSql,
        resultSortedSql: oversizedSql,
        resultRuns: [{ id: "run-1", title: "Result", sequence: 1, sql: oversizedSql, createdAt: 1 }],
      }),
    ]);

    expect(saved.lastExecutedSql?.length).toBe(MAX_PERSISTED_TAB_SQL_CHARS);
    expect(saved.resultBaseSql?.length).toBe(MAX_PERSISTED_TAB_SQL_CHARS);
    expect(saved.resultSortedSql?.length).toBe(MAX_PERSISTED_TAB_SQL_CHARS);
    expect(saved.resultRuns?.[0]?.sql.length).toBe(MAX_PERSISTED_TAB_SQL_CHARS);
  });
});

describe("collapsedTabGroupIdsFrom", () => {
  it("keeps group ids and drops anything else", () => {
    expect(collapsedTabGroupIdsFrom(["regular:connection:c1", 1, null, "", "regular:database:db"])).toEqual(["regular:connection:c1", "regular:database:db"]);
    expect(collapsedTabGroupIdsFrom(undefined)).toEqual([]);
    expect(collapsedTabGroupIdsFrom({ id: "regular:connection:c1" })).toEqual([]);
  });
});

describe("collapsed tab group persistence", () => {
  it("writes collapse changes onto the pane that is saved in the snapshot", () => {
    const group: PersistedEditorGroup = { id: "main", tabIds: ["a"], activeTabId: "a" };

    expect(writeCollapsedTabGroupIds(group, ["regular:connection:c2", "regular:connection:c1", "regular:connection:c2"])).toBe(true);
    expect(group.collapsedTabGroupIds).toEqual(["regular:connection:c1", "regular:connection:c2"]);
    expect(writeCollapsedTabGroupIds(group, ["regular:connection:c2", "regular:connection:c1"])).toBe(false);

    expect(writeCollapsedTabGroupIds(group, [])).toBe(true);
    expect("collapsedTabGroupIds" in group).toBe(false);
  });

  it("restores collapsed ids written before a restart", () => {
    const saved: PersistedEditorGroup = { id: "main", tabIds: ["a", "b"], activeTabId: "b" };
    writeCollapsedTabGroupIds(saved, ["regular:connection:c1"]);

    const snapshot = JSON.parse(JSON.stringify({ groups: [{ ...saved, tabIds: [...saved.tabIds] }] })) as { groups: Record<string, unknown>[] };

    expect(snapshot.groups.map(restorePersistedEditorGroup)).toEqual([{ id: "main", tabIds: ["a", "b"], activeTabId: "b", collapsedTabGroupIds: ["regular:connection:c1"] }]);
  });

  it("restores snapshots saved before collapse persistence fully expanded", () => {
    const restored = restorePersistedEditorGroup({ id: "main", tabIds: ["a"], activeTabId: "a" });

    expect(restored).toEqual({ id: "main", tabIds: ["a"], activeTabId: "a" });
    expect("collapsedTabGroupIds" in restored).toBe(false);
    expect(restorePersistedEditorGroup({ id: "main", tabIds: ["a"], activeTabId: null, collapsedTabGroupIds: "regular:connection:c1" })).not.toHaveProperty("collapsedTabGroupIds");
  });

  it("hands out the active-tab reveal once per pane for each workspace load", () => {
    const reveals = createCollapsedTabGroupRevealTracker();
    reveals.arm([
      { id: "main", collapsedTabGroupIds: ["regular:connection:c1"] },
      { id: "split", collapsedTabGroupIds: [] },
    ]);

    expect(reveals.consume("main")).toBe(true);
    expect(reveals.consume("main")).toBe(false);
    expect(reveals.consume("split")).toBe(false);

    reveals.arm([{ id: "main", collapsedTabGroupIds: ["regular:connection:c1"] }]);
    expect(reveals.consume("main")).toBe(true);
  });
});
