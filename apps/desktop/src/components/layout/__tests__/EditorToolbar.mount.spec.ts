// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/button", () => ({
  Button: {
    name: "ButtonStub",
    template: `<button><slot /></button>`,
  },
}));

vi.mock("@/components/ui/searchable-select", () => ({
  SearchableSelect: {
    name: "SearchableSelectStub",
    props: ["options"],
    template: `<div><slot v-for="option in options" name="option-action" :option="option" :label="option" /></div>`,
  },
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: {
    name: "TooltipStub",
    template: `<span><slot /></span>`,
  },
  TooltipTrigger: {
    name: "TooltipTriggerStub",
    template: `<span><slot /></span>`,
  },
  TooltipContent: {
    name: "TooltipContentStub",
    template: `<span><slot /></span>`,
  },
}));

vi.mock("@/components/ui/TruncatedTextTooltip.vue", () => ({
  default: {
    name: "TruncatedTextTooltipStub",
    template: `<span />`,
  },
}));

vi.mock("@/components/icons/DatabaseIcon.vue", () => ({
  default: {
    name: "DatabaseIconStub",
    template: `<span />`,
  },
}));

vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({
  default: {
    name: "ConnectionTreeSelectStub",
    emits: ["update:open"],
    props: {
      connections: { type: Array, default: () => [] },
      modelValue: { type: String, default: "" },
    },
    data() {
      return { open: false };
    },
    computed: {
      selectedLabel() {
        return this.connections.find((connection: { id: string }) => connection.id === this.modelValue)?.name || this.modelValue;
      },
    },
    methods: {
      toggleOpen() {
        this.open = !this.open;
        this.$emit("update:open", this.open);
      },
    },
    template: `<div data-test="connection-selector"><button type="button" data-test="toggle-connection-picker" @click="toggleOpen" /><slot name="trigger-label" :label="selectedLabel" /></div>`,
  },
}));

vi.mock("@/components/ui/LightTooltip.vue", () => ({
  default: {
    name: "LightTooltipStub",
    props: {
      disabled: { type: Boolean, default: false },
    },
    template: `<div data-test="connection-tooltip" :data-disabled="String(disabled)"><slot /><slot name="content" /></div>`,
  },
}));

vi.mock("@/components/common/ProductionContextBadge.vue", () => ({
  default: {
    name: "ProductionContextBadgeStub",
    template: `<span />`,
  },
}));

const clipboard = vi.hoisted(() => ({ copy: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: clipboard.copy }));
const savedSql = vi.hoisted(() => ({ exportFile: vi.fn() }));
vi.mock("@/lib/savedSql/savedSqlExport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/savedSql/savedSqlExport")>()),
  exportSavedSqlFileContent: savedSql.exportFile,
}));

import { useToast } from "@/composables/useToast";
import EditorToolbar from "../EditorToolbar.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { savedSqlExportFileName } from "@/lib/savedSql/savedSqlExport";
import { resolveExecutableSql, type SqlExecutionSnapshot } from "@/lib/sql/sqlExecutionTarget";
import QueryEditor from "@/components/editor/QueryEditor.vue";
import { EditorView } from "@codemirror/view";

function createHost(): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  return host;
}

describe("EditorToolbar mount contract", () => {
  let pinia: ReturnType<typeof createPinia>;
  let i18n: ReturnType<typeof createI18n>;

  beforeEach(() => {
    clipboard.copy.mockReset().mockResolvedValue(undefined);
    savedSql.exportFile.mockReset().mockResolvedValue("saved");
    document.body.innerHTML = "";
    pinia = createPinia();
    setActivePinia(pinia);
    i18n = createI18n({
      legacy: false,
      locale: "en",
      messages: { en: {} },
    });
  });

  it("copies the current raw database name without switching databases and reports failures", async () => {
    const host = createHost();
    const tab = reactive({ id: "tab-copy", title: "SQL", connectionId: "conn-copy", database: "数据库 with spaces", sql: "", mode: "query", isExecuting: false });
    const onChangeDatabase = vi.fn();
    const app = createApp({ render: () => h(EditorToolbar, { activeTab: tab as never, activeConnection: { id: "conn-copy", name: "Connection", db_type: "mysql" } as never, onChangeDatabase }) });
    app.use(pinia).use(i18n).mount(host);
    await nextTick();
    const button = () => host.querySelector<HTMLButtonElement>("[data-copy-database-name]");
    try {
      expect(button()).not.toBeNull();
      button()!.click();
      await nextTick();
      expect(clipboard.copy).toHaveBeenLastCalledWith("数据库 with spaces");
      expect(onChangeDatabase).not.toHaveBeenCalled();
      expect(useToast().message.value).toBe("connection.copied");
      tab.database = "another_db";
      await nextTick();
      clipboard.copy.mockRejectedValueOnce(new Error("permission denied"));
      button()!.click();
      await nextTick();
      expect(clipboard.copy).toHaveBeenLastCalledWith("another_db");
      expect(useToast().message.value).toBe("grid.copyFailed");
      tab.database = "";
      await nextTick();
      expect(button()).toBeNull();
    } finally {
      app.unmount();
    }
  });

  it.each([
    ["mysql", "CREATE PROCEDURE p() BEGIN SELECT 1; END;"],
    ["postgres", "CREATE PROCEDURE p() LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;"],
    ["sqlserver", "CREATE PROCEDURE dbo.p AS SELECT 1;"],
    ["oracle", "CREATE PROCEDURE p AS BEGIN NULL; END;"],
    ["firebird", "CREATE OR ALTER PROCEDURE P AS BEGIN END;"],
  ])("offers a separate database save action for %s routines", async (dbType, sql) => {
    const store = useConnectionStore();
    store.connections = [{ id: "conn-1", name: "conn", db_type: dbType, color: "" } as never];
    const tab = reactive({ id: "tab-1", title: "SQL", connectionId: "conn-1", database: "db", sql, mode: "query", isExecuting: false, isCancelling: false, isExplaining: false });
    const saveRoutine = vi.fn(),
      saveSql = vi.fn();
    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: tab,
      activeConnection: store.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      onSaveRoutineToDatabase: saveRoutine,
      onSaveSql: saveSql,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const button = host.querySelector<HTMLButtonElement>('[aria-label="toolbar.saveRoutineToDatabase"]')!;
    expect(button).not.toBeNull();
    button.click();
    expect(saveRoutine).toHaveBeenCalledExactlyOnceWith("tab-1");
    expect(saveSql).not.toHaveBeenCalled();
    tab.isExecuting = true;
    await nextTick();
    expect(button.disabled).toBe(true);
    tab.isExecuting = false;
    tab.sql = "SELECT 1;";
    await nextTick();
    expect(host.querySelector('[aria-label="toolbar.saveRoutineToDatabase"]')).toBeNull();
    app.unmount();
    host.remove();
  });

  it.each([
    ["PROCEDURE", "demo.sql"],
    ["FUNCTION", "demo.sql"],
    ["PACKAGE", "demo.sql"],
    ["PACKAGE_BODY", "demo.body.sql"],
  ])("exports the current %s source draft without saving to the database", async (objectType, expectedName) => {
    const sql = "-- unsaved draft\nBEGIN NULL; END;\n";
    const tab = reactive({
      id: "routine",
      title: "demo",
      connectionId: "oracle",
      database: "DB",
      sql: "original SQL",
      mode: "query",
      objectSource: { objectType, schema: "APP", name: "demo", sourceSql: "original SQL" },
      sourceLoad: null as null | object,
    });
    const onSaveRoutineToDatabase = vi.fn();
    const onSaveSql = vi.fn();
    const host = createHost();
    const app = createApp({
      render: () =>
        h(EditorToolbar, {
          activeTab: tab as never,
          activeConnection: { id: "oracle", name: "Test", db_type: "oracle" } as never,
          hasExecutableSql: false,
          executableSqlMayContainDml: false,
          sqlKeywordCase: "preserve",
          databaseRequiredSignal: 0,
          autoCommit: true,
          onSaveRoutineToDatabase,
          onSaveSql,
        }),
    });
    app.use(pinia).use(i18n).mount(host);
    const button = () => host.querySelector<HTMLButtonElement>('[aria-label="toolbar.saveRoutineToFile"]');
    try {
      tab.sql = sql;
      await nextTick();
      expect(button()?.textContent?.trim()).toBe("");
      button()!.click();
      await vi.waitFor(() => expect(savedSql.exportFile).toHaveBeenCalledTimes(1));
      const [content, name] = savedSql.exportFile.mock.calls[0]!;
      expect(content).toBe(sql);
      expect(savedSqlExportFileName(name)).toBe(expectedName);
      expect(onSaveRoutineToDatabase).not.toHaveBeenCalled();
      expect(onSaveSql).not.toHaveBeenCalled();
      if (objectType === "PACKAGE_BODY") {
        useToast().toast("previous notice");
        savedSql.exportFile.mockResolvedValueOnce("cancelled");
        button()!.click();
        await nextTick();
        expect(useToast().message.value).toBe("previous notice");

        savedSql.exportFile.mockRejectedValueOnce(new Error("The selected path is unavailable"));
        button()!.click();
        await vi.waitFor(() => expect(useToast().message.value).toBe("sqlLibrary.exportFailed"));
        expect(tab.sql).toBe(sql);
      }
      tab.sourceLoad = {};
      await nextTick();
      expect(button()?.disabled).toBe(true);
      tab.sourceLoad = null;
      tab.sql = "   ";
      await nextTick();
      expect(button()?.disabled).toBe(true);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("emits toolbarExecute instead of execute when the run button is clicked", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-1",
        name: "conn",
        db_type: "mysql",
        color: "",
      } as never,
    ];

    const host = createHost();
    const onToolbarExecute = vi.fn();
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-1",
        title: "SQL",
        connectionId: "conn-1",
        database: "db",
        sql: "SELECT 1",
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
      onToolbarExecute,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const buttons = host.querySelectorAll("button");
    expect(buttons.length).toBeGreaterThan(0);
    const runButton = buttons[0];
    runButton.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();

    expect(onToolbarExecute).toHaveBeenCalledTimes(1);
    expect(onToolbarExecute.mock.calls[0]?.[0]).toBe("pointer");

    app.unmount();
    host.remove();
  });

  it("preserves editor focus before a pointer runs a script and disables the button during settlement", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-1",
        name: "conn",
        db_type: "mysql",
        color: "",
      } as never,
    ];

    const host = createHost();
    const onToolbarExecuteAll = vi.fn();
    const activeTab = reactive({
      id: "tab-1",
      title: "SQL",
      connectionId: "conn-1",
      database: "db",
      sql: "SELECT 1;\nSELECT 2;",
      mode: "query",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      txnStatus: undefined as "ending" | "unknown" | undefined,
    });
    const app = createApp(EditorToolbar, {
      activeTab,
      activeConnection: connectionStore.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
      onToolbarExecuteAll,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const executeAllButton = host.querySelector<HTMLButtonElement>('button[aria-label="toolbar.executeAllSql"]');
    expect(executeAllButton).not.toBeNull();
    const pointerDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    executeAllButton!.dispatchEvent(pointerDown);
    expect(pointerDown.defaultPrevented).toBe(true);
    executeAllButton!.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();

    expect(onToolbarExecuteAll).toHaveBeenCalledTimes(1);
    expect(onToolbarExecuteAll.mock.calls[0]?.[0]).toBe("pointer");

    activeTab.txnStatus = "ending";
    await nextTick();
    expect(executeAllButton!.disabled).toBe(true);
    activeTab.txnStatus = "unknown";
    await nextTick();
    expect(executeAllButton!.disabled).toBe(true);
    activeTab.txnStatus = undefined;
    await nextTick();
    expect(executeAllButton!.disabled).toBe(false);

    app.unmount();
    host.remove();
  });

  it("keeps the manually selected SQL from pointer-down through toolbar execution", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-1",
        name: "conn",
        db_type: "postgres",
        color: "",
      } as never,
    ];

    const fullSql = "SELECT first_value;\nSELECT selected_value;";
    const selectedSql = "SELECT selected_value;";
    const snapshot = {
      fullSql,
      selectedSql,
      cursorPos: fullSql.length,
      selectionFrom: fullSql.indexOf(selectedSql),
      selectionTo: fullSql.length,
    };
    let pendingSnapshot: typeof snapshot | undefined;
    let executedSql = "";
    const onExecutePointerDown = vi.fn(() => {
      pendingSnapshot = snapshot;
    });
    const onToolbarExecute = vi.fn((source: "pointer" | "keyboard") => {
      executedSql = source === "pointer" && pendingSnapshot ? resolveExecutableSql(pendingSnapshot.fullSql, pendingSnapshot.selectedSql, { mode: "current", cursorPos: pendingSnapshot.cursorPos }) : fullSql;
    });

    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-1",
        title: "SQL",
        connectionId: "conn-1",
        database: "db",
        sql: fullSql,
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
      onExecutePointerDown,
      onToolbarExecute,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const runButton = host.querySelectorAll("button")[0];
    runButton?.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    runButton?.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();

    expect(onExecutePointerDown).toHaveBeenCalledTimes(1);
    expect(onToolbarExecute).toHaveBeenCalledWith("pointer");
    expect(onExecutePointerDown.mock.invocationCallOrder[0]).toBeLessThan(onToolbarExecute.mock.invocationCallOrder[0]!);
    expect(executedSql).toBe(selectedSql);

    app.unmount();
    host.remove();
  });

  it("keeps the exact CodeMirror selection for regular and new-result toolbar execution", async () => {
    const connectionStore = useConnectionStore();
    const connection = {
      id: "conn-1",
      name: "conn",
      db_type: "postgres",
      color: "",
    } as never;
    connectionStore.connections = [connection];

    const fullSql = "SELECT first_value;\nSELECT selected_value;";
    const selectedSql = "SELECT selected_value;";
    const selectionFrom = fullSql.indexOf(selectedSql);
    const editorRef = ref<{ captureExecutionSnapshot?: () => SqlExecutionSnapshot | undefined } | null>(null);
    const state = reactive({ sql: fullSql });
    let pendingSnapshot: SqlExecutionSnapshot | undefined;
    let executedSql = "";
    let executedInNewResultSql = "";

    const host = createHost();
    const app = createApp({
      setup() {
        return () =>
          h("div", [
            h(QueryEditor, {
              ref: editorRef,
              modelValue: state.sql,
              tabId: "tab-1",
              connectionId: "conn-1",
              database: "db",
              databaseType: "postgres",
              dialect: "postgres",
              autoFocus: false,
              "onUpdate:modelValue": (value: string) => (state.sql = value),
            }),
            h(EditorToolbar, {
              activeTab: {
                id: "tab-1",
                title: "SQL",
                connectionId: "conn-1",
                database: "db",
                sql: fullSql,
                mode: "query",
                isExecuting: false,
                isCancelling: false,
                isExplaining: false,
              },
              activeConnection: connection,
              hasExecutableSql: true,
              executableSqlMayContainDml: false,
              explainMode: "explain",
              blockDangerousRedisCommands: false,
              sqlKeywordCase: "preserve",
              databaseRequiredSignal: 0,
              autoCommit: true,
              txnSessionId: undefined,
              txnAutoRolledBack: false,
              txnPossiblyDirty: false,
              stickyProvenReadOnlyState: false,
              onExecutePointerDown: () => {
                pendingSnapshot = editorRef.value?.captureExecutionSnapshot?.();
              },
              onToolbarExecute: (source: "pointer" | "keyboard") => {
                executedSql = source === "pointer" && pendingSnapshot ? resolveExecutableSql(pendingSnapshot.fullSql, pendingSnapshot.selectedSql, { mode: "current", cursorPos: pendingSnapshot.cursorPos }) : fullSql;
              },
              onToolbarExecuteInNewResultTab: (source: "pointer" | "keyboard") => {
                executedInNewResultSql = source === "pointer" && pendingSnapshot ? resolveExecutableSql(pendingSnapshot.fullSql, pendingSnapshot.selectedSql, { mode: "current", cursorPos: pendingSnapshot.cursorPos }) : fullSql;
              },
            }),
          ]);
      },
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });

    const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    view.dispatch({ selection: { anchor: selectionFrom, head: fullSql.length } });
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(selectedSql);

    const runButton = host.querySelector<HTMLElement>(".app-editor-toolbar button");
    runButton?.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    runButton?.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();

    expect(pendingSnapshot?.selectedSql).toBe(selectedSql);
    expect(executedSql).toBe(selectedSql);

    const newResultButton = host.querySelector<HTMLButtonElement>('button[aria-label="settings.shortcutExecuteSqlInNewResultTab"]');
    expect(newResultButton).not.toBeNull();
    expect(newResultButton?.disabled).toBe(false);
    newResultButton?.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    newResultButton?.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();

    expect(pendingSnapshot?.selectedSql).toBe(selectedSql);
    expect(executedInNewResultSql).toBe(selectedSql);

    app.unmount();
    host.remove();
  });

  it("disables new-result execution when there is no executable SQL", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-empty",
        name: "empty",
        db_type: "mysql",
        color: "",
      } as never,
    ];

    const host = createHost();
    const onToolbarExecuteInNewResultTab = vi.fn();
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-empty",
        title: "SQL",
        connectionId: "conn-empty",
        database: "db",
        sql: "",
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig("conn-empty"),
      hasExecutableSql: false,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
      onToolbarExecuteInNewResultTab,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const newResultButton = host.querySelector<HTMLButtonElement>('button[aria-label="settings.shortcutExecuteSqlInNewResultTab"]');
    expect(newResultButton).not.toBeNull();
    expect(newResultButton?.disabled).toBe(true);
    newResultButton?.click();
    expect(onToolbarExecuteInNewResultTab).not.toHaveBeenCalled();

    app.unmount();
    host.remove();
  });

  it("toggles word wrap from the SQL toolbar and updates the mounted editor", async () => {
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const connection = {
      id: "conn-1",
      name: "conn",
      db_type: "mysql",
      color: "",
    } as never;
    connectionStore.connections = [connection];
    settingsStore.editorSettings.wordWrap = false;

    const sql = "SELECT this_is_a_very_long_column_name FROM this_is_a_very_long_table_name";
    const forceWordWrap = ref(false);
    const host = createHost();
    const app = createApp({
      setup() {
        return () =>
          h("div", [
            h(QueryEditor, {
              modelValue: sql,
              tabId: "tab-1",
              connectionId: "conn-1",
              database: "db",
              databaseType: "mysql",
              dialect: "mysql",
              forceWordWrap: forceWordWrap.value,
              autoFocus: false,
            }),
            h(EditorToolbar, {
              activeTab: {
                id: "tab-1",
                title: "SQL",
                connectionId: "conn-1",
                database: "db",
                sql,
                mode: "query",
                isExecuting: false,
                isCancelling: false,
                isExplaining: false,
                forceWordWrap: forceWordWrap.value,
              },
              activeConnection: connection,
              hasExecutableSql: true,
              executableSqlMayContainDml: false,
              explainMode: "explain",
              blockDangerousRedisCommands: false,
              sqlKeywordCase: "preserve",
              databaseRequiredSignal: 0,
              autoCommit: true,
              txnSessionId: undefined,
              txnAutoRolledBack: false,
              txnPossiblyDirty: false,
              stickyProvenReadOnlyState: false,
            }),
          ]);
      },
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });

    const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(false);

    const wordWrapButton = host.querySelector<HTMLButtonElement>('button[aria-label="settings.wordWrap"]');
    expect(wordWrapButton).not.toBeNull();
    expect(wordWrapButton?.getAttribute("aria-pressed")).toBe("false");
    wordWrapButton?.click();

    await vi.waitFor(() => expect(settingsStore.editorSettings.wordWrap).toBe(true));
    await nextTick();
    await vi.waitFor(() => expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(true));
    expect(wordWrapButton?.getAttribute("aria-pressed")).toBe("true");

    wordWrapButton?.click();
    await vi.waitFor(() => expect(settingsStore.editorSettings.wordWrap).toBe(false));
    await vi.waitFor(() => expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(false));
    expect(wordWrapButton?.getAttribute("aria-pressed")).toBe("false");

    forceWordWrap.value = true;
    await nextTick();
    await vi.waitFor(() => expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(true));
    expect(wordWrapButton?.disabled).toBe(true);
    expect(wordWrapButton?.getAttribute("aria-pressed")).toBe("true");
    wordWrapButton?.click();
    expect(settingsStore.editorSettings.wordWrap).toBe(false);

    app.unmount();
    host.remove();
  });

  it("does not expose SQL formatting for Redis connections", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-redis",
        name: "redis",
        db_type: "redis",
        host: "localhost",
        port: 6379,
      } as never,
    ];

    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-redis",
        title: "Redis",
        connectionId: "conn-redis",
        database: "0",
        sql: 'SET user:1 "hello world"',
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig("conn-redis"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: true,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    expect(host.textContent).not.toContain("toolbar.formatSql");

    app.unmount();
    host.remove();
  });

  it("mounts for a schema-aware connection whose watchEffect reads tier-gated selectors", async () => {
    // Regression: the tier-gated showSchemaSelector is read eagerly by the
    // schema-loading watchEffect, so the tier refs must be declared before any
    // computed that references them (a Postgres connection takes this branch;
    // MySQL never did, which is why the TDZ crash only reproduced live).
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-pg",
        name: "pg",
        db_type: "postgres",
        host: "localhost",
        port: 5432,
        username: "root",
        password: "",
      } as never,
    ];

    const host = createHost();
    const errors: unknown[] = [];
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-pg",
        title: "SQL",
        connectionId: "conn-pg",
        database: "app",
        sql: "SELECT 1",
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig("conn-pg"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
    });
    app.config.errorHandler = (err) => {
      errors.push(err);
    };
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();
    await nextTick();

    expect(errors).toEqual([]);
    expect(host.querySelector(".app-editor-toolbar")).not.toBeNull();

    app.unmount();
    host.remove();
  });

  it("emits foldAll and unfoldAll when clicking the fold/unfold toolbar buttons", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-1",
        name: "conn",
        db_type: "mysql",
        color: "",
      } as never,
    ];

    const host = createHost();
    const onFoldAll = vi.fn();
    const onUnfoldAll = vi.fn();
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-1",
        title: "SQL",
        connectionId: "conn-1",
        database: "db",
        sql: "SELECT 1;\nSELECT 2;",
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
      onFoldAll,
      onUnfoldAll,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const foldAllButton = host.querySelector<HTMLButtonElement>('button[aria-label="toolbar.foldAll"]');
    expect(foldAllButton).not.toBeNull();
    foldAllButton?.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();
    expect(onFoldAll).toHaveBeenCalledTimes(1);

    const unfoldAllButton = host.querySelector<HTMLButtonElement>('button[aria-label="toolbar.unfoldAll"]');
    expect(unfoldAllButton).not.toBeNull();
    unfoldAllButton?.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();
    expect(onUnfoldAll).toHaveBeenCalledTimes(1);

    app.unmount();
    host.remove();
  });

  it("renders shortcut hints on button hover tooltips", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-shortcut",
        name: "test",
        db_type: "mysql",
        color: "",
      } as never,
    ];
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({
      shortcuts: {
        ...settingsStore.editorSettings.shortcuts,
        explainSql: "Mod+E",
        formatSql: "Shift+Mod+F",
        saveSql: "Mod+S",
      },
    });

    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-shortcut",
        title: "SQL",
        connectionId: "conn-shortcut",
        sql: "SELECT 1",
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig("conn-shortcut"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();
    await nextTick();

    const tooltips = [...host.querySelectorAll(".app-editor-toolbar span")].map((el) => el.textContent?.trim() ?? "");
    expect(tooltips.some((text) => text.includes("toolbar.explainPlan (") && text.includes("E)"))).toBe(true);
    expect(tooltips.some((text) => text.includes("toolbar.formatSql (") && text.includes("F)"))).toBe(true);
    expect(tooltips.some((text) => text.includes("toolbar.saveSql (") && text.includes("S)"))).toBe(true);

    app.unmount();
    host.remove();
  });

  it("keeps the complete deep group path available in the sanitized detail preview", async () => {
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    settingsStore.editorSettings.showConnectionGroupPath = true;
    const longGroupName = "Production".repeat(30);
    const fullGroupPath = `${longGroupName}/Asia Pacific/Orders`;
    const connection = {
      id: "conn-grouped",
      name: "orders",
      db_type: "postgres",
      host: "db.example.com",
      port: 5432,
      database: "app",
      username: "alice",
      password: "secret",
      connection_string: "postgres://alice:secret@db.example.com:5432/app",
      color: "",
    } as never;
    connectionStore.connections = [connection];
    connectionStore.sidebarLayout = {
      groups: [
        { id: "group-prod", name: longGroupName, collapsed: false },
        { id: "group-region", name: "Asia Pacific", collapsed: false },
        { id: "group-orders", name: "Orders", collapsed: false },
      ],
      order: [
        {
          type: "group",
          id: "group-prod",
          children: [{ type: "group", id: "group-region", children: [{ type: "group", id: "group-orders", children: [{ type: "connection", id: connection.id }] }] }],
        },
      ],
    };

    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: {
        id: "tab-grouped",
        title: "SQL",
        connectionId: connection.id,
        database: "app",
        sql: "SELECT 1",
        mode: "query",
        isExecuting: false,
        isCancelling: false,
        isExplaining: false,
      },
      activeConnection: connectionStore.getConfig(connection.id),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: false,
      txnPossiblyDirty: false,
      stickyProvenReadOnlyState: false,
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const groupPath = host.querySelector<HTMLElement>("[data-connection-group-path]");
    expect(groupPath?.parentElement?.parentElement?.getAttribute("aria-label")).toBe(`${fullGroupPath}/orders`);
    expect(groupPath?.textContent).toBe(fullGroupPath);
    expect(groupPath?.classList.contains("shrink-0")).toBe(true);
    expect(groupPath?.classList.contains("max-w-[50%]")).toBe(false);
    expect(groupPath?.nextElementSibling?.textContent).toBe("/");
    const connectionName = groupPath?.nextElementSibling?.nextElementSibling;
    expect(connectionName?.classList.contains("truncate")).toBe(true);
    expect(connectionName?.classList.contains("flex-1")).toBe(true);
    expect(host.textContent).toContain("orders");
    expect(host.textContent).toContain("postgres://alice:***@db.example.com:5432/app");
    expect(host.textContent).not.toContain("postgres://alice:secret@db.example.com:5432/app");
    const detailPath = host.querySelector<HTMLElement>("[data-connection-detail-group-path]");
    expect(detailPath?.textContent).toBe(fullGroupPath);
    expect(detailPath?.previousElementSibling?.textContent).toBe("connection.groupPath");
    expect(detailPath?.parentElement?.classList.contains("border-b")).toBe(false);
    expect(detailPath?.classList.contains("truncate")).toBe(false);
    expect(detailPath?.classList.contains("[overflow-wrap:anywhere]")).toBe(true);
    const detailPanel = detailPath?.parentElement?.parentElement;
    expect(detailPanel?.classList.contains("max-w-[min(22rem,calc(100vw-24px))]")).toBe(true);
    expect(detailPanel?.classList.contains("max-w-[min(28rem,calc(100vw-24px))]")).toBe(false);
    expect(detailPanel?.classList.contains("overflow-y-auto")).toBe(true);
    expect(detailPanel?.classList.contains("max-h-[min(32rem,calc(100vh-24px))]")).toBe(true);

    settingsStore.editorSettings.showConnectionGroupPath = false;
    await nextTick();
    expect(host.querySelector("[data-connection-group-path]")).toBeNull();
    expect(host.querySelector("[data-connection-detail-group-path]")).toBeNull();
    expect(host.textContent).not.toContain(longGroupName);
    expect(host.textContent).toContain("orders");

    const tooltip = host.querySelector<HTMLElement>('[data-test="connection-tooltip"]');
    const pickerToggle = host.querySelector<HTMLButtonElement>('[data-test="toggle-connection-picker"]');
    expect(tooltip?.dataset.disabled).toBe("false");
    settingsStore.editorSettings.showConnectionGroupPath = true;
    await nextTick();
    expect(host.querySelector("[data-connection-detail-group-path]")?.textContent).toBe(fullGroupPath);
    pickerToggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(tooltip?.dataset.disabled).toBe("true");
    pickerToggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(tooltip?.dataset.disabled).toBe("false");

    connectionStore.sidebarLayout.groups[0]!.name = "Staging";
    await nextTick();
    expect(host.querySelector("[data-connection-detail-group-path]")?.textContent).toBe("Staging/Asia Pacific/Orders");

    connectionStore.sidebarLayout.order = [{ type: "connection", id: connection.id }];
    await nextTick();
    expect(host.querySelector("[data-connection-group-path]")).toBeNull();
    expect(host.querySelector("[data-connection-detail-group-path]")).toBeNull();
    expect(host.textContent).toContain("postgres://alice:***@db.example.com:5432/app");

    app.unmount();
    host.remove();
  });
});
