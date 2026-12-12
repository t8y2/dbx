import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DataTabReuseMode } from "@/lib/tabs/dataTabReuseMode";
import { buildMongoObjectBrowserRows } from "@/lib/table/objectBrowserRows";
import type { QueryResult } from "@/types/database";

const mocks = vi.hoisted(() => ({
  connectionStore: {
    activeConnectionId: "",
    getConfig: vi.fn((connectionId: string) => ({ id: connectionId, db_type: "postgres" })),
    ensureConnected: vi.fn(),
    warmConnection: vi.fn(),
    connectionIdentifierQuote: vi.fn(() => undefined),
    // 与真实 store 一致：setTableMeta 记录连接元数据代次
    metadataGenerationFor: vi.fn(() => 0),
    connectionStateRevision: vi.fn(() => 0),
    refreshObjectListTreeNode: vi.fn(),
    refreshTableColumnsTree: vi.fn(),
    invalidateCompletionTableCache: vi.fn(),
  },
  settingsStore: {
    editorSettings: {
      autoCalculateTotalRows: false,
      continueOnErrorOnBatch: false,
      openTabsRestoreMode: "all",
      pageSize: 100,
      dataTabReuseMode: "same-table" as DataTabReuseMode,
      tableOpenPageSize: 100,
    },
  },
  buildTableSelectSql: vi.fn(),
  loadOpenTabsState: vi.fn(),
  loadTableMetadata: vi.fn(),
  saveOpenTabsState: vi.fn(),
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => mocks.connectionStore,
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => mocks.settingsStore,
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadOpenTabsState: mocks.loadOpenTabsState,
    saveOpenTabsState: mocks.saveOpenTabsState,
  };
});

vi.mock("@/lib/metadata/tableMetadataCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/metadata/tableMetadataCache")>();
  return {
    ...actual,
    loadTableMetadata: mocks.loadTableMetadata,
  };
});

vi.mock("@/lib/table/tableSelectSql", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/table/tableSelectSql")>();
  return {
    ...actual,
    buildTableSelectSql: mocks.buildTableSelectSql,
  };
});

// Disk-cache maintenance is outside navigation and has no web backend in Vitest.
vi.mock("@/lib/tabs/tabResultCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabResultCache")>()),
  pruneTabResultSnapshots: vi.fn().mockResolvedValue(undefined),
}));

const dialogs = {
  showFieldLineageDialog: { value: false },
  showDatabaseSearchDialog: { value: false },
  showDiagramDialog: { value: false },
};

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

async function setupNavigation() {
  setActivePinia(createPinia());
  const { useQueryStore } = await import("@/stores/queryStore");
  const queryStore = useQueryStore();
  vi.spyOn(queryStore, "executeTabSql").mockImplementation(async (tabId: string, sql: string) => {
    const tab = queryStore.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    const result: QueryResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
    tab.result = result;
    tab.isExecuting = false;
    tab.executionId = undefined;
    queryStore.updateSql(tabId, sql);
  });
  const { useNavigationTargets } = await import("@/composables/useNavigationTargets");
  return { navigation: useNavigationTargets(dialogs), queryStore };
}

describe("useNavigationTargets with the real query store", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    mocks.connectionStore.activeConnectionId = "";
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "postgres" }));
    mocks.settingsStore.editorSettings.dataTabReuseMode = "same-table";
    mocks.ensureConnected?.mockResolvedValue?.(undefined);
    mocks.connectionStore.ensureConnected.mockResolvedValue(undefined);
    mocks.loadOpenTabsState.mockResolvedValue(null);
    mocks.saveOpenTabsState.mockResolvedValue(undefined);
    mocks.buildTableSelectSql.mockImplementation(async ({ tableName, whereInput }: { tableName: string; whereInput?: string }) => `SELECT * FROM ${tableName}${whereInput ? ` WHERE ${whereInput}` : ""}`);
    mocks.loadTableMetadata.mockImplementation(async (request: { database: string; schema?: string; tableName: string; tableType?: string; catalog?: string }) => ({
      metadata: {
        database: request.database,
        schema: request.schema,
        catalog: request.catalog,
        tableName: request.tableName,
        tableType: request.tableType ?? "TABLE",
        columns: [{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
        indexes: [],
        primaryKeys: ["id"],
        cachedAt: Date.now(),
      },
      cacheStatus: "miss",
      ageMs: 0,
    }));
  });

  it.each(["always-new", "same-table", "active-tab"] as const)("preserves structure view-data types and catalog fallback in %s mode", async (mode) => {
    mocks.settingsStore.editorSettings.dataTabReuseMode = mode;
    const { navigation, queryStore } = await setupNavigation();
    const { sqlObjectNavigationContextTarget } = await import("@/lib/sql/sqlNavigation");
    for (const type of ["table", "view", "materialized_view"] as const) {
      for (const metadataCatalog of [undefined, "metadata-catalog"]) {
        const origin = {
          connectionId: "connection-1",
          database: "app",
          schema: "public",
          catalog: "tab-catalog",
          tableMeta: { tableName: "Mixed.Object", catalog: metadataCatalog, columns: [], primaryKeys: [] },
        };
        // Same structured-target resolution used by App's onViewTableData.
        const target = sqlObjectNavigationContextTarget({ name: "Mixed.Object", database: "app", schema: "public", type }, origin);
        await navigation.openObjectBrowserTableTarget(target);
        expect(queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId)).toMatchObject({
          mode: "data",
          connectionId: origin.connectionId,
          database: origin.database,
          tableMeta: {
            tableName: "Mixed.Object",
            schema: "public",
            catalog: metadataCatalog ?? "tab-catalog",
            tableType: type.toUpperCase(),
          },
        });
      }
    }
  });

  it.each(["always-new", "same-table", "active-tab"] as const)("reports the selected SQL tab before loading completes in %s mode", async (mode) => {
    mocks.settingsStore.editorSettings.dataTabReuseMode = mode;
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users", tableType: "VIEW" };
    await navigation.openObjectBrowserTableTarget({ ...target, tableName: "orders" });
    const previousId = queryStore.activeTabId;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.connectionStore.ensureConnected.mockReturnValue(gate);
    const onOpened = vi.fn();
    const pending = navigation.openObjectBrowserTableTarget(target, { onOpened });
    await vi.waitFor(() => expect(onOpened).toHaveBeenCalledOnce());
    const targetId = onOpened.mock.calls[0]![0] as string;
    const selected = queryStore.tabs.find((tab) => tab.id === targetId)!;
    expect(selected).toMatchObject({ mode: "data", isExecuting: true, tableMeta: { database: "app", schema: "public", tableName: "users", tableType: "VIEW" } });
    expect(targetId === previousId).toBe(mode === "active-tab");
    // A new same-name tab on another connection must not receive this load.
    const otherId = queryStore.createTab("connection-2", "app", "users", "data", "public", undefined, undefined, { forceNew: true });
    release();
    await pending;
    expect(queryStore.activeTabId).toBe(otherId);
    expect(queryStore.tabs.find((tab) => tab.id === otherId)?.result).toBeUndefined();
    expect(selected.sql).toBe("SELECT * FROM users");
    expect(onOpened).toHaveBeenCalledExactlyOnceWith(targetId);
  });

  it("reports an existing same-table tab without launching a second query", async () => {
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users" };
    await navigation.openObjectBrowserTableTarget(target);
    const tabId = queryStore.activeTabId;
    const onOpened = vi.fn();
    vi.mocked(queryStore.executeTabSql).mockClear();
    await navigation.openObjectBrowserTableTarget(target, { onOpened });
    expect(onOpened).toHaveBeenCalledExactlyOnceWith(tabId);
    expect(queryStore.executeTabSql).not.toHaveBeenCalled();
  });

  it.each(["always-new", "same-table", "active-tab"] as const)("does not open an obsolete target in %s mode", async (mode) => {
    mocks.settingsStore.editorSettings.dataTabReuseMode = mode;
    const { navigation, queryStore } = await setupNavigation();
    const onOpened = vi.fn();
    await navigation.openObjectBrowserTableTarget({ connectionId: "connection-1", database: "app", tableName: "users" }, { onOpened, isCurrent: () => false });
    expect(queryStore.tabs).toHaveLength(0);
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("reports Mongo's reused tab after updating its collection identity", async () => {
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "mongodb" }));
    mocks.settingsStore.editorSettings.dataTabReuseMode = "active-tab";
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", tableName: "users" };
    await navigation.openObjectBrowserTableTarget(target);
    const originalId = queryStore.activeTabId;
    const onOpened = vi.fn((tabId: string) => {
      expect(queryStore.tabs.find((tab) => tab.id === tabId)).toMatchObject({ mode: "mongo", sql: "orders", tableMeta: { tableName: "orders" } });
    });
    await navigation.openObjectBrowserTableTarget({ ...target, tableName: "orders" }, { onOpened });
    expect(onOpened).toHaveBeenCalledExactlyOnceWith(originalId);
  });

  it("preserves materialized view type when opening a field structure target", async () => {
    const { navigation, queryStore } = await setupNavigation();
    await navigation.openDatabaseSearchTarget({ connectionId: "connection-1", database: "app", schema: "public", tableName: "daily_rollup", columnName: "total", tableType: "MATERIALIZED_VIEW", searchScope: "structure" });
    const tab = queryStore.tabs.find((item) => item.mode === "structure");
    expect(tab?.structureTableType).toBe("materialized_view");
    expect(tab?.structureInitialTarget).toEqual({ kind: "column", name: "total" });
  });

  it("opens same-table search results with different predicates in separate tabs", async () => {
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users" };

    await navigation.openDatabaseSearchTarget({ ...target, whereInput: '"id" = 1' });
    await navigation.openDatabaseSearchTarget({ ...target, whereInput: '"id" = 2' });

    expect(queryStore.tabs).toHaveLength(2);
    expect(queryStore.tabs.map((tab) => tab.sql)).toEqual(['SELECT * FROM users WHERE "id" = 1', 'SELECT * FROM users WHERE "id" = 2']);
  });

  it("reuses the same object-browser table without reusing tabs across different tables", async () => {
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users", tableType: "TABLE" };

    await navigation.openObjectBrowserTableTarget(target);
    await navigation.openObjectBrowserTableTarget(target);
    await navigation.openObjectBrowserTableTarget({ ...target, tableName: "orders" });

    expect(queryStore.tabs).toHaveLength(2);
    expect(queryStore.tabs.map((tab) => tab.tableMeta?.tableName)).toEqual(["users", "orders"]);
    expect(queryStore.tabs.map((tab) => tab.sql)).toEqual(["SELECT * FROM users", "SELECT * FROM orders"]);
    expect(mocks.connectionStore.activeConnectionId).toBe("connection-1");
  });

  it("keeps object-browser tabs independent in always-new mode", async () => {
    mocks.settingsStore.editorSettings.dataTabReuseMode = "always-new";
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users", tableType: "TABLE" };

    await navigation.openObjectBrowserTableTarget(target);
    await navigation.openObjectBrowserTableTarget(target);

    expect(queryStore.tabs).toHaveLength(2);
  });

  it("keeps repeated sidebar opens independent in always-new mode", async () => {
    mocks.settingsStore.editorSettings.dataTabReuseMode = "always-new";
    const { queryStore } = await setupNavigation();
    const { useSidebarDataOpenRuntime } = await import("@/composables/useSidebarDataOpenRuntime");
    const runtime = useSidebarDataOpenRuntime();
    const node = { id: "users", label: "users", type: "table" as const, connectionId: "connection-1", database: "app", schema: "public", tableType: "TABLE" };

    await runtime.openData(node);
    await runtime.openData(node);

    expect(queryStore.tabs).toHaveLength(2);
    expect(new Set(queryStore.tabs.map((tab) => tab.id))).toHaveLength(2);
  });

  it("keeps different sidebar tables independent in same-table mode", async () => {
    const { queryStore } = await setupNavigation();
    const { useSidebarDataOpenRuntime } = await import("@/composables/useSidebarDataOpenRuntime");
    const runtime = useSidebarDataOpenRuntime();
    const users = { id: "users", label: "users", type: "table" as const, connectionId: "connection-1", database: "app", schema: "public", tableType: "TABLE" };

    await runtime.openData(users);
    await runtime.openData({ ...users, id: "orders", label: "orders" });

    expect(queryStore.tabs).toHaveLength(2);
    expect(queryStore.tabs.map((tab) => tab.tableMeta?.tableName)).toEqual(["users", "orders"]);
  });

  it("reuses the active data tab for different object-browser tables in active-tab mode", async () => {
    mocks.settingsStore.editorSettings.dataTabReuseMode = "active-tab";
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users", tableType: "TABLE" };

    await navigation.openObjectBrowserTableTarget(target);
    const originalTabId = queryStore.activeTabId;
    await navigation.openObjectBrowserTableTarget({ ...target, tableName: "orders" });

    expect(queryStore.tabs).toHaveLength(1);
    expect(queryStore.activeTabId).toBe(originalTabId);
    expect(queryStore.tabs[0]?.tableMeta?.tableName).toBe("orders");
    expect(queryStore.tabs[0]?.sql).toBe("SELECT * FROM orders");
  });

  it("reuses a sidebar table when the same table is opened from the object browser", async () => {
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "mysql" }));
    const { navigation, queryStore } = await setupNavigation();
    const { useSidebarDataOpenRuntime } = await import("@/composables/useSidebarDataOpenRuntime");
    const runtime = useSidebarDataOpenRuntime();
    const users = { id: "users", label: "users", type: "table" as const, connectionId: "connection-1", database: "app", tableType: "TABLE" };

    await runtime.openData(users);
    const sidebarTabId = queryStore.activeTabId;
    await navigation.openObjectBrowserTableTarget({ connectionId: "connection-1", database: "app", schema: "app", tableName: "users", tableType: "TABLE" });

    expect(queryStore.tabs).toHaveLength(1);
    expect(queryStore.activeTabId).toBe(sidebarTabId);
  });

  it("reuses existing table tab when navigating via object browser target in same-table mode", async () => {
    mocks.settingsStore.editorSettings.dataTabReuseMode = "same-table";
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users", tableType: "TABLE" };

    await navigation.openObjectBrowserTableTarget(target);
    const firstTabId = queryStore.activeTabId;

    await navigation.openObjectBrowserTableTarget(target);

    expect(queryStore.tabs).toHaveLength(1);
    expect(queryStore.activeTabId).toBe(firstTabId);
  });

  it("reuses only the same MongoDB collection in same-table mode", async () => {
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "mongodb" }));
    const { navigation, queryStore } = await setupNavigation();
    const rows = buildMongoObjectBrowserRows({ collections: [{ name: " users " }, { name: "users" }], database: "app" });

    for (const row of rows) {
      await navigation.openObjectBrowserTableTarget({ connectionId: "connection-1", database: "app", tableName: row.name, tableType: row.type });
    }
    await navigation.openObjectBrowserTableTarget({ connectionId: "connection-1", database: "app", tableName: rows[0]!.name, tableType: rows[0]!.type });

    expect(queryStore.tabs).toHaveLength(2);
    expect(new Set(queryStore.tabs.map((tab) => tab.id))).toHaveLength(2);
    expect(queryStore.tabs.map((tab) => tab.sql)).toEqual([" users ", "users"]);
    expect(queryStore.tabs.map((tab) => tab.tableMeta?.tableName)).toEqual([" users ", "users"]);
    expect(queryStore.activeTabId).toBe(queryStore.tabs[0]?.id);
  });

  it("always creates a new MongoDB collection tab in always-new mode", async () => {
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "mongodb" }));
    mocks.settingsStore.editorSettings.dataTabReuseMode = "always-new";
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", tableName: "users", tableType: "TABLE" };

    await navigation.openObjectBrowserTableTarget(target);
    await navigation.openObjectBrowserTableTarget(target);

    expect(queryStore.tabs).toHaveLength(2);
    expect(new Set(queryStore.tabs.map((tab) => tab.id))).toHaveLength(2);
  });

  it("reuses the active safe MongoDB collection tab in active-tab mode", async () => {
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "mongodb" }));
    mocks.settingsStore.editorSettings.dataTabReuseMode = "active-tab";
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", tableName: "users", tableType: "TABLE" };

    await navigation.openObjectBrowserTableTarget(target);
    const originalTabId = queryStore.activeTabId;
    await navigation.openObjectBrowserTableTarget({ ...target, tableName: "orders" });

    expect(queryStore.tabs).toHaveLength(1);
    expect(queryStore.activeTabId).toBe(originalTabId);
    expect(queryStore.tabs[0]).toMatchObject({ title: "app.orders", sql: "orders", tableMeta: { tableName: "orders" } });
  });

  it("does not reuse an unsafe active MongoDB collection tab", async () => {
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "mongodb" }));
    mocks.settingsStore.editorSettings.dataTabReuseMode = "active-tab";
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", tableName: "users", tableType: "TABLE" };

    await navigation.openObjectBrowserTableTarget(target);
    queryStore.tabs[0]!.pinned = true;
    await navigation.openObjectBrowserTableTarget({ ...target, tableName: "orders" });

    expect(queryStore.tabs).toHaveLength(2);
    expect(queryStore.tabs.map((tab) => tab.sql)).toEqual(["users", "orders"]);
  });

  it("reuses a restored legacy MySQL tab when the same table is opened from the sidebar", async () => {
    mocks.connectionStore.getConfig.mockImplementation((connectionId: string) => ({ id: connectionId, db_type: "mysql" }));
    mocks.loadOpenTabsState.mockResolvedValue({
      tabs: [
        {
          id: "restored-users",
          title: "app.users",
          connectionId: "connection-1",
          database: "app",
          schema: "app",
          mode: "data",
          sql: "SELECT * FROM users",
          tableMeta: { schema: "app", tableName: "users", tableType: "TABLE", columns: [], primaryKeys: [] },
        },
      ],
      activeTabId: "restored-users",
    });
    const { queryStore } = await setupNavigation();
    await queryStore.initOpenTabs({ validConnectionIds: ["connection-1"] });
    const { useSidebarDataOpenRuntime } = await import("@/composables/useSidebarDataOpenRuntime");
    const runtime = useSidebarDataOpenRuntime();

    await runtime.openData({ id: "users", label: "users", type: "table", connectionId: "connection-1", database: "app", tableType: "TABLE" });

    expect(queryStore.tabs).toHaveLength(1);
    expect(queryStore.activeTabId).toBe("restored-users");
    expect(queryStore.tabs[0]?.schema).toBeUndefined();
  });

  it("creates a new target tab even when the same table was restored", async () => {
    mocks.loadOpenTabsState.mockResolvedValue({
      tabs: [
        {
          id: "restored-users",
          title: "public.users",
          connectionId: "connection-1",
          database: "app",
          schema: "public",
          mode: "data",
          sql: "SELECT * FROM users WHERE restored = true",
          tableMeta: { schema: "public", tableName: "users", tableType: "TABLE", columns: [], primaryKeys: [] },
        },
      ],
      activeTabId: "restored-users",
    });
    const { navigation, queryStore } = await setupNavigation();
    await queryStore.initOpenTabs();

    expect(queryStore.createTab("connection-1", "app", "public.users", "data", "public")).toBe("restored-users");
    await navigation.openLineageTarget({ connectionId: "connection-1", database: "app", schema: "public", tableName: "users" });

    expect(queryStore.tabs).toHaveLength(2);
    expect(queryStore.tabs[0]?.id).toBe("restored-users");
    expect(queryStore.tabs[0]?.sql).toBe("SELECT * FROM users WHERE restored = true");
    expect(queryStore.tabs[1]?.id).not.toBe("restored-users");
  });

  it("keeps concurrent same-table opens independent", async () => {
    const connectionGates: Array<() => void> = [];
    mocks.connectionStore.ensureConnected.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          connectionGates.push(resolve);
        }),
    );
    const { navigation, queryStore } = await setupNavigation();
    const target = { connectionId: "connection-1", database: "app", schema: "public", tableName: "users" };

    const first = navigation.openTableTarget({ ...target, whereInput: '"id" = 1' });
    const second = navigation.openTableTarget({ ...target, whereInput: '"id" = 2' });
    await vi.waitFor(() => expect(queryStore.tabs).toHaveLength(2));

    connectionGates.splice(0).forEach((release) => release());
    await Promise.all([first, second]);

    expect(new Set(queryStore.tabs.map((tab) => tab.id))).toHaveLength(2);
    expect(queryStore.tabs.map((tab) => tab.sql)).toEqual(['SELECT * FROM users WHERE "id" = 1', 'SELECT * FROM users WHERE "id" = 2']);
  });

  it("preserves default identity reuse and cross-scope isolation", async () => {
    const { queryStore } = await setupNavigation();
    const base = queryStore.createTab("connection-1", "app", "public.users", "data", "public");

    expect(queryStore.createTab("connection-1", "app", "public.users", "data", "public")).toBe(base);
    expect(queryStore.createTab("connection-2", "app", "public.users", "data", "public")).not.toBe(base);
    expect(queryStore.createTab("connection-1", "analytics", "public.users", "data", "public")).not.toBe(base);
    expect(queryStore.createTab("connection-1", "app", "archive.users", "data", "archive")).not.toBe(base);
    expect(queryStore.createTab("connection-1", "app", "public.orders", "data", "public")).not.toBe(base);
    expect(queryStore.createTab("connection-1", "app", "public.users", "data", "public", undefined, undefined, { forceNew: true })).not.toBe(base);
  });

  it("clears a renamed column sort when structure-save metadata reaches an open data tab", async () => {
    const { navigation, queryStore } = await setupNavigation();
    const dataTabId = queryStore.createTab("connection-1", "app", "public.users", "data", "public");
    queryStore.setTableMeta(dataTabId, {
      database: "app",
      tableName: "users",
      tableType: "TABLE",
      columns: [
        { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
        { name: "old_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
      ],
      primaryKeys: ["id"],
    });
    const dataTab = queryStore.tabs.find((tab) => tab.id === dataTabId)!;
    dataTab.resultSortColumn = "old_name";
    dataTab.resultSortColumnIndex = 1;
    dataTab.resultSortDirection = "asc";
    dataTab.resultSortMode = "database";
    dataTab.orderByInput = '"old_name" ASC';
    queryStore.createTab("connection-1", "app", "Edit users", "structure", "public", "users", undefined, { forceNew: true });
    mocks.loadTableMetadata.mockResolvedValueOnce({
      metadata: {
        database: "app",
        schema: "public",
        tableName: "users",
        tableType: "TABLE",
        columns: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "new_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        indexes: [],
        primaryKeys: ["id"],
        cachedAt: Date.now(),
      },
      cacheStatus: "miss",
      ageMs: 0,
    });

    await navigation.onStructureEditorSaved(vi.fn().mockResolvedValue(undefined), vi.fn(), {
      connectionId: "connection-1",
      database: "app",
      schema: "public",
      tableName: "users",
    });

    expect(dataTab.tableMeta?.columns.map((column) => column.name)).toEqual(["id", "new_name"]);
    expect(dataTab.tableMeta?.schema).toBe("public");
    expect(dataTab.resultSortColumn).toBeUndefined();
    expect(dataTab.resultSortDirection).toBeUndefined();
    expect(dataTab.orderByInput).toBeUndefined();
  });
});
