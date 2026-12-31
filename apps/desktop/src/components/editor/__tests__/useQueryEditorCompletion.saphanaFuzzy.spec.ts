// @vitest-environment happy-dom

import { CompletionContext, insertCompletionText, snippetCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createPinia, setActivePinia } from "pinia";
import { computed, reactive, shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeMirrorSqlDialect } from "@/lib/database/jdbcDialect";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useQueryEditorCompletion } from "../useQueryEditorCompletion";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { QueryEditorProps } from "../queryEditorTypes";
import type { CompletionAssistantRequest } from "@/types/database";

const api = vi.hoisted(() => ({
  checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
  completionAssistantSearch: vi.fn(),
  listTables: vi.fn(),
  listCompletionObjects: vi.fn().mockResolvedValue([]),
  listSchemas: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

type Options = Parameters<typeof useQueryEditorCompletion>[0];
const cleanups: Array<() => void> = [];

beforeEach(() => {
  setActivePinia(createPinia());
  api.completionAssistantSearch.mockReset().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });
  api.listTables.mockReset().mockResolvedValue([]);
  api.listCompletionObjects.mockReset().mockResolvedValue([]);
  api.listSchemas.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createSapHanaCompletion(sql: string) {
  const connectionStore = useConnectionStore();
  connectionStore.connections = [{ id: "hana-1", name: "SAP HANA", db_type: "saphana", database: "", host: "localhost", port: 30015, username: "SYSTEM", password: "", transport_layers: [] }];
  connectionStore.connectedIds.add("hana-1");
  const props = reactive<QueryEditorProps>({ connectionId: "hana-1", database: "", schema: undefined, databaseType: "saphana", dialect: codeMirrorSqlDialect("saphana"), modelValue: sql });
  const parent = document.createElement("div");
  document.body.append(parent);
  const currentView = new EditorView({ parent, state: EditorState.create({ doc: sql, selection: { anchor: sql.length } }) });
  const view = shallowRef<EditorView | null>(currentView);
  const metadata = useQueryEditorCompletionMetadata({ props, view, connectionStore, sqlBehaviorDialect: () => props.dialect, remoteLatencyBudgetMs: 100, maxCompletionTables: 100, onDemandMinPrefix: 2, semanticCompletionEnabled: false });
  const completion = useQueryEditorCompletion({
    props,
    view,
    connectionStore,
    settingsStore: useSettingsStore(),
    sqlDriverProfile: computed(() => undefined),
    t: ((key: string) => key) as Options["t"],
    metadata,
    runtime: { codeMirrorInsertCompletionText: insertCompletionText, codeMirrorSnippetCompletion: snippetCompletion, codeMirrorCompletionStatus: () => null, codeMirrorStartCompletion: null, imeCompositionActive: false },
    batchSelection: {
      clearBatchColumnSelectionSession: () => undefined,
      prepareBatchColumnSelectionSession: () => null,
      isBatchColumnSelectionAction: () => false,
      batchColumnSelectionMarkerForItem: () => undefined,
      cacheBatchColumnSelectionOption: (_marker: unknown, option: unknown) => option,
    } as unknown as Options["batchSelection"],
    isEditorComposing: () => false,
    debounceDelayMs: 1,
    triggerDeferDelayMs: 1,
    maxCompletionTables: 100,
    onDemandTableLimit: 100,
    semanticCompletionEnabled: false,
  });
  cleanups.push(() => {
    completion.invalidateRequests();
    currentView.destroy();
    parent.remove();
  });
  return () => completion.provideSqlCompletions(new CompletionContext(currentView.state, sql.length, true));
}

describe("SAP HANA schema-qualified fuzzy table completion (#16950)", () => {
  it("finds ZMEST_MESSAGE for SELECT * FROM saphanadb.zmess on a cold tab before expanding sidebar", async () => {
    api.listTables.mockImplementation(async (_connectionId: string, _database: string, schema: string, filter?: string) => {
      if (schema === "SAPHANADB" && filter === "ZMESS") {
        return [{ name: "ZMEST_MESSAGE", table_type: "TABLE", comment: "Message queue" }];
      }
      return [];
    });

    const result = await createSapHanaCompletion("SELECT * FROM saphanadb.zmess")();

    expect(result?.options.map((option) => option.label)).toContain("ZMEST_MESSAGE");
    const tableRequests = api.completionAssistantSearch.mock.calls.map(([request]) => request as CompletionAssistantRequest).filter((request) => request.object_kinds?.includes("table"));
    expect(tableRequests.map((request) => ({ schema: request.schema, mask: request.mask, match_mode: request.match_mode }))).toEqual([
      { schema: "SAPHANADB", mask: "ZMESS", match_mode: "prefix" },
      { schema: "SAPHANADB", mask: "ZMESS", match_mode: "contains" },
    ]);
    expect(api.listTables).toHaveBeenCalledWith("hana-1", "", "SAPHANADB", "ZMESS", 300);
  });

  it("does not fire a duplicate lowercase schema lookup after a folded SAP HANA miss", async () => {
    const result = await createSapHanaCompletion("SELECT * FROM saphanadb.missing")();

    expect(result).toBeNull();
    const tableRequests = api.completionAssistantSearch.mock.calls.map(([request]) => request as CompletionAssistantRequest).filter((request) => request.object_kinds?.includes("table"));
    expect(tableRequests.map(({ schema, mask, match_mode }) => ({ schema, mask, match_mode }))).toEqual([
      { schema: "SAPHANADB", mask: "MISSING", match_mode: "prefix" },
      { schema: "SAPHANADB", mask: "MISSING", match_mode: "contains" },
    ]);
    expect(api.listTables.mock.calls.map((call) => call.slice(2, 4))).toEqual([
      ["SAPHANADB", "MISSING"],
      ["SAPHANADB", "MI"],
    ]);
  });
});
