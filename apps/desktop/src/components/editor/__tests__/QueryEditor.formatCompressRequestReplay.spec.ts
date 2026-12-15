// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive } from "vue";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSettingsStore } from "@/stores/settingsStore";

import QueryEditor from "@/components/editor/QueryEditor.vue";
import { compressSqlText, formatSqlForEditing, formatSqlText, type SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import type { SqlFormatErrorDetail } from "@/lib/sql/sqlFormatError";
import { DEFAULT_SQL_FORMATTER_SETTINGS } from "@/lib/sql/sqlFormatterConfig";
import type { DatabaseType } from "@/types/database";

const mocks = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));

// The request ids are per-kind global counters in App.vue, so ids keep
// increasing for the lifetime of the process. The module-scope replay cursor in
// QueryEditor.vue survives across the editor mounts in this file, so every test
// must advance its ids monotonically (never reuse a smaller id) to mirror the
// production counter.
//
// The sample is long enough that formatting cannot collapse it onto one line:
// the default style joins a statement that fits onto one line, and the replay
// assertions below need a multi-line result.
const ORIGINAL_SQL = "select id, name, email, status, created_at, updated_at, tenant_id\nfrom users\nwhere status = 'active'\nand tenant_id = 42\nand deleted_at is null";
const COMPRESSED_SQL = compressSqlText(ORIGINAL_SQL, "mysql");
const FORMATTED_SQL = await formatSqlForEditing(COMPRESSED_SQL, "mysql", DEFAULT_SQL_FORMATTER_SETTINGS);

const cleanups: Array<() => void> = [];

type EditorState = {
  tabId: string;
  modelValue: string;
  formatRequestId: number | undefined;
  compressRequestId: number | undefined;
  keywordCaseRequestId: number | undefined;
  keywordCaseRequestMode: "upper" | "lower" | undefined;
};

const WAIT = { timeout: 5000, interval: 20 };

function mountEditor(initial: {
  modelValue: string;
  tabId: string;
  databaseType?: DatabaseType;
  formatDialect?: SqlFormatDialect;
  formatterSettings?: typeof DEFAULT_SQL_FORMATTER_SETTINGS;
  formatRequestId?: number;
  compressRequestId?: number;
  keywordCaseRequestId?: number;
  keywordCaseRequestMode?: "upper" | "lower";
}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore(pinia);
  if (initial.formatterSettings) settings.editorSettings.sqlFormatter = initial.formatterSettings;
  const state = reactive<EditorState>({
    tabId: initial.tabId,
    modelValue: initial.modelValue,
    formatRequestId: initial.formatRequestId,
    compressRequestId: initial.compressRequestId,
    keywordCaseRequestId: initial.keywordCaseRequestId,
    keywordCaseRequestMode: initial.keywordCaseRequestMode,
  });
  const emits: string[] = [];
  const formatErrors: string[] = [];
  const formatErrorDetails: Array<SqlFormatErrorDetail | undefined> = [];
  const root = defineComponent({
    setup: () => () =>
      h(QueryEditor, {
        modelValue: state.modelValue,
        tabId: state.tabId,
        databaseType: initial.databaseType ?? "mysql",
        dialect: initial.formatDialect ?? "mysql",
        formatDialect: initial.formatDialect ?? "mysql",
        autoFocus: false,
        formatRequestId: state.formatRequestId,
        compressRequestId: state.compressRequestId,
        keywordCaseRequestId: state.keywordCaseRequestId,
        keywordCaseRequestMode: state.keywordCaseRequestMode,
        "onUpdate:modelValue": (value: string) => {
          emits.push(value);
          // Mirror the app: App.vue writes the emitted text back into the tab
          // store, so the modelValue prop follows the editor document.
          state.modelValue = value;
        },
        onFormatError: (message: string, detail?: SqlFormatErrorDetail) => {
          formatErrors.push(message);
          formatErrorDetails.push(detail);
        },
      }),
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(root);
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  return { state, emits, formatErrors, formatErrorDetails, host, settings, unmount: () => app.unmount() };
}

async function waitForEditor(host: HTMLElement) {
  await vi.waitFor(() => {
    expect(host.querySelector(".cm-editor")).not.toBeNull();
  }, WAIT);
}

// Flush the watcher queue, the microtask queue and the timers the editor uses
// for its async format path in one go.
async function settle() {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("QueryEditor format/compress request replay", () => {
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    mocks.toast.mockClear();
  });

  it("does not replay the stale compress/format requests when the ids re-arm after a tab switch", async () => {
    // Preconditions: the sample must be recompressible and format must produce
    // a distinct multi-line document, otherwise the replay would be a no-op.
    expect(COMPRESSED_SQL).not.toBe(ORIGINAL_SQL);
    expect(FORMATTED_SQL).not.toBe(COMPRESSED_SQL);
    expect(FORMATTED_SQL).toContain("\n");

    const { state, emits, host } = mountEditor({ modelValue: ORIGINAL_SQL, tabId: "tab-a" });
    await waitForEditor(host);

    // Toolbar compress, then toolbar format, on the active tab.
    state.compressRequestId = 1;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(COMPRESSED_SQL), WAIT);

    state.formatRequestId = 1;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(FORMATTED_SQL), WAIT);

    // Switch to another SQL file: ContentArea gates the inactive tab's request
    // props back to undefined on the same reused editor instance.
    state.tabId = "tab-b";
    state.formatRequestId = undefined;
    state.compressRequestId = undefined;
    await settle();

    // Switch back: the same stale ids re-arm, which is the replay trigger.
    state.tabId = "tab-a";
    state.formatRequestId = 1;
    state.compressRequestId = 1;
    await settle();
    await settle();

    // The replayed compress must not undo the user's later format.
    expect(emits.at(-1)).toBe(FORMATTED_SQL);
  });

  it("still applies a genuinely new request id", async () => {
    const { state, emits, host } = mountEditor({ modelValue: ORIGINAL_SQL, tabId: "tab-a" });
    await waitForEditor(host);

    state.compressRequestId = 2;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(COMPRESSED_SQL), WAIT);

    state.formatRequestId = 2;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(FORMATTED_SQL), WAIT);
  });

  it("does not replay a stale id on a fresh mount", async () => {
    const first = mountEditor({ modelValue: ORIGINAL_SQL, tabId: "tab-a" });
    await waitForEditor(first.host);

    first.state.formatRequestId = 3;
    await vi.waitFor(() => expect(first.emits.at(-1)).toBe(FORMATTED_SQL), WAIT);
    first.unmount();

    // Data-page remount path: a new editor instance mounts while the global
    // request still holds the stale id for this tab.
    const second = mountEditor({ modelValue: COMPRESSED_SQL, tabId: "tab-a", formatRequestId: 3, compressRequestId: 3 });
    await waitForEditor(second.host);
    await settle();
    await settle();

    expect(second.emits).toEqual([]);
  });

  it("keeps the whole-document format caret on its original SQL token", async () => {
    const { state, emits, host } = mountEditor({ modelValue: COMPRESSED_SQL, tabId: "tab-a" });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    const caret = COMPRESSED_SQL.lastIndexOf("tenant_id") + 4;
    editorView.dispatch({ selection: { anchor: caret } });

    state.formatRequestId = 4;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(FORMATTED_SQL), WAIT);

    expect(editorView.state.selection.main.head).toBe(FORMATTED_SQL.lastIndexOf("tenant_id") + 4);
    expect(editorView.state.selection.main.head).toBeLessThan(editorView.state.doc.length);
    expect(undo(editorView)).toBe(true);
    expect(editorView.state.doc.toString()).toBe(COMPRESSED_SQL);
    expect(editorView.state.selection.main.head).toBe(caret);
    expect(undo(editorView)).toBe(false);
  });

  it("reports the parse failure instead of silently formatting nothing", async () => {
    const source = "SELECT 1 .";
    const { state, emits, formatErrors, host } = mountEditor({ modelValue: source, tabId: "tab-a" });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    const caret = source.indexOf("1");
    editorView.dispatch({ selection: { anchor: caret } });

    state.formatRequestId = 5;
    // The formatter cannot parse the statement, so the command must say so
    // rather than return the source and leave the editor looking untouched.
    await vi.waitFor(() => expect(formatErrors).toHaveLength(1), WAIT);

    expect(formatErrors[0]).toContain("Parse error");
    expect(emits).toEqual([]);
    expect(editorView.state.doc.toString()).toBe(source);
    expect(editorView.state.selection.main.head).toBe(caret);
  });

  it("reports custom-rule fallback even when a procedure block already matches the base output", async () => {
    const procedure =
      "create or replace function department_label(p_id number) return varchar2 is\n  v_id number;\n  v_name varchar2(100);\nbegin\n  select deptno,dname into v_id,v_name from dept where deptno=p_id and loc='Boston';\n  v_name := trim(v_name);\n  return v_name;\nexception when no_data_found then return 'unknown';\nend;";
    const settings = { ...DEFAULT_SQL_FORMATTER_SETTINGS, layoutStyle: "classic" as const };
    const baseFormatted = await formatSqlText(procedure, "oracle", settings);
    const diagnostics: string[] = [];
    expect(await formatSqlText(baseFormatted, "oracle", { ...settings, customRulesEnabled: true }, (value) => diagnostics.push(value))).toBe(baseFormatted);
    expect(diagnostics).toEqual(["custom-rules-fallback"]);

    const mounted = mountEditor({ modelValue: baseFormatted, tabId: "procedure-fallback", databaseType: "oracle", formatDialect: "oracle", formatterSettings: { ...settings, customRulesEnabled: true } });
    await waitForEditor(mounted.host);

    mounted.state.formatRequestId = 15;
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("settings.sqlFormatterFallbackNotice", 4000), WAIT);
    expect(mounted.emits).toEqual([]);
    expect(EditorView.findFromDOM(mounted.host.querySelector(".cm-editor") as HTMLElement)!.state.doc.toString()).toBe(baseFormatted);
  });

  it.each([
    ["forward", 0, COMPRESSED_SQL.length, 0, FORMATTED_SQL.length, 16],
    ["reverse", COMPRESSED_SQL.length, 0, FORMATTED_SQL.length, 0, 17],
  ] as const)("keeps a %s formatted SQL selection complete and in its original direction", async (_direction, anchor, head, expectedAnchor, expectedHead, requestId) => {
    const { state, emits, host } = mountEditor({ modelValue: COMPRESSED_SQL, tabId: "tab-a" });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    editorView.dispatch({ selection: { anchor, head } });

    state.formatRequestId = requestId;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(FORMATTED_SQL), WAIT);

    expect(editorView.state.selection.main.anchor).toBe(expectedAnchor);
    expect(editorView.state.selection.main.head).toBe(expectedHead);
  });

  it.each([
    {
      name: "Mongo shell",
      databaseType: "mongodb",
      source: 'db.items.find({name:"Ada",age:42});',
      formatted: 'db.items.find({\n  name: "Ada",\n  age: 42\n});',
      requestId: 18,
    },
    {
      name: "Elasticsearch request",
      databaseType: "elasticsearch",
      source: 'GET /items/_search {"query":{"match_all":{}}}',
      formatted: 'GET /items/_search\n{\n  "query": {\n    "match_all": {}\n  }\n}',
      requestId: 19,
    },
    {
      name: "JSON",
      databaseType: "mysql",
      source: '{"name":"Ada","items":[1,2]}',
      formatted: '{\n  "name": "Ada",\n  "items": [\n    1,\n    2\n  ]\n}',
      requestId: 20,
    },
    {
      name: "XML",
      databaseType: "mysql",
      source: '<root><item id="1"/><item id="2"/></root>',
      formatted: '<root>\n  <item id="1"/>\n  <item id="2"/>\n</root>',
      requestId: 21,
    },
  ] as const)("keeps the existing whole-document caret behavior for $name formatting", async ({ databaseType, source, formatted, requestId }) => {
    const { state, emits, host } = mountEditor({ modelValue: source, tabId: "tab-a", databaseType });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    editorView.dispatch({ selection: { anchor: Math.floor(source.length / 2) } });

    state.formatRequestId = requestId;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(formatted), WAIT);

    expect(editorView.state.selection.main.anchor).toBe(formatted.length);
    expect(editorView.state.selection.main.head).toBe(formatted.length);
  });

  it("keeps the existing forward full-range selection for non-SQL formatting", async () => {
    const source = '{"name":"Ada","items":[1,2]}';
    const formatted = '{\n  "name": "Ada",\n  "items": [\n    1,\n    2\n  ]\n}';
    const { state, emits, host } = mountEditor({ modelValue: source, tabId: "tab-a" });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    editorView.dispatch({ selection: { anchor: source.length, head: 0 } });

    state.formatRequestId = 22;
    await vi.waitFor(() => expect(emits.at(-1)).toBe(formatted), WAIT);

    expect(editorView.state.selection.main.anchor).toBe(0);
    expect(editorView.state.selection.main.head).toBe(formatted.length);
  });

  it.each([
    ["whole document", false, 23],
    ["full selection", true, 24],
  ] as const)("formats MySQL view CASE/REPLACE calls through the %s toolbar request", async (_name, selectAll, requestId) => {
    const source = "ALTER ALGORITHM=UNDEFINED DEFINER=`root`@`127.0.0.1` SQL SECURITY DEFINER VIEW `v_format_repro` AS SELECT CASE WHEN 1 THEN REPLACE('a','a','b') END AS `结果`;";
    const { state, emits, host } = mountEditor({ modelValue: source, tabId: "mysql-view" });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    editorView.dispatch({ selection: { anchor: 0, head: selectAll ? source.length : 0 } });

    state.formatRequestId = requestId;
    await vi.waitFor(() => expect(emits.at(-1)).toContain("\n"), WAIT);

    expect(editorView.state.doc.toString()).toContain("REPLACE('a', 'a', 'b')");
    expect(editorView.state.doc.toString()).toContain("AS `结果`");
    if (selectAll) {
      expect(editorView.state.selection.main.from).toBe(0);
      expect(editorView.state.selection.main.to).toBe(editorView.state.doc.length);
    }
  });

  it("maps selection format errors back to exact document line and column numbers (#16320)", async () => {
    const source = ["-- header", "SELECT 1;", "SELECT a,", "       b，", "       c", "FROM t;"].join("\n");
    const { state, emits, formatErrors, formatErrorDetails, host } = mountEditor({ modelValue: source, tabId: "tab-selection-error", databaseType: "oracle", formatDialect: "oracle" });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    const selectionFrom = source.indexOf("SELECT a,");
    editorView.dispatch({ selection: { anchor: selectionFrom, head: source.length } });

    state.formatRequestId = 25;
    await vi.waitFor(() => expect(formatErrors).toHaveLength(1), WAIT);

    expect(formatErrorDetails[0]).toMatchObject({
      kind: "unexpected-character",
      token: "，",
      line: 4,
      column: 9,
    });
    expect(emits).toEqual([]);
    expect(editorView.state.doc.toString()).toBe(source);
    expect(editorView.state.selection.main.from).toBe(selectionFrom);
    expect(editorView.state.selection.main.to).toBe(source.length);
  });

  // #11828: the toolbar `a`/`A` button used to only flip the formatter
  // preference, so clicking it left the text untouched and read as broken.
  it("re-cases keywords in place for the whole document", async () => {
    const source = "select id, name from users where status = 'active'";
    const { state, emits, host } = mountEditor({ modelValue: source, tabId: "keyword-case" });
    await waitForEditor(host);

    state.keywordCaseRequestMode = "upper";
    state.keywordCaseRequestId = 1;
    await vi.waitFor(() => expect(emits.at(-1)).toBe("SELECT id, name FROM users WHERE status = 'active'"), WAIT);
  });

  it("re-cases only the selected range when there is a selection", async () => {
    const source = "select a from t";
    const { state, emits, host } = mountEditor({ modelValue: source, tabId: "keyword-case" });
    await waitForEditor(host);
    const editorView = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    const from = source.indexOf("from");
    editorView.dispatch({ selection: { anchor: from, head: from + 4 } });

    state.keywordCaseRequestMode = "upper";
    state.keywordCaseRequestId = 2;
    await vi.waitFor(() => expect(emits.at(-1)).toBe("select a FROM t"), WAIT);
  });

  it("keeps column names and string literals untouched while converting keywords", async () => {
    // `status` / `note` are ordinary identifiers, and the literal's text must
    // survive even though it contains keyword spellings.
    const source = "select status, note from t where note = 'from where'";
    const { state, emits, host } = mountEditor({ modelValue: source, tabId: "keyword-case" });
    await waitForEditor(host);

    state.keywordCaseRequestMode = "upper";
    state.keywordCaseRequestId = 3;
    await vi.waitFor(() => expect(emits.at(-1)).toBe("SELECT status, note FROM t WHERE note = 'from where'"), WAIT);
  });

  it("does not re-case a non-SQL document such as an Elasticsearch request", async () => {
    const source = "GET /_search\n{}";
    const { state, emits, host } = mountEditor({ modelValue: source, tabId: "es", databaseType: "elasticsearch" });
    await waitForEditor(host);

    state.keywordCaseRequestMode = "upper";
    state.keywordCaseRequestId = 4;
    await settle();
    await settle();

    expect(emits).toEqual([]);
  });

  it("does not replay a stale keyword-case request on a fresh mount", async () => {
    const first = mountEditor({ modelValue: "select 1", tabId: "keyword-case" });
    await waitForEditor(first.host);
    first.state.keywordCaseRequestMode = "upper";
    first.state.keywordCaseRequestId = 5;
    await vi.waitFor(() => expect(first.emits.at(-1)).toBe("SELECT 1"), WAIT);
    first.unmount();

    // A remount re-arms the same stale id; the module-scope cursor must consume
    // it instead of converting again.
    const second = mountEditor({ modelValue: "SELECT 1", tabId: "keyword-case", keywordCaseRequestId: 5, keywordCaseRequestMode: "upper" });
    await waitForEditor(second.host);
    await settle();
    await settle();

    expect(second.emits).toEqual([]);
  });
});
