import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import { buildBatchRefreshTableTargets } from "@/lib/sidebar/batchForceRefreshTableStructures";

const mocks = vi.hoisted(() => ({
  loadObjectDdl: vi.fn(),
  connection: {
    id: "pg-1",
    name: "PostgreSQL",
    db_type: "postgres",
    database: "app",
    query_timeout_secs: 30,
  } as ConnectionConfig,
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({
  loadObjectDdl: mocks.loadObjectDdl,
  invalidateObjectDdlCache: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/backend/api", () => ({
  closeClientConnectionSession: vi.fn().mockResolvedValue(undefined),
  closeQuerySession: vi.fn().mockResolvedValue(undefined),
  saveOpenTabsState: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: (id: string) => (id === mocks.connection.id ? mocks.connection : undefined),
    lookupLocalCompletionTables: () => [],
    recordConnectionLostError: vi.fn(),
  }),
}));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      pageSize: 100,
      autoCalculateTotalRows: false,
      refreshDdlOnOpen: false,
      separateDdlIndexes: false,
      includeDdlStorage: true,
      compactDdlSql: false,
      generateSqlIncludeDatabaseName: false,
      generateSqlQuoteIdentifiers: false,
      sqlFormatter: {},
    },
  }),
}));

function makeDraft(overrides: Partial<TableStructureEditorDraft> = {}): TableStructureEditorDraft {
  return {
    initialized: true,
    dirty: false,
    activeTab: "columns",
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: [],
    indexes: [],
    foreignKeys: [],
    triggers: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  mocks.loadObjectDdl.mockResolvedValue({ ddl: "CREATE TABLE public.users (id BIGINT, email TEXT);", cacheStatus: "memory" });
});

describe("queryStore batch structure sync for open views", () => {
  it("closes only the dropped catalog's structure tab and keeps a same-named draft", async () => {
    const { useQueryStore } = await import("../queryStore");
    const store = useQueryStore();
    const internal = store.openTableStructure("pg-1", "app", undefined, "users");
    const external = store.openTableStructure("pg-1", "app", undefined, "users", undefined, undefined, "iceberg");
    const other = store.openTableStructure("pg-1", "app", undefined, "users", undefined, undefined, "warehouse");
    const data = store.createTab("pg-1", "app", "users", "data");
    store.tabs.find((tab) => tab.id === data)!.tableMeta = { tableName: "users", catalog: "iceberg", primaryKeys: [], columns: [] };
    store.tabs.find((tab) => tab.id === internal)!.structureDraft = makeDraft({ dirty: true });

    store.closeDroppedTableObjectTabs({ connectionId: "pg-1", database: "app", catalog: "iceberg", name: "users" });

    expect(store.tabs.find((tab) => tab.id === external)).toBeUndefined();
    expect(store.tabs.find((tab) => tab.id === data)).toBeUndefined();
    expect(store.tabs.find((tab) => tab.id === internal)?.structureDraft?.dirty).toBe(true);
    expect(store.tabs.some((tab) => tab.id === other)).toBe(true);
  });

  it("syncs clean structure and DDL tabs while safely skipping dirty Table Structure tabs", async () => {
    const { useQueryStore } = await import("../queryStore");
    const store = useQueryStore();

    // 1. Clean INACTIVE structure tab (users)
    const cleanInactiveId = store.openTableStructure("pg-1", "app", "public", "users");
    const cleanInactiveTab = store.tabs.find((tab) => tab.id === cleanInactiveId)!;
    cleanInactiveTab.structureDraft = makeDraft({ activeTab: "indexes", dirty: false });

    // 2. Dirty INACTIVE structure tab (orders) — must NEVER be overwritten!
    const dirtyDraft = makeDraft({ activeTab: "columns", dirty: true, tableComment: "unsaved user draft" });
    const dirtyId = store.openTableStructure("pg-1", "app", "public", "orders");
    const dirtyTab = store.tabs.find((tab) => tab.id === dirtyId)!;
    dirtyTab.structureDraft = dirtyDraft;

    // 3. Clean ACTIVE structure tab (invoices)
    const cleanActiveId = store.openTableStructure("pg-1", "app", "public", "invoices");
    const cleanActiveTab = store.tabs.find((tab) => tab.id === cleanActiveId)!;
    cleanActiveTab.structureDraft = makeDraft({ activeTab: "columns", dirty: false });

    // 4. Open TABLE DDL viewer tab (users)
    const ddlTabId = store.createTab("pg-1", "app", "DDL: users", "query", "public", "CREATE TABLE public.users (id INT);");
    const ddlTab = store.tabs.find((tab) => tab.id === ddlTabId)!;
    ddlTab.originalSql = ddlTab.sql;
    ddlTab.ddlViewer = { schema: "public", tableName: "users", objectType: "TABLE" };

    // 5. Open SQL query tab in same DB (should bump completionContextVersion)
    const sqlTabId = store.createTab("pg-1", "app", "Query", "query", "public", "SELECT 1;");
    const sqlTab = store.tabs.find((tab) => tab.id === sqlTabId)!;

    // Make cleanActiveId the active tab
    store.switchTab(cleanActiveId);

    const targets = buildBatchRefreshTableTargets({
      connectionId: "pg-1",
      database: "app",
      tables: [
        { schema: "public", metadataSchema: "public", tableName: "users", tableType: "TABLE" },
        { schema: "public", metadataSchema: "public", tableName: "orders", tableType: "TABLE" },
        { schema: "public", metadataSchema: "public", tableName: "invoices", tableType: "TABLE" },
      ],
    });

    const detected = store.findMatchingOpenTableViews(targets);
    expect(detected).toHaveLength(4);
    expect(detected.filter((v) => v.dirty).map((v) => v.tableName)).toEqual(["orders"]);

    const summary = await store.syncRefreshedTableViews(targets);

    expect(summary.syncedStructureCount).toBe(2);
    expect(summary.syncedDdlCount).toBe(1);
    expect(summary.failedCount).toBe(0);
    expect(summary.skippedDirtyTabs).toEqual([{ tabId: dirtyId, title: dirtyTab.title, tableName: "orders" }]);

    // Clean active tab gets a force-sync version bump
    expect(cleanActiveTab.structureForceSyncVersion).toBe(1);
    // Clean inactive tab clears draft while preserving its last active sub-tab
    expect(cleanInactiveTab.structureDraft).toBeUndefined();
    expect(cleanInactiveTab.structureInitialTab).toBe("indexes");
    // Dirty tab draft is completely untouched and no force-sync triggered
    expect(dirtyTab.structureDraft).toStrictEqual(dirtyDraft);
    expect(dirtyTab.structureDraft?.tableComment).toBe("unsaved user draft");
    expect(dirtyTab.structureForceSyncVersion).toBeUndefined();
    // DDL tab content is updated with fresh DDL
    expect(ddlTab.sql).toContain("email TEXT");
    expect(ddlTab.ddlLoad).toBeUndefined();
    // SQL completion context bumped
    expect(sqlTab.completionContextVersion).toBe(1);
  });

  it("treats legacy structure drafts without explicit dirty=false as dirty and preserves them", async () => {
    const { useQueryStore } = await import("../queryStore");
    const store = useQueryStore();
    const tabId = store.openTableStructure("pg-1", "app", "public", "legacy_tbl");
    const tab = store.tabs.find((candidate) => candidate.id === tabId)!;
    const legacyDraft = makeDraft({ tableComment: "legacy unsaved" });
    delete legacyDraft.dirty;
    tab.structureDraft = legacyDraft;

    const targets = buildBatchRefreshTableTargets({
      connectionId: "pg-1",
      database: "app",
      tables: [{ schema: "public", metadataSchema: "public", tableName: "legacy_tbl", tableType: "TABLE" }],
    });

    const summary = await store.syncRefreshedTableViews(targets);
    expect(summary.syncedStructureCount).toBe(0);
    expect(summary.skippedDirtyTabs).toHaveLength(1);
    expect(tab.structureDraft).toStrictEqual(legacyDraft);
  });
});
