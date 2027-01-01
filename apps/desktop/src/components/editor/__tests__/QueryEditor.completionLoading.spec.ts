// @vitest-environment happy-dom

import { createApp, h, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { startCompletion } from "@codemirror/autocomplete";
import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { buildSqlCompletionThemeRules } from "@/lib/editor/editorThemes";
import { codeMirrorSqlDialect } from "@/lib/database/jdbcDialect";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ColumnInfo, CompletionAssistantRequest, CompletionAssistantResponse } from "@/types/database";

const api = vi.hoisted(() => ({
  checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
  completionAssistantSearch: vi.fn(),
  listTables: vi.fn().mockResolvedValue([]),
  listSchemas: vi.fn().mockResolvedValue(["SAPHANADB"]),
  listCompletionObjects: vi.fn().mockResolvedValue([]),
  getColumns: vi.fn<typeof import("@/lib/backend/api").getColumns>(),
  loadSchemaCache: vi.fn().mockResolvedValue(null),
  saveSchemaCache: vi.fn().mockResolvedValue(undefined),
  listForeignKeys: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    ...api,
    prewarmConnection: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

function columnInfo(name: string, dataType = "NVARCHAR"): ColumnInfo {
  return { name, data_type: dataType, is_nullable: true, is_primary_key: false, column_default: null, extra: null };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  api.completionAssistantSearch.mockReset().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });
  api.listTables.mockReset().mockResolvedValue([]);
  api.listSchemas.mockReset().mockResolvedValue(["SAPHANADB"]);
  api.listCompletionObjects.mockReset().mockResolvedValue([]);
  api.getColumns.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

async function mountSapHanaEditor(
  sql: string,
  cursor = sql.length,
  options: {
    prewarmedTables?: Array<{ name: string; schema: string }>;
    prewarmedColumns?: Array<{ table: string; schema: string; columns: Array<{ name: string; dataType?: string }> }>;
  } = {},
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connectionStore = useConnectionStore();
  connectionStore.connections = [
    {
      id: "hana-1",
      name: "SAP HANA",
      db_type: "saphana",
      database: "",
      host: "localhost",
      port: 30015,
      username: "SYSTEM",
      password: "",
      transport_layers: [],
    },
  ];
  connectionStore.connectedIds.add("hana-1");
  const prewarmedTables = options.prewarmedTables ?? [];
  if (prewarmedTables.length > 0) {
    connectionStore.treeNodes = [
      {
        id: "hana-1",
        label: "SAP HANA",
        type: "connection",
        connectionId: "hana-1",
        children: [
          {
            id: "hana-1:SAPHANADB",
            label: "SAPHANADB",
            type: "schema",
            connectionId: "hana-1",
            database: "",
            schema: "SAPHANADB",
            children: prewarmedTables.map((table) => ({
              id: `hana-1:${table.schema}:${table.name}`,
              label: table.name,
              type: "table" as const,
              connectionId: "hana-1",
              database: "",
              schema: table.schema,
              objectName: table.name,
            })),
          },
        ],
      },
    ];
  }
  for (const entry of options.prewarmedColumns ?? []) {
    api.getColumns.mockResolvedValueOnce(entry.columns.map((column) => columnInfo(column.name, column.dataType)));
    await connectionStore.listCompletionColumns("hana-1", "", entry.table, entry.schema, { tableQuoted: false, schemaQuoted: false });
  }

  const state = reactive({ sql });
  const host = document.createElement("div");
  document.body.append(host);
  const app: App = createApp({
    render: () =>
      h(QueryEditor, {
        modelValue: state.sql,
        tabId: "hana-loading-indicator",
        connectionId: "hana-1",
        database: "",
        schema: undefined,
        databaseType: "saphana",
        dialect: codeMirrorSqlDialect("saphana"),
        autoFocus: false,
        "onUpdate:modelValue": (value: string) => {
          state.sql = value;
        },
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });

  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  view.dispatch({ selection: { anchor: cursor } });
  return { view, host, state };
}

describe("completion popup in-popup async loading indicator (#16950)", () => {
  it("pins the in-popup async loading footer at the bottom of the completion menu", () => {
    const rules = buildSqlCompletionThemeRules();

    expect(rules[".cm-tooltip.cm-tooltip-autocomplete"]).toMatchObject({
      display: "flex",
      flexDirection: "column",
    });
    expect(rules[".cm-completion-popup-loading"]).toMatchObject({
      display: "flex",
      order: "1",
    });
    expect(rules[".cm-completion-loading-spinner"]).toMatchObject({
      animation: "dbx-completion-loading-spin 0.75s linear infinite",
    });
  });

  it("shows a loading-more-tables footer inside an already-open popup and clears it once remote fuzzy tables arrive", async () => {
    const remoteFuzzySearch = deferred<CompletionAssistantResponse>();
    api.completionAssistantSearch.mockImplementation((request: CompletionAssistantRequest) => {
      if (request.object_kinds?.includes("table") && request.mask === "ZMESS") {
        if (request.match_mode === "prefix") {
          return Promise.resolve({ candidates: [], incomplete: false, fallback_used: false });
        }
        return remoteFuzzySearch.promise;
      }
      return Promise.resolve({ candidates: [], incomplete: false, fallback_used: false });
    });

    const { view } = await mountSapHanaEditor("SELECT * FROM saphanadb.zmess", undefined, {
      prewarmedTables: [{ name: "ZMESS_LOCAL_CACHE", schema: "SAPHANADB" }],
    });
    startCompletion(view);

    await vi.waitFor(() => {
      const popup = document.querySelector<HTMLElement>(".cm-tooltip-autocomplete");
      expect(popup).not.toBeNull();
      expect(popup?.textContent).toContain("ZMESS_LOCAL_CACHE");
    });

    await vi.waitFor(
      () => {
        const footer = document.querySelector<HTMLElement>(".cm-tooltip-autocomplete .cm-completion-popup-loading");
        expect(footer).not.toBeNull();
        expect(footer?.getAttribute("role")).toBe("status");
        expect(footer?.textContent).toContain("editor.completion.loadingMoreTables");
        expect(footer?.parentElement?.dataset.dbxCompletionLoading).toBe("tables");
      },
      { timeout: 1000 },
    );

    const footer = document.querySelector<HTMLElement>(".cm-tooltip-autocomplete .cm-completion-popup-loading")!;
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    footer.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT * FROM saphanadb.zmess");

    remoteFuzzySearch.resolve({
      candidates: [
        { name: "ZMESS_LOCAL_CACHE", kind: "table", schema: "SAPHANADB" },
        { name: "ZMEST_MESSAGE", kind: "table", schema: "SAPHANADB" },
      ],
      incomplete: false,
      fallback_used: false,
    });

    await vi.waitFor(
      () => {
        expect(document.querySelector(".cm-tooltip-autocomplete .cm-completion-popup-loading")).toBeNull();
        expect(document.querySelector(".cm-tooltip-autocomplete")?.textContent).toContain("ZMEST_MESSAGE");
      },
      { timeout: 1500 },
    );
  });

  it("shows a loading-more-columns footer when cached columns are visible while joined table columns load asynchronously", async () => {
    const remoteColumns = deferred<ColumnInfo[]>();
    const sql = "SELECT  FROM saphanadb.t_cached a JOIN saphanadb.zmest_message b ON a.id = b.id";
    const { view } = await mountSapHanaEditor(sql, "SELECT ".length, {
      prewarmedColumns: [{ table: "T_CACHED", schema: "SAPHANADB", columns: [{ name: "CLIENT_ID", dataType: "NVARCHAR" }] }],
    });

    api.getColumns.mockImplementation(async (_connectionId, _database, schema, table) => {
      if (schema === "SAPHANADB" && table === "ZMEST_MESSAGE") return remoteColumns.promise;
      return [];
    });

    // Simulate typing `c` so the local column result opens the popup immediately
    // while `ZMEST_MESSAGE` columns continue loading in the background.
    view.dispatch({
      changes: { from: "SELECT ".length, to: "SELECT ".length, insert: "c" },
      selection: { anchor: "SELECT c".length },
      annotations: Transaction.userEvent.of("input.type"),
    });

    await vi.waitFor(
      () => {
        const popup = document.querySelector<HTMLElement>(".cm-tooltip-autocomplete");
        expect(popup).not.toBeNull();
        expect(popup?.textContent).toContain("CLIENT_ID");
      },
      { timeout: 1500 },
    );

    await vi.waitFor(
      () => {
        const footer = document.querySelector<HTMLElement>(".cm-tooltip-autocomplete .cm-completion-popup-loading");
        expect(footer).not.toBeNull();
        expect(footer?.textContent).toContain("editor.completion.loadingMoreColumns");
        expect(footer?.parentElement?.dataset.dbxCompletionLoading).toBe("columns");
      },
      { timeout: 1000 },
    );

    expect(api.getColumns.mock.calls.map((call) => call.slice(2, 4))).toEqual([
      ["SAPHANADB", "T_CACHED"],
      ["SAPHANADB", "ZMEST_MESSAGE"],
    ]);
    remoteColumns.resolve([columnInfo("CREATED_AT", "TIMESTAMP")]);

    await vi.waitFor(
      () => {
        expect(document.querySelector(".cm-tooltip-autocomplete .cm-completion-popup-loading")).toBeNull();
        expect(document.querySelector(".cm-tooltip-autocomplete")?.textContent).toContain("CREATED_AT");
      },
      { timeout: 1500 },
    );
  });

  it("does not flicker the in-popup loading footer when remote completion finishes quickly", async () => {
    api.completionAssistantSearch.mockResolvedValue({
      candidates: [{ name: "ZMEST_MESSAGE", kind: "table", schema: "SAPHANADB" }],
      incomplete: false,
      fallback_used: false,
    });

    const { view } = await mountSapHanaEditor("SELECT * FROM saphanadb.zmess", undefined, {
      prewarmedTables: [{ name: "ZMESS_LOCAL_CACHE", schema: "SAPHANADB" }],
    });
    startCompletion(view);

    await vi.waitFor(() => {
      expect(document.querySelector(".cm-tooltip-autocomplete")?.textContent).toContain("ZMEST_MESSAGE");
    });
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(document.querySelector(".cm-tooltip-autocomplete .cm-completion-popup-loading")).toBeNull();
  });
});
