// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import { EditorView, showTooltip } from "@codemirror/view";
import { toggleLineComment, undo } from "@codemirror/commands";
import { acceptCompletion, setSelectedCompletion, completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import type { QueryEditorProps } from "../queryEditorTypes";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

async function mountEditor(overrides: Partial<QueryEditorProps> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  settings.editorSettings.showExecutionTargetPicker = false;
  settings.editorSettings.completionTriggerMode = "manual";
  const props = reactive<QueryEditorProps>({ modelValue: "S", connectionId: "language-test", databaseType: "qdrant", dialect: "mysql", autoFocus: false, ...overrides });
  const editor = shallowRef<InstanceType<typeof QueryEditor>>();
  const onExecute = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        ref: editor,
        onExecute,
        "onUpdate:modelValue": (value: string) => {
          props.modelValue = value;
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
  return { editor: editor.value!, view, props, host, onExecute, settings };
}

function expectPlainText(view: EditorView) {
  expect(view.state.facet(language)).toBeNull();
  expect(view.state.languageDataAt("autocomplete", 0)).toEqual([]);
  expect(startCompletion(view)).toBe(false);
  expect(completionStatus(view.state)).toBeNull();
  expect(currentCompletions(view.state)).toEqual([]);
}

async function expectSqlCompletion(view: EditorView) {
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  expect(startCompletion(view)).toBe(true);
  await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
  expect(currentCompletions(view.state).map((option) => option.label)).toEqual(expect.arrayContaining(["SELECT", "SUM", "SUBSTR"]));
}

describe("QueryEditor language capabilities", () => {
  it("keeps MySQL snippets and table names visible with a null schema in cached metadata", async () => {
    const { view, settings, props } = await mountEditor({ databaseType: "mysql", modelValue: "", prefetchCompletion: true });
    const store = useConnectionStore();
    // A saved query can warm the local index with the backend's null schema.
    const tables = [{ name: "orders", schema: null }] as unknown as Awaited<ReturnType<typeof store.listCompletionTables>>;
    vi.spyOn(store, "listCompletionTables").mockResolvedValue(tables);
    vi.spyOn(store, "lookupLocalCompletionTables").mockReturnValue(tables);
    vi.spyOn(store, "refreshCompletionTables").mockResolvedValue(tables);
    vi.spyOn(store, "refreshCompletionSchemas").mockResolvedValue([]);
    vi.spyOn(store, "refreshCompletionDatabases").mockResolvedValue([]);
    vi.spyOn(store, "listCompletionObjects").mockResolvedValue([]);
    settings.editorSettings.completionTriggerMode = "positional";
    props.database = "shop";
    await nextTick();
    await vi.waitFor(() => expect(store.listCompletionTables).toHaveBeenCalled());
    for (const char of "sel") {
      view.dispatch(view.state.replaceSelection(char), { userEvent: "input.type" });
      await vi.waitFor(() => {
        expect(completionStatus(view.state)).toBe("active");
        expect(currentCompletions(view.state)).toContainEqual(expect.objectContaining({ type: "snippet", label: "select *" }));
      });
    }
    view.dispatch(view.state.replaceSelection("ect * from ord"), { userEvent: "input.type" });
    await vi.waitFor(() => expect(currentCompletions(view.state).some((option) => option.label === "orders")).toBe(true));
  });

  it("includes table matches returned before CodeMirror opens the initial list", async () => {
    const { view, settings } = await mountEditor({ databaseType: "mysql", modelValue: "", database: "shop" });
    const store = useConnectionStore();
    const cached = [{ name: "monthly_archive" }];
    const updated = [{ name: "monthly_policy" }, ...cached];
    const lookup = vi.spyOn(store, "lookupLocalCompletionTables").mockReturnValue(cached);
    vi.spyOn(store, "refreshCompletionTables").mockImplementation(async () => {
      lookup.mockReturnValue(updated);
      return updated;
    });
    vi.spyOn(store, "refreshCompletionSchemas").mockResolvedValue([]);
    vi.spyOn(store, "refreshCompletionDatabases").mockResolvedValue([]);
    settings.editorSettings.completionTriggerMode = "positional";
    await nextTick();
    view.dispatch(view.state.replaceSelection("SELECT * FROM monthly"), { userEvent: "input.type" });
    await vi.waitFor(() => expect(currentCompletions(view.state).map((option) => option.label)).toEqual(expect.arrayContaining(["monthly_archive", "monthly_policy"])));
  });

  it("keeps completion closed when Space recases a SQL Server keyword", async () => {
    const sql = "CREATE TABLE users (label INT);\nSELECT * FROM users where";
    const { view, settings } = await mountEditor({ databaseType: "sqlserver", dialect: "sqlserver", modelValue: sql, initialSelection: { anchor: sql.length, head: sql.length } });
    settings.editorSettings.completionTriggerMode = "positional";
    settings.editorSettings.sqlServerSpaceConfirmsCompletion = true;
    settings.editorSettings.sqlFormatter.keywordCase = "upper";
    settings.editorSettings.completionAutoActivationDelayMs = 0;
    await nextTick();
    view.focus();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }));
      expect(view.state.doc.toString()).toBe(sql.replace(/where$/, "WHERE "));
      expect(view.state.selection.main.head).toBe(sql.length + 1);
      await vi.advanceTimersByTimeAsync(500);
      expect(completionStatus(view.state)).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    view.dispatch(view.state.replaceSelection("exis"), { userEvent: "input.type" });
    await vi.waitFor(() => expect(currentCompletions(view.state).some((option) => /^exists\b/i.test(option.label))).toBe(true));
  });

  it("updates MyBatis highlighting when parameter substitution settings change", async () => {
    const sql = "SELECT 1 WHERE htm = #{packetCode} AND 1 = 1\nORDER BY htm";
    const { editor, view, settings, onExecute } = await mountEditor({ modelValue: sql, databaseType: "mysql", dialect: "mysql" });
    const parameterPosition = sql.indexOf("#{") + 2;
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(parameterPosition, 1).name).toBe("SqlParameter");
    settings.updateEditorSettings({ sqlVariableSyntaxOverrides: { mysql: { mybatis: false } } });
    await nextTick();
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(parameterPosition, 1).name).toBe("LineComment");
    settings.updateEditorSettings({ sqlVariableSyntaxOverrides: {} });
    await nextTick();
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(parameterPosition, 1).name).toBe("SqlParameter");
    settings.updateEditorSettings({ sqlVariableSubstitutionEnabled: false });
    await nextTick();
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(parameterPosition, 1).name).toBe("LineComment");
    settings.updateEditorSettings({ sqlVariableSubstitutionEnabled: true });
    await nextTick();
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(parameterPosition, 1).name).toBe("SqlParameter");
    expect(view.state.doc.toString()).toBe(sql);
    expect(editor.requestExecuteAll({ bypassPicker: true })).toBe(true);
    expect(onExecute.mock.calls[0][0].fullSql).toBe(sql);
  });

  it("contrasts next-statement SQL completion with MyBatis parameter syntax enabled vs disabled (#16436)", async () => {
    const sql = "CREATE TABLE users (id INT, seller_id INT);\nSELECT * FROM users WHERE id = #{id};\nsel";
    const placeholderPos = sql.indexOf("#{id}") + 2;
    const { view, settings } = await mountEditor({
      modelValue: sql,
      databaseType: "mysql",
      dialect: "mysql",
      initialSelection: { anchor: sql.length, head: sql.length },
    });

    // Enabled (default): #{id} is highlighted as a parameter and ';' terminates the previous SQL.
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(placeholderPos, 1).name).toBe("SqlParameter");
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    const enabledLabels = currentCompletions(view.state).map((option) => option.label);
    expect(enabledLabels).toContain("SELECT");
    expect(enabledLabels).toContain("select *");
    expect(enabledLabels).not.toContain("seller_id");

    // Disabled via per-dialect MyBatis toggle: on the exact same document, #{id}; reverts to a MySQL
    // '#' comment line so moving the cursor to `sel` keeps `users` in scope.
    settings.updateEditorSettings({ sqlVariableSyntaxOverrides: { mysql: { mybatis: false } } });
    await nextTick();
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(placeholderPos, 1).name).toBe("LineComment");
    view.dispatch({ selection: { anchor: sql.length } });
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(currentCompletions(view.state).map((option) => option.label)).toContain("seller_id"));
    expect(currentCompletions(view.state).map((option) => option.label)).not.toContain("select *");

    // Re-enabled: next-statement completion returns to SQL templates/keywords without leaking columns.
    settings.updateEditorSettings({ sqlVariableSyntaxOverrides: {} });
    await nextTick();
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(placeholderPos, 1).name).toBe("SqlParameter");
    view.dispatch({ selection: { anchor: sql.length } });
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => {
      const restoredLabels = currentCompletions(view.state).map((option) => option.label);
      expect(restoredLabels).toContain("SELECT");
      expect(restoredLabels).toContain("select *");
      expect(restoredLabels).not.toContain("seller_id");
    });

    // Disabled globally: #{id}; again behaves as a standard MySQL '#' comment line.
    settings.updateEditorSettings({ sqlVariableSubstitutionEnabled: false });
    await nextTick();
    ensureSyntaxTree(view.state, sql.length, 1000);
    expect(syntaxTree(view.state).resolveInner(placeholderPos, 1).name).toBe("LineComment");
    view.dispatch({ selection: { anchor: sql.length } });
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(currentCompletions(view.state).map((option) => option.label)).toContain("seller_id"));
  });
  it.each([
    ["p_", "p_input"],
    ["v_", "v_local"],
  ])("completes and inserts MySQL routine value %s (#12293)", async (prefix, expected) => {
    const sql = `CREATE PROCEDURE p(IN p_input INT)\nBEGIN\nDECLARE v_local INT;\nSELECT ${prefix}`;
    const { view } = await mountEditor({ databaseType: "mysql", modelValue: sql, initialSelection: { anchor: sql.length, head: sql.length } });
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    expect(currentCompletions(view.state)[0]?.label).toBe(expected);
    view.dispatch({ effects: setSelectedCompletion(0) });
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    expect(view.state.doc.toString()).toBe(sql.slice(0, -prefix.length) + expected);
  });

  it("does not install SQL grammar or expose SQL completions for Qdrant", async () => {
    const { view } = await mountEditor();
    expectPlainText(view);
  });

  it("does not offer SQL function signatures for Qdrant", async () => {
    const { view } = await mountEditor({ modelValue: "SELECT SUM(", initialSelection: { anchor: 11, head: 11 } });
    expect(view.state.facet(showTooltip).filter(Boolean)).toEqual([]);
  });

  it.each(["mysql", "postgres", "jdbc", undefined] as const)("preserves SQL grammar and completion for %s", async (databaseType) => {
    const { view, props } = await mountEditor({ databaseType, dialect: databaseType === "postgres" ? "postgres" : "mysql" });
    expect(view.state.facet(language)).not.toBeNull();
    expect(view.state.languageDataAt("autocomplete", 0)).not.toEqual([]);
    await expectSqlCompletion(view);
    props.modelValue = "SELECT SUM(";
    await nextTick();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(syntaxTree(view.state).resolveInner(3).name).toBe("Keyword");
    expect(view.state.facet(showTooltip).filter(Boolean)).not.toEqual([]);
  });

  it("clears active SQL completion on a connection type change and restores it on return", async () => {
    const { view, props, host } = await mountEditor({ databaseType: "mysql" });
    await expectSqlCompletion(view);
    props.databaseType = "qdrant";
    await nextTick();
    expectPlainText(view);
    expect(view.state.doc.toString()).toBe("S");
    props.databaseType = "mysql";
    await nextTick();
    await expectSqlCompletion(view);
    expect(host.querySelector(".cm-editor")).toBe(view.dom);
  });

  it("keeps the Qdrant language gate when cached editor tabs are restored", async () => {
    const { view, props } = await mountEditor({ tabId: "qdrant-tab" });
    expectPlainText(view);
    props.tabId = "sql-tab";
    props.databaseType = "mysql";
    await nextTick();
    await expectSqlCompletion(view);
    props.tabId = "qdrant-tab";
    props.databaseType = "qdrant";
    await nextTick();
    expectPlainText(view);
  });

  it("reconfigures a cached SQL tab reassigned to Qdrant even when the active database type stays the same", async () => {
    const { view, props } = await mountEditor({ tabId: "reassigned-tab", databaseType: "mysql" });
    await expectSqlCompletion(view);
    props.tabId = "qdrant-tab";
    props.databaseType = "qdrant";
    await nextTick();
    expectPlainText(view);
    props.tabId = "reassigned-tab";
    await nextTick();
    expectPlainText(view);
  });

  it("keeps SQL completion disabled after completion settings change", async () => {
    const { view, settings } = await mountEditor();
    settings.editorSettings.selectFirstCompletionOnOpen = !settings.editorSettings.selectFirstCompletionOnOpen;
    await nextTick();
    expectPlainText(view);
  });

  it("preserves MongoDB shell comments when switching from Qdrant", async () => {
    const { view, props } = await mountEditor({ modelValue: "db.items.find({})" });
    props.databaseType = "mongodb";
    await nextTick();
    expect(toggleLineComment(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("// db.items.find({})");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("db.items.find({})");
  });

  it.each([false, true])("preserves Qdrant clipboard input and read-only behavior (readOnly: %s)", async (readOnly) => {
    const { view } = await mountEditor({ modelValue: "", readOnly });
    const request = '{"collection":"items","limit":10}';
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? request : ""), files: [] } });
    view.contentDOM.dispatchEvent(event);
    await nextTick();
    expect(view.state.doc.toString()).toBe(readOnly ? "" : request);
    expectPlainText(view);
  });

  it("preserves JSON editing, comments, undo, selection and execution for Qdrant", async () => {
    const request = '{"collection":"items","limit":10}';
    const { view, editor, onExecute } = await mountEditor({ modelValue: request });
    const limit = request.indexOf("10");
    view.dispatch({ changes: { from: limit, to: limit + 2, insert: "20" }, userEvent: "input" });
    expect(view.state.doc.toString()).toBe(request.replace("10", "20"));
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(request);
    expect(toggleLineComment(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(`-- ${request}`);
    expect(undo(view)).toBe(true);
    view.dispatch({ selection: { anchor: 0, head: request.length } });
    expect(editor.captureExecutionSnapshot()?.selectedSql).toBe(request);
    expect(editor.requestExecute({ bypassPicker: true })).toBe(true);
    expect(onExecute.mock.lastCall?.[0].selectedSql).toBe(request);
    expect(view.state.doc.toString()).toBe(request);
  });
});
