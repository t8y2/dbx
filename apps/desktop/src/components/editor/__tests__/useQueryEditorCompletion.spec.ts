// @vitest-environment happy-dom

import { CompletionContext, insertCompletionText, snippetCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { computed, reactive, shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useQueryEditorCompletion } from "../useQueryEditorCompletion";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { QueryEditorProps } from "../queryEditorTypes";
import type { RedisCommandDocumentation } from "@/lib/redis/redisCommandDocs";
import type { SqlCompletionColumn, SqlCompletionObject, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { analyzeSqlCompletion, type SqlCompletionAnalysisResult } from "@/lib/sql/sqlCompletionAnalysis";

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
    getConfig: vi.fn(() => undefined),
    lookupLocalCompletionTables: vi.fn((): SqlCompletionTable[] => []),
    lookupCompleteCompletionTables: vi.fn((): SqlCompletionTable[] | undefined => undefined),
    lookupLocalCompletionColumns: vi.fn<Options["connectionStore"]["lookupLocalCompletionColumns"]>(() => []),
    lookupLocalCompletionColumnsByPrefix: vi.fn(() => []),
    lookupLocalCompletionObjects: vi.fn((): SqlCompletionObject[] => []),
    lookupLocalCompletionDatabases: vi.fn((): string[] => []),
    lookupLocalCompletionSchemas: vi.fn((): string[] => []),
    lookupLocalCompletionForeignKeys: vi.fn(() => []),
    listCompletionTables: vi.fn(async (): Promise<SqlCompletionTable[]> => []),
    listCompletionObjects: vi.fn(async (): Promise<SqlCompletionObject[]> => []),
    listCompletionColumns: vi.fn<Options["connectionStore"]["listCompletionColumns"]>(async () => []),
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

it.each([
  { databases: ["sales", "archive"], schemas: ["dbo", "dbo"], prefixes: ["sales.dbo.", "archive.dbo."] },
  { databases: ["sales", "sales"], schemas: ["dbo", "audit"], prefixes: ["dbo.", "audit."] },
])("keeps mixed table sources distinct with prefixes $prefixes", async ({ databases, schemas, prefixes }) => {
  vi.useRealTimers();
  const { provide, store, settings } = createHarness({ databaseType: "sqlserver", dialect: "sqlserver", modelValue: "SELECT * FROM ORD" });
  const tables: SqlCompletionTable[] = [
    { database: databases[0], schema: schemas[0], name: "ORDERS", type: "table" },
    { database: databases[1], schema: schemas[1], name: "ORDERS_HISTORY", type: "table" },
  ];
  store.lookupLocalCompletionTables.mockReturnValue(tables);
  store.listCompletionTables.mockResolvedValue(tables);
  const compact = (await provide())!.options;
  expect(compact).toEqual(expect.arrayContaining([expect.objectContaining({ label: "ORDERS", dbxSourcePrefix: prefixes[0] }), expect.objectContaining({ label: "ORDERS_HISTORY", dbxSourcePrefix: prefixes[1] })]));
  expect(compact.every((option) => option.section === undefined)).toBe(true);

  settings.editorSettings.compactSqlCompletionSources = false;
  const full = (await provide())!.options;
  expect(full.map(({ label }) => label)).toEqual(compact.map(({ label }) => label));
  expect(full.every((option) => !("dbxSourcePrefix" in option) && option.section === undefined)).toBe(true);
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
    store.refreshCompletionTables.mockImplementationOnce(async () => {
      store.lookupLocalCompletionTables.mockReturnValue([target, cached]);
      return [target, cached];
    });

    expect((await provide(false))?.options.map((option) => option.label)).toEqual([cached.name]);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledWith({ userEvent: "input.type.dbxCompletionRefresh" });
    expect(startCompletion).not.toHaveBeenCalled();
    expect((await provide(false))?.options.map((option) => option.label)).toContain(target.name);
  });

  it("does not reopen a dismissed list when a queued table refresh runs", async () => {
    const { currentView, provide, store, runtime, startCompletion } = createHarness({ modelValue: sql }, undefined, semanticCompletionEnabled);
    currentView.dispatch({ selection: { anchor: position } });
    runtime.codeMirrorCompletionStatus = () => "active";
    const cached = { name: "monthly_archive" };
    store.lookupLocalCompletionTables.mockReturnValue([cached]);
    store.refreshCompletionTables.mockImplementationOnce(async () => {
      store.lookupLocalCompletionTables.mockReturnValue([cached, { name: "monthly_policy" }]);
      return [];
    });
    await provide(false);
    await Promise.resolve();
    runtime.codeMirrorCompletionStatus = () => null;
    await vi.advanceTimersByTimeAsync(50);
    expect(startCompletion).not.toHaveBeenCalled();
  });

  it("waits for remote candidates when the fuzzy cache cannot produce a visible match", async () => {
    const { currentView, provide, store, settings } = createHarness({ modelValue: sql }, undefined, semanticCompletionEnabled);
    currentView.dispatch({ selection: { anchor: position } });
    Object.assign(settings.editorSettings, { completionMatchMode: "contains" });
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "m_onthly_archive", type: "table" }]);
    store.listCompletionTables.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      return [{ name: "monthly_policy", type: "table" }];
    });

    const result = provide(false);
    await vi.advanceTimersByTimeAsync(250);
    expect((await result)?.options.map((option) => option.label)).toContain("monthly_policy");
  });
});

describe.each(["oracle", "oceanbase-oracle"] as const)("%s table completion scope", (databaseType) => {
  beforeEach(() => vi.useRealTimers());

  it.each([
    ["PUBLIC", "PUBLIC_ALIAS", "always", false, "PUBLIC_ALIAS"],
    ["PUBLIC", "MixedAlias", "always", true, '"MixedAlias"'],
    ["A", "MixedCase", "collision", true, '"MixedCase"'],
    ["A", "Order Items", "collision", true, '"Order Items"'],
    ["A", "ORDERS", "collision", false, "ORDERS"],
  ])("accepts %s.%s with %s qualification and quoteIdentifiers=%s", async (schema, name, qualification, quoteIdentifiers, expected) => {
    const { provide, store, currentView, settings } = createHarness({ databaseType, dialect: "oracle", schema: "A", modelValue: "SELECT * FROM " });
    settings.editorSettings.tableCompletionSchemaQualification = qualification;
    settings.editorSettings.generateSqlQuoteIdentifiers = quoteIdentifiers;
    const table: SqlCompletionTable = { schema, name, type: "table", ...(schema === "PUBLIC" ? { tableType: "SYNONYM", applyName: `PUBLIC.${name}` } : {}) };
    store.lookupLocalCompletionTables.mockReturnValue([table]);
    store.listCompletionTables.mockResolvedValue([table]);
    const result = await provide();
    const option = result!.options.find((candidate) => candidate.label === name)!;
    expect(option).toBeDefined();
    if (typeof option.apply === "function") option.apply(currentView, option, result!.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, option.apply ?? option.label, result!.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe(`SELECT * FROM ${expected}`);
  });

  it("keeps warm other-owner tables out of implicit, explicit and failed completion", async () => {
    const harness = createHarness({ databaseType, schema: "A", modelValue: "SELECT * FROM " });
    const tables: SqlCompletionTable[] = [
      { schema: "B", name: "OTHER_TABLE", type: "table" },
      { schema: "SYS", name: "SYSTEM_TABLE", type: "table" },
      { schema: "A", name: "LOCAL_TABLE", type: "table" },
      { schema: "A", name: "ALIAS", tableType: "SYNONYM", type: "table" },
      { schema: "PUBLIC", name: "PUBLIC_ALIAS", tableType: "SYNONYM", type: "table" },
      { schema: "PUBLIC", name: "ALIAS", tableType: "SYNONYM", type: "table" },
    ];
    harness.store.lookupLocalCompletionTables.mockReturnValue(tables);
    harness.store.listCompletionTables.mockResolvedValue(tables);
    harness.store.listCompletionSchemas.mockResolvedValue(["A", "B", "SYS"]);
    harness.store.lookupLocalCompletionSchemas.mockReturnValue(["A", "B", "SYS"]);
    const implicit = await harness.provide();
    const labels = implicit!.options.map((option) => option.label);
    expect(labels).toContain("LOCAL_TABLE");
    expect(labels).toContain("PUBLIC_ALIAS");
    expect(labels.filter((label) => label === "ALIAS")).toHaveLength(1);
    expect(labels).not.toContain("OTHER_TABLE");
    expect(labels).not.toContain("SYSTEM_TABLE");
    expect(labels).toContain("B");
    const alias = implicit!.options.find((option) => option.label === "ALIAS")!;
    if (typeof alias.apply === "function") alias.apply(harness.currentView, alias, implicit!.from, harness.currentView.state.doc.length);
    else harness.currentView.dispatch({ changes: { from: implicit!.from, to: harness.currentView.state.doc.length, insert: alias.apply ?? alias.label } });
    expect(harness.currentView.state.doc.toString()).toBe("SELECT * FROM ALIAS");
    const update = (sql: string) => harness.currentView.dispatch({ changes: { from: 0, to: harness.currentView.state.doc.length, insert: sql }, selection: { anchor: sql.length } });
    update("SELECT * FROM b.");
    const explicit = await harness.provide();
    expect(explicit!.options.map((option) => option.label)).toContain("OTHER_TABLE");
    expect(explicit!.options.map((option) => option.label)).not.toContain("LOCAL_TABLE");
    expect(explicit!.options.map((option) => option.label)).not.toContain("PUBLIC_ALIAS");
    const other = explicit!.options.find((option) => option.label === "OTHER_TABLE")!;
    if (typeof other.apply === "function") other.apply(harness.currentView, other, explicit!.from, harness.currentView.state.doc.length);
    else harness.currentView.dispatch(insertCompletionText(harness.currentView.state, other.apply ?? other.label, explicit!.from, harness.currentView.state.doc.length));
    expect(harness.currentView.state.doc.toString()).toBe("SELECT * FROM b.OTHER_TABLE");
    harness.store.listCompletionTables.mockRejectedValue(new Error("metadata timeout"));
    update("SELECT * FROM ");
    const fallback = await harness.provide();
    expect(fallback!.options.map((option) => option.label)).not.toContain("OTHER_TABLE");
    expect(fallback!.options.map((option) => option.label)).toContain("LOCAL_TABLE");
  });

  it("rejects folded owners for an explicitly quoted mixed-case owner", async () => {
    const { provide, store } = createHarness({ databaseType, schema: "A", modelValue: 'SELECT * FROM "MixedOwner".' });
    const tables: SqlCompletionTable[] = [
      { schema: "MIXEDOWNER", name: "WRONG_OWNER", type: "table" },
      { schema: "MixedOwner", name: "RIGHT_OWNER", type: "table" },
    ];
    store.lookupLocalCompletionTables.mockReturnValue(tables);
    store.listCompletionTables.mockResolvedValue(tables);
    const result = await provide();
    expect(result!.options.map((option) => option.label)).toContain("RIGHT_OWNER");
    expect(result!.options.map((option) => option.label)).not.toContain("WRONG_OWNER");
  });
});

describe.each([false, true])("OceanBase standalone routine completion (semantic=%s)", (semanticCompletionEnabled) => {
  beforeEach(() => vi.useRealTimers());

  it("resolves an unselected package schema remotely without using another owner's cached members", async () => {
    const { provide, store } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", modelValue: "CALL PKG.R" }, undefined, semanticCompletionEnabled);
    store.lookupLocalCompletionObjects.mockReturnValue([{ name: "RUN_OTHER", schema: "OTHER", parentSchema: "OTHER", parentName: "PKG", type: "procedure", signature: "P NUMBER" }]);
    store.listCompletionObjects.mockImplementation(async (...args: unknown[]) => (args[5] === "PKG" ? [{ name: "RUN_APP", schema: "APP", parentSchema: "APP", parentName: "PKG", type: "procedure", signature: "P DATE" }] : []));
    const local = await provide(false);
    expect(local?.options.some((option) => option.label === "RUN_OTHER") ?? false).toBe(false);
    const remote = await provide();
    expect(remote?.options.some((option) => option.label === "RUN_APP")).toBe(true);
    expect(remote?.options.some((option) => option.label === "RUN_OTHER")).toBe(false);
  });

  it("loads a quoted owner exactly and inserts a case-sensitive routine identifier", async () => {
    const sql = 'CALL "Mixed.Owner".';
    const { provide, store, currentView, settings } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", database: "OB", schema: "APP", modelValue: sql }, undefined, semanticCompletionEnabled);
    settings.editorSettings.generateSqlQuoteIdentifiers = true;
    store.listCompletionObjects.mockResolvedValue([{ name: "Do.Work", schema: "Mixed.Owner", type: "procedure", signature: "" }]);
    const result = await provide();
    expect(store.listCompletionObjects).toHaveBeenCalledWith("connection", "OB", "", 100, "Mixed.Owner", undefined, false, "APP", expect.any(Array), false, expect.any(Function));
    const option = result!.options.find((candidate) => candidate.label === "Do.Work")!;
    expect(option).toBeDefined();
    if (typeof option.apply === "function") option.apply(currentView, option, result!.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, option.apply ?? option.label, result!.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe('CALL "Mixed.Owner"."Do.Work"()');
  });

  it.each([
    ["CALL pkg.", "APP", "PKG", 'CALL pkg."Do.Work"()'],
    ['CALL "Mixed.Owner"."Mixed.Package".', "Mixed.Owner", "Mixed.Package", 'CALL "Mixed.Owner"."Mixed.Package"."Do.Work"()'],
  ])("loads package members for %s and inserts only the member", async (sql, owner, packageName, expected) => {
    const { provide, store, currentView, settings } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", database: "OB", schema: "APP", modelValue: sql }, undefined, semanticCompletionEnabled);
    settings.editorSettings.generateSqlQuoteIdentifiers = true;
    store.listCompletionObjects.mockImplementation(async (...args: unknown[]) => (args[5] === packageName ? [{ name: "Do.Work", schema: owner, parentSchema: owner, parentName: packageName, type: "procedure", signature: "", routineId: "101:1" }] : []));
    const result = await provide();
    expect(store.listCompletionObjects).toHaveBeenCalledWith("connection", "OB", "", 100, owner, packageName, false, "APP", expect.any(Array), false, expect.any(Function));
    const option = result!.options.find((candidate) => candidate.label === "Do.Work")!;
    expect(option).toBeDefined();
    if (typeof option.apply === "function") option.apply(currentView, option, result!.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, option.apply ?? option.label, result!.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe(expected);
  });

  it("keeps unknown overloads separate and does not invent empty argument lists", async () => {
    const { provide, store, currentView } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", database: "OB", schema: "APP", modelValue: "CALL APP.PKG." }, undefined, semanticCompletionEnabled);
    store.listCompletionObjects.mockResolvedValue([1, 2].map((id) => ({ name: "RUN", schema: "APP", parentSchema: "APP", parentName: "PKG", type: "procedure", routineId: `101:${id}` })));
    const result = await provide();
    const options = result!.options.filter((candidate) => candidate.label === "RUN");
    expect(options).toHaveLength(2);
    const option = options[0]!;
    if (typeof option.apply === "function") option.apply(currentView, option, result!.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, option.apply ?? option.label, result!.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe("CALL APP.PKG.RUN");
  });

  it("drops a routine response when the request is invalidated", async () => {
    const { provide, store, completion } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", database: "OB", schema: "APP", modelValue: "CALL P" }, undefined, semanticCompletionEnabled);
    let resolve!: (objects: SqlCompletionObject[]) => void;
    store.listCompletionObjects.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const pending = provide();
    await vi.waitFor(() => expect(store.listCompletionObjects).toHaveBeenCalled());
    completion.invalidateRequests();
    resolve([{ name: "P_OLD", schema: "APP", type: "procedure" }]);
    const result = await pending;
    expect(result?.options.some((option) => option.label === "P_OLD") ?? false).toBe(false);
  });
});

describe("OceanBase INSERT completion", () => {
  beforeEach(() => vi.useRealTimers());

  it.each([
    ["Alias", undefined],
    ["APP.Alias", "APP"],
    ['"Alias"', undefined],
    ['"MixedOwner"."Alias"', "MixedOwner"],
  ])("resolves %s with the selected schema kept as context", async (source, explicitSchema) => {
    const { provide, store } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", schema: "APP", modelValue: `INSERT INTO ${source} (` });
    store.listCompletionColumns.mockImplementation(async (...args: unknown[]) => (args[3] === explicitSchema ? [{ name: "ID", table: "Alias", schema: explicitSchema }] : []));
    expect((await provide())?.options.map((option) => option.label)).toContain("ID");
    expect(store.listCompletionColumns).toHaveBeenCalledWith("connection", "demo", "Alias", explicitSchema, expect.objectContaining({ currentSchema: "APP" }), undefined, expect.objectContaining({ onRemote: expect.any(Function) }));
    if (source.startsWith('"')) expect(store.listCompletionColumns).toHaveBeenCalledWith("connection", "demo", "Alias", explicitSchema, expect.objectContaining({ tableQuoted: true }), undefined, expect.objectContaining({ onRemote: expect.any(Function) }));
  });

  it("reuses INSERT columns read from the selected schema without a refresh", async () => {
    const { provide, store } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", schema: "APP", modelValue: "INSERT INTO Alias (" });
    store.lookupLocalCompletionColumns.mockImplementation((...args: unknown[]) => (args[3] === "APP" ? [{ name: "ID", table: "Alias", schema: "APP" }] : []));
    expect((await provide(false))?.options.map((option) => option.label)).toContain("ID");
    expect(store.lookupLocalCompletionColumns).toHaveBeenCalledWith("connection", "demo", "Alias", "APP", undefined, expect.objectContaining({ currentSchema: "APP" }));
    expect(store.refreshCompletionColumns).not.toHaveBeenCalled();
  });
});

describe.each([false, true])("Snowflake namespace completion (semantic=%s)", (semanticCompletionEnabled) => {
  beforeEach(() => vi.useRealTimers());

  function snowflakeHarness(sql: string, schema: string | undefined = "PUBLIC") {
    const harness = createHarness({ databaseType: "snowflake", dialect: "sql", database: "DEFAULT_DB", schema, modelValue: sql }, undefined, semanticCompletionEnabled);
    const catalogs: Record<string, Record<string, string[]>> = {
      DEFAULT_DB: { PUBLIC: ["DEFAULT_TABLE"] },
      OTHER_DB: { PUBLIC: ["OTHER_TABLE"] },
      ADVENTUREWORKS2025: { PUBLIC: ["DIMCUSTOMER"] },
      Other_Db: { PUBLIC: ["QUOTED_TABLE"] },
      "My.DB": { "Sales Area": ["Dim.Customer"], 'A"B': ["ESCAPED_TABLE"] },
    };
    const databases = Object.keys(catalogs);
    harness.store.listCompletionDatabases.mockResolvedValue(databases);
    harness.store.listCompletionSchemas.mockImplementation(async (...args: unknown[]) => Object.keys(catalogs[String(args[1])] ?? {}));
    harness.store.listCompletionTables.mockImplementation(async (...args: unknown[]) => (catalogs[String(args[1])]?.[String(args[4])] ?? []).map((name) => ({ name, schema: String(args[4]) })));
    return { ...harness, catalogs };
  }

  it.each(["DEFAULT_DB", "OTHER_DB", "ADVENTUREWORKS2025", "Adventureworks2025"])("lists schemas for explicit database %s with no selected schema", async (database) => {
    const { provide, store, props } = snowflakeHarness(`SELECT * FROM ${database}.`);
    props.schema = undefined;
    const result = await provide();
    expect(result?.options.map((option) => option.label)).toContain("PUBLIC");
    expect(store.listCompletionSchemas).toHaveBeenCalledWith("connection", database.toUpperCase(), expect.any(Function));
    expect(result?.options.map((option) => option.label)).toEqual(["PUBLIC"]);
  });

  it.each([
    ['"Other_Db"', "Other_Db", ["PUBLIC"]],
    ['"My.DB"', "My.DB", ['A"B', "Sales Area"]],
  ] as const)("keeps the exact quoted database %s when listing schemas", async (qualifier, database, schemas) => {
    const { provide, store } = snowflakeHarness(`SELECT * FROM ${qualifier}.`);
    expect((await provide())?.options.map((option) => option.label).sort()).toEqual(schemas);
    expect(store.listCompletionSchemas).toHaveBeenCalledWith("connection", database, expect.any(Function));
  });

  it.each([
    ["DEFAULT_DB.PUBLIC", "DEFAULT_DB", "PUBLIC", "DEFAULT_TABLE"],
    ["other_db.public", "OTHER_DB", "PUBLIC", "OTHER_TABLE"],
    ["Adventureworks2025.Public", "ADVENTUREWORKS2025", "PUBLIC", "DIMCUSTOMER"],
    ['"Other_Db".PUBLIC', "Other_Db", "PUBLIC", "QUOTED_TABLE"],
    ['"My.DB"."Sales Area"', "My.DB", "Sales Area", "Dim.Customer"],
    ['"My.DB"."A""B"', "My.DB", 'A"B', "ESCAPED_TABLE"],
  ])("loads only tables in %s and preserves the typed prefix", async (qualifier, database, schema, table) => {
    const sql = `SELECT * FROM ${qualifier}.`;
    const { provide, store, currentView, settings } = snowflakeHarness(sql);
    settings.editorSettings.tableCompletionSchemaQualification = "always";
    settings.editorSettings.generateSqlQuoteIdentifiers = true;
    const result = await provide();
    expect(store.listCompletionTables.mock.calls.map((args) => (args as unknown[]).slice(0, 5))).toContainEqual(["connection", database, "", 100, schema]);
    expect(result?.options.map((option) => option.label)).toEqual([table]);
    const option = result!.options[0]!;
    if (typeof option.apply === "function") option.apply(currentView, option, result!.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, option.apply ?? option.label, result!.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe(`${sql}${table.includes(".") ? `"${table}"` : table}`);
  });

  it.each(["collision", "always", "never"])("preserves %s schema qualification for default tables", async (setting) => {
    const { provide, settings, currentView } = snowflakeHarness("SELECT * FROM ");
    settings.editorSettings.tableCompletionSchemaQualification = setting;
    const result = (await provide())!;
    const table = result.options.find((option) => option.label === "DEFAULT_TABLE")!;
    if (typeof table.apply === "function") table.apply(currentView, table, result.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, table.apply ?? table.label, result.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe(`SELECT * FROM ${setting === "always" ? "PUBLIC.DEFAULT_TABLE" : "DEFAULT_TABLE"}`);
  });

  it("prefers a known schema over a same-name database after uppercase folding", async () => {
    const { catalogs, provide, store } = snowflakeHarness("SELECT * FROM other_db.");
    catalogs.DEFAULT_DB!.OTHER_DB = ["SCHEMA_TABLE"];
    expect((await provide())?.options.map((option) => option.label)).toEqual(["SCHEMA_TABLE"]);
    expect(store.listCompletionSchemas.mock.calls.some((call) => (call as unknown[])[1] === "OTHER_DB")).toBe(false);
  });

  it.each(['"other_db".', '"other_db".PUBLIC.', "MISSING_DB.", '"OTHER_DB"."public".'])("does not substitute case-distinct or unknown namespaces for %s", async (qualifier) => {
    const { provide } = snowflakeHarness(`SELECT * FROM ${qualifier}`);
    expect((await provide())?.options ?? []).toEqual([]);
  });

  it.each(["empty", "denied"])("does not invent tables when explicit schema metadata is %s", async (failure) => {
    const { provide, store } = snowflakeHarness("SELECT * FROM OTHER_DB.PUBLIC.");
    if (failure === "empty") store.listCompletionTables.mockResolvedValue([]);
    else store.listCompletionTables.mockRejectedValue(new Error("permission denied"));
    expect((await provide())?.options ?? []).toEqual([]);
  });

  it("offers accessible database names alongside the default schema and tables", async () => {
    const { provide } = snowflakeHarness("SELECT * FROM ");
    expect((await provide())?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["DEFAULT_DB", "OTHER_DB", "PUBLIC", "DEFAULT_TABLE"]));
  });

  it("keeps cached table metadata separate when moving between databases", async () => {
    const { provide, currentView, props } = snowflakeHarness("SELECT * FROM OTHER_DB.PUBLIC.");
    expect((await provide())?.options.map((option) => option.label)).toEqual(["OTHER_TABLE"]);
    const sql = "SELECT * FROM DEFAULT_DB.PUBLIC.";
    props.modelValue = sql;
    currentView.dispatch({ changes: { from: 0, to: currentView.state.doc.length, insert: sql }, selection: { anchor: sql.length } });
    expect((await provide())?.options.map((option) => option.label)).toEqual(["DEFAULT_TABLE"]);
    const quotedSql = 'SELECT * FROM "Other_Db".PUBLIC.';
    props.modelValue = quotedSql;
    currentView.dispatch({ changes: { from: 0, to: currentView.state.doc.length, insert: quotedSql }, selection: { anchor: quotedSql.length } });
    expect((await provide())?.options.map((option) => option.label)).toEqual(["QUOTED_TABLE"]);
  });

  it("drops an in-flight table response after the completion cache resets", async () => {
    const { metadata, store, props } = createHarness({ database: "a", modelValue: "SELECT * FROM " });
    let resolveOld!: (tables: SqlCompletionTable[]) => void;
    store.listCompletionTables.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    const old = metadata.listCompletionTablesWithLatencyBudget("connection", "a", "", 100);
    await Promise.resolve();

    props.database = "b";
    metadata.refreshCompletionCache();
    store.listCompletionTables.mockResolvedValue([{ name: "NEW_TABLE", database: "b" }]);
    resolveOld([{ name: "OLD_TABLE", database: "a" }]);
    await old;

    expect(metadata.cachedTables.map((table) => table.name)).not.toContain("OLD_TABLE");
    const tables = await metadata.listCompletionTablesWithLatencyBudget("connection", "b", "", 100);
    expect(tables.map((table) => table.name)).toContain("NEW_TABLE");
  });

  it("prefetches the active database completion tables", async () => {
    const { metadata, store } = createHarness({ database: "shop" });
    store.listCompletionTables.mockResolvedValue([{ name: "TIS_ORDER", database: "shop" }]);

    await metadata.prefetchCompletionTables();

    expect(store.listCompletionTables).toHaveBeenCalledWith("connection", "shop", "", 500, undefined, false, undefined, undefined, { activateConnection: false });
    expect(metadata.cachedTables.map((table) => table.name)).toContain("TIS_ORDER");
  });

  it("prefetches the active schema tables for schema-scoped editors like Dameng (#15630)", async () => {
    const { metadata, store } = createHarness({ databaseType: "dameng", dialect: "oracle", database: "", schema: "YJ1235" });
    store.listCompletionTables.mockResolvedValue([{ name: "SYS_USER", schema: "YJ1235", database: "" }]);

    await metadata.prefetchCompletionTables();

    expect(store.listCompletionTables).toHaveBeenCalledWith("connection", "", "", 500, undefined, false, "YJ1235", undefined, { activateConnection: false });
    expect(metadata.cachedTables.map((table) => table.name)).toContain("SYS_USER");
  });

  it("prefetches the tab's schema scope and the schema name list", async () => {
    const { metadata, store } = createHarness({ database: "shop", schema: "sales", databaseType: "postgres" });
    store.listCompletionTables.mockResolvedValue([{ name: "TIS_ORDER", schema: "sales" }]);

    await metadata.prefetchCompletionTables();

    // The listing must be scoped to the tab schema: an unscoped listing only
    // covers search_path-visible relations, which leaves tabs pinned to a
    // schema outside the search path with a cold local table index.
    expect(store.listCompletionTables).toHaveBeenCalledWith("connection", "shop", "", 500, "sales", false, "sales", undefined, { activateConnection: false });
    expect(store.refreshCompletionSchemas).toHaveBeenCalledWith("connection", "shop");
    expect(metadata.cachedTables.map((table) => table.name)).toContain("TIS_ORDER");
  });

  it("skips prefetch for local-only completion metadata databases", async () => {
    const { metadata, store } = createHarness({ database: "shop", schema: "sales", databaseType: "trino", dialect: "trino" });
    await metadata.prefetchCompletionTables();
    expect(store.listCompletionTables).not.toHaveBeenCalled();
    expect(store.refreshCompletionSchemas).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves the quote-identifiers preference (%s) for mixed-case table insertion", async (quoteIdentifiers) => {
    const { catalogs, provide, currentView, settings } = snowflakeHarness("SELECT * FROM ");
    catalogs.DEFAULT_DB!.PUBLIC = ["DimCustomer"];
    settings.editorSettings.generateSqlQuoteIdentifiers = quoteIdentifiers;
    settings.editorSettings.tableCompletionSchemaQualification = "always";
    const result = (await provide())!;
    const table = result.options.find((option) => option.label === "DimCustomer")!;
    if (typeof table.apply === "function") table.apply(currentView, table, result.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, table.apply ?? table.label, result.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe(`SELECT * FROM PUBLIC.${quoteIdentifiers ? '"DimCustomer"' : "DimCustomer"}`);
  });

  it.each(["collision", "always", "never"])("preserves %s behavior when table names collide across schemas", async (setting) => {
    const { provide, store, currentView, settings } = snowflakeHarness("SELECT * FROM ");
    store.listCompletionTables.mockResolvedValue([
      { name: "SHARED", schema: "PUBLIC" },
      { name: "SHARED", schema: "SALES" },
    ]);
    settings.editorSettings.tableCompletionSchemaQualification = setting;
    const result = (await provide())!;
    const table = result.options.find((option) => option.label === "SHARED")!;
    if (typeof table.apply === "function") table.apply(currentView, table, result.from, currentView.state.doc.length);
    else currentView.dispatch(insertCompletionText(currentView.state, table.apply ?? table.label, result.from, currentView.state.doc.length));
    expect(currentView.state.doc.toString()).toBe(`SELECT * FROM ${setting === "never" ? "SHARED" : "PUBLIC.SHARED"}`);
  });

  it.each([
    ["other_db.public.other_table", "OTHER_DB", "PUBLIC", "OTHER_TABLE"],
    ['"Other_Db".PUBLIC.QUOTED_TABLE', "Other_Db", "PUBLIC", "QUOTED_TABLE"],
    ['"My.DB"."Sales Area"."Dim.Customer"', "My.DB", "Sales Area", "Dim.Customer"],
  ])("loads columns from the explicit reference %s", async (reference, database, schema, table) => {
    const { provide, store } = snowflakeHarness(`SELECT * FROM ${reference} t WHERE t.`);
    store.listCompletionColumns.mockImplementation(async (...args: unknown[]) => (args[1] === database && args[2] === table && args[3] === schema ? [{ name: "ID", table, schema, dataType: "NUMBER" }] : []));
    const result = await provide();
    expect(store.listCompletionColumns.mock.calls.map((args) => (args as unknown[]).slice(0, 4))).toContainEqual(["connection", database, table, schema]);
    expect(result?.options.map((option) => option.label)).toContain("ID");
  });

  it.each(["empty", "denied"])("does not invent schemas when metadata is %s", async (failure) => {
    const { provide, store } = snowflakeHarness("SELECT * FROM OTHER_DB.");
    if (failure === "empty") store.listCompletionSchemas.mockResolvedValue([]);
    else store.listCompletionSchemas.mockRejectedValue(new Error("permission denied"));
    expect((await provide())?.options ?? []).toEqual([]);
  });

  it("uses locally cached database and schema metadata", async () => {
    const { provide, store } = snowflakeHarness("SELECT * FROM Other_Db.");
    store.lookupLocalCompletionDatabases.mockReturnValue(["OTHER_DB"]);
    store.lookupLocalCompletionSchemas.mockImplementation((...args: unknown[]) => (args[1] === "OTHER_DB" ? ["PUBLIC"] : []));
    expect((await provide())?.options.map((option) => option.label)).toEqual(["PUBLIC"]);
    expect(store.refreshCompletionSchemas).toHaveBeenCalledWith("connection", "OTHER_DB", expect.any(Function));
  });
});

describe("SQL completion trailing space insertion", () => {
  beforeEach(() => vi.useRealTimers());

  it.each([
    ["at end of doc", "sele", 4, "SELECT "],
    ["before a newline", "sele\n", 4, "SELECT \n"],
    ["in the middle statement of a multi-statement doc", "SELECT 1;\nsele\nSELECT 2;", 14, "SELECT 1;\nSELECT \nSELECT 2;"],
  ])("appends trailing space when insertSpaceAfterCompletion is enabled (%s)", async (_name, doc, cursor, expected) => {
    const { provide, currentView, settings } = createHarness({ databaseType: "mysql", dialect: "mysql", modelValue: doc });
    settings.editorSettings.insertSpaceAfterCompletion = true;
    currentView.dispatch({ selection: { anchor: cursor } });
    const result = await provide();
    const option = result?.options.find((candidate) => candidate.label === "SELECT");
    expect(option).toBeDefined();
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, cursor);
    expect(currentView.state.doc.toString()).toBe(expected);
  });

  it("does not append trailing space when insertSpaceAfterCompletion is disabled", async () => {
    const { provide, currentView, settings } = createHarness({ databaseType: "mysql", dialect: "mysql", modelValue: "sele" });
    settings.editorSettings.insertSpaceAfterCompletion = false;
    currentView.dispatch({ selection: { anchor: 4 } });
    const result = await provide();
    const option = result?.options.find((candidate) => candidate.label === "SELECT");
    expect(option).toBeDefined();
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, 4);
    expect(currentView.state.doc.toString()).toBe("SELECT");
  });

  it("does not append duplicate space when next character is already whitespace", async () => {
    const { provide, currentView, settings } = createHarness({ databaseType: "mysql", dialect: "mysql", modelValue: "sele FROM users;" });
    settings.editorSettings.insertSpaceAfterCompletion = true;
    currentView.dispatch({ selection: { anchor: 4 } });
    const result = await provide();
    const option = result?.options.find((candidate) => candidate.label === "SELECT");
    expect(option).toBeDefined();
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, 4);
    expect(currentView.state.doc.toString()).toBe("SELECT FROM users;");
  });
});

describe("SQL completion replacement ranges", () => {
  beforeEach(() => vi.useRealTimers());

  it("replaces a keyword prefix on a later Doris partition line without changing earlier SQL", async () => {
    const doc = [
      "CREATE TABLE single_doris (",
      "  order_date DATE NOT NULL,",
      "  order_id BIGINT,",
      "  region_id INT NOT NULL,",
      "  status VARCHAR(20) NOT NULL,",
      "  amount DECIMAL(18,2)",
      ")DUPLICATE KEY (order_date,order_id)",
      "PARTITION by range(order_date)",
      "(",
      '  PARTITION p20261101 values [("2026-11-01"),("2026-11-02"))',
      '  PARTITION p20261102 value [("2026-11-02"),("2026-11-02"))',
      ")distributed by hash(order_id) buckets 4",
      "PROPERTIES",
      "(",
      '  "replication_num"="1"',
      ");",
    ].join("\n");
    const expected = doc.replace("p20261102 value ", "p20261102 VALUES ");
    const { provide, currentView } = createHarness({ databaseType: "doris", dialect: "doris", modelValue: doc }, undefined, true);
    const cursor = doc.indexOf("p20261102 value ") + "p20261102 value".length;
    currentView.dispatch({ selection: { anchor: cursor } });

    const result = await provide(false);
    const option = result?.options.find((candidate) => candidate.label === "VALUES");
    expect(option).toBeDefined();
    expect(result!.from).toBe(cursor - "value".length);
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, cursor);

    expect(currentView.state.doc.toString()).toBe(expected);
  });
});

describe("QueryEditor completion provider ownership", () => {
  it.each([
    ["WHERE", "SELECT * FROM users WHERE"],
    ["AND", "SELECT * FROM users WHERE id = 1 AND"],
    ["ON", "SELECT * FROM users JOIN teams ON"],
  ])("does not open SQL completion for a space after %s", async (_clause, sql) => {
    const schema = "CREATE TABLE users (id INT, label TEXT);\nCREATE TABLE teams (team_id INT);\n";
    const { completion, currentView, provide, startCompletion } = createHarness({ modelValue: schema + sql, database: undefined }, undefined, true);

    const insert = (text: string) => {
      const from = currentView.state.selection.main.head;
      currentView.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length } });
      completion.scheduleDeferredCompletionTrigger(currentView, text);
    };

    insert(" ");
    const implicit = provide(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await implicit).toBeNull();
    expect(startCompletion).not.toHaveBeenCalled();

    expect(completion.triggerSqlCompletion(currentView)).toBe(true);
    const manual = provide();
    await vi.advanceTimersByTimeAsync(100);
    expect((await manual)?.options.map((option) => option.label)).toEqual(expect.arrayContaining([expect.stringMatching(/^label\b/)]));

    completion.activeOrigin = null;
    startCompletion.mockClear();
    insert("lab");
    await vi.advanceTimersByTimeAsync(100);
    expect(startCompletion).toHaveBeenCalledWith(currentView);
    const typed = provide(false);
    await vi.advanceTimersByTimeAsync(100);
    expect((await typed)?.options.map((option) => option.label)).toEqual(expect.arrayContaining([expect.stringMatching(/^label\b/)]));
  });

  it.each([
    ["SELECT", "SELECT FROM users", "SELECT".length],
    ["SELECT DISTINCT", "SELECT DISTINCT FROM users", "SELECT DISTINCT".length],
    ["a projection comma", "SELECT id, FROM users", "SELECT id,".length],
    ["UPDATE ... SET", "UPDATE users SET WHERE id = 1", "UPDATE users SET".length],
    ["an assignment comma", "UPDATE users SET id = 1, WHERE id = 1", "UPDATE users SET id = 1,".length],
  ])("opens SQL completion for a space after %s", async (_clause, modelValue, cursor) => {
    const schema = "CREATE TABLE users (id INT, label TEXT);\n";
    const { completion, currentView, provide, startCompletion } = createHarness({ modelValue: schema + modelValue, database: undefined }, undefined, true);
    const position = schema.length + cursor;
    currentView.dispatch({ changes: { from: position, insert: " " }, selection: { anchor: position + 1 } });
    completion.scheduleDeferredCompletionTrigger(currentView, " ");
    const implicit = provide(false);

    await vi.advanceTimersByTimeAsync(100);

    expect(startCompletion).toHaveBeenCalledWith(currentView);
    expect((await implicit)?.options.map((option) => option.label)).toEqual(expect.arrayContaining([expect.stringMatching(/^label\b/)]));
  });

  it.each([
    ["inside a nested SELECT expression", "SELECT (SELECT 1 WHERE) FROM users", "SELECT (SELECT 1 WHERE".length],
    ["after a CASE condition", "SELECT CASE WHEN id = 1 AND END FROM users", "SELECT CASE WHEN id = 1 AND".length],
    ["after an UPDATE assignment value", "UPDATE users SET id = 1 WHERE id = 1", "UPDATE users SET id = 1".length],
    ["inside an UPDATE assignment expression", "UPDATE users SET id = COALESCE(1, WHERE id = 1", "UPDATE users SET id = COALESCE(1,".length],
  ])("does not open SQL completion for a space %s (#15925)", async (_clause, modelValue, cursor) => {
    const schema = "CREATE TABLE users (id INT, label TEXT);\n";
    const { completion, currentView, provide, startCompletion } = createHarness({ modelValue: schema + modelValue, database: undefined }, undefined, true);
    const position = schema.length + cursor;
    currentView.dispatch({ changes: { from: position, insert: " " }, selection: { anchor: position + 1 } });
    completion.scheduleDeferredCompletionTrigger(currentView, " ");

    await vi.advanceTimersByTimeAsync(100);

    expect(startCompletion).not.toHaveBeenCalled();
    await expect(provide(false)).resolves.toBeNull();
  });

  it("skips an Oracle whitespace edit and reuses the session owner after manual and typed completion", async () => {
    let resolveOwner!: (value: { rows: string[][] }) => void;
    completionApi.executeQuery.mockReturnValue(
      new Promise((resolve) => {
        resolveOwner = resolve;
      }),
    );
    const { completion, currentView, provide, startCompletion, store } = createHarness({ databaseType: "oracle", dialect: "oracle", schema: "APP", clientSessionId: "session", modelValue: "SELECT * FROM" });
    store.listCompletionTables.mockResolvedValue([{ name: "EMPLOYEES", schema: "SALES", type: "table" }]);

    const typeText = (text: string) => {
      const from = currentView.state.selection.main.head;
      currentView.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length } });
      completion.scheduleDeferredCompletionTrigger(currentView, text);
    };

    typeText(" ");
    expect(await provide(false)).toBeNull();
    await vi.advanceTimersByTimeAsync(50);
    expect(startCompletion).not.toHaveBeenCalled();
    expect(completionApi.executeQuery).not.toHaveBeenCalled();

    expect(completion.triggerSqlCompletion(currentView)).toBe(true);
    const manual = provide();
    await vi.advanceTimersByTimeAsync(250);
    expect(completion.metadataLoading.value).toBe(true);
    resolveOwner({ rows: [["SALES"]] });
    await vi.advanceTimersByTimeAsync(50);
    expect((await manual)?.options.map((option) => option.label)).toContain("EMPLOYEES");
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

  it.each(["cursor", "document", "view", "composition", "mode"])("rejects asynchronous analysis after a %s change", async (change) => {
    let resolve!: (result: SqlCompletionAnalysisResult) => void;
    const pending = new Promise<SqlCompletionAnalysisResult>((done) => {
      resolve = done;
    });
    const { currentView, view, runtime, settings, completion, startCompletion } = createHarness({}, (metadata) => {
      vi.spyOn(metadata, "getEditorSqlCompletionAnalysis").mockReturnValue(pending);
    });
    completion.scheduleDeferredCompletionTrigger(currentView, "L", "");
    await vi.advanceTimersByTimeAsync(25);
    expect(startCompletion).not.toHaveBeenCalled();
    if (change === "cursor") currentView.dispatch({ selection: { anchor: 0 } });
    if (change === "document") currentView.dispatch({ changes: { from: 0, insert: " " } });
    if (change === "view") view.value = null;
    if (change === "composition") runtime.imeCompositionActive = true;
    if (change === "mode") settings.editorSettings.completionTriggerMode = "manual";
    resolve(analyzeSqlCompletion({ sql: "SEL", cursor: 3, databaseType: "mysql", semanticCompletionEnabled: false }));
    await vi.advanceTimersByTimeAsync(50);
    expect(startCompletion).not.toHaveBeenCalled();
  });

  it("discards a provider result invalidated while background analysis is running", async () => {
    let resolve!: (result: SqlCompletionAnalysisResult) => void;
    const pending = new Promise<SqlCompletionAnalysisResult>((done) => {
      resolve = done;
    });
    const { provide, completion } = createHarness({}, (metadata) => {
      vi.spyOn(metadata, "getEditorSqlCompletionAnalysis").mockReturnValue(pending);
    });
    const result = provide();
    completion.invalidateRequests();
    resolve(analyzeSqlCompletion({ sql: "SEL", cursor: 3, databaseType: "mysql", semanticCompletionEnabled: false }));
    await expect(result).resolves.toBeNull();
  });
  it("keeps manual completion available while automatic completion is disabled", async () => {
    const { settings, provide, completion, currentView, startCompletion } = createHarness({ database: undefined });
    settings.editorSettings.completionTriggerMode = "manual";
    expect(await provide(false)).toBeNull();
    completion.activeOrigin = null;
    const manual = await provide(true);
    expect(manual?.options.map((option) => option.label)).toContain("SELECT");
    expect(completion.triggerSqlCompletion(currentView)).toBe(true);
    expect(startCompletion).toHaveBeenCalledWith(currentView);
  });

  it("does not request metadata or start completion during IME composition", async () => {
    const { runtime, provide, completion, currentView, store, startCompletion } = createHarness({ databaseType: "redis" });
    runtime.imeCompositionActive = true;
    expect(await provide()).toBeNull();
    expect(completion.triggerSqlCompletion(currentView)).toBe(false);
    completion.scheduleDeferredCompletionTrigger(currentView, "GET", "");
    await vi.advanceTimersByTimeAsync(25);
    expect(startCompletion).not.toHaveBeenCalled();
    expect(store.listRedisCompletionCommandDocs).not.toHaveBeenCalled();
  });

  it.each(["cursor", "document", "view", "composition", "cancel"])("rejects deferred triggers after a %s change", async (change) => {
    const { currentView, view, runtime, completion, startCompletion } = createHarness();
    completion.scheduleDeferredCompletionTrigger(currentView, "L", "");
    if (change === "cursor") currentView.dispatch({ selection: { anchor: 0 } });
    if (change === "document") currentView.dispatch({ changes: { from: 0, insert: " " } });
    if (change === "view") view.value = null;
    if (change === "composition") runtime.imeCompositionActive = true;
    if (change === "cancel") completion.clearDeferredCompletionTrigger();
    await vi.advanceTimersByTimeAsync(50);
    expect(startCompletion).not.toHaveBeenCalled();
  });

  it("defers completion after IME input and leaves the shortcut immediately available", async () => {
    const { currentView, settings, completion, provide, startCompletion } = createHarness();
    settings.editorSettings.completionAutoActivationDelayMs = 2000;
    completion.scheduleDeferredCompletionTrigger(currentView);
    expect(await provide(false)).toBeNull();
    await vi.advanceTimersByTimeAsync(1999);
    expect(startCompletion).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(startCompletion).toHaveBeenCalledOnce();

    startCompletion.mockClear();
    completion.scheduleDeferredCompletionTrigger(currentView);
    expect(completion.triggerSqlCompletion(currentView)).toBe(true);
    expect(completion.activeOrigin).toBe("explicit");
    expect(startCompletion).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    expect(startCompletion).toHaveBeenCalledOnce();
  });

  it("coalesces valid deferred input and reads late runtime initialization", async () => {
    const { currentView, runtime, completion, startCompletion } = createHarness();
    runtime.codeMirrorStartCompletion = null;
    expect(completion.triggerSqlCompletion(currentView)).toBe(false);
    completion.scheduleDeferredCompletionTrigger(currentView, "E", "");
    completion.scheduleDeferredCompletionTrigger(currentView, "L", "");
    runtime.codeMirrorStartCompletion = startCompletion;
    await vi.advanceTimersByTimeAsync(50);
    expect(startCompletion).toHaveBeenCalledOnce();
  });

  it("consumes completion suppression once and respects expiry", () => {
    const { completion } = createHarness();
    completion.suppressAutoStartUntil = Date.now() + 100;
    expect(completion.consumeSqlCompletionAutoStartSuppression()).toBe(true);
    expect(completion.consumeSqlCompletionAutoStartSuppression()).toBe(false);
    completion.suppressAutoStartUntil = Date.now() - 1;
    expect(completion.consumeSqlCompletionAutoStartSuppression()).toBe(false);
  });

  it("uses only server-provided Redis commands and never fabricates fallback metadata", async () => {
    const { store, provide } = createHarness({ databaseType: "redis", database: undefined, modelValue: "" });
    const result = await provide();
    expect(result?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["GET", "CUSTOM.SERVER.COMMAND"]));
    expect(result?.options.map((option) => option.label)).not.toContain("SET");
    expect(store.listRedisCompletionCommandDocs).toHaveBeenCalledWith("connection", "0");
    expect(store.listRedisCompletionKeys).not.toHaveBeenCalled();
    store.listRedisCompletionCommandDocs.mockRejectedValue(new Error("unavailable"));
    expect(await provide()).toBeNull();
  });

  it("loads Redis keys only for a key argument with a resolved database", async () => {
    const { props, store, provide } = createHarness({ databaseType: "redis", database: "", modelValue: "GET " });
    await provide();
    expect(store.listRedisCompletionKeys).not.toHaveBeenCalled();
    props.database = "3";
    const result = await provide();
    expect(store.listRedisCompletionKeys).toHaveBeenCalledWith("connection", "3");
    expect(result?.options.map((option) => option.label)).toContain("user:1");
  });

  it("inserts the selected collection after typing db in a script-selected database", async () => {
    const doc = "use analytics\ndb";
    const { store, provide, currentView } = createHarness({ databaseType: "mongodb", database: "", modelValue: doc });
    const result = await provide();
    expect(store.listMongoCompletionCollections).toHaveBeenCalledWith("connection", "analytics");
    const option = result?.options.find((candidate) => candidate.displayLabel === "users");
    expect(option?.apply).toBeTypeOf("function");
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, doc.length);
    expect(currentView.state.doc.toString()).toBe("use analytics\ndb.users");
  });

  it("rejects stale Mongo collection loads after request invalidation", async () => {
    const { store, provide, completion } = createHarness({ databaseType: "mongodb", modelValue: "db.us" });
    let resolve!: (collections: string[]) => void;
    store.listMongoCompletionCollections.mockReturnValue(
      new Promise((complete) => {
        resolve = complete;
      }),
    );
    const pending = provide();
    expect(store.listMongoCompletionCollections).toHaveBeenCalledWith("connection", "demo");
    completion.invalidateRequests();
    resolve(["users"]);
    expect(await pending).toBeNull();
    store.listMongoCompletionCollections.mockResolvedValue(["users"]);
    expect((await provide())?.options.map((option) => option.label)).toContain("users");
  });

  it.each(["mongodb", "elasticsearch", "easysearch"] as const)("preserves %s completion and tolerates metadata failures", async (databaseType) => {
    const { store, provide } = createHarness({ databaseType, modelValue: databaseType === "mongodb" ? "db.us" : "GET /us" });
    expect((await provide())?.options.map((option) => option.label)).toContain("users");
    store.listMongoCompletionCollections.mockRejectedValue(new Error("offline"));
    store.listElasticsearchCompletionIndices.mockRejectedValue(new Error("offline"));
    const fallback = await provide();
    expect(fallback?.options.some((option) => option.label === "users") ?? false).toBe(false);
  });

  it("rejects pending SQL metadata after the editor invalidates the request", async () => {
    const { store, completion, provide } = createHarness({ modelValue: "SELECT * FROM us" });
    let resolve!: (tables: SqlCompletionTable[]) => void;
    store.listCompletionTables.mockReturnValue(
      new Promise((complete) => {
        resolve = complete;
      }),
    );
    const pending = provide();
    await vi.advanceTimersByTimeAsync(31);
    expect(store.listCompletionTables).toHaveBeenCalled();
    completion.invalidateRequests();
    resolve([{ name: "users" }]);
    expect(await pending).toBeNull();
  });

  it("does not double the separator when a Mongo key is re-picked in front of an existing colon", async () => {
    const accept = async (doc: string, cursor: number) => {
      const { store, provide, currentView } = createHarness({ databaseType: "mongodb", modelValue: doc });
      store.listMongoCompletionFields.mockResolvedValue([{ name: "name", type: "string" }]);
      currentView.dispatch({ selection: { anchor: cursor } });
      const result = await provide();
      const option = result?.options.find((candidate) => candidate.label === "name");
      expect(option, "the field is offered").toBeDefined();
      (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, cursor);
      return { doc: currentView.state.doc.toString(), cursor: currentView.state.selection.main.head };
    };

    // Editing the key of an existing entry: the colon already there is kept, not doubled.
    expect(await accept("db.users.find({ na: 1 })", 18)).toEqual({ doc: "db.users.find({ name: 1 })", cursor: 20 });
    expect(await accept("db.users.find({ na : 1 })", 18)).toEqual({ doc: "db.users.find({ name : 1 })", cursor: 20 });
    // A fresh key still gets its separator.
    expect(await accept("db.users.find({ na", 18)).toEqual({ doc: "db.users.find({ name: ", cursor: 22 });
    expect(await accept("db.users.find({ na })", 18)).toEqual({ doc: "db.users.find({ name:  })", cursor: 22 });
  });

  it("completes MongoDB index names in dropIndex and replaces closing quote", async () => {
    const doc = 'db.users.dropIndex("")';
    const cursor = doc.indexOf('""') + 1;
    const { store, provide, currentView } = createHarness({ databaseType: "mongodb", modelValue: doc });
    store.listMongoCompletionIndexes.mockResolvedValue([{ name: "email_1", keyPattern: "{ email: 1 }" }]);
    currentView.dispatch({ selection: { anchor: cursor } });
    const result = await provide();
    expect(store.listMongoCompletionIndexes).toHaveBeenCalledWith("connection", "demo", "users");
    const option = result?.options.find((candidate) => candidate.displayLabel === "email_1" || candidate.label === "email_1");
    expect(option).toBeDefined();
    expect(option?.detail).toBe("{ email: 1 }");
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, cursor);
    expect(currentView.state.doc.toString()).toBe('db.users.dropIndex("email_1")');
  });

  it.each(["redis", "mongodb", "mysql"] as const)("does not query %s metadata without a connection", async (databaseType) => {
    const { store, provide } = createHarness({ databaseType, connectionId: undefined });
    expect(await provide()).toBeNull();
    expect(store.listCompletionTables).not.toHaveBeenCalled();
    expect(store.listMongoCompletionCollections).not.toHaveBeenCalled();
    expect(store.listRedisCompletionCommandDocs).not.toHaveBeenCalled();
  });

  it.each([
    [
      "multi-table join with where clause",
      `select SUM(heating_area)
from hd_self_managed_vacant v
  inner join hd_self_managed_vacant_task t on v.self_task_id = t.id
where v.hi_status = 1
  and v.\`year\` = '2026-2027'
  and v.status = 3

sf`,
    ],
    [
      "select query with limit",
      `select * from users limit 10

sf`,
    ],
    [
      "select query with where clause and trailing comment",
      `select * from users where id = 1
-- check users
sf`,
    ],
  ])("suggests custom snippets immediately when preceding SQL lacks semicolon (%s) (issue #11886)", async (_name, doc) => {
    const { settings, provide, store } = createHarness({ databaseType: "mysql", modelValue: doc });
    settings.editorSettings.snippets = [{ id: "custom-sf", label: "select * from $table", prefix: "sf", body: "select * from ${1:table_name};" }];
    // When typing (explicit: false), snippets should pop up immediately without waiting for async column fetching
    const result = await provide(false);
    expect(result).not.toBeNull();
    expect(result?.options.some((opt) => opt.type === "snippet" && (opt.displayLabel === "select * from $table" || opt.label.includes("select * from $table")))).toBe(true);
    expect(store.listCompletionColumns).not.toHaveBeenCalled();
  });

  it("does not let a local snippet hit suppress the async column fetch on on-demand-only metadata databases", async () => {
    // trino uses on-demand-only column metadata: the async fetch is never re-triggered
    // from the metadata cache, so the snippet short-circuit must not skip it. The prefix
    // sits in a column-resolution context (after WHERE) and also matches the snippet,
    // with the preceding statement left without a semicolon (issue #11886 shape).
    // This suite defaults to fake timers (the debounce never fires); switch to real
    // timers just for this case so the debounced async flow actually runs.
    vi.useRealTimers();
    try {
      const { settings, provide, store } = createHarness({ databaseType: "trino", dialect: "trino", modelValue: "select * from users limit 10\n\nselect * from users where sf" });
      settings.editorSettings.snippets = [{ id: "custom-sf", label: "select * from $table", prefix: "sf", body: "select * from ${1:table_name};" }];
      // With the guard, the typed call falls through to the debounced async flow (30ms),
      // which must request columns for the referenced table instead of settling on the
      // synchronous snippet-only localResult.
      await provide(false);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const columnFetchArgs = store.listCompletionColumns.mock.calls[0];
      expect(columnFetchArgs?.slice(0, 3)).toEqual(["connection", "demo", "users"]);
    } finally {
      vi.useFakeTimers();
    }
  }, 8000);
});

describe("quoted identifier completion results (issue #12008)", () => {
  // The editor hands CodeMirror the replacement span including the opening
  // quote; CodeMirror then filters labels against that raw span. Quote-prefixed
  // spans match no identifier label, so the provider must take over filtering
  // or the menu renders empty even though the candidates are correct.
  it.each([
    ["mysql", "SELECT * FROM `test_"],
    ["postgres", 'SELECT * FROM "test_'],
    ["sqlserver", "SELECT * FROM [test_"],
  ] as const)(
    "returns a self-filtering result for a quoted identifier in %s",
    async (databaseType, sql) => {
      vi.useRealTimers();
      try {
        // Production runs with semantic completion on; the legacy context path is
        // a separate code path with its own coverage.
        const { provide, store } = createHarness({ databaseType, dialect: databaseType, modelValue: sql }, undefined, true);
        store.lookupLocalCompletionTables.mockReturnValue([{ name: "test_table" }, { name: "other_table" }]);
        store.listCompletionTables.mockResolvedValue([{ name: "test_table" }, { name: "other_table" }]);

        const result = await provide();

        expect(result).not.toBeNull();
        // The raw span CodeMirror would match on is quote-prefixed...
        expect(sql.slice(result!.from)).toBe(sql.slice(sql.lastIndexOf("test_") - 1));
        // ...so the provider disables CodeMirror's matcher and ranks the matches itself.
        expect((result as { filter?: boolean }).filter).toBe(false);
        expect(result!.validFor).toBeUndefined();
        const labels = result!.options.map((option) => option.label);
        expect(labels).toContain("test_table");
        expect(labels).not.toContain("other_table");
      } finally {
        vi.useFakeTimers();
      }
    },
    8000,
  );

  it("keeps CodeMirror's matcher enabled for a bare identifier prefix", async () => {
    vi.useRealTimers();
    try {
      // INSERT has no independent table-alias candidates that need matcher bypass.
      const { provide, store } = createHarness({ databaseType: "mysql", dialect: "mysql", modelValue: "INSERT INTO test_" }, undefined, true);
      store.lookupLocalCompletionTables.mockReturnValue([{ name: "test_table" }]);
      store.listCompletionTables.mockResolvedValue([{ name: "test_table" }]);

      const result = await provide();

      expect(result).not.toBeNull();
      expect((result as { filter?: boolean }).filter).toBeUndefined();
    } finally {
      vi.useFakeTimers();
    }
  }, 8000);
});

describe.each([false, true])("bare alias-dot column resolution (semantic=%s)", (semanticCompletionEnabled) => {
  beforeEach(() => vi.useRealTimers());

  const aliasDotSql = "SELECT * FROM users u WHERE u.";

  it("fetches column metadata at a bare `alias.` position when nothing is cached yet (#12227 #12692)", async () => {
    const { provide, store } = createHarness({ databaseType: "postgres", dialect: "postgres", modelValue: aliasDotSql }, undefined, semanticCompletionEnabled);
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users" }]);
    store.listCompletionColumns.mockResolvedValue([
      { name: "id", table: "users" },
      { name: "email", table: "users" },
    ]);
    const result = await provide(false);
    const columnFetchArgs = store.listCompletionColumns.mock.calls[0];
    expect(columnFetchArgs?.slice(0, 3)).toEqual(["connection", "demo", "users"]);
    expect(result?.options.some((option) => option.label === "id")).toBe(true);
  });

  it("still serves cached columns synchronously at a bare `alias.` position without a remote fetch", async () => {
    const { provide, store } = createHarness({ databaseType: "postgres", dialect: "postgres", modelValue: aliasDotSql }, undefined, semanticCompletionEnabled);
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users" }]);
    store.lookupLocalCompletionColumns.mockReturnValue([{ name: "id", table: "users" }]);
    const result = await provide(false);
    expect(result?.options.some((option) => option.label === "id")).toBe(true);
    expect(store.listCompletionColumns).not.toHaveBeenCalled();
  });

  it("keeps an empty non-qualifier position from fetching metadata", async () => {
    const { provide, store } = createHarness({ databaseType: "postgres", dialect: "postgres", modelValue: "SELECT * FROM users u WHERE " }, undefined, semanticCompletionEnabled);
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users" }]);
    await provide(false);
    expect(store.listCompletionColumns).not.toHaveBeenCalled();
  });

  it("keeps schema-qualified table dots on the instant local table path", async () => {
    const { provide, store } = createHarness({ databaseType: "postgres", dialect: "postgres", modelValue: "SELECT * FROM myschema." }, undefined, semanticCompletionEnabled);
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "myschema" }]);
    const result = await provide(false);
    expect(store.listCompletionTables).not.toHaveBeenCalled();
    expect(result?.options.some((option) => option.label === "users")).toBe(true);
  });

  it("fetches schema-qualified column metadata at a bare `schema.table.` position", async () => {
    const { provide, store } = createHarness({ databaseType: "postgres", dialect: "postgres", modelValue: "SELECT * FROM myschema.users WHERE myschema.users." }, undefined, semanticCompletionEnabled);
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "myschema" }]);
    store.listCompletionColumns.mockResolvedValue([{ name: "id", table: "users", schema: "myschema" }]);
    const result = await provide(false);
    expect(result?.options.some((option) => option.label === "id")).toBe(true);
  });
});

describe("Oracle SQL column completion case-insensitivity and live refresh (#15212)", () => {
  beforeEach(() => vi.useRealTimers());

  it.each([false, true])("shows columns on the first explicit call for a bare Oracle alias (cached=%s)", async (cached) => {
    const { provide, store, completion } = createHarness({ databaseType: "oracle", dialect: "oracle", database: "ORCL", schema: "APP", modelValue: "SELECT * FROM employees e WHERE e." });
    const column = { name: "EMPLOYEE_ID", table: "EMPLOYEES", schema: "APP", dataType: "NUMBER" };
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "EMPLOYEES", schema: "APP", type: "table" }]);
    if (cached) store.lookupLocalCompletionColumns.mockReturnValue([column]);
    else store.listCompletionColumns.mockResolvedValue([column]);

    expect((await provide(true))?.options.map((option) => option.label)).toContain("EMPLOYEE_ID");
    expect(store.listCompletionColumns.mock.calls.map((call) => (call as unknown[]).slice(0, 4))).toEqual(cached ? [] : [["connection", "ORCL", "employees", "APP"]]);
    expect(store.refreshCompletionColumns).not.toHaveBeenCalled();
    expect(completion.metadataLoading.value).toBe(false);
  });

  it("shows the complete cached table directory without starting a refresh", async () => {
    const { provide, store, completion } = createHarness({ databaseType: "oracle", dialect: "oracle", database: "ORCL", schema: "APP", modelValue: "SELECT * FROM APP.emp" });
    const tables: SqlCompletionTable[] = [{ name: "EMPLOYEES", schema: "APP", type: "table" }];
    store.lookupLocalCompletionTables.mockReturnValue(tables);
    store.lookupCompleteCompletionTables.mockReturnValue(tables);
    expect((await provide())?.options.map((option) => option.label)).toContain("EMPLOYEES");
    expect(store.listCompletionTables).not.toHaveBeenCalled();
    expect(store.refreshCompletionTables).not.toHaveBeenCalled();
    expect(completion.metadataLoading.value).toBe(false);
  });

  it.each([
    ["a", "APP_ID"],
    ["b", "MIXED_CASE_ID"],
  ])("keeps the %s alias bound to its own Oracle schema", async (alias, expectedColumn) => {
    const marker = "$cursor";
    const sql = `SELECT ${alias}.${marker} FROM employees a JOIN "App".employees b ON 1=1`;
    const { provide, currentView, store } = createHarness({ databaseType: "oracle", dialect: "oracle", database: "ORCL", schema: "APP", modelValue: sql.replace(marker, "") });
    currentView.dispatch({ selection: { anchor: sql.indexOf(marker) } });
    store.lookupLocalCompletionColumns.mockImplementation((...args: unknown[]) => {
      const schema = String(args[3]);
      return [{ name: schema === "App" ? "MIXED_CASE_ID" : "APP_ID", table: "EMPLOYEES", schema }];
    });

    const result = await provide();
    expect(result?.options.filter((option) => option.type === "column").map((option) => option.label)).toEqual([expectedColumn]);
    expect(store.listCompletionColumns).not.toHaveBeenCalled();
  });

  it("passes unquoted table/schema quote flags to local column lookup and matches Oracle cache case-insensitively", async () => {
    const { provide, store, metadata } = createHarness(
      {
        databaseType: "oracle",
        dialect: "oracle",
        database: "ORCL",
        schema: "HR",
        modelValue: "SELECT * FROM hr.employees WHERE c",
      },
      undefined,
      true,
    );
    store.lookupLocalCompletionColumns.mockReturnValue([{ name: "CREATE_TIME", table: "EMPLOYEES", schema: "HR", dataType: "DATE" }]);

    const first = await provide(false);
    expect(store.lookupLocalCompletionColumns).toHaveBeenCalledWith("connection", "ORCL", "employees", "hr", undefined, expect.objectContaining({ tableQuoted: false, schemaQuoted: false }));
    expect(first?.options.map((option) => option.label)).toContain("CREATE_TIME");

    // Reusing cached metadata under uppercase HR.EMPLOYEES succeeds case-insensitively.
    metadata.cachedColumnsByTable.clear();
    metadata.cachedColumnsByTable.set(metadata.completionCacheKey({ name: "EMPLOYEES", schema: "HR" }), [{ name: "CUSTOMER_ID", table: "EMPLOYEES", schema: "HR", dataType: "NUMBER" }]);
    const second = await provide(false);
    expect(second?.options.map((option) => option.label)).toContain("CUSTOMER_ID");
  });

  it("refreshes an open snippet completion menu once background columns finish loading (#15212)", async () => {
    const sql = "SELECT * FROM hr.employees WHERE id = c";
    const { provide, store, runtime, settings, startCompletion, currentView } = createHarness(
      {
        databaseType: "oracle",
        dialect: "oracle",
        database: "ORCL",
        schema: "HR",
        modelValue: sql,
      },
      undefined,
      true,
    );
    settings.editorSettings.snippets = [{ id: "case-when", label: "case when", prefix: "case", body: "CASE WHEN ${1:cond} THEN ${2:val} END" }];
    runtime.codeMirrorCompletionStatus = () => "active";
    const dispatch = vi.spyOn(currentView, "dispatch");
    let resolveRefresh!: (columns: SqlCompletionColumn[]) => void;
    store.refreshCompletionColumns.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolveRefresh = done;
        }),
    );

    // Local result returns snippets immediately without blocking typing.
    const initial = await provide(false);
    expect(initial?.options.some((option) => option.type === "snippet")).toBe(true);
    expect(store.refreshCompletionColumns).toHaveBeenCalledWith("connection", "ORCL", "employees", "hr", expect.objectContaining({ tableQuoted: false, schemaQuoted: false }), undefined, expect.any(Function));

    // Once background column load resolves, active completion refreshes and now serves columns.
    resolveRefresh([{ name: "CREATED_BY", table: "EMPLOYEES", schema: "HR", dataType: "VARCHAR2" }]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(dispatch).toHaveBeenCalledWith({ userEvent: "input.type.dbxCompletionRefresh" });
    expect(startCompletion).not.toHaveBeenCalled();
    const refreshed = await provide(false);
    expect(refreshed?.options.map((option) => option.label)).toContain("CREATED_BY");
  });

  it("completes Dameng schema-qualified tables without loading routines and refreshes active popup (#15630)", async () => {
    vi.useRealTimers();
    const sql = "select * from YJ1235.sys_";
    const { provide, store, runtime, startCompletion, currentView } = createHarness(
      {
        databaseType: "dameng",
        dialect: "oracle",
        database: "",
        schema: "YJ1235",
        modelValue: sql,
      },
      undefined,
      true,
    );
    runtime.codeMirrorCompletionStatus = () => "active";
    const dispatch = vi.spyOn(currentView, "dispatch");
    store.listCompletionTables.mockResolvedValue([{ name: "SYS_USER", schema: "YJ1235", type: "table" }]);
    let resolveRefresh!: (tables: SqlCompletionTable[]) => void;
    store.refreshCompletionTables.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolveRefresh = done;
        }),
    );

    const asyncResult = await provide(true);
    expect(asyncResult?.options.map((option) => option.label)).toContain("SYS_USER");
    expect(store.listCompletionObjects).not.toHaveBeenCalled();

    // Also verify background refresh re-triggers active completion on Dameng qualified schema searches.
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "SYS_ROLE", schema: "YJ1235", type: "table" }]);
    const localResult = await provide(false);
    expect(localResult?.options.map((option) => option.label)).toContain("SYS_ROLE");
    await vi.waitFor(() => expect(resolveRefresh).toBeDefined());
    const refreshedTables: SqlCompletionTable[] = [
      { name: "SYS_ROLE", schema: "YJ1235", type: "table" },
      { name: "SYS_USER", schema: "YJ1235", type: "table" },
    ];
    store.lookupLocalCompletionTables.mockReturnValue(refreshedTables);
    resolveRefresh(refreshedTables);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith({ userEvent: "input.type.dbxCompletionRefresh" }));
    expect(startCompletion).not.toHaveBeenCalled();
  });

  it("prefers the active Dameng schema over another cached schema for unqualified table columns (#15630)", async () => {
    vi.useRealTimers();
    const sql = "select * from sys_user where i";
    const { provide, store, metadata } = createHarness(
      {
        databaseType: "dameng",
        dialect: "oracle",
        database: "",
        schema: "YJ1235",
        modelValue: sql,
      },
      undefined,
      true,
    );
    metadata.cachedTables = [{ name: "SYS_USER", schema: "SYSDBA", type: "table" }];
    store.listCompletionTables.mockResolvedValue([{ name: "SYS_USER", schema: "YJ1235", type: "table" }]);
    store.listCompletionColumns.mockImplementation(async (_conn, _db, _table, schema) => (schema === "YJ1235" ? [{ name: "id", table: "SYS_USER", schema: "YJ1235", dataType: "VARCHAR(36 CHAR)" }] : []));

    const result = await provide(true);
    expect(result?.options.map((option) => option.label)).toContain("id");
    expect(store.listCompletionColumns).toHaveBeenCalledWith("connection", "", "sys_user", "YJ1235", expect.objectContaining({ tableQuoted: false }), undefined, expect.objectContaining({ onRemote: expect.any(Function) }));
  });

  it("does not query routine objects for Dameng table alias qualifiers when completing columns (#15630)", async () => {
    vi.useRealTimers();
    const sql = "select * from YJ1235.SYS_USER u where u.i";
    const { provide, store } = createHarness(
      {
        databaseType: "dameng",
        dialect: "oracle",
        database: "",
        schema: "YJ1235",
        modelValue: sql,
      },
      undefined,
      true,
    );
    store.listCompletionColumns.mockResolvedValue([
      { name: "id", table: "SYS_USER", schema: "YJ1235", dataType: "VARCHAR(36 CHAR)" },
      { name: "account", table: "SYS_USER", schema: "YJ1235", dataType: "VARCHAR(64 CHAR)" },
    ]);

    const result = await provide(true);
    expect(result?.options.map((option) => option.label)).toContain("id");
    expect(store.listCompletionObjects).not.toHaveBeenCalled();
    expect(store.listCompletionColumns).toHaveBeenCalledWith("connection", "", "SYS_USER", "YJ1235", expect.objectContaining({ tableQuoted: false, schemaQuoted: false }), undefined, expect.objectContaining({ onRemote: expect.any(Function) }));
  });
});

describe("unexecuted local DDL completion", () => {
  beforeEach(() => vi.useRealTimers());

  function harnessAtMarker(markedSql: string, databaseType: "postgres" | "mysql" | "sqlite" = "postgres") {
    const cursor = markedSql.indexOf("|");
    const modelValue = markedSql.replace("|", "");
    const harness = createHarness({ databaseType, dialect: databaseType, modelValue }, undefined, true);
    harness.currentView.dispatch({ selection: { anchor: cursor } });
    return harness;
  }

  it.each(["postgres", "mysql", "sqlite"] as const)("serves CREATE TABLE columns on local and async %s paths without remote metadata", async (dialect) => {
    const { provide, store } = harnessAtMarker("CREATE TABLE users (id BIGINT, display_name TEXT);\nSELECT | FROM users", dialect);
    const local = await provide(false);
    expect(local?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["id", "display_name"]));
    const asyncResult = await provide();
    expect(asyncResult?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["id", "display_name"]));
    expect(store.listCompletionColumns).not.toHaveBeenCalled();
  });

  it("keeps alias and JOIN completion available when remote metadata fails", async () => {
    const { provide, store } = harnessAtMarker("CREATE TABLE users (id BIGINT, display_name TEXT);\nCREATE TABLE orders (id BIGINT, user_id BIGINT);\nSELECT u.| FROM users u JOIN orders o ON o.user_id = u.id");
    store.listCompletionColumns.mockRejectedValue(new Error("offline"));
    store.refreshCompletionColumns.mockRejectedValue(new Error("offline"));
    const result = await provide();
    expect(result?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["id", "display_name"]));
    expect(result?.options.map((option) => option.label)).not.toContain("user_id");
    expect(store.listCompletionColumns).not.toHaveBeenCalled();
  });

  it("includes ALTER and CTAS columns from the whole document", async () => {
    const { provide } = harnessAtMarker("CREATE TABLE source (id BIGINT, payload TEXT);\nCREATE TABLE report AS SELECT id AS source_id, payload FROM source;\nALTER TABLE report ADD COLUMN created_at TEXT;\nSELECT | FROM report");
    const result = await provide(false);
    expect(result?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["source_id", "payload", "created_at"]));
  });

  it("isolates overlays between editor documents", async () => {
    const first = harnessAtMarker("CREATE TABLE first_table (first_column INT);\nSELECT | FROM first_table");
    const second = harnessAtMarker("CREATE TABLE second_table (second_column INT);\nSELECT | FROM second_table");
    const firstResult = await first.provide(false);
    const secondResult = await second.provide(false);
    expect(firstResult?.options.map((option) => option.label)).toContain("first_column");
    expect(firstResult?.options.map((option) => option.label)).not.toContain("second_column");
    expect(secondResult?.options.map((option) => option.label)).toContain("second_column");
    expect(secondResult?.options.map((option) => option.label)).not.toContain("first_column");
  });

  it("preserves quoted PostgreSQL identifier case", async () => {
    const { provide } = harnessAtMarker('CREATE TABLE "Mixed" ("Id" BIGINT, "Display Name" TEXT);\nSELECT | FROM "Mixed"');
    const result = await provide(false);
    const labels = result?.options.map((option) => option.label) ?? [];
    expect(labels.some((label) => label === "Id" || label.startsWith("Id "))).toBe(true);
    expect(labels.some((label) => label === "Display Name" || label.startsWith("Display Name "))).toBe(true);
  });
  it("keeps case-distinct quoted PostgreSQL tables separate", async () => {
    const { provide } = harnessAtMarker('CREATE TABLE "Mixed" ("Id" BIGINT);\nCREATE TABLE "mixed" ("other" TEXT);\nSELECT * FROM |');
    const result = await provide(false);
    expect(result?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["Mixed", "mixed"]));
  });
});

describe("auto-alias column prefix acceptance (#16222)", () => {
  beforeEach(() => vi.useRealTimers());

  const userDetailColumns: SqlCompletionColumn[] = [
    { name: "id", table: "user_detail", dataType: "bigint" },
    { name: "user_id", table: "user_detail", dataType: "bigint" },
    { name: "user_name", table: "user_detail", dataType: "varchar(64)" },
    { name: "created_at", table: "user_detail", dataType: "datetime" },
  ];

  function setupAliasedQuery(markedSql: string, options: { autoAliasTables?: boolean; qualifyColumnCompletions?: boolean; databaseType?: "mysql" | "postgres" } = {}) {
    const cursor = markedSql.indexOf("|");
    const modelValue = markedSql.replace("|", "");
    const databaseType = options.databaseType ?? "mysql";
    const harness = createHarness({ databaseType, dialect: databaseType, modelValue }, undefined, true);
    harness.settings.editorSettings.autoAliasTables = options.autoAliasTables ?? true;
    (harness.settings.editorSettings as Record<string, unknown>).qualifyColumnCompletions = options.qualifyColumnCompletions ?? true;
    harness.store.lookupLocalCompletionColumns.mockReturnValue(userDetailColumns);
    harness.store.listCompletionColumns.mockResolvedValue(userDetailColumns);
    harness.currentView.dispatch({ selection: { anchor: cursor } });
    return { ...harness, cursor };
  }

  it.each([
    ["SELECT", "SELECT u|\nFROM user_detail t\nWHERE user_id = 610106680;", "t.user_id", "SELECT t.user_id\nFROM user_detail t\nWHERE user_id = 610106680;"],
    ["WHERE", "SELECT id, user_id\nFROM user_detail t\nWHERE u|", "t.user_id", "SELECT id, user_id\nFROM user_detail t\nWHERE t.user_id"],
    ["ORDER BY", "SELECT id\nFROM user_detail t\nORDER BY c|", "t.created_at", "SELECT id\nFROM user_detail t\nORDER BY t.created_at"],
    ["GROUP BY", "SELECT t.user_id, COUNT(*)\nFROM user_detail t\nGROUP BY |", "t.user_id", "SELECT t.user_id, COUNT(*)\nFROM user_detail t\nGROUP BY t.user_id"],
  ])("inserts the table alias prefix when accepting a column completion in %s", async (_clause, markedSql, displayLabel, expectedDoc) => {
    const { currentView, provide, cursor } = setupAliasedQuery(markedSql);
    const result = await provide(true);
    const option = result?.options.find((candidate) => (candidate.displayLabel ?? candidate.label) === displayLabel);
    expect(option).toBeDefined();
    expect(typeof option?.apply).toBe("function");
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, cursor);
    expect(currentView.state.doc.toString()).toBe(expectedDoc);
  });

  it("keeps column completions bare when autoAliasTables is disabled or alias prefix is already typed", async () => {
    const disabled = setupAliasedQuery("SELECT * FROM user_detail t WHERE u|", { autoAliasTables: false });
    const disabledResult = await disabled.provide(true);
    const bareOption = disabledResult?.options.find((candidate) => (candidate.displayLabel ?? candidate.label) === "user_id");
    expect(bareOption).toBeDefined();
    (bareOption!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(disabled.currentView, bareOption, disabledResult!.from, disabled.cursor);
    expect(disabled.currentView.state.doc.toString()).toBe("SELECT * FROM user_detail t WHERE user_id");

    const explicit = setupAliasedQuery("SELECT * FROM user_detail t WHERE t.u|", { autoAliasTables: true });
    const explicitResult = await explicit.provide(true);
    const explicitOption = explicitResult?.options.find((candidate) => (candidate.displayLabel ?? candidate.label) === "user_id");
    expect(explicitOption).toBeDefined();
    (explicitOption!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(explicit.currentView, explicitOption, explicitResult!.from, explicit.cursor);
    expect(explicit.currentView.state.doc.toString()).toBe("SELECT * FROM user_detail t WHERE t.user_id");
  });

  it("expands SELECT * with the single-table alias when autoAliasTables is enabled", async () => {
    const { currentView, provide, cursor } = setupAliasedQuery("SELECT *| FROM user_detail t", { autoAliasTables: true, qualifyColumnCompletions: true });
    const result = await provide(true);
    const starOption = result?.options.find((candidate) => candidate.label === "* → columns");
    expect(starOption).toBeDefined();
    (starOption!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, starOption, result!.from, cursor);
    expect(currentView.state.doc.toString()).toBe("SELECT t.id, t.user_id, t.user_name, t.created_at FROM user_detail t");
  });
});

describe("multi-table UPDATE prefix completion acceptance (#16787)", () => {
  beforeEach(() => vi.useRealTimers());

  const ordersColumns: SqlCompletionColumn[] = [
    { name: "id", table: "orders", dataType: "bigint" },
    { name: "user_id", table: "orders", dataType: "bigint" },
    { name: "status", table: "orders", dataType: "varchar(32)" },
    { name: "amount", table: "orders", dataType: "decimal(10,2)" },
  ];

  const usersColumns: SqlCompletionColumn[] = [
    { name: "id", table: "users", dataType: "bigint" },
    { name: "email", table: "users", dataType: "varchar(128)" },
    { name: "status", table: "users", dataType: "varchar(32)" },
  ];

  function setupMultiTableUpdate(markedSql: string, databaseType: "mysql" | "postgres" = "mysql") {
    const cursor = markedSql.indexOf("|");
    const modelValue = markedSql.replace("|", "");
    const harness = createHarness({ databaseType, dialect: databaseType, modelValue }, undefined, true);
    harness.settings.editorSettings.autoAliasTables = true;
    (harness.settings.editorSettings as Record<string, unknown>).qualifyColumnCompletions = true;
    const byTable = (table: string) => (table === "orders" ? ordersColumns : table === "users" ? usersColumns : []);
    harness.store.lookupLocalCompletionColumns.mockImplementation((_connId: string, _db: string, table: string) => byTable(table));
    harness.store.listCompletionColumns.mockImplementation(async (_connId: string, _db: string, table: string) => byTable(table));
    harness.currentView.dispatch({ selection: { anchor: cursor } });
    return { ...harness, cursor };
  }

  it.each([
    ["mysql", "MySQL JOIN SET LHS", "UPDATE orders o INNER JOIN users u ON o.user_id = u.id SET a|", "o.amount", "UPDATE orders o INNER JOIN users u ON o.user_id = u.id SET o.amount"],
    ["mysql", "MySQL comma SET RHS", "UPDATE orders o, users u SET o.status = e|", "u.email", "UPDATE orders o, users u SET o.status = u.email"],
    ["mysql", "MySQL comma SET 2nd LHS", "UPDATE orders o, users u SET o.status = u.status, a|", "o.amount", "UPDATE orders o, users u SET o.status = u.status, o.amount"],
    ["mysql", "MySQL comma WHERE", "UPDATE orders o, users u SET o.status = u.status WHERE e|", "u.email", "UPDATE orders o, users u SET o.status = u.status WHERE u.email"],
    ["postgres", "PostgreSQL UPDATE FROM SET LHS stays bare", "UPDATE orders o SET a| FROM users u WHERE o.user_id = u.id", "amount", "UPDATE orders o SET amount FROM users u WHERE o.user_id = u.id"],
    ["postgres", "PostgreSQL UPDATE FROM SET RHS qualifies", "UPDATE orders o SET status = e| FROM users u WHERE o.user_id = u.id", "u.email", "UPDATE orders o SET status = u.email FROM users u WHERE o.user_id = u.id"],
  ] as const)("applies the expected prefix when accepting a completion in %s (%s)", async (databaseType, _label, markedSql, displayLabel, expectedDoc) => {
    const { currentView, provide, cursor } = setupMultiTableUpdate(markedSql, databaseType);
    const result = await provide(true);
    const option = result?.options.find((candidate) => (candidate.displayLabel ?? candidate.label) === displayLabel);
    expect(option).toBeDefined();
    expect(typeof option?.apply).toBe("function");
    (option!.apply as (view: EditorView, completion: unknown, from: number, to: number) => void)(currentView, option, result!.from, cursor);
    expect(currentView.state.doc.toString()).toBe(expectedDoc);
  });
});
