// @vitest-environment happy-dom

import { CompletionContext, insertCompletionText, snippetCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { computed, reactive, shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { useQueryEditorCompletion } from "../useQueryEditorCompletion";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { QueryEditorProps } from "../queryEditorTypes";
import type { RedisCommandDocumentation } from "@/lib/redis/redisCommandDocs";
import type { SqlCompletionColumn, SqlCompletionForeignKey, SqlCompletionObject, SqlCompletionTable } from "@/lib/sql/sqlCompletion";

vi.mock("@/stores/connectionStore", () => ({ COMPLETION_METADATA_CONCURRENCY: 4 }));
const completionApi = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => completionApi);

type Options = Parameters<typeof useQueryEditorCompletion>[0];
const cleanups: Array<() => void> = [];
const commands: RedisCommandDocumentation[] = [
  { name: "GET", arity: 2, keySpecs: [{ beginSearch: { type: "index", index: 1 }, findKeys: { type: "range", lastKey: 0, keyStep: 1, limit: 0 } }] },
  { name: "CUSTOM.SERVER.COMMAND", keySpecs: [] },
];

beforeEach(() => {
  completionApi.executeQuery.mockReset();
  vi.useFakeTimers();
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createHarness(overrides: Partial<QueryEditorProps> = {}, configureMetadata?: (metadata: ReturnType<typeof useQueryEditorCompletionMetadata>) => void, semanticCompletionEnabled = false) {
  const props = reactive<QueryEditorProps>({ modelValue: "SEL", databaseType: "mysql", dialect: "mysql", connectionId: "connection", database: "demo", ...overrides });
  const parent = document.createElement("div");
  document.body.append(parent);
  const currentView = new EditorView({ parent, state: EditorState.create({ doc: props.modelValue, selection: { anchor: props.modelValue.length } }) });
  const view = shallowRef<EditorView | null>(currentView);
  const store = {
    completionCacheRevision: () => 0,
    acquireEditorCompletionCache: createEditorCompletionCachePool().acquire,
    getConfig: vi.fn(() => undefined),
    lookupLocalCompletionTables: vi.fn((): SqlCompletionTable[] => []),
    lookupCompleteCompletionTables: vi.fn((): SqlCompletionTable[] | undefined => undefined),
    lookupLocalCompletionColumns: vi.fn<Options["connectionStore"]["lookupLocalCompletionColumns"]>(() => []),
    lookupLocalCompletionColumnsByPrefix: vi.fn(() => []),
    lookupLocalCompletionObjects: vi.fn((): SqlCompletionObject[] => []),
    lookupLocalCompletionDatabases: vi.fn((): string[] => []),
    lookupLocalCompletionSchemas: vi.fn((): string[] => []),
    lookupLocalCompletionForeignKeys: vi.fn<Options["connectionStore"]["lookupLocalCompletionForeignKeys"]>(() => []),
    listCompletionTables: vi.fn(async (): Promise<SqlCompletionTable[]> => []),
    listCompletionObjects: vi.fn(async (): Promise<SqlCompletionObject[]> => []),
    listCompletionColumns: vi.fn<Options["connectionStore"]["listCompletionColumns"]>(async () => []),
    listCompletionForeignKeys: vi.fn<Options["connectionStore"]["listCompletionForeignKeys"]>(async () => []),
    listCompletionSchemas: vi.fn(async (): Promise<string[]> => []),
    listCompletionDatabases: vi.fn(async (): Promise<string[]> => []),
    refreshCompletionTables: vi.fn(async () => []),
    refreshCompletionColumns: vi.fn(async (): Promise<SqlCompletionColumn[]> => []),
    refreshCompletionSchemas: vi.fn(async () => []),
    refreshCompletionDatabases: vi.fn(async () => []),
    listRedisCompletionCommandDocs: vi.fn(async () => commands),
    listRedisCompletionKeys: vi.fn(async () => ["user:1"]),
    listMongoCompletionCollections: vi.fn(async () => ["users"]),
    listMongoCompletionFields: vi.fn(async () => []),
    listMongoCompletionIndexes: vi.fn(async () => []),
    listElasticsearchCompletionIndices: vi.fn(async () => ["users"]),
    listElasticsearchCompletionFields: vi.fn(async () => []),
  };
  const connectionStore = store as unknown as Options["connectionStore"];
  const settings = reactive({
    editorSettings: {
      completionTriggerMode: "positional",
      completionAutoActivationDelayMs: 0,
      compactSqlCompletionSources: true,
      snippets: [],
      sqlFormatter: { keywordCase: "upper", functionCase: "upper" },
      autoAliasTables: false,
      tableCompletionSchemaQualification: "collision",
      generateSqlQuoteIdentifiers: false,
    },
  });
  const metadata = useQueryEditorCompletionMetadata({ props, view, connectionStore, sqlBehaviorDialect: () => props.dialect, remoteLatencyBudgetMs: 40, maxCompletionTables: 100, onDemandMinPrefix: 2, semanticCompletionEnabled });
  configureMetadata?.(metadata);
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

it("uses locally indexed foreign keys on the first cached column popup", async () => {
  vi.useRealTimers();
  const sql = "SELECT t. FROM app.orders t";
  const { provide, store, currentView } = createHarness({ databaseType: "postgres", dialect: "postgres", schema: "app", modelValue: sql });
  store.lookupLocalCompletionColumns.mockReturnValue([{ name: "buyer", table: "orders", schema: "app", dataType: "integer" }]);
  store.lookupLocalCompletionForeignKeys.mockReturnValue([{ name: "fk_orders", column: "buyer", ref_schema: "app", ref_table: "customers", ref_column: "id" }]);
  currentView.dispatch({ selection: { anchor: "SELECT t.".length } });

  expect((await provide())?.options).toContainEqual(expect.objectContaining({ label: "buyer", detail: "[integer]  FK" }));
  expect(store.listCompletionForeignKeys).not.toHaveBeenCalled();
});

it("groups one table's columns with its wildcard expansion", async () => {
  vi.useRealTimers();
  const sql = "SELECT t. FROM app.orders t";
  const { provide, store, currentView } = createHarness({ databaseType: "postgres", dialect: "postgres", schema: "app", modelValue: sql });
  const columns = [
    { name: "id", table: "orders", schema: "app", dataType: "integer" },
    { name: "note", table: "orders", schema: "app", dataType: "text", comment: "Order note" },
  ];
  store.lookupLocalCompletionColumns.mockReturnValue(columns);
  store.listCompletionColumns.mockResolvedValue(columns);
  currentView.dispatch({ selection: { anchor: "SELECT t.".length } });

  const result = await provide();
  expect(result?.options).toEqual(
    expect.arrayContaining([expect.objectContaining({ label: "note", section: "t → app.orders", detail: "[text]  -- Order note", info: expect.stringContaining("app.orders.note") }), expect.objectContaining({ label: "t.*", section: "t → app.orders", detail: expect.stringContaining("id, t.note") })]),
  );
});

it.each([true, false])("applies the same full INSERT snippet with compact sources %s", async (compact) => {
  vi.useRealTimers();
  const sql = "INSERT INTO app.orders (";
  const { provide, store, currentView, settings } = createHarness({ databaseType: "postgres", dialect: "postgres", schema: "app", modelValue: sql });
  settings.editorSettings.compactSqlCompletionSources = compact;
  const columns = [
    { name: "id", table: "orders", schema: "app", dataType: "integer" },
    { name: "note", table: "orders", schema: "app", dataType: "text" },
  ];
  store.lookupLocalCompletionColumns.mockReturnValue(columns);
  store.listCompletionColumns.mockResolvedValue(columns);

  const result = (await provide())!;
  expect(result.options).toContainEqual(expect.objectContaining({ label: "id", detail: compact ? "[integer]" : "app.orders  [integer]" }));
  const expansion = result.options.find(({ label }) => label === "orders.*")!;
  expect(expansion.section).toBe(compact ? "app.orders" : undefined);
  expect(expansion.detail).toContain("id, note) VALUES (value, value)");
  if (typeof expansion.apply === "function") expansion.apply(currentView, expansion, result.from, sql.length);
  expect(currentView.state.doc.toString()).toBe("INSERT INTO app.orders (id, note) VALUES (value, value)");
});

it("keeps per-column source details in a joined query", async () => {
  vi.useRealTimers();
  const sql = "SELECT no FROM app.orders o JOIN sales.shipments s ON o.id = s.order_id";
  const { provide, store, currentView } = createHarness({ databaseType: "postgres", dialect: "postgres", schema: "app", modelValue: sql });
  const columns = [
    { name: "note", table: "orders", schema: "app", dataType: "text" },
    { name: "notice", table: "shipments", schema: "sales", dataType: "text" },
  ];
  store.lookupLocalCompletionColumns.mockImplementation((_connectionId, _database, table) => columns.filter((column) => column.table === table));
  store.listCompletionColumns.mockImplementation(async (_connectionId, _database, table) => columns.filter((column) => column.table === table));
  currentView.dispatch({ selection: { anchor: "SELECT no".length } });

  const result = await provide();
  expect(result?.options).toEqual(expect.arrayContaining([expect.objectContaining({ displayLabel: "o.note", detail: "app.orders  [text]" }), expect.objectContaining({ displayLabel: "s.notice", detail: "sales.shipments  [text]" })]));
  expect(result?.options.every((option) => !option.section)).toBe(true);
});

it.each([true, false])("inserts the same qualified Oracle table with compact sources %s", async (compact) => {
  vi.useRealTimers();
  const sql = "SELECT * FROM APP.ORD";
  const { provide, store, currentView, settings } = createHarness({ databaseType: "oracle", dialect: "oracle", schema: "APP", modelValue: sql });
  settings.editorSettings.compactSqlCompletionSources = compact;
  const tables: SqlCompletionTable[] = [
    { name: "ORDERS", schema: "APP", type: "table", detail: "APP · table", oraclePopupDetail: "" },
    { name: "ORDERS_VIEW", schema: "APP", type: "view", detail: "APP · view  Order history", oraclePopupDetail: "view  Order history" },
  ];
  store.lookupLocalCompletionTables.mockReturnValue(tables);
  store.listCompletionTables.mockResolvedValue(tables);

  const result = (await provide())!;
  expect(result.options).toHaveLength(2);
  expect(result.options[1]).toMatchObject({ label: "ORDERS_VIEW", detail: compact ? "view  Order history" : "APP · view  Order history" });
  expect(result.options.map((option) => option.section)).toEqual(compact ? ["APP", "APP"] : [undefined, undefined]);
  const option = result.options[0]!;
  if (typeof option.apply === "function") option.apply(currentView, option, result.from, sql.length);
  expect(currentView.state.doc.toString()).toBe("SELECT * FROM APP.ORDERS");
});

it("settles a superseded table completion while opening the popup for the new prefix", async () => {
  const sql = "SELECT * FROM repo";
  const { currentView, provide, store } = createHarness({ databaseType: "doris", dialect: "doris", modelValue: sql });
  let resolveSuperseded!: (tables: SqlCompletionTable[]) => void;
  store.listCompletionTables
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSuperseded = resolve;
        }),
    )
    .mockResolvedValue([{ name: "report_zebra", type: "view" }]);
  const superseded = vi.fn();
  void provide().then(superseded);
  await vi.advanceTimersByTimeAsync(1);

  currentView.dispatch({ changes: { from: sql.length, insert: "rt_z" }, selection: { anchor: sql.length + 4 } });
  const current = provide();
  resolveSuperseded([{ name: "old_report", type: "view" }]);
  await vi.advanceTimersByTimeAsync(31);

  expect(superseded).toHaveBeenCalledWith(null);
  expect((await current)?.options.map((option) => option.label)).toContain("report_zebra");
});

it.each(["oracle", "oceanbase-oracle"] as const)("completes a cold %s alias with the verified session owner even when its answer takes longer than 120ms", async (databaseType) => {
  let resolveOwner!: (value: { rows: string[][] }) => void;
  const ownerRead = new Promise<{ rows: string[][] }>((resolve) => {
    resolveOwner = resolve;
  });
  completionApi.executeQuery.mockReturnValue(ownerRead);
  const { provide, store, completion } = createHarness({ databaseType, dialect: "oracle", database: "DB", schema: "APP", clientSessionId: "session", modelValue: "SELECT * FROM employees e WHERE e." });
  store.listCompletionColumns.mockImplementation(async (...args: unknown[]) => {
    const owner = databaseType === "oracle" ? args[3] : (args[4] as { currentSchema?: string }).currentSchema;
    return [{ name: owner === "SALES" ? "SALES_ID" : "APP_ID", table: "EMPLOYEES", schema: "SALES" }];
  });
  const settled = vi.fn();
  const result = provide().then(settled);

  await vi.advanceTimersByTimeAsync(250);
  expect(settled).not.toHaveBeenCalled();
  expect(store.listCompletionColumns).not.toHaveBeenCalled();
  expect(completion.metadataLoading.value).toBe(true);
  resolveOwner({ rows: [["SALES"]] });
  await result;

  const context = databaseType === "oracle" ? expect.any(Object) : expect.objectContaining({ currentSchema: "SALES" });
  expect(store.listCompletionColumns).toHaveBeenCalledExactlyOnceWith("connection", "DB", "employees", databaseType === "oracle" ? "SALES" : undefined, context, undefined, expect.objectContaining({ onRemote: expect.any(Function) }));
  expect(settled.mock.calls[0]?.[0]?.options.map((option: { label: string }) => option.label)).toContain("SALES_ID");
  expect(completion.metadataLoading.value).toBe(false);
});

it("retries the schema read when execution invalidates an in-flight response", async () => {
  const { props, metadata } = createHarness({ databaseType: "oracle", dialect: "oracle", database: "DB", clientSessionId: "session" });
  completionApi.executeQuery.mockResolvedValueOnce({ rows: [["OLD"]] }).mockResolvedValueOnce({ rows: [["SALES"]] });
  const pending = metadata.resolveOracleCompletionSchema();
  props.isExecuting = true;
  expect(await pending).toBeUndefined();
  props.isExecuting = false;
  await expect(metadata.resolveOracleCompletionSchema()).resolves.toBe("SALES");
  expect(completionApi.executeQuery).toHaveBeenCalledTimes(2);
});

it.each(["oracle", "oceanbase-oracle"] as const)("uses the verified %s owner for JOIN keys and ignores an older response for the same tables", async (databaseType) => {
  const sql = "SELECT * FROM ORDERS o JOIN CUSTOMERS c ON ";
  const { provide, store, metadata, runtime, currentView } = createHarness({ databaseType, dialect: "oracle", database: "DB", schema: "APP", catalog: "active", clientSessionId: "session", modelValue: sql });
  completionApi.executeQuery.mockResolvedValue({ rows: [["SALES"]] });
  runtime.codeMirrorCompletionStatus = () => "active";
  const dispatch = vi.spyOn(currentView, "dispatch");
  const key = { name: "FK_ORDERS", column: "BUYER", ref_table: "CUSTOMERS", ref_column: "CODE" };
  let resolveOlder!: (keys: SqlCompletionForeignKey[]) => void;
  const older = new Promise<SqlCompletionForeignKey[]>((resolve) => {
    resolveOlder = resolve;
  });
  store.listCompletionForeignKeys.mockImplementation(async (_connection, _database, table) => (table === "ORDERS" ? older : []));
  const firstCompletion = provide();
  await vi.advanceTimersByTimeAsync(1);
  expect(store.listCompletionForeignKeys).toHaveBeenCalledWith("connection", "DB", "ORDERS", "SALES", "active");

  store.listCompletionForeignKeys.mockImplementation(async (_connection, _database, table) => (table === "ORDERS" ? [key] : []));
  await provide();
  await vi.advanceTimersByTimeAsync(1);
  const cacheKey = metadata.completionCacheKey({ name: "ORDERS" }, { database: "DB", schema: "SALES" });
  expect(metadata.cachedForeignKeysByTable.get(cacheKey)).toEqual([key]);
  dispatch.mockClear();
  resolveOlder([{ ...key, column: "OBSOLETE" }]);
  await firstCompletion;
  await vi.advanceTimersByTimeAsync(1);
  expect(metadata.cachedForeignKeysByTable.get(cacheKey)).toEqual([key]);
  expect(dispatch).not.toHaveBeenCalledWith({ userEvent: "input.type.dbxCompletionRefresh" });
  expect((await provide())?.options.map((option) => option.label)).toContain("o.BUYER = c.CODE");
});

describe.each(["oracle", "oceanbase-oracle"] as const)("%s table prefix scope", (databaseType) => {
  describe.each([
    ["app", "APP", "App"],
    ['"App"', "App", "APP"],
    ['"A""B"', 'A"B', 'A""B'],
  ] as const)("explicit owner %s", (qualifier, owner, other) => {
    it.each(["local", "remote"])("matches the decoded owner against %s metadata", async (source) => {
      const { store, provide } = createHarness({ databaseType, dialect: "oracle", schema: "CURRENT", modelValue: `SELECT * FROM ${qualifier}.ORD` });
      const tables: SqlCompletionTable[] = [
        { name: "ORDERS", schema: owner, type: "table" },
        { name: "ORDERS_OTHER", schema: other, type: "table" },
      ];
      if (source === "local") store.lookupLocalCompletionTables.mockReturnValue(tables);
      else store.listCompletionTables.mockResolvedValue(tables);
      const result = await provide();
      expect(result?.options.filter((item) => item.type === "table").map((item) => item.label)).toEqual(["ORDERS"]);
      expect(store.listCompletionTables).toHaveBeenCalledTimes(source === "local" ? 0 : 1);
    });
  });

  it("does not retry an empty prefix match across unrelated owners", async () => {
    const { store, provide } = createHarness({ databaseType, dialect: "oracle", schema: "APP", modelValue: "SELECT * FROM MIS" });
    store.listCompletionTables.mockResolvedValue([{ name: "MISSING", schema: "OTHER", type: "table" }]);
    const result = await provide();
    expect(result?.options.map((option) => option.label) ?? []).not.toContain("MISSING");
    expect(store.listCompletionTables).toHaveBeenCalledOnce();
  });

  it("prefers the owner's table when the local page only contains a PUBLIC synonym", async () => {
    const { store, provide, runtime } = createHarness({ databaseType, dialect: "oracle", schema: "APP", modelValue: "SELECT * FROM ORD" });
    runtime.codeMirrorCompletionStatus = null;
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "ORDERS", schema: "PUBLIC", type: "synonym" }]);
    store.listCompletionTables.mockResolvedValue([{ name: "ORDERS", schema: "APP", type: "table" }]);
    const result = await provide();
    expect(result?.options.filter((option) => option.label === "ORDERS")).toEqual([expect.objectContaining({ type: "table" })]);
    expect(store.listCompletionTables).toHaveBeenCalledOnce();
  });
});

describe.each(["oracle", "oceanbase-oracle"] as const)("%s JOIN references", (databaseType) => {
  it("keeps reverse JOIN suggestions when table names are loaded remotely", async () => {
    const sql = "SELECT * FROM ORDERS o JOIN CUSTOMERS c ON ";
    const { provide, store, currentView } = createHarness({ databaseType, dialect: "oracle", database: "DB", schema: "APP", modelValue: sql });
    const key = { name: "FK_ORDERS", column: "BUYER", ref_schema: "APP", ref_table: "CUSTOMERS", ref_column: "CODE" };
    store.listCompletionForeignKeys.mockImplementation(async (_connection, _database, table) => (table === "ORDERS" ? [key] : []));
    await provide();
    await vi.advanceTimersByTimeAsync(1);

    const next = "SELECT * FROM CUSTOMERS c JOIN ORD";
    currentView.dispatch({ changes: { from: 0, to: sql.length, insert: next }, selection: { anchor: next.length } });
    store.listCompletionTables.mockResolvedValue([{ name: "ORDERS", schema: "APP", type: "table" }]);
    const result = await provide();
    expect(result?.options[0]).toMatchObject({ label: "ORDERS", detail: "related by APP.ORDERS.BUYER → CODE" });
  });

  it.each([
    { target: "customers", matches: false },
    { target: "sales.customers", matches: false },
    { target: "other.customers", matches: true },
    { target: '"Other".customers', matches: false },
    { target: 'other."Customers"', matches: false },
  ])("matches the foreign key to OTHER.CUSTOMERS against $target", async ({ target, matches }) => {
    const sql = `SELECT * FROM orders o JOIN ${target} c ON `;
    const { provide, store } = createHarness({ databaseType, dialect: "oracle", database: "DB", schema: "APP", clientSessionId: "session", modelValue: sql });
    completionApi.executeQuery.mockResolvedValue({ rows: [["SALES"]] });
    const key = { name: "FK_ORDERS", column: "BUYER", ref_schema: "OTHER", ref_table: "CUSTOMERS", ref_column: "CODE" };
    store.lookupLocalCompletionForeignKeys.mockImplementation((_connection, _database, table) => (table === "ORDERS" ? [key] : []));

    const result = await provide();
    expect(store.lookupLocalCompletionForeignKeys).toHaveBeenCalledWith("connection", "DB", "ORDERS", "SALES", undefined);
    expect(result?.options.some((option) => option.label === "o.BUYER = c.CODE")).toBe(matches);
  });
});

it("does not apply the Oracle owner lookup after invalidating its completion", async () => {
  let resolveOwner!: (value: { rows: string[][] }) => void;
  completionApi.executeQuery.mockReturnValue(
    new Promise((resolve) => {
      resolveOwner = resolve;
    }),
  );
  const { provide, store, completion } = createHarness({ databaseType: "oracle", dialect: "oracle", database: "DB", schema: "APP", clientSessionId: "session", modelValue: "SELECT * FROM employees e WHERE e." });
  const result = provide();
  await vi.advanceTimersByTimeAsync(250);
  completion.invalidateRequests();
  resolveOwner({ rows: [["SALES"]] });
  expect(await result).toBeNull();
  expect(store.listCompletionColumns).not.toHaveBeenCalled();
  expect(completion.metadataLoading.value).toBe(false);
});

describe.each([false, true])("MySQL-compatible table completion before LIMIT (semantic=%s)", (semanticCompletionEnabled) => {
  const sql = "SELECT *\nFROM monthly\nLIMIT 100;";
  const position = sql.indexOf("\nLIMIT");

  it("keeps a partial popup open and adds newly loaded table matches", async () => {
    const { currentView, provide, store, runtime, startCompletion } = createHarness({ modelValue: sql }, undefined, semanticCompletionEnabled);
    currentView.dispatch({ selection: { anchor: position } });
    runtime.codeMirrorCompletionStatus = () => "active";
    const dispatch = vi.spyOn(currentView, "dispatch");
    const cached: SqlCompletionTable = { name: "archived_monthly_policy", type: "table" };
    const target: SqlCompletionTable = { name: "monthly_policy", type: "table" };
    store.lookupLocalCompletionTables.mockReturnValue([cached]);
    store.listCompletionTables.mockImplementationOnce(async () => {
      store.lookupLocalCompletionTables.mockReturnValue([target, cached]);
      return [target, cached];
    });

    expect((await provide(false))?.options.map((option) => option.label)).toEqual([cached.name]);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledWith({ userEvent: "input.type.dbxCompletionRefresh" });
    expect(store.listCompletionTables).toHaveBeenCalledOnce();
    expect(store.refreshCompletionTables).not.toHaveBeenCalled();
    expect(startCompletion).not.toHaveBeenCalled();
    expect((await provide(false))?.options.map((option) => option.label)).toContain(target.name);
  });
});

describe("QueryEditor completion provider ownership", () => {
  it.each(["positional", "require-prefix"] as const)("reuses the Oracle session owner after FROM in %s mode", async (mode) => {
    let resolveOwner!: (value: { rows: string[][] }) => void;
    completionApi.executeQuery.mockReturnValue(
      new Promise((resolve) => {
        resolveOwner = resolve;
      }),
    );
    const { completion, currentView, provide, settings, startCompletion, store } = createHarness({ databaseType: "oracle", dialect: "oracle", schema: "APP", clientSessionId: "session", modelValue: "SELECT * FROM" });
    settings.editorSettings.completionTriggerMode = mode;
    store.listCompletionTables.mockResolvedValue([{ name: "EMPLOYEES", schema: "SALES", type: "table" }]);

    const typeText = (text: string) => {
      const from = currentView.state.selection.main.head;
      currentView.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length } });
      completion.scheduleDeferredCompletionTrigger(currentView, text);
    };

    typeText(" ");
    await vi.advanceTimersByTimeAsync(50);
    if (mode === "require-prefix") {
      expect(await provide(false)).toBeNull();
      expect(startCompletion).not.toHaveBeenCalled();
      expect(completionApi.executeQuery).not.toHaveBeenCalled();
      expect(completion.triggerSqlCompletion(currentView)).toBe(true);
    } else {
      expect(startCompletion).toHaveBeenCalledExactlyOnceWith(currentView);
    }
    const firstResult = provide(mode === "require-prefix");
    await vi.advanceTimersByTimeAsync(250);
    expect(completion.metadataLoading.value).toBe(true);
    resolveOwner({ rows: [["SALES"]] });
    await vi.advanceTimersByTimeAsync(50);
    expect((await firstResult)?.options.map((option) => option.label)).toContain("EMPLOYEES");
    expect(completion.metadataLoading.value).toBe(false);

    completion.activeOrigin = null;
    startCompletion.mockClear();
    typeText("emp");
    await vi.advanceTimersByTimeAsync(50);
    expect(startCompletion).toHaveBeenCalledExactlyOnceWith(currentView);
    const typed = provide(false);
    await vi.advanceTimersByTimeAsync(50);
    expect((await typed)?.options.map((option) => option.label)).toContain("EMPLOYEES");
    expect(completionApi.executeQuery).toHaveBeenCalledOnce();
  });
});
