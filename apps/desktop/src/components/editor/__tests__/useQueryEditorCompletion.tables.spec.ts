import { CompletionContext, snippetCompletion } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { computed, shallowRef } from "vue";
import { describe, expect, it, vi } from "vitest";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { useQueryEditorCompletion } from "../useQueryEditorCompletion";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { SqlCompletionTable } from "@/lib/sql/sqlCompletion";

function editor(databaseType: "mysql" | "postgres" | "sqlserver" | "sqlite", local: SqlCompletionTable[] = [], schemas: string[] = []) {
  const schema = databaseType === "postgres" ? "public" : databaseType === "sqlserver" ? "dbo" : undefined;
  const props = { connectionId: "c", databaseType, database: "db", schema, dialect: databaseType === "sqlite" ? ("mysql" as const) : databaseType };
  const list = vi.fn(async (_id: string, _db: string, _prefix: string, _limit: number, _schema?: string, _global?: boolean): Promise<SqlCompletionTable[]> => []);
  const store = {
    getConfig: () => ({ db_type: databaseType }),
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
  const view = shallowRef(null);
  const metadata = useQueryEditorCompletionMetadata({ props, view, connectionStore, sqlBehaviorDialect: () => props.dialect, semanticCompletionEnabled: true, maxCompletionTables: 200, onDemandMinPrefix: 2, remoteLatencyBudgetMs: 120 });
  const settings = { completionTriggerMode: "positional", sqlFormatter: {}, excludedCompletionItems: [], snippets: [], tableCompletionSchemaQualification: "collision", generateSqlQuoteIdentifiers: true };
  const completion = useQueryEditorCompletion({
    props,
    view,
    connectionStore,
    metadata,
    settingsStore: { editorSettings: settings } as unknown as Options["settingsStore"],
    t: ((key: string) => key) as Options["t"],
    sqlDriverProfile: computed(() => undefined),
    runtime: { codeMirrorSnippetCompletion: snippetCompletion, codeMirrorCompletionStatus: null, codeMirrorInsertCompletionText: null, codeMirrorStartCompletion: null, imeCompositionActive: false },
    batchSelection: {
      clearBatchColumnSelectionSession: () => {},
      prepareBatchColumnSelectionSession: () => null,
      isBatchColumnSelectionAction: () => false,
      batchColumnSelectionMarkerForItem: () => undefined,
      cacheBatchColumnSelectionOption: (_key: unknown, option: unknown) => option,
    } as unknown as Options["batchSelection"],
    isEditorComposing: () => false,
    debounceDelayMs: 0,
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
  return { list, suggest, settings, accept };
}

describe("table name completion with partial metadata (#17168)", () => {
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
