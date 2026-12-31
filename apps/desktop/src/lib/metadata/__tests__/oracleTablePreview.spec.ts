// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ColumnInfo, IndexInfo, QueryTab } from "@/types/database";
import { useNavigationTargets } from "@/composables/useNavigationTargets";
import { useSidebarDataOpenRuntime } from "@/composables/useSidebarDataOpenRuntime";
import { canPreviewNativeTable, clearTableMetadataCache, getCachedTableMetadata } from "@/lib/metadata/tableMetadataCache";

const mocks = vi.hoisted(() => ({
  generation: 1,
  driver: "oracle",
  tabs: [] as QueryTab[],
  getColumns: vi.fn(),
  executeQuery: vi.fn(),
  listIndexes: vi.fn(),
  buildTableSelectSql: vi.fn(async (_options: unknown) => "SELECT ..."),
  execute: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.executeQuery, getColumns: mocks.getColumns, listIndexes: mocks.listIndexes, buildTableSelectSql: mocks.buildTableSelectSql }));
vi.mock("@/lib/backend/debugLog", () => ({ isDebugLoggingEnabled: () => false, appendDebugLog: vi.fn() }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { dataTabReuseMode: "always-new", tableOpenSortMode: "none", tableOpenPageSize: 100 } }) }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => ({}) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: () => ({ id: "conn", db_type: mocks.driver, driver_profile: mocks.driver, username: "HR" }),
    metadataGenerationFor: () => mocks.generation,
    ensureConnected: async () => {},
    warmConnection: vi.fn(),
  }),
}));
vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    tabs: mocks.tabs,
    activeTabId: "t",
    createTab(connectionId: string, database: string, title: string, mode: string, schema: string) {
      mocks.tabs.push({ id: "t", connectionId, database, title, mode, schema, sql: "" } as QueryTab);
      return "t";
    },
    setTableMeta(_id: string, meta: NonNullable<QueryTab["tableMeta"]>) {
      const tab = mocks.tabs[0]!;
      tab.tableMeta = meta;
      if (meta.columns.length) tab.tableMetaPending = false;
    },
    setExecutingWithId(_id: string, executionId: string) {
      Object.assign(mocks.tabs[0]!, { executionId, isExecuting: true });
    },
    updateSql: vi.fn(),
    executeTabSql: mocks.execute,
  }),
}));

const target = { connectionId: "conn", database: "ORCL", schema: "HR", tableName: "EMP", tableType: "TABLE" };
const request = { ...target, databaseType: "oracle", driverProfile: "oracle" };
const id: ColumnInfo = { name: "ID", is_primary_key: true, is_nullable: false, data_type: "NUMBER", column_default: null, extra: null };
const clob: ColumnInfo = { ...id, name: "TXT", data_type: "CLOB", is_primary_key: false };
const primary: IndexInfo = { name: "PK", columns: ["ID"], is_primary: true, is_unique: true };
const openers = {
  sidebar: () => useSidebarDataOpenRuntime().openData({ ...target, id: "node", type: "table", label: "EMP" }),
  navigation: () => useNavigationTargets({ showDatabaseSearchDialog: { value: false }, showDiagramDialog: { value: false }, showFieldLineageDialog: { value: false } }).openTableTarget(target),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.driver = "oracle";
  mocks.tabs.length = 0;
  clearTableMetadataCache();
  mocks.getColumns.mockResolvedValue([id, clob]);
  mocks.execute.mockImplementation(async () => {
    Object.assign(mocks.tabs[0]!, { isExecuting: false, executionId: undefined, result: { rows: [], columns: [] } });
    return true;
  });
});

describe.each(Object.entries(openers))("Oracle %s", (_, open) => {
  it("previews the complete projection before indexes without enabling edits", async () => {
    let finish!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValue(
      new Promise<IndexInfo[]>((resolve) => {
        finish = resolve;
      }),
    );
    const opened = open();
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
    expect(mocks.tabs[0]?.tableMetaPending).toBe(true);
    expect(mocks.tabs[0]?.tableMeta?.columns).toEqual([]);
    expect(getCachedTableMetadata(request)).toBeUndefined();
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ primaryKeys: ["ID"], includeRowId: false, columns: ["ID", "TXT"], columnTypes: ["NUMBER", "CLOB"] }));
    expect(mocks.execute.mock.calls[0]?.[2].tablePreviewMetadata).toEqual({ columns: [id, clob], primaryKeys: ["ID"] });
    finish([primary]);
    await opened;
    await vi.waitFor(() => expect(mocks.tabs[0]?.tableMetaPending).toBe(false));
    expect(mocks.tabs[0]?.tableMeta?.primaryKeys).toEqual(["ID"]);
    expect(mocks.listIndexes).toHaveBeenCalledOnce();
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it("waits for a non-null unique index before deciding whether to project ROWID", async () => {
    mocks.getColumns.mockResolvedValue([{ ...id, is_primary_key: false }, clob]);
    mocks.listIndexes.mockResolvedValue([{ ...primary, is_primary: false }]);
    await open();
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ primaryKeys: ["ID"], includeRowId: false }));
    expect(mocks.execute.mock.calls[0]?.[2].tablePreviewMetadata).toBeUndefined();
    expect(mocks.tabs[0]?.tableMeta?.primaryKeys).toEqual(["ID"]);
  });

  it("uses the full load when a synonym resolves to another owner", async () => {
    mocks.getColumns.mockResolvedValue([{ ...id, resolved_schema: "OTHER", resolved_table: "TARGET" }, clob]);
    mocks.listIndexes.mockResolvedValue([primary]);
    await open();
    expect(mocks.execute.mock.calls[0]?.[2].tablePreviewMetadata).toBeUndefined();
    expect(mocks.tabs[0]?.tableMeta?.primaryKeys).toEqual(["ID"]);
  });

  it("does not cache an incomplete identity when the index lookup fails", async () => {
    mocks.listIndexes.mockRejectedValue(new Error("disconnected"));
    await open();
    await vi.waitFor(() => expect(mocks.tabs[0]?.tableMeta?.primaryKeys).toEqual(["ID"]));
    expect(getCachedTableMetadata(request)).toBeUndefined();
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it("does not publish a late identity after reconnect", async () => {
    let finish!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValue(
      new Promise<IndexInfo[]>((resolve) => {
        finish = resolve;
      }),
    );
    const opened = open();
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
    mocks.generation++;
    clearTableMetadataCache();
    finish([primary]);
    await opened;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.tabs[0]?.tableMetaPending).toBe(true);
    expect(mocks.tabs[0]?.tableMeta?.columns).toEqual([]);
  });
});

it("keeps compatibility profiles, views, defaults and proxy dialects on the full load", () => {
  const oracle = { db_type: "oracle" };
  expect(canPreviewNativeTable(oracle, "oracle", "TABLE", "none")).toBe(true);
  for (const driver_profile of ["oci", "oracle-legacy", "oracle-10g"]) expect(canPreviewNativeTable({ ...oracle, driver_profile }, "oracle", "TABLE", "none")).toBe(false);
  expect(canPreviewNativeTable({ db_type: "jdbc" }, "oracle", "TABLE", "none")).toBe(false);
  expect(canPreviewNativeTable(oracle, "oracle", "VIEW", "none")).toBe(false);
  expect(canPreviewNativeTable(oracle, "oracle", "TABLE", "database")).toBe(false);
  expect(canPreviewNativeTable(oracle, "oracle", "TABLE", "none", "ID=1")).toBe(false);
  expect(canPreviewNativeTable(oracle, "oracle", "TABLE", "none", undefined, "ID DESC")).toBe(false);
});

describe.each(Object.entries(openers))("PostgreSQL %s", (_, open) => {
  const key = { ...id, data_type: "int4" };
  const payload = { ...clob, data_type: "text" };
  beforeEach(() => {
    mocks.driver = "postgres";
    mocks.getColumns.mockResolvedValue([key, payload]);
  });

  it("starts a single read-only first page while indexes are still pending", async () => {
    let finish!: (indexes: IndexInfo[]) => void;
    mocks.listIndexes.mockReturnValue(
      new Promise<IndexInfo[]>((resolve) => {
        finish = resolve;
      }),
    );
    const opened = open();
    try {
      await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
      expect(mocks.listIndexes).toHaveBeenCalledOnce();
      expect(mocks.tabs[0]?.tableMetaPending).toBe(true);
      expect(mocks.tabs[0]?.tableMeta?.columns).toEqual([]);
      expect(mocks.execute.mock.calls[0]?.[2].tablePreviewMetadata).toEqual({ columns: [key, payload], primaryKeys: ["ID"] });
      expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ primaryKeys: ["ID"], includeRowId: false, columns: ["ID", "TXT"] }));
      expect(mocks.executeQuery).not.toHaveBeenCalled();
    } finally {
      finish([primary]);
      await opened;
    }
    await vi.waitFor(() => expect(mocks.tabs[0]?.tableMetaPending).toBe(false));
    expect(mocks.tabs[0]?.tableMeta?.primaryKeys).toEqual(["ID"]);
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it("waits for the access method and relation type without a declared key", async () => {
    mocks.getColumns.mockResolvedValue([payload]);
    mocks.listIndexes.mockResolvedValue([]);
    mocks.executeQuery.mockResolvedValue({ rows: [["heap", "f"]] });
    await open();
    expect(mocks.executeQuery).toHaveBeenCalledOnce();
    expect(mocks.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ includeRowId: false }));
    expect(mocks.execute.mock.calls[0]?.[2].tablePreviewMetadata).toBeUndefined();
  });
});

it("only previews unfiltered native PostgreSQL tables with no requested sort", () => {
  const postgres = { db_type: "postgres" };
  expect(canPreviewNativeTable(postgres, "postgres", "TABLE", "none")).toBe(true);
  expect(canPreviewNativeTable({ ...postgres, driver_profile: "opengauss" }, "postgres", "TABLE", "none")).toBe(false);
  expect(canPreviewNativeTable({ db_type: "jdbc" }, "postgres", "TABLE", "none")).toBe(false);
  expect(canPreviewNativeTable(postgres, "kingbase", "TABLE", "none")).toBe(false);
  expect(canPreviewNativeTable(postgres, "postgres", "VIEW", "none")).toBe(false);
  expect(canPreviewNativeTable(postgres, "postgres", "TABLE", "database")).toBe(false);
  expect(canPreviewNativeTable(postgres, "postgres", "TABLE", "none", "id > 0")).toBe(false);
  expect(canPreviewNativeTable(postgres, "postgres", "TABLE", "none", undefined, "id DESC")).toBe(false);
});

describe.each(Object.entries(openers))("达梦首次打开表 %s", (_, open) => {
  it("冷启动首条查询就按主键预览长文本，元数据只加载一次", async () => {
    mocks.driver = "dameng";
    mocks.getColumns.mockResolvedValue([id, { ...clob, data_type: "TEXT" }]);
    mocks.listIndexes.mockResolvedValue([primary]);
    await open();
    expect(mocks.buildTableSelectSql.mock.calls[0]?.[0]).toMatchObject({ primaryKeys: ["ID"], columns: ["ID", "TXT"], columnTypes: ["NUMBER", "TEXT"], largeValuePreviewSize: 512 });
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    expect(mocks.listIndexes).toHaveBeenCalledOnce();
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it("没有行标识时不截断全文", async () => {
    mocks.driver = "dameng";
    mocks.getColumns.mockResolvedValue([clob]);
    mocks.listIndexes.mockResolvedValue([]);
    await open();
    expect(mocks.buildTableSelectSql.mock.calls[0]?.[0]).not.toHaveProperty("largeValuePreviewSize");
    expect(mocks.execute).toHaveBeenCalledOnce();
  });
});
