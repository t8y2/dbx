import { CompletionContext, snippetCompletion } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { computed, shallowRef } from "vue";
import { describe, expect, it, vi } from "vitest";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { useQueryEditorCompletion } from "../useQueryEditorCompletion";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";

function editor(databaseType: "mysql" | "postgres" = "mysql") {
  const props = { connectionId: "c", databaseType, database: "db", schema: databaseType === "postgres" ? "public" : undefined, dialect: databaseType };
  const list = vi.fn(async () => []);
  const store = {
    getConfig: () => ({ db_type: databaseType }),
    acquireEditorCompletionCache: createEditorCompletionCachePool().acquire,
    completionCacheRevision: () => 0,
    lookupLocalCompletionTables: () => [],
    lookupLocalCompletionSchemas: () => [],
    lookupLocalCompletionDatabases: () => [],
    lookupLocalCompletionObjects: () => [],
    lookupLocalCompletionColumns: () => [],
    lookupLocalCompletionForeignKeys: () => [],
    listCompletionTables: list,
    refreshCompletionTables: list,
    listCompletionSchemas: async () => [],
    listCompletionDatabases: async () => [],
    refreshCompletionDatabases: async () => [],
    listCompletionObjects: async () => [],
    refreshCompletionSchemas: async () => [],
    refreshCompletionObjects: async () => [],
  };
  type Options = Parameters<typeof useQueryEditorCompletion>[0];
  const connectionStore = store as unknown as Options["connectionStore"];
  const view = shallowRef<EditorView | null>(null);
  const metadata = useQueryEditorCompletionMetadata({ props, view, connectionStore, sqlBehaviorDialect: () => props.dialect, semanticCompletionEnabled: true, maxCompletionTables: 200, onDemandMinPrefix: 2, remoteLatencyBudgetMs: 120 });
  const settings = { completionTriggerMode: "positional", sqlFormatter: {}, excludedCompletionItems: [], snippets: [], tableCompletionSchemaQualification: "collision", generateSqlQuoteIdentifiers: true };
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
    debounceDelayMs: 0,
    triggerDeferDelayMs: 0,
    maxCompletionTables: 200,
    onDemandTableLimit: 20,
    semanticCompletionEnabled: true,
  });
  async function suggest(sql: string, explicit = false) {
    const state = EditorState.create({ doc: sql, selection: { anchor: sql.length } });
    const result = await completion.provideSqlCompletions(new CompletionContext(state, sql.length, explicit));
    return result?.options.map((item) => item.label) ?? [];
  }
  return { suggest };
}

describe("completion after a semicolon-free statement line (#18063)", () => {
  it.each(["show create table `dwd`.`t_dwd`", "select 1", "desc users"])("offers DROP keyword for `dr` on the next line after %s without a semicolon", async (previousLine) => {
    const { suggest } = editor("mysql");
    expect(await suggest(`${previousLine};\ndr`)).toContain("DROP");
    expect(await suggest(`${previousLine}\ndr`)).toContain("DROP");
  });

  it.each(["d", "dr", "dro"])("keeps DROP completion as the prefix evolves to %s", async (prefix) => {
    const { suggest } = editor("mysql");
    expect(await suggest(`show create table t\n${prefix}`, true)).toContain("DROP");
  });

  it("keeps keyword completion when the new statement line is indented", async () => {
    const { suggest } = editor("mysql");
    expect(await suggest("select 1\n  dr")).toContain("DROP");
  });

  it("does not split a multi-line statement when a column keyword prefix appears", async () => {
    const { suggest } = editor("mysql");
    expect(await suggest("select a,\ndescription")).not.toContain("DROP");
    expect(await suggest("select a,\ndr", true)).not.toContain("DROP");
  });
});
