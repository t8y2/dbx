// @vitest-environment happy-dom

import { CompletionContext, insertCompletionText, snippetCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { computed, reactive, shallowRef } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useQueryEditorObjectNavigation } from "../useQueryEditorObjectNavigation";
import { useQueryEditorCompletion } from "../useQueryEditorCompletion";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { QueryEditorProps } from "../queryEditorTypes";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import type { SqlCompletionColumn, SqlCompletionObject, SqlCompletionTable } from "@/lib/sql/sqlCompletion";

vi.mock("@/stores/connectionStore", () => ({ COMPLETION_METADATA_CONCURRENCY: 4 }));
vi.mock("@/lib/backend/api", () => ({}));

type Options = Parameters<typeof useQueryEditorCompletion>[0];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function createHarness(overrides: Partial<QueryEditorProps> = {}, semanticCompletionEnabled = false) {
  const props = reactive<QueryEditorProps>({ modelValue: "SEL", databaseType: "mysql", dialect: "mysql", connectionId: "connection", database: "demo", ...overrides });
  const parent = document.createElement("div");
  document.body.append(parent);
  const currentView = new EditorView({ parent, state: EditorState.create({ doc: props.modelValue, selection: { anchor: props.modelValue.length } }) });
  const view = shallowRef<EditorView | null>(currentView);
  const store = {
    getConfig: vi.fn(() => ({ db_type: props.databaseType })),
    acquireEditorCompletionCache: createEditorCompletionCachePool().acquire,
    completionCacheRevision: () => 0,
    lookupLocalCompletionTables: vi.fn((): SqlCompletionTable[] => []),
    lookupLocalCompletionColumns: vi.fn((): SqlCompletionColumn[] => []),
    lookupLocalCompletionColumnsByPrefix: vi.fn(() => []),
    lookupLocalCompletionObjects: vi.fn((): SqlCompletionObject[] => []),
    lookupLocalCompletionDatabases: vi.fn((): string[] => []),
    lookupLocalCompletionCatalogs: vi.fn((): Array<{ name: string; catalog_type?: string }> => []),
    lookupLocalCompletionSchemas: vi.fn((): string[] => []),
    lookupLocalCompletionForeignKeys: vi.fn(() => []),
    listCompletionForeignKeys: vi.fn(async () => []),
    listCompletionTables: vi.fn(async (): Promise<SqlCompletionTable[]> => []),
    listCompletionObjects: vi.fn(async (): Promise<SqlCompletionObject[]> => []),
    listCompletionColumns: vi.fn(async (): Promise<SqlCompletionColumn[]> => []),
    listCompletionSchemas: vi.fn(async (): Promise<string[]> => []),
    listCompletionDatabases: vi.fn(async (): Promise<string[]> => []),
    listCompletionCatalogs: vi.fn(async (): Promise<Array<{ name: string; catalog_type?: string }>> => []),
    refreshCompletionTables: vi.fn(async () => []),
    refreshCompletionColumns: vi.fn(async (): Promise<SqlCompletionColumn[]> => []),
    refreshCompletionSchemas: vi.fn(async () => []),
    refreshCompletionDatabases: vi.fn(async () => []),
    refreshCompletionCatalogs: vi.fn(async () => []),
  };
  const connectionStore = store as unknown as Options["connectionStore"];
  const settings = reactive({
    editorSettings: {
      completionTriggerMode: "positional",
      completionAutoActivationDelayMs: 0,
      excludedCompletionItems: [],
      snippets: [],
      sqlFormatter: { keywordCase: "upper", functionCase: "upper" },
      autoAliasTables: false,
      tableCompletionSchemaQualification: "collision",
      generateSqlQuoteIdentifiers: false,
    },
  });
  const metadata = useQueryEditorCompletionMetadata({ props, view, connectionStore, sqlBehaviorDialect: () => props.dialect, remoteLatencyBudgetMs: 40, maxCompletionTables: 100, onDemandMinPrefix: 2, semanticCompletionEnabled });
  const startCompletion = vi.fn(() => true);
  const runtime: Options["runtime"] = { codeMirrorStartCompletion: startCompletion, codeMirrorInsertCompletionText: insertCompletionText, codeMirrorSnippetCompletion: snippetCompletion, codeMirrorCompletionStatus: () => null, imeCompositionActive: false };
  const batchSelection = {
    clearBatchColumnSelectionSession: vi.fn(),
    prepareBatchColumnSelectionSession: vi.fn(() => null),
    isBatchColumnSelectionAction: () => false,
    batchColumnSelectionMarkerForItem: () => undefined,
    cacheBatchColumnSelectionOption: (_marker: unknown, option: unknown) => option,
  } as unknown as Options["batchSelection"];
  const completion = useQueryEditorCompletion({
    props,
    view,
    connectionStore,
    settingsStore: settings as Options["settingsStore"],
    sqlDriverProfile: computed(() => undefined),
    t: ((key: string) => key) as Options["t"],
    metadata,
    batchSelection,
    runtime,
    isEditorComposing: () => runtime.imeCompositionActive,
    debounceDelayMs: 30,
    triggerDeferDelayMs: 25,
    maxCompletionTables: 100,
    onDemandTableLimit: 100,
    semanticCompletionEnabled,
  });
  cleanups.push(() => {
    completion.clearDeferredCompletionTrigger();
    completion.invalidateRequests();
    currentView.destroy();
    parent.remove();
  });
  const provide = (explicit = true) => completion.provideSqlCompletions(new CompletionContext(currentView.state, currentView.state.selection.main.head, explicit));
  return { props, currentView, view, store, settings, runtime, metadata, completion, provide, startCompletion };
}

describe.each([false, true])("StarRocks external catalog federated completion (#16830, semantic=%s)", (semanticCompletionEnabled) => {
  const starrocksCatalogs = [
    { name: "default_catalog", catalog_type: "Internal" },
    { name: "hive_catalog", catalog_type: "Hive" },
    { name: "iceberg-prod", catalog_type: "Iceberg" },
    { name: "analytics", catalog_type: "Hive" },
  ];

  function setupStarRocks(markedSql: string, overrides: Partial<QueryEditorProps> = {}) {
    const cursor = markedSql.indexOf("|");
    const modelValue = markedSql.replace("|", "");
    const harness = createHarness({ databaseType: "starrocks", dialect: "mysql", database: "app_db", catalog: undefined, modelValue, ...overrides }, semanticCompletionEnabled);
    harness.currentView.dispatch({ selection: { anchor: cursor } });
    harness.store.lookupLocalCompletionCatalogs.mockReturnValue(starrocksCatalogs);
    harness.store.listCompletionCatalogs.mockResolvedValue(starrocksCatalogs);
    harness.store.lookupLocalCompletionDatabases.mockImplementation((_connectionId: string, _filter?: string, _limit?: number, catalog?: string) => {
      if (catalog === "hive_catalog") return ["ods_db", "dwd_db"];
      if (catalog === "analytics") return ["lake_db"];
      return ["app_db", "analytics"];
    });
    harness.store.listCompletionDatabases.mockImplementation(async (_connectionId: string, catalog?: string) => {
      if (catalog === "hive_catalog") return ["ods_db", "dwd_db"];
      if (catalog === "analytics") return ["lake_db"];
      return ["app_db", "analytics"];
    });
    harness.store.lookupLocalCompletionTables.mockImplementation((_connectionId: string, database: string, _filter?: string, _limit?: number, _schema?: string, catalog?: string) => {
      if (catalog === "hive_catalog" && database === "ods_db")
        return [
          { name: "users", catalog: "hive_catalog", type: "table" },
          { name: "events", catalog: "hive_catalog", type: "table" },
        ];
      if (!catalog && database === "analytics") return [{ name: "daily_metrics", type: "table" }];
      if (!catalog && database === "app_db")
        return [
          { name: "orders", type: "table" },
          { name: "users", type: "table" },
        ];
      return [];
    });
    harness.store.listCompletionTables.mockImplementation(async (_connectionId: string, database: string, _filter?: string, _limit?: number, _schema?: string, _global?: boolean, _currentSchema?: string, catalog?: string) => {
      if (catalog === "hive_catalog" && database === "ods_db")
        return [
          { name: "users", catalog: "hive_catalog", type: "table" },
          { name: "events", catalog: "hive_catalog", type: "table" },
        ];
      if (!catalog && database === "analytics") return [{ name: "daily_metrics", type: "table" }];
      if (!catalog && database === "app_db")
        return [
          { name: "orders", type: "table" },
          { name: "users", type: "table" },
        ];
      return [];
    });
    harness.store.listCompletionColumns.mockImplementation(async (_connectionId: string, database: string, table: string, _schema?: string, _context?: unknown, catalog?: string) => {
      if (catalog === "hive_catalog" && database === "ods_db" && table === "users") {
        return [
          { name: "user_id", table: "users", dataType: "bigint" },
          { name: "hive_segment", table: "users", dataType: "varchar" },
        ];
      }
      if (!catalog && database === "app_db" && table === "users") {
        return [
          { name: "user_id", table: "users", dataType: "bigint" },
          { name: "local_tier", table: "users", dataType: "varchar" },
        ];
      }
      if (!catalog && database === "app_db" && table === "orders") {
        return [
          { name: "order_id", table: "orders", dataType: "bigint" },
          { name: "user_id", table: "orders", dataType: "bigint" },
        ];
      }
      return [];
    });
    return { ...harness, cursor };
  }

  it.each([
    { sql: "SELECT * FROM hive_catalog.ods_db.us|ers", database: "ods_db", catalog: "hive_catalog", remote: false },
    { sql: "SELECT * FROM hive_catalog.ods_db.us|ers", database: "ods_db", catalog: "hive_catalog", remote: true },
    { sql: "SELECT * FROM default_catalog.app_db.us|ers", database: "app_db", catalog: undefined, remote: true },
  ])("opens the qualified catalog for $sql (remote=$remote)", async ({ sql, database, catalog, remote }) => {
    const { props, view, currentView, metadata, settings, runtime, store } = setupStarRocks(sql, { catalog: "iceberg-prod" });
    metadata.cachedTables = [{ name: "users", type: "view", catalog: "iceberg-prod", database }];
    if (remote) store.lookupLocalCompletionTables.mockReturnValue([]);
    type NavigationOptions = Parameters<typeof useQueryEditorObjectNavigation>[0];
    const emit = vi.fn();
    const navigation = useQueryEditorObjectNavigation({
      props,
      view,
      metadata,
      emit,
      semanticCompletionEnabled,
      maxCompletionTables: 100,
      settingsStore: settings as NavigationOptions["settingsStore"],
      connectionStore: store as unknown as NavigationOptions["connectionStore"],
      runtime: runtime as unknown as NavigationOptions["runtime"],
      dismissHoverTooltip: vi.fn(),
      startEditorSelectionDrag: vi.fn(),
      endNativeSelectionDrag: vi.fn(),
    });
    expect(navigation.goToObjectDefinition(currentView)).toBe(true);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith("viewTableDdl", expect.objectContaining({ name: "users", type: "table", database, catalog, catalogFromQualifier: true })));
    expect(store.lookupLocalCompletionTables).toHaveBeenCalledWith("connection", database, "users", 100, undefined, catalog);
    if (remote) expect(store.listCompletionTables).toHaveBeenCalledWith("connection", database, "users", 100, undefined, false, undefined, catalog);
  });

  function applyOption(view: EditorView, result: Awaited<ReturnType<ReturnType<typeof createHarness>["provide"]>>, label: string, cursor: number) {
    const option = result?.options.find((candidate) => candidate.label === label);
    expect(option).toBeDefined();
    if (typeof option?.apply === "function") {
      (option.apply as (editor: EditorView, completion: unknown, from: number, to: number) => void)(view, option, result!.from, cursor);
    } else if (typeof option?.apply === "string") {
      view.dispatch({ changes: { from: result!.from, to: cursor, insert: option.apply } });
    }
  }

  it("suggests catalogs in JOIN when external catalogs exist and hides default_catalog on single-catalog servers", async () => {
    const hive = setupStarRocks("SELECT * FROM orders a JOIN |");
    const result = await hive.provide(true);
    const labels = result?.options.map((option) => option.label) ?? [];
    expect(labels).toEqual(expect.arrayContaining(["hive_catalog", "iceberg-prod", "default_catalog", "orders"]));
    applyOption(hive.currentView, result, "hive_catalog", hive.cursor);
    expect(hive.currentView.state.doc.toString()).toBe("SELECT * FROM orders a JOIN hive_catalog.");

    const hyphenated = setupStarRocks("SELECT * FROM orders a JOIN |");
    const hyphenatedResult = await hyphenated.provide(true);
    applyOption(hyphenated.currentView, hyphenatedResult, "iceberg-prod", hyphenated.cursor);
    expect(hyphenated.currentView.state.doc.toString()).toBe("SELECT * FROM orders a JOIN `iceberg-prod`.");

    const single = setupStarRocks("SELECT * FROM orders a JOIN |");
    single.store.lookupLocalCompletionCatalogs.mockReturnValue([{ name: "default_catalog", catalog_type: "Internal" }]);
    single.store.listCompletionCatalogs.mockResolvedValue([{ name: "default_catalog", catalog_type: "Internal" }]);
    const singleResult = await single.provide(true);
    expect(singleResult?.options.map((option) => option.label)).not.toContain("default_catalog");
  });

  it("completes databases after hive_catalog. without querying a fake database and merges colliding names", async () => {
    const external = setupStarRocks("SELECT * FROM orders a JOIN hive_catalog.|");
    const externalResult = await external.provide(true);
    expect(externalResult?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["ods_db", "dwd_db"]));
    applyOption(external.currentView, externalResult, "ods_db", external.cursor);
    expect(external.currentView.state.doc.toString()).toBe("SELECT * FROM orders a JOIN hive_catalog.ods_db.");
    expect(external.store.listCompletionTables.mock.calls.some((call) => call[1] === "hive_catalog" || call[2] === "hive_catalog")).toBe(false);

    const collision = setupStarRocks("SELECT * FROM orders a JOIN analytics.|");
    const collisionResult = await collision.provide(true);
    expect(collisionResult?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["daily_metrics", "lake_db"]));
  });

  it("completes tables after hive_catalog.ods_db. and inserts only the table name", async () => {
    const { currentView, provide, store, cursor } = setupStarRocks("SELECT * FROM orders a JOIN hive_catalog.ods_db.|");
    const result = await provide(true);
    expect(result?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["users", "events"]));
    applyOption(currentView, result, "users", cursor);
    expect(currentView.state.doc.toString()).toBe("SELECT * FROM orders a JOIN hive_catalog.ods_db.users");
    expect(store.listCompletionTables).toHaveBeenCalledWith("connection", "ods_db", "", 100, undefined, false, undefined, "hive_catalog");
  });

  it("isolates columns across aliased, unaliased 3-part, JOIN ON, and INSERT targets for external catalog tables", async () => {
    const aliasedExternal = setupStarRocks("SELECT b.| FROM users a JOIN hive_catalog.ods_db.users b ON a.user_id = b.user_id");
    const extResult = await aliasedExternal.provide(true);
    expect(extResult?.options.filter((option) => option.type === "column").map((option) => option.label)).toEqual(["user_id", "hive_segment"]);

    const aliasedLocal = setupStarRocks("SELECT a.| FROM users a JOIN hive_catalog.ods_db.users b ON a.user_id = b.user_id");
    const localResult = await aliasedLocal.provide(true);
    expect(localResult?.options.filter((option) => option.type === "column").map((option) => option.label)).toEqual(["user_id", "local_tier"]);

    const unaliasedExternal = setupStarRocks("SELECT hive_catalog.ods_db.users.| FROM users JOIN hive_catalog.ods_db.users ON users.user_id = hive_catalog.ods_db.users.user_id");
    const unaliasedResult = await unaliasedExternal.provide(true);
    expect(unaliasedResult?.options.filter((option) => option.type === "column").map((option) => option.label)).toEqual(["user_id", "hive_segment"]);

    const joinOn = setupStarRocks("SELECT * FROM users a JOIN hive_catalog.ods_db.users b ON |");
    const joinOnResult = await joinOn.provide(true);
    const joinLabels = joinOnResult?.options.map((option) => option.label) ?? [];
    expect(joinLabels).toContain("a.user_id = b.user_id");
    expect(joinLabels).not.toContain("a.local_tier = b.local_tier");

    const insertExternal = setupStarRocks("INSERT INTO hive_catalog.ods_db.users (|");
    const insertResult = await insertExternal.provide(true);
    expect(insertResult?.options.filter((option) => option.type === "column").map((option) => option.label)).toEqual(["user_id", "hive_segment"]);
  });

  it("routes default_catalog.app_db. references to the internal catalog even from an external catalog tab", async () => {
    const tables = setupStarRocks("SELECT * FROM events e JOIN default_catalog.app_db.|", { database: "ods_db", catalog: "hive_catalog" });
    const tablesResult = await tables.provide(true);
    expect(tablesResult?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["orders", "users"]));
    expect(tables.store.listCompletionTables).toHaveBeenCalledWith("connection", "app_db", "", 100, undefined, false, undefined, undefined);

    const cols = setupStarRocks("SELECT d.| FROM default_catalog.app_db.orders d", { database: "ods_db", catalog: "hive_catalog" });
    const colsResult = await cols.provide(true);
    const colLabels = colsResult?.options.filter((option) => option.type === "column").map((option) => option.label) ?? [];
    expect(colLabels).toHaveLength(2);
    expect(colLabels).toEqual(expect.arrayContaining(["order_id", "user_id"]));
    expect(cols.store.listCompletionColumns).toHaveBeenCalledWith("connection", "app_db", "orders", undefined, expect.anything(), undefined);
  });

  it("never queries catalogs for plain MySQL connections", async () => {
    const harness = createHarness({ databaseType: "mysql", dialect: "mysql", database: "app_db", modelValue: "SELECT * FROM orders a JOIN " }, semanticCompletionEnabled);
    await harness.provide(true);
    expect(harness.store.listCompletionCatalogs).not.toHaveBeenCalled();
  });
});

describe("StarRocks catalog metadata", () => {
  it("resolves StarRocks 3-part catalog metadata targets, isolates same-name caches, and honors explicit default_catalog (#16830)", async () => {
    const { metadata, store } = createHarness({ databaseType: "starrocks", dialect: "mysql", database: "app_db", schema: undefined, catalog: undefined });
    store.lookupLocalCompletionCatalogs.mockReturnValue([
      { name: "default_catalog", catalog_type: "Internal" },
      { name: "hive_catalog", catalog_type: "Hive" },
    ]);

    expect(metadata.completionMetadataTarget({ name: "users", schema: "ods_db", database: "HIVE_CATALOG" })).toEqual({
      database: "ods_db",
      schema: undefined,
      catalog: "hive_catalog",
    });
    expect(metadata.completionCacheKey({ name: "users", schema: "ods_db", database: "hive_catalog" })).toBe("hive_catalog.ods_db.users");
    expect(metadata.completionCacheKey({ name: "users" })).toBe("users");

    store.listCompletionColumns.mockResolvedValueOnce([{ name: "local_id", table: "users" }]).mockResolvedValueOnce([{ name: "hive_id", table: "users" }]);
    await metadata.ensureColumnsForTable({ name: "users" });
    await metadata.ensureColumnsForTable({ name: "users", schema: "ods_db", database: "hive_catalog" });
    expect(store.listCompletionColumns).toHaveBeenNthCalledWith(1, "connection", "app_db", "users", undefined, expect.anything(), undefined);
    expect(store.listCompletionColumns).toHaveBeenNthCalledWith(2, "connection", "ods_db", "users", undefined, expect.anything(), "hive_catalog");
    expect(metadata.cachedColumnsByTable.get("users")?.map((col) => col.name)).toEqual(["local_id"]);
    expect(metadata.cachedColumnsByTable.get("hive_catalog.ods_db.users")?.map((col) => col.name)).toEqual(["hive_id"]);

    const hiveTable: SqlCompletionTable = { name: "users", database: "ods_db", catalog: "hive_catalog", type: "table" };
    store.listCompletionTables.mockResolvedValueOnce([hiveTable]);
    expect(
      await metadata.findExactSemanticDiagnosticTable({
        name: "users",
        schema: "ods_db",
        database: "hive_catalog",
        span: { start_line: 1, start_column: 1, end_line: 1, end_column: 26 },
      }),
    ).toEqual(hiveTable);
    expect(store.listCompletionTables).toHaveBeenLastCalledWith("connection", "ods_db", "users", 100, undefined, false, undefined, "hive_catalog", { verifySchemaMetadata: false });

    // On an external catalog tab, explicit default_catalog.app_db.orders must query the internal catalog (undefined), not props.catalog.
    const externalTab = createHarness({ databaseType: "starrocks", dialect: "mysql", database: "ods_db", schema: undefined, catalog: "hive_catalog" });
    externalTab.store.lookupLocalCompletionCatalogs.mockReturnValue([
      { name: "default_catalog", catalog_type: "Internal" },
      { name: "hive_catalog", catalog_type: "Hive" },
    ]);
    externalTab.store.listCompletionColumns.mockResolvedValueOnce([{ name: "order_id", table: "orders" }]).mockResolvedValueOnce([{ name: "event_id", table: "events" }]);
    await externalTab.metadata.ensureColumnsForTable({ name: "orders", schema: "app_db", database: "default_catalog" });
    await externalTab.metadata.ensureColumnsForTable({ name: "events" });
    expect(externalTab.store.listCompletionColumns).toHaveBeenNthCalledWith(1, "connection", "app_db", "orders", undefined, expect.anything(), undefined);
    expect(externalTab.store.listCompletionColumns).toHaveBeenNthCalledWith(2, "connection", "ods_db", "events", undefined, expect.anything(), "hive_catalog");
  });
});
