// @vitest-environment happy-dom

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { reactive, ref, shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useQueryEditorHover } from "../useQueryEditorHover";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { QueryEditorProps } from "../queryEditorTypes";
import type { SqlCompletionColumn, SqlCompletionTable } from "@/lib/sql/sqlCompletion";

const { loadDdl, getColumns, listIndexes, getTableComment } = vi.hoisted(() => ({ loadDdl: vi.fn(), getColumns: vi.fn(), listIndexes: vi.fn(), getTableComment: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ COMPLETION_METADATA_CONCURRENCY: 4 }));
vi.mock("@/lib/backend/api", () => ({ getColumns, listIndexes, getTableComment }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({ loadObjectDdl: loadDdl }));
vi.mock("@/lib/metadata/objectMetadataCache", () => ({ loadObjectMetadataFacet: async (_request: unknown, _facet: string, load: () => Promise<unknown>) => ({ value: await load(), cacheStatus: "remote" }) }));
type Options = Parameters<typeof useQueryEditorHover>[0];
const cleanups: Array<() => void> = [];

beforeEach(() => {
  loadDdl.mockResolvedValue({ ddl: 'CREATE TABLE "users" ("id" INTEGER);' });
  getColumns.mockResolvedValue([{ name: "id", data_type: "INTEGER", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]);
  listIndexes.mockResolvedValue([]);
  getTableComment.mockResolvedValue(null);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function createHarness(overrides: Partial<QueryEditorProps> = {}, semanticCompletionEnabled = false) {
  const props = reactive<QueryEditorProps>({ modelValue: "SELECT * FROM users", connectionId: "connection", database: "demo", schema: "public", databaseType: "postgres", dialect: "postgres", ...overrides });
  const currentView = new EditorView({ state: EditorState.create({ doc: props.modelValue }) });
  cleanups.push(() => currentView.destroy());
  const store = {
    getConfig: vi.fn(() => undefined),
    lookupLocalCompletionTables: vi.fn((): SqlCompletionTable[] => []),
    listCompletionTables: vi.fn<Options["connectionStore"]["listCompletionTables"]>(async () => []),
    lookupLocalCompletionColumns: vi.fn((): SqlCompletionColumn[] => []),
    listCompletionColumns: vi.fn(async (): Promise<SqlCompletionColumn[]> => []),
  };
  const connectionStore = store as unknown as Options["connectionStore"];
  const metadata = useQueryEditorCompletionMetadata({ props, view: shallowRef<EditorView | null>(currentView), connectionStore, sqlBehaviorDialect: () => props.dialect, maxCompletionTables: 200, remoteLatencyBudgetMs: 40, onDemandMinPrefix: 2, semanticCompletionEnabled });
  const settings = reactive({ editorSettings: { tableHoverLookupMode: "fallback", showTableDdlHoverPreview: true, generateSqlQuoteIdentifiers: true, generateSqlIncludeDatabaseName: false, includeDdlStorage: true, compactDdlSql: true, separateDdlIndexes: false, sqlFormatter: {} } });
  const contextMenuOpen = ref(false);
  const createHoverDom = vi.fn((_title: string, _detail: string, _sql?: string, _rows?: string[]) => ({ dom: document.createElement("div") }));
  const hover = useQueryEditorHover({ props, contextMenuOpen, settingsStore: settings as Options["settingsStore"], connectionStore, metadata, createHoverDom, maxCompletionTables: 200, semanticCompletionEnabled });
  const resolve = (position = props.modelValue.lastIndexOf("users") + 2) => hover.resolveSqlHoverTooltip(currentView, position);
  return { props, currentView, store, metadata, settings, contextMenuOpen, createHoverDom, resolve };
}

describe("QueryEditor hover resolution", () => {
  it("does not merge a remote hover table lookup that crossed a completion cache refresh", async () => {
    const { store, metadata, resolve } = createHarness({ modelValue: "SELECT * FROM users" });
    let resolveTables!: (tables: SqlCompletionTable[]) => void;
    store.listCompletionTables.mockReturnValueOnce(
      new Promise((complete) => {
        resolveTables = complete;
      }),
    );
    const pending = resolve();
    await vi.waitFor(() => expect(store.listCompletionTables).toHaveBeenCalledOnce());

    metadata.refreshCompletionCache();
    resolveTables([{ name: "users", schema: "public" }]);
    await pending;

    expect(metadata.cachedTables).toEqual([]);
  });

  it.each([false, true])("reuses Oracle column metadata for a lowercase unquoted schema on hover (semantic=%s)", async (semantic) => {
    const modelValue = "SELECT ID, NAME FROM test.ID";
    const { store, metadata, resolve, createHoverDom } = createHarness({ modelValue, databaseType: "oracle", dialect: "oracle" }, semantic);
    store.listCompletionColumns.mockResolvedValueOnce([{ name: "NAME", table: "ID", schema: "TEST", dataType: "VARCHAR2" }]);
    await metadata.ensureColumnsForTable({ name: "ID", schema: "TEST" });

    const tooltip = await resolve(modelValue.indexOf("NAME") + 1);
    expect(tooltip).not.toBeNull();
    tooltip!.create();
    expect(createHoverDom).toHaveBeenCalledWith("NAME", "VARCHAR2", undefined, ["TEST.ID"]);
    expect(store.listCompletionColumns).toHaveBeenCalledTimes(1);
  });

  it.each(["oracle", "postgres", "sqlserver"] as const)("does not apply MySQL identifier rules to a %s connection with a MySQL editor fallback", async (databaseType) => {
    const modelValue = "SELECT * FROM 医疗服务（省级）";
    const { store, resolve } = createHarness({ modelValue, databaseType, dialect: "mysql" });
    expect(await resolve(modelValue.indexOf("（"))).toBeNull();
    expect(store.lookupLocalCompletionTables).not.toHaveBeenCalled();
    expect(store.listCompletionTables).not.toHaveBeenCalled();
    expect(loadDdl).not.toHaveBeenCalled();
  });

  it.each([false, true])("loads DDL using a complete unquoted MySQL fullwidth table name (semantic=%s)", async (semantic) => {
    const name = "医疗服务项目限年龄（省级）_事后_tab_1";
    const database = "归档库（省级）";
    const modelValue = `SELECT * FROM ${database}.${name} gt1;`;
    const { store, resolve, createHoverDom } = createHarness({ modelValue, databaseType: "mysql", dialect: "mysql", database: "demo", schema: undefined }, semantic);
    store.lookupLocalCompletionTables.mockReturnValue([{ name, database }]);
    const tooltip = await resolve(modelValue.lastIndexOf("省级"));
    expect(tooltip).not.toBeNull();
    expect(modelValue.slice(tooltip!.pos, tooltip!.end)).toBe(`${database}.${name}`);
    tooltip!.create();
    expect(loadDdl).toHaveBeenCalledWith(expect.objectContaining({ database, schema: "", tableName: name }));
    expect(createHoverDom).toHaveBeenCalledWith(name, expect.any(String), expect.any(String), undefined);
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("keeps complete independent %s indexes and applies text preferences after hover formatting", async (type) => {
    loadDdl.mockResolvedValueOnce({ ddl: `CREATE  TABLE "users" ("id" NUMBER) ${type === "oracle" ? "PCTFREE 0" : "PCTFREE=0"};\nCREATE  INDEX "ix" ON "users"("id");` });
    const { store, settings, resolve, createHoverDom } = createHarness({ databaseType: type, dialect: "mysql" });
    settings.editorSettings.includeDdlStorage = false;
    settings.editorSettings.separateDdlIndexes = true;
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public" }]);
    (await resolve())!.create();
    expect(loadDdl).toHaveBeenCalledWith(expect.objectContaining({ separateIndexes: true, schema: "public", tableName: "users" }));
    const result = createHoverDom.mock.calls[0][2]!;
    expect(result).toContain('CREATE INDEX "ix"');
    expect(result).not.toContain("PCTFREE");
    expect(result).not.toContain("CREATE  ");
  });

  it("does not replace a failed full-index request with a simplified metadata reconstruction", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    loadDdl.mockRejectedValueOnce(new Error("index metadata unavailable"));
    const { store, settings, resolve, createHoverDom } = createHarness({ databaseType: "oracle", dialect: "mysql" });
    settings.editorSettings.separateDdlIndexes = true;
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public" }]);
    (await resolve())!.create();
    expect(createHoverDom.mock.calls[0][2]).toBeUndefined();
    expect(createHoverDom.mock.calls[0][3]).toEqual(["[DBX] Failed to load table structure — check connection"]);
    expect(getColumns).not.toHaveBeenCalled();
    expect(listIndexes).not.toHaveBeenCalled();
  });

  it("drops a late hover result after its DDL preferences change", async () => {
    let finish!: (result: { ddl: string }) => void;
    loadDdl.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { store, settings, resolve } = createHarness({ databaseType: "oracle", dialect: "mysql" });
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public" }]);
    const pending = resolve();
    await vi.waitFor(() => expect(loadDdl).toHaveBeenCalled());
    settings.editorSettings.separateDdlIndexes = true;
    finish({ ddl: "CREATE TABLE users (id NUMBER);" });
    expect(await pending).toBeNull();
  });

  it.each(["connection", "database", "menu"])("does no metadata work without an available %s context", async (missing) => {
    const harness = createHarness();
    if (missing === "connection") harness.props.connectionId = undefined;
    if (missing === "database") harness.props.database = undefined;
    if (missing === "menu") harness.contextMenuOpen.value = true;
    expect(await harness.resolve()).toBeNull();
    expect(harness.store.lookupLocalCompletionTables).not.toHaveBeenCalled();
    expect(loadDdl).not.toHaveBeenCalled();
  });

  it.each([{ comment: "Account directory" }, { detail: "public · table  → Account directory" }])("shows the cached table comment when persisted DDL loads successfully (%j)", async (commentMetadata) => {
    const { store, resolve, createHoverDom } = createHarness();
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public", ...commentMetadata }]);

    const tooltip = await resolve();
    tooltip!.create();

    expect(createHoverDom).toHaveBeenCalledWith("users", "table in public\nAccount directory", expect.stringContaining("create table"), undefined);
    expect(getTableComment).not.toHaveBeenCalled();
  });

  it("prefers local tables and preserves catalog scope for persisted DDL", async () => {
    const { store, metadata, resolve, createHoverDom } = createHarness({ catalog: "catalog" });
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public", database: "demo", catalog: "catalog" }]);
    const tooltip = await resolve();
    expect(tooltip).not.toBeNull();
    tooltip!.create();
    expect(store.listCompletionTables).not.toHaveBeenCalled();
    expect(loadDdl).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "connection", database: "demo", schema: "public", tableName: "users", catalog: "catalog" }));
    expect(metadata.cachedTables).toHaveLength(1);
    expect(createHoverDom).toHaveBeenCalledWith("users", expect.any(String), expect.stringContaining("create table"), undefined);
    expect(getColumns).not.toHaveBeenCalled();
  });

  it("falls back from scoped to global metadata only in fallback mode", async () => {
    const { store, resolve } = createHarness();
    store.listCompletionTables.mockResolvedValueOnce([]).mockResolvedValueOnce([{ name: "users", schema: "archive" }]);
    expect(await resolve()).not.toBeNull();
    expect(store.listCompletionTables.mock.calls.map((call) => [call[4], call[5]])).toEqual([
      ["public", false],
      [undefined, true],
    ]);
    expect(loadDdl).toHaveBeenCalledWith(expect.objectContaining({ schema: "archive" }));
  });

  it.each([
    ["starrocks", "fallback"],
    ["mysql", "fallback"],
    ["starrocks", "always"],
  ] as const)("loads %s DDL for a qualified table in another database than the selected tab database (%s mode)", async (type, mode) => {
    // Issue #13243: database b right-clicked while tab database a is selected must
    // fetch b's metadata and DDL instead of silently falling back to a.
    const modelValue = "SELECT * FROM b.orders";
    const { store, settings, metadata, resolve, createHoverDom } = createHarness({ databaseType: type, dialect: "mysql", database: "a", schema: undefined, modelValue });
    settings.editorSettings.tableHoverLookupMode = mode;
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "orders", database: "b" }]);
    store.listCompletionTables.mockResolvedValue([{ name: "orders", database: "b" }]);
    const tooltip = await resolve(modelValue.indexOf("b.orders") + 2);
    expect(tooltip, "tooltip").not.toBeNull();
    tooltip!.create();
    // The hovered database b is pulled with no schema filter; tab database a never leaks in.
    expect(store.listCompletionTables.mock.calls.every((call) => call[1] === "b" && call[6] === undefined)).toBe(true);
    expect(loadDdl).toHaveBeenCalledWith(expect.objectContaining({ database: "b", schema: "", tableName: "orders" }));
    expect(metadata.cachedTables).toEqual([{ name: "orders", database: "b" }]);
    expect(createHoverDom).toHaveBeenCalledWith("orders", expect.any(String), expect.any(String), undefined);
  });

  it("resolves cross-database column metadata through the qualified database as source", async () => {
    const sql = "SELECT o.total FROM b.orders o";
    const { store, metadata, resolve, createHoverDom } = createHarness({ databaseType: "starrocks", dialect: "mysql", database: "a", schema: undefined, modelValue: sql }, true);
    store.listCompletionTables.mockResolvedValue([{ name: "orders", database: "b" }]);
    store.listCompletionColumns.mockResolvedValue([{ name: "total", table: "orders", database: "b", dataType: "decimal" }]);
    const tooltip = await resolve(9);
    expect(tooltip, JSON.stringify(store.listCompletionTables.mock.calls.map((c) => [c[1], c[4]]))).not.toBeNull();
    tooltip!.create();
    // Column metadata must resolve against the qualified database b, not the tab database a.
    expect(store.listCompletionColumns).toHaveBeenCalledWith("connection", "b", "orders", undefined, expect.objectContaining({ tableQuoted: false }), undefined);
    expect(store.listCompletionColumns.mock.calls.some((call) => call[1] === "a")).toBe(false);
    expect(metadata.cachedColumnsByTable.get("b.orders")).toHaveLength(1);
    expect(createHoverDom).toHaveBeenCalledWith("total", "decimal", undefined, ["orders"]);
  });

  it("falls back to column metadata when DDL loading fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    loadDdl.mockRejectedValue(new Error("DDL unavailable"));
    listIndexes.mockRejectedValue(new Error("indexes unavailable"));
    const { store, resolve, createHoverDom } = createHarness();
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public" }]);
    const tooltip = await resolve();
    tooltip!.create();
    expect(getColumns).toHaveBeenCalledWith("connection", "demo", "public", "users", undefined);
    expect(createHoverDom.mock.calls[0][2]).toContain("create table");
    expect(createHoverDom.mock.calls[0][2]).toContain("id");
    expect(createHoverDom.mock.calls[0][3]).toBeUndefined();
  });

  it("shows an explicit structure failure instead of inventing an empty DDL", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    loadDdl.mockRejectedValue(new Error("offline"));
    getColumns.mockRejectedValue(new Error("offline"));
    const { store, resolve, createHoverDom } = createHarness();
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public" }]);
    (await resolve())!.create();
    expect(createHoverDom).toHaveBeenCalledWith("users", expect.any(String), undefined, ["[DBX] Failed to load table structure — check connection"]);
  });

  it("suppresses a late DDL tooltip when a context menu opens during its request", async () => {
    let finish!: (result: { ddl: string }) => void;
    loadDdl.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { store, resolve, contextMenuOpen } = createHarness();
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "public" }]);
    const pending = resolve();
    await vi.waitFor(() => expect(loadDdl).toHaveBeenCalled());
    contextMenuOpen.value = true;
    finish({ ddl: "CREATE TABLE users (id INTEGER);" });
    expect(await pending).toBeNull();
  });

  it("keeps column hover when table DDL preview is disabled", async () => {
    const { store, settings, resolve, createHoverDom } = createHarness({ modelValue: "SELECT u.name FROM users u" });
    settings.editorSettings.showTableDdlHoverPreview = false;
    store.lookupLocalCompletionColumns.mockReturnValue([{ name: "name", table: "users", schema: "public", dataType: "varchar", comment: "Display name" }]);
    (await resolve(10))!.create();
    expect(createHoverDom).toHaveBeenCalledWith("name", "varchar", undefined, ["public.users", "Display name"]);
    expect(loadDdl).not.toHaveBeenCalled();
  });

  it("resolves CTE column origins through the shared cache before physical-table fallback", async () => {
    const sql = "WITH named_users AS (SELECT name FROM users) SELECT name FROM named_users";
    const { store, resolve, createHoverDom, metadata } = createHarness({ modelValue: sql }, true);
    store.lookupLocalCompletionColumns.mockReturnValue([{ name: "name", table: "users", schema: "public", dataType: "varchar" }]);
    (await resolve(sql.lastIndexOf("SELECT name") + 8))!.create();
    expect(createHoverDom).toHaveBeenCalledWith("name", "varchar", undefined, ["public.users"]);
    expect(metadata.cachedColumnsByTable.get("public.users")).toHaveLength(1);
    expect(store.lookupLocalCompletionTables).not.toHaveBeenCalled();
    expect(loadDdl).not.toHaveBeenCalled();
  });
});
