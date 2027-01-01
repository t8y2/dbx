import { CompletionContext, snippetCompletion } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { computed, shallowRef } from "vue";
import { describe, expect, it, vi } from "vitest";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { useQueryEditorCompletion } from "../useQueryEditorCompletion";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { SqlCompletionTable } from "@/lib/sql/sqlCompletion";

function editor(databaseType: "mysql" | "postgres" | "sqlserver" | "sqlite" | "starrocks" | "oracle" | "oceanbase-oracle", local: SqlCompletionTable[] = [], schemas: string[] = [], debounceDelayMs = 0, defaultSchema?: string) {
  const schema = databaseType === "postgres" ? "public" : databaseType === "sqlserver" ? "dbo" : defaultSchema;
  const props = { modelValue: "", connectionId: "c", databaseType, database: "db", schema, dialect: databaseType === "sqlite" || databaseType === "starrocks" || databaseType === "oracle" || databaseType === "oceanbase-oracle" ? ("mysql" as const) : databaseType };
  const list = vi.fn(async (_id: string, _db: string, _prefix: string, _limit: number, _schema?: string, _global?: boolean): Promise<SqlCompletionTable[]> => []);
  const store = {
    getConfig: () => ({ db_type: databaseType, default_schema: defaultSchema }),
    acquireEditorCompletionCache: createEditorCompletionCachePool().acquire,
    completionCacheRevision: () => 0,
    lookupLocalCompletionTables: () => local,
    lookupLocalCompletionSchemas: () => schemas,
    lookupLocalCompletionDatabases: () => [],
    lookupLocalCompletionObjects: () => [],
    lookupLocalCompletionColumns: () => [],
    lookupLocalCompletionForeignKeys: () => [],
    listCompletionTables: list,
    refreshCompletionTables: list,
    listCompletionSchemas: async () => schemas,
    listCompletionDatabases: async () => [],
    refreshCompletionDatabases: async () => [],
    listCompletionObjects: async () => [],
    refreshCompletionSchemas: async () => schemas,
    refreshCompletionObjects: async () => [],
  };
  type Options = Parameters<typeof useQueryEditorCompletion>[0];
  const connectionStore = store as unknown as Options["connectionStore"];
  const view = shallowRef<EditorView | null>(null);
  const metadata = useQueryEditorCompletionMetadata({ props, view, connectionStore, sqlBehaviorDialect: () => props.dialect, semanticCompletionEnabled: true, maxCompletionTables: 200, onDemandMinPrefix: 2, remoteLatencyBudgetMs: 120 });
  const analyze = vi.spyOn(metadata, "getEditorSqlCompletionAnalysis");
  const cancelAnalysis = vi.spyOn(metadata, "cancelEditorSqlCompletionAnalysis");
  const settings = { sqlCompletionEnabled: true, completionTriggerMode: "positional", completionAutoActivationDelayMs: 0, sqlFormatter: {}, excludedCompletionItems: [], snippets: [], tableCompletionSchemaQualification: "collision", generateSqlQuoteIdentifiers: true };
  const runtime: Options["runtime"] = { codeMirrorSnippetCompletion: snippetCompletion, codeMirrorCompletionStatus: null, codeMirrorInsertCompletionText: null, codeMirrorStartCompletion: null, imeCompositionActive: false };
  const completion = useQueryEditorCompletion({
    props,
    view,
    connectionStore,
    metadata,
    settingsStore: { editorSettings: settings } as unknown as Options["settingsStore"],
    t: ((key: string) => key) as Options["t"],
    sqlDriverProfile: computed(() => undefined),
    runtime,
    batchSelection: {
      clearBatchColumnSelectionSession: () => {},
      prepareBatchColumnSelectionSession: () => null,
      isBatchColumnSelectionAction: () => false,
      batchColumnSelectionMarkerForItem: () => undefined,
      cacheBatchColumnSelectionOption: (_key: unknown, option: unknown) => option,
    } as unknown as Options["batchSelection"],
    isEditorComposing: () => false,
    debounceDelayMs,
    triggerDeferDelayMs: 0,
    maxCompletionTables: 200,
    onDemandTableLimit: 20,
    semanticCompletionEnabled: true,
  });
  async function suggest(sql: string) {
    const state = EditorState.create({ doc: sql, selection: { anchor: sql.length } });
    const result = await completion.provideSqlCompletions(new CompletionContext(state, sql.length, false));
    return result?.options.filter((item) => item.type === "table").map((item) => item.label) ?? [];
  }
  async function accept(sql: string) {
    const state = EditorState.create({ doc: sql, selection: { anchor: sql.length } });
    const result = await completion.provideSqlCompletions(new CompletionContext(state, sql.length, false));
    const item = result?.options.find((item) => item.type === "table");
    if (!result || !item || typeof item.apply !== "function") throw new Error("Expected a table completion");
    const dispatch = vi.fn();
    item.apply({ state, dispatch } as unknown as EditorView, item, result.from, sql.length);
    return state.update(dispatch.mock.calls[0]![0]).state.doc.toString();
  }
  return { list, suggest, settings, accept, props, completion, analyze, cancelAnalysis, view, runtime, connectionStore };
}

describe("table name completion with partial metadata (#17168)", () => {
  it("keeps StarRocks table suggestions after typing a qualified prefix", async () => {
    const { list, suggest } = editor("starrocks", [{ name: "ads_orders", type: "table" }]);
    list.mockResolvedValue([{ name: "ads_users", type: "table" }]);
    expect(await suggest("SELECT * FROM db.a")).toContain("ads_orders");
    expect(await suggest("SELECT * FROM db.ads")).toContain("ads_users");
  });

  it("combines a partial local page with matches returned for the typed prefix", async () => {
    const { list, suggest } = editor("mysql", [{ name: "orders_2024", type: "table" }]);
    list.mockResolvedValue([{ name: "orders_2025", type: "table" }]);
    expect((await suggest("SELECT * FROM ord")).sort()).toEqual(["orders_2024", "orders_2025"]);
    expect(list).toHaveBeenCalledOnce();
  });

  it("does not stop at a schema name when no matching table is cached", async () => {
    const { list, suggest } = editor("postgres", [], ["orders"]);
    list.mockResolvedValue([{ name: "order_items", schema: "public", type: "table" }]);
    expect(await suggest("SELECT * FROM ord")).toContain("order_items");
    expect(list).toHaveBeenCalledOnce();
  });

  it.each(["postgres", "sqlserver"] as const)("retries an empty scoped lookup in %s only for unqualified names", async (dialect) => {
    const { list, suggest } = editor(dialect);
    list.mockImplementation(async (_c, _db, _prefix, _limit, _schema, global) => (global ? [{ name: "archived_orders", schema: "archive", type: "table" }] : []));
    expect(await suggest("SELECT * FROM archi")).toContain("archived_orders");
    expect(list.mock.calls.map((c) => c[5])).toEqual([false, true]);
    list.mockClear();
    expect(await suggest("SELECT * FROM empty_schema.archi")).toEqual([]);
    expect(list.mock.calls.map((c) => [c[4], c[5]])).toEqual([["empty_schema", false]]);
  });

  it.each(["mysql", "sqlite"] as const)("does not repeat empty %s lookups", async (dialect) => {
    const { list, suggest } = editor(dialect);
    await suggest("SELECT * FROM missing");
    expect(list).toHaveBeenCalledOnce();
  });
  it.each(["collision", "always", "never"])("uses the %s qualification policy when accepting an external table", async (mode) => {
    const { list, accept, settings } = editor("postgres");
    settings.tableCompletionSchemaQualification = mode;
    list.mockImplementation(async (_c, _db, _prefix, _limit, _schema, global) => (global ? [{ name: "archived_orders", schema: "archive", type: "table", applyName: "archived_orders" }] : []));
    expect(await accept("SELECT * FROM archi")).toBe("SELECT * FROM " + (mode === "never" ? "" : "archive.") + "archived_orders");
  });

  it.each([
    ["Sales", "sales"],
    ['"Sales"', "Sales"],
  ])("keeps a missing PostgreSQL table lookup scoped to %s without a second request", async (qualifier, schema) => {
    const { list, suggest } = editor("postgres");
    expect(await suggest(`SELECT * FROM ${qualifier}.missing`)).toEqual([]);
    expect(list.mock.calls.map((c) => [c[4], c[5]])).toEqual([[schema, false]]);
  });

  it("keeps scoped results local and never doubles an explicit qualifier", async () => {
    const { list, accept } = editor("postgres");
    list.mockResolvedValue([{ name: "orders", schema: "sales", type: "table" }]);
    expect(await accept("SELECT * FROM sales.ord")).toBe("SELECT * FROM sales.orders");
    expect(list).toHaveBeenCalledOnce();
  });

  it("ignores a superseded prefix before starting a global retry", async () => {
    const { list, suggest } = editor("postgres");
    let resolveFirst!: (tables: SqlCompletionTable[]) => void;
    const pending = new Promise<SqlCompletionTable[]>((resolve) => {
      resolveFirst = resolve;
    });
    list.mockReturnValueOnce(pending).mockResolvedValueOnce([{ name: "customers", schema: "public", type: "table" }]);
    const stale = suggest("SELECT * FROM arch");
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    expect(await suggest("SELECT * FROM cust")).toContain("customers");
    resolveFirst([]);
    expect(await stale).toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("ranks the remote exact match before truncating a full local slice", async () => {
    const { list, suggest } = editor(
      "mysql",
      Array.from({ length: 200 }, (_, i) => ({ name: "old_orders_" + i, type: "table" })),
    );
    list.mockResolvedValue([{ name: "orders", type: "table" }]);
    expect((await suggest("SELECT * FROM orders"))[0]).toBe("orders");
  });

  it("keeps metadata and local DDL from other schemas out of an explicitly qualified lookup", async () => {
    const { list, suggest } = editor("postgres", [{ name: "archived_logs", schema: "public", type: "table" }]);
    list.mockResolvedValue([{ name: "archived_events", schema: "archive", type: "table" }]);
    expect(await suggest("CREATE TABLE public.archived_data(id int); SELECT * FROM audit.archived")).toEqual([]);
    expect(list.mock.calls.map((c) => [c[4], c[5]])).toEqual([["audit", false]]);
  });

  it("keeps local matches when the remote lookup fails", async () => {
    const { list, suggest } = editor("mysql", [{ name: "orders", type: "table" }]);
    list.mockRejectedValue(new Error("offline"));
    expect(await suggest("SELECT * FROM ord")).toEqual(["orders"]);
  });
});

describe("unscoped and interactive table completion (#17168)", () => {
  it.each(["sqlserver", "postgres"] as const)("qualifies unique external tables when no %s schema is selected", async (dialect) => {
    const { props, settings, list, accept } = editor(dialect);
    props.schema = undefined;
    list.mockResolvedValue([{ name: "archived_orders", type: "table", schema: "archive" }]);
    expect(await accept("SELECT * FROM archi")).toBe("SELECT * FROM archive.archived_orders");
    expect(await accept("SELECT * FROM archive.archi")).toBe("SELECT * FROM archive.archived_orders");
    settings.tableCompletionSchemaQualification = "never";
    expect(await accept("SELECT * FROM archi")).toBe("SELECT * FROM archived_orders");
  });

  it("preserves collision mode for the selected SQL Server schema", async () => {
    const { list, accept } = editor("sqlserver");
    list.mockResolvedValue([{ name: "orders", type: "table", schema: "dbo" }]);
    expect(await accept("SELECT * FROM ord")).toBe("SELECT * FROM orders");
  });

  it("immediately shows local matches and refreshes once after typing stops", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    try {
      const { list, completion, view, runtime } = editor("mysql", [{ name: "orders", type: "table" }], [], 150);
      list.mockResolvedValue([{ name: "orders_remote", type: "table" }]);
      runtime.codeMirrorCompletionStatus = () => "active";
      runtime.codeMirrorStartCompletion = vi.fn(() => true);
      for (const prefix of ["or", "ord", "orde"]) {
        const sql = "SELECT * FROM " + prefix;
        const state = EditorState.create({ doc: sql, selection: { anchor: sql.length } });
        view.value = { state } as EditorView;
        const local = vi.fn();
        void completion.provideSqlCompletions(new CompletionContext(state, sql.length, false)).then(local);
        await vi.advanceTimersByTimeAsync(0);
        expect(local).toHaveBeenCalledWith(expect.objectContaining({ options: expect.arrayContaining([expect.objectContaining({ label: "orders" })]) }));
        await vi.advanceTimersByTimeAsync(60);
        expect(list).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(89);
      expect(list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(list.mock.calls.map((call) => call[2])).toEqual(["orde"]);
      expect(runtime.codeMirrorStartCompletion).toHaveBeenCalledOnce();
      const state = view.value!.state;
      const updated = await completion.provideSqlCompletions(new CompletionContext(state, state.doc.length, true));
      expect(
        updated?.options
          .filter((i) => i.type === "table")
          .map((i) => i.label)
          .sort(),
      ).toEqual(["orders", "orders_remote"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(list).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the loading indicator on the latest queued prefix and clears it on invalidation", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    try {
      const { list, completion, view, runtime } = editor("mysql", [{ name: "orders", type: "table" }], [], 150);
      runtime.codeMirrorCompletionStatus = () => "active";
      runtime.codeMirrorStartCompletion = vi.fn(() => true);
      list.mockImplementation(async (_id, _database, prefix) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return [{ name: prefix + "_remote", type: "table" }];
      });

      for (const prefix of ["or", "ord", "orde"]) {
        const sql = "SELECT * FROM " + prefix;
        const state = EditorState.create({ doc: sql, selection: { anchor: sql.length } });
        view.value = { state } as EditorView;
        const local = await completion.provideSqlCompletions(new CompletionContext(state, sql.length, false));
        expect(local?.options.some((option) => option.label === "orders")).toBe(true);
        expect(completion.getAsyncLoadingKind()).toBeNull();
        await vi.advanceTimersByTimeAsync(150);
        expect(completion.getAsyncLoadingKind()).toBe("tables");
      }
      expect(list.mock.calls.map((call) => call[2])).toEqual(["or"]);
      await vi.advanceTimersByTimeAsync(101);
      expect(list.mock.calls.map((call) => call[2])).toEqual(["or", "orde"]);
      expect(completion.getAsyncLoadingKind()).toBe("tables");
      completion.invalidateRequests();
      expect(completion.getAsyncLoadingKind()).toBeNull();
      await vi.advanceTimersByTimeAsync(500);
      expect(runtime.codeMirrorStartCompletion).not.toHaveBeenCalled();
      expect(completion.getAsyncLoadingKind()).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("skips a scheduled lookup when the cursor moves before the next completion request", async () => {
    vi.useFakeTimers();
    try {
      const { list, completion, view, runtime } = editor("mysql", [{ name: "orders", type: "table" }], [], 150);
      runtime.codeMirrorCompletionStatus = () => "active";
      runtime.codeMirrorStartCompletion = vi.fn(() => true);
      const doc = "SELECT * FROM ord";
      const state = EditorState.create({ doc, selection: { anchor: doc.length } });
      view.value = { state } as EditorView;
      const local = vi.fn();
      void completion.provideSqlCompletions(new CompletionContext(state, doc.length, false)).then(local);
      await vi.advanceTimersByTimeAsync(0);
      expect(local).toHaveBeenCalledOnce();
      view.value = { state: state.update({ selection: { anchor: 0 } }).state } as EditorView;
      await vi.advanceTimersByTimeAsync(300);
      expect(list).not.toHaveBeenCalled();
      expect(runtime.codeMirrorStartCompletion).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sqlCompletionEnabled toggle (#16764)", () => {
  it("short-circuits completion providers, deferred triggers, analysis, and manual triggers when disabled", async () => {
    vi.useFakeTimers();
    try {
      const { list, settings, completion, analyze, view, runtime } = editor("mysql", [{ name: "orders", type: "table" }]);
      const startCompletion = vi.fn(() => true);
      runtime.codeMirrorStartCompletion = startCompletion;
      settings.sqlCompletionEnabled = false;

      const sql = "SELECT * FROM ord";
      const state = EditorState.create({ doc: sql, selection: { anchor: sql.length } });
      view.value = { state, compositionStarted: false, composing: false } as unknown as EditorView;

      expect(await completion.provideSqlCompletions(new CompletionContext(state, sql.length, false))).toBeNull();
      expect(await completion.provideSqlCompletions(new CompletionContext(state, sql.length, true))).toBeNull();
      expect(await completion.shouldTriggerSqlCompletionForPosition(sql, sql.length)).toBe(false);
      expect(completion.triggerSqlCompletion(view.value)).toBe(false);

      completion.scheduleDeferredCompletionTrigger(view.value, "d", "");
      await vi.advanceTimersByTimeAsync(500);

      expect(analyze).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(startCompletion).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards a scheduled trigger when completion is disabled and re-enabled before the delay", async () => {
    vi.useFakeTimers();
    try {
      const { settings, completion, analyze, cancelAnalysis, view, runtime } = editor("mysql", [{ name: "orders", type: "table" }]);
      settings.completionAutoActivationDelayMs = 100;
      const startCompletion = vi.fn(() => true);
      runtime.codeMirrorStartCompletion = startCompletion;

      const sql = "SELECT * FROM ord";
      const state = EditorState.create({ doc: sql, selection: { anchor: sql.length } });
      view.value = { state, compositionStarted: false, composing: false } as unknown as EditorView;

      completion.scheduleDeferredCompletionTrigger(view.value, "d", "");
      await vi.advanceTimersByTimeAsync(50);

      settings.sqlCompletionEnabled = false;
      completion.invalidateRequests();
      settings.sqlCompletionEnabled = true;
      await vi.advanceTimersByTimeAsync(200);

      expect(cancelAnalysis).toHaveBeenCalledOnce();
      expect(analyze).not.toHaveBeenCalled();
      expect(startCompletion).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("default-owner table completion (#7611)", () => {
  const current = { name: "CUSTOMER_INFO", schema: "AA", type: "table" as const, applyName: "CUSTOMER_INFO" };
  const other = { name: "CUSTOMER_INFO", schema: "BB", type: "table" as const, applyName: "BB.CUSTOMER_INFO" };
  const unique = { name: "CUSTOMER_EXTRA", schema: "BB", type: "table" as const, applyName: "BB.CUSTOMER_EXTRA" };

  it.each(["oracle", "oceanbase-oracle"] as const)("retains the default %s owner on an unqualified name across cached and remote hits", async (type) => {
    const { list, suggest, accept } = editor(type, [other, unique], [], 0, "AA");
    list.mockResolvedValue([current]);
    expect((await suggest("SELECT * FROM customer")).sort()).toEqual(["CUSTOMER_EXTRA", "CUSTOMER_INFO"]);
    expect(await accept("SELECT * FROM customer_i")).toBe("SELECT * FROM CUSTOMER_INFO");
    expect(await accept("SELECT * FROM customer_e")).toBe("SELECT * FROM BB.CUSTOMER_EXTRA");
  });

  it("still offers explicitly qualified tables and preserves global suggestions outside the connection default", async () => {
    const { list, suggest, accept, props } = editor("oracle", [current, other], [], 0, "AA");
    list.mockResolvedValue([current, other]);
    expect(await accept("SELECT * FROM BB.customer")).toBe("SELECT * FROM BB.CUSTOMER_INFO");
    props.schema = "BB";
    expect(await suggest("SELECT * FROM customer")).toEqual(["CUSTOMER_INFO", "CUSTOMER_INFO"]);
    expect(await editor("oracle", [other, current]).suggest("SELECT * FROM customer")).toEqual(["CUSTOMER_INFO", "CUSTOMER_INFO"]);
  });

  it("keeps other owners available when the default has no exact match", async () => {
    const { list, suggest } = editor("oracle", [other], [], 0, "AA");
    list.mockResolvedValue([{ ...other, schema: "CC", applyName: "CC.CUSTOMER_INFO" }]);
    expect(await suggest("SELECT * FROM customer")).toEqual(["CUSTOMER_INFO", "CUSTOMER_INFO"]);
  });

  it("retains a cached default match even when other owners have filled the global page", async () => {
    const hits = Array.from({ length: 200 }, (_, i) => ({ ...other, schema: "B" + i, applyName: "B" + i + ".CUSTOMER_INFO" }));
    const { list, connectionStore, accept } = editor("oracle", hits, [], 0, "AA");
    vi.spyOn(connectionStore, "lookupLocalCompletionTables").mockImplementation((_id, _db, _prefix, _limit, owner) => (owner === "AA" ? [current] : hits));
    list.mockResolvedValue(hits);
    expect(await accept("SELECT * FROM customer_i")).toBe("SELECT * FROM CUSTOMER_INFO");
    expect(list).toHaveBeenCalledOnce();
  });

  it.each([
    ["aa", "AA", "AA"],
    ["AA", "AA", "aa"],
    ["AA", "aa", "AA"],
  ])("matches an unquoted default %s to active %s and metadata %s", async (configured, active, owner) => {
    const { suggest, props } = editor("oracle", [{ ...current, schema: owner }, other], [], 0, configured);
    props.schema = active;
    expect(await suggest("SELECT * FROM customer")).toEqual(["CUSTOMER_INFO"]);
  });

  it("preserves case when a schema is explicitly quoted", async () => {
    const { suggest } = editor("oracle", [current, { ...other, name: "CUSTOMER_LOWER", schema: "aa", applyName: '"aa".CUSTOMER_LOWER' }], [], 0, "AA");
    expect(await suggest('SELECT * FROM "aa".customer')).toEqual(["CUSTOMER_LOWER"]);
    expect(await suggest('SELECT * FROM "AA".customer')).toEqual(["CUSTOMER_INFO"]);
    const named = editor("oracle", [current, other], [], 0, '"aa"');
    named.props.schema = "AA";
    expect(await named.suggest("SELECT * FROM customer")).toHaveLength(2);
  });

  it.each(["cached", "remote", "mixed"])("prefers an exact owner when AA and quoted aa share %s metadata without quote flags", async (origin) => {
    const lower = { ...current, schema: "aa", applyName: '"aa".CUSTOMER_INFO' };
    const local = origin === "cached" ? [lower, current, other] : origin === "mixed" ? [current] : [];
    const { list, suggest, accept } = editor("oracle", local, [], 0, "AA");
    if (origin !== "cached") list.mockResolvedValue(origin === "mixed" ? [lower, other] : [current, lower, other]);
    expect(await suggest("SELECT * FROM customer")).toEqual(["CUSTOMER_INFO"]);
    expect(await accept("SELECT * FROM customer")).toBe("SELECT * FROM CUSTOMER_INFO");
  });
});
