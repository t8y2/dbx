// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditorContextMenu, { type QueryEditorContextMenuActions, type QueryEditorContextMenuState } from "../QueryEditorContextMenu.vue";
import { DEFAULT_SHORTCUT_SETTINGS } from "@/lib/editor/shortcutRegistry";
import { createPinia } from "pinia";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore } from "@/stores/settingsStore";

vi.mock("@/lib/backend/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/backend/api")>()), loadEditorSettings: vi.fn(async () => DEFAULT_EDITOR_SETTINGS), saveEditorSettings: vi.fn(async () => undefined) }));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function mountMenu(layout: "full" | "grouped" = "full") {
  const state = reactive<QueryEditorContextMenuState>({ readOnly: false, hideExecutionControls: false, databaseType: "mysql", selectedSql: "", executableSql: "", previewContextSql: "", contextObjectTarget: null, shortcuts: { ...DEFAULT_SHORTCUT_SETTINGS }, expandSelectStar: undefined });
  const actions = {
    executeFromContextMenu: vi.fn(),
    executeAllFromContextMenu: vi.fn(),
    executeAllWithoutClientTimeout: vi.fn(),
    executeScriptFromContextPosition: vi.fn(),
    executeCodeBlockFromContextMenu: vi.fn(),
    defineCodeBlockFromContextMenu: vi.fn(),
    removeCodeBlockFromContextMenu: vi.fn(),
    executeInNewResultTabFromContextMenu: vi.fn(),
    explainFromContextMenu: vi.fn(),
    requestPreviewChanges: vi.fn(),
    exportQueryFromContextMenu: vi.fn(),
    toggleCommentFromContextMenu: vi.fn(),
    toggleBlockCommentFromContextMenu: vi.fn(),
    formatCurrentSql: vi.fn(),
    compressCurrentSql: vi.fn(),
    copySelectedSqlFromContextMenu: vi.fn(),
    copySelectedSqlAsRichTextFromContextMenu: vi.fn(),
    cutSelectedSqlFromContextMenu: vi.fn(),
    pasteClipboardSqlFromContextMenu: vi.fn(),
    convertSelectedSqlCase: vi.fn(),
    convertSelectedNamingStyle: vi.fn(),
    openDelimitedListDialog: vi.fn(),
    addNextSelectionOccurrenceFromContextMenu: vi.fn(),
    selectAllSelectionOccurrencesFromContextMenu: vi.fn(),
    openFindReplaceFromContextMenu: vi.fn(),
    deleteEmptyLines: vi.fn(),
    selectAllSqlFromContextMenu: vi.fn(),
    copyCurrentStatementFromContextMenu: vi.fn(),
    emitContextObjectAction: vi.fn(),
    openCodeSnapshot: vi.fn(),
    openClipboardCompare: vi.fn(),
    sendSelectionToAi: vi.fn(),
    toggleFoldFromContextMenu: vi.fn(),
    foldAllFromContextMenu: vi.fn(),
    unfoldAllFromContextMenu: vi.fn(),
    undoFromContextMenu: vi.fn(),
    redoFromContextMenu: vi.fn(),
  } satisfies QueryEditorContextMenuActions;
  const onClose = vi.fn();
  let synchronize = () => {};
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(
        QueryEditorContextMenu,
        { getState: () => ({ ...state }), actions, onClose },
        {
          default: ({ onContextMenu }: { onContextMenu: (event: MouseEvent) => void }) =>
            h("div", {
              "data-editor-host": "",
              onContextmenu: (event: MouseEvent) => {
                synchronize();
                onContextMenu(event);
              },
            }),
        },
      ),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { editor: { contextMenu: { exportQueryResultTo: "Export {format}" } } } }, missingWarn: false, fallbackWarn: false }));
  const pinia = createPinia();
  app.use(pinia);
  const settings = useSettingsStore(pinia);
  settings.editorSettings.sidebarMenuLayout = layout;
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  const open = async (update = () => {}) => {
    synchronize = update;
    host.querySelector("[data-editor-host]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await nextTick();
  };
  return { state, actions, onClose, open, host, settings };
}

function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((candidate) => candidate.textContent?.includes(label));
  expect(found, label).toBeDefined();
  return found!;
}

describe("QueryEditor extracted context menu", () => {
  it("offers copying the statement at the cursor next to selecting it", async () => {
    const { state, actions, open } = mountMenu("full");
    state.selectedSql = "SELECT 1";
    state.executableSql = "SELECT 1";
    await open();
    const select = button("editor.contextMenu.selectCurrentStatement");
    expect(select).toBeDefined();
    const copy = button("editor.contextMenu.copyCurrentStatement");
    expect(copy).toBeDefined();
    copy.click();
    expect(actions.copyCurrentStatementFromContextMenu).toHaveBeenCalledExactlyOnceWith();
  });

  it("keeps primary actions direct and groups clipboard, structure and result operations", async () => {
    const { state, actions, open } = mountMenu("grouped");
    state.selectedSql = "SELECT * FROM orders";
    state.executableSql = state.selectedSql;
    state.contextObjectTarget = { type: "table", name: "orders", database: "demo" };
    await open();
    const labels = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].map((entry) => entry.textContent!);
    expect(labels).toContain("common.more");
    expect(labels).not.toContain("sidebarMenu.groups.sqlEditor");
    expect(labels.some((label) => label.includes("editor.contextMenu.uppercaseSelection"))).toBe(true);
    button("common.more").click();
    await nextTick();
    button("editor.contextMenu.uppercaseSelection").click();
    expect(actions.convertSelectedSqlCase).toHaveBeenCalledExactlyOnceWith("upper");
    await open();
    button("common.more").click();
    await nextTick();
    button("contextMenu.editStructure").click();
    expect(actions.emitContextObjectAction).toHaveBeenCalledExactlyOnceWith("edit-table-structure");
  });

  it("places execute-script-from-here in More for the grouped SQL editor menu", async () => {
    const { state, actions, open } = mountMenu("grouped");
    state.showExecuteScriptFromHere = true;
    state.canExecuteScriptFromHere = true;
    await open();

    expect([...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].some((entry) => entry.textContent?.includes("editor.contextMenu.executeScriptFromHere"))).toBe(false);
    button("common.more").click();
    await nextTick();
    const menus = document.querySelectorAll<HTMLElement>("[data-dbx-context-menu]");
    const submenu = menus[menus.length - 1]!;
    const labels = [...submenu.querySelectorAll<HTMLButtonElement>("button")].map((entry) => entry.textContent ?? "");
    expect(labels[labels.length - 2]).toBe("editor.contextMenu.executeScriptFromHere");
    expect(labels[labels.length - 1]).toContain("toolbar.executeAllSql");
    expect(labels.some((label) => label.includes("editor.contextMenu.executeAllWithoutTimeout"))).toBe(true);
    button("editor.contextMenu.executeScriptFromHere").click();
    expect(actions.executeScriptFromContextPosition).toHaveBeenCalledExactlyOnceWith();
  });

  it("routes the no-client-timeout entry to its own menu action", async () => {
    const { state, open, actions } = mountMenu("full");
    state.executableSql = "DECLARE l_count NUMBER; BEGIN NULL; END;";
    await open();

    button("editor.contextMenu.executeAllWithoutTimeout").click();
    expect(actions.executeAllWithoutClientTimeout).toHaveBeenCalledOnce();
  });

  it("places execute-script-from-here above execute-all in the full SQL editor menu", async () => {
    const { state, open } = mountMenu("full");
    state.showExecuteScriptFromHere = true;
    state.canExecuteScriptFromHere = true;
    await open();

    const labels = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].map((entry) => entry.textContent ?? "");
    const executeScriptIndex = labels.findIndex((label) => label.includes("editor.contextMenu.executeScriptFromHere"));
    const executeAllIndex = labels.findIndex((label) => label.includes("toolbar.executeAllSql"));
    expect(executeScriptIndex).toBeGreaterThanOrEqual(0);
    expect(executeAllIndex).toBe(executeScriptIndex + 1);
  });

  it("updates the open menu when switching layouts without clearing the accepted target", async () => {
    const { state, open, onClose } = mountMenu("grouped");
    state.selectedSql = "SELECT * FROM orders";
    state.executableSql = state.selectedSql;
    state.contextObjectTarget = { type: "table", name: "orders", database: "demo" };
    await open();
    state.contextObjectTarget = null;
    button("sidebarMenu.useFull").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(onClose).not.toHaveBeenCalled();
    expect(button("sidebarMenu.useFull").getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-dbx-context-menu]")?.textContent).not.toContain("sidebarMenu.customize");
    expect(button("contextMenu.editStructure").disabled).toBe(false);
    button("sidebarMenu.useFull").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(onClose).not.toHaveBeenCalled();
    expect(button("sidebarMenu.useFull").getAttribute("aria-pressed")).toBe("false");
    button("common.more").click();
    await nextTick();
    expect(button("contextMenu.editStructure").disabled).toBe(false);
  });

  it("recommends explain, uppercase, lowercase and screenshot while permitting opt-out", async () => {
    const { state, open, settings } = mountMenu("grouped");
    state.selectedSql = "SELECT 1";
    state.executableSql = state.selectedSql;
    await open();
    for (const label of ["toolbar.explainPlan", "editor.contextMenu.uppercaseSelection", "editor.contextMenu.lowercaseSelection", "editor.contextMenu.screenshotSelection"]) expect(button(label).disabled).toBe(false);
    settings.editorSettings.sidebarMenuHiddenPrimaryActions["sql-editor"] = ["editor.contextMenu.uppercaseSelection"];
    await open();
    expect([...document.querySelectorAll("[data-dbx-context-menu] button")].some((entry) => entry.textContent === "editor.contextMenu.uppercaseSelection")).toBe(false);
    button("common.more").click();
    await nextTick();
    // Opting out hides the action for good; it must not reappear in its group (#12791).
    expect([...document.querySelectorAll("[data-dbx-context-menu] button")].some((entry) => entry.textContent === "editor.contextMenu.uppercaseSelection")).toBe(false);
  });

  it("promotes saved editor actions without changing the preferences of table menus", async () => {
    const { state, open, settings } = mountMenu("grouped");
    settings.editorSettings.sidebarMenuPinnedActions = { "sql-editor": ["editor.contextMenu.export"], table: ["contextMenu.exportData"] };
    state.executableSql = "SELECT 1";
    await open();
    button("editor.contextMenu.export").click();
    await nextTick();
    expect(button("CSV").disabled).toBe(false);
    expect(settings.editorSettings.sidebarMenuPinnedActions.table).toEqual(["contextMenu.exportData"]);
  });

  it("preserves disabled export guards when flattening the result submenu", async () => {
    const { open } = mountMenu("grouped");
    await open();
    button("common.more").click();
    await nextTick();
    expect(button("CSV").disabled).toBe(true);
  });
  it("routes the upstream table structure peek action through the extracted menu", async () => {
    const { state, actions, open } = mountMenu();
    state.contextObjectTarget = { name: "users", database: "demo", schema: "public", type: "table" };
    await open();
    expect(button("contextMenu.peekStructure").disabled).toBe(false);
    button("contextMenu.peekStructure").click();
    expect(actions.emitContextObjectAction).toHaveBeenCalledExactlyOnceWith("peek-table-structure");
  });

  it("reads freshly synchronized state before Vue flushes child props", async () => {
    const { state, open } = mountMenu();
    await open();
    expect(button("editor.contextMenu.executeCurrent").disabled).toBe(true);
    expect(button("editor.contextMenu.copySelection").disabled).toBe(true);
    await open(() => {
      state.selectedSql = "SELECT 1";
      state.executableSql = "SELECT 1";
    });
    expect(button("editor.contextMenu.executeSelection").disabled).toBe(false);
    expect(button("editor.contextMenu.copySelection").disabled).toBe(false);
    await open(() => {
      state.selectedSql = "";
      state.executableSql = "";
    });
    expect(button("editor.contextMenu.executeCurrent").disabled).toBe(true);
  });

  it("keeps whitespace copyable without treating it as executable SQL", async () => {
    const { state, open } = mountMenu();
    await open(() => {
      state.selectedSql = " \n ";
      state.executableSql = " \n ";
    });
    expect(button("editor.contextMenu.executeCurrent").disabled).toBe(true);
    expect(button("editor.contextMenu.copySelection").disabled).toBe(false);
  });

  it("keeps read-only and hidden-execution controls independent", async () => {
    const { state, open } = mountMenu();
    await open(() => {
      state.readOnly = true;
      state.hideExecutionControls = true;
      state.selectedSql = "SELECT 1";
    });
    expect(document.querySelector("[data-dbx-context-menu]")!.textContent).not.toContain("editor.contextMenu.executeSelection");
    for (const name of ["cutSelection", "pasteFromClipboard", "commentSelection", "blockCommentSelection", "formatSelectionSql", "compressSelectionSql", "delimitedList", "deleteEmptyLines"]) {
      expect(button(`editor.contextMenu.${name}`).disabled, name).toBe(true);
    }
    expect(button("editor.contextMenu.copySelection").disabled).toBe(false);
  });

  it.each(["redis", "mongodb"] as const)("preserves unsupported SQL controls for %s", async (databaseType) => {
    const { state, open } = mountMenu();
    await open(() => {
      state.databaseType = databaseType;
      state.selectedSql = "command";
    });
    expect(button("editor.contextMenu.blockCommentSelection").disabled).toBe(true);
    expect(button("editor.contextMenu.formatSelectionSql").disabled).toBe(databaseType === "redis");
  });

  it("retains the resolved star expansion after the menu close callback clears it", async () => {
    const { state, open, onClose } = mountMenu();
    const expand = vi.fn();
    onClose.mockImplementation(() => {
      state.expandSelectStar = undefined;
    });
    await open(() => {
      state.expandSelectStar = expand;
    });
    button("editor.contextMenu.expandSelectStar").click();
    await nextTick();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(expand).toHaveBeenCalledTimes(1);
  });

  it("reads the current preview SQL when invoking the action", async () => {
    const { state, actions, open } = mountMenu();
    state.previewContextSql = "UPDATE users SET name = 'before'";
    await open();
    state.previewContextSql = "UPDATE users SET name = 'after'";
    button("editor.previewChanges").click();
    expect(actions.requestPreviewChanges).toHaveBeenCalledExactlyOnceWith(state.previewContextSql);
  });

  it.each([
    ["editor.contextMenu.executeCurrent", "executeFromContextMenu"],
    ["settings.shortcutExecuteSqlInNewResultTab", "executeInNewResultTabFromContextMenu"],
    ["toolbar.explainPlan", "explainFromContextMenu"],
    ["editor.contextMenu.screenshotSelection", "openCodeSnapshot"],
    ["editor.contextMenu.delimitedList", "openDelimitedListDialog"],
    ["editor.contextMenu.sendToAi", "sendSelectionToAi"],
    ["editor.contextMenu.findReplace", "openFindReplaceFromContextMenu"],
  ] as const)("forwards %s exactly once", async (label, action) => {
    const { state, actions, open } = mountMenu();
    state.selectedSql = "SELECT 1";
    state.executableSql = "SELECT 1";
    if (label.endsWith("executeCurrent")) state.selectedSql = "";
    await open();
    button(label).click();
    expect(actions[action]).toHaveBeenCalledTimes(1);
  });

  it("offers Compare with Clipboard only while the editor has content, even when read-only", async () => {
    const { state, actions, open } = mountMenu();
    state.readOnly = true;
    await open();
    expect(button("editor.contextMenu.compareWithClipboard").disabled).toBe(true);

    await open(() => {
      state.hasContent = true;
    });
    expect(button("editor.contextMenu.compareWithClipboard").disabled).toBe(false);
    button("editor.contextMenu.compareWithClipboard").click();
    expect(actions.openClipboardCompare).toHaveBeenCalledTimes(1);
  });

  it.each(["full", "grouped"] as const)("offers Undo and Redo only while there is something to step through (%s menu)", async (layout) => {
    const { state, actions, open } = mountMenu(layout);
    await open();
    expect(button("settings.shortcutUndo").disabled).toBe(true);
    expect(button("settings.shortcutRedo").disabled).toBe(true);

    await open(() => {
      state.canUndo = true;
    });
    expect(button("settings.shortcutRedo").disabled).toBe(true);
    button("settings.shortcutUndo").click();
    expect(actions.undoFromContextMenu).toHaveBeenCalledTimes(1);

    await open(() => {
      state.canRedo = true;
    });
    button("settings.shortcutRedo").click();
    expect(actions.redoFromContextMenu).toHaveBeenCalledTimes(1);
  });

  it("enables explain plan only when executable SQL exists and explain is permitted", async () => {
    const { state, actions, open } = mountMenu();
    await open();
    expect(button("toolbar.explainPlan").disabled).toBe(true);

    await open(() => {
      state.executableSql = "SELECT * FROM users";
    });
    expect(button("toolbar.explainPlan").disabled).toBe(false);
    button("toolbar.explainPlan").click();
    expect(actions.explainFromContextMenu).toHaveBeenCalledTimes(1);

    await open(() => {
      state.canExplain = false;
    });
    expect(button("toolbar.explainPlan").disabled).toBe(true);
  });

  it("dynamically switches format SQL label and enablement between selection and whole document", async () => {
    const { state, actions, open } = mountMenu();
    await open();
    expect(button("toolbar.formatSql").disabled).toBe(true);

    await open(() => {
      state.hasContent = true;
      state.executableSql = "SELECT 1";
    });
    expect(button("toolbar.formatSql").disabled).toBe(false);
    button("toolbar.formatSql").click();
    expect(actions.formatCurrentSql).toHaveBeenCalledTimes(1);

    await open(() => {
      state.selectedSql = "SELECT 1";
    });
    expect(button("editor.contextMenu.formatSelectionSql").disabled).toBe(false);
    button("editor.contextMenu.formatSelectionSql").click();
    expect(actions.formatCurrentSql).toHaveBeenCalledTimes(2);

    await open(() => {
      state.readOnly = true;
    });
    expect(button("editor.contextMenu.formatSelectionSql").disabled).toBe(true);
  });

  it.each([
    ["table", "contextMenu.editStructure", "edit-table-structure"],
    ["view", "contextMenu.editView", "edit-view"],
    ["materialized_view", "contextMenu.viewSource", "view-source"],
  ] as const)("keeps object routing for %s targets", async (type, label, action) => {
    const { state, actions, open } = mountMenu();
    await open(() => {
      state.contextObjectTarget = { type, name: "users", schema: "public", database: "db" };
    });
    button(label).click();
    expect(actions.emitContextObjectAction).toHaveBeenCalledExactlyOnceWith(action);
    await open(() => {
      state.contextObjectTarget = null;
    });
    expect(button("contextMenu.viewData").disabled).toBe(true);
  });

  it("routes folding actions from the folding submenu", async () => {
    const { actions, open } = mountMenu();
    await open();
    button("editor.contextMenu.folding").dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    await nextTick();
    button("editor.contextMenu.toggleFold").click();
    expect(actions.toggleFoldFromContextMenu).toHaveBeenCalledTimes(1);

    await open();
    button("editor.contextMenu.folding").dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    await nextTick();
    button("editor.contextMenu.foldAll").click();
    expect(actions.foldAllFromContextMenu).toHaveBeenCalledTimes(1);

    await open();
    button("editor.contextMenu.folding").dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    await nextTick();
    button("editor.contextMenu.unfoldAll").click();
    expect(actions.unfoldAllFromContextMenu).toHaveBeenCalledTimes(1);
  });

  it("shows Import Data for table and uncached targets when writable import capability is enabled, hiding known non-table types", async () => {
    const { state, actions, open } = mountMenu("full");
    const hasImportButton = () => [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].some((entry) => entry.textContent?.includes("contextMenu.importData"));

    await open(() => {
      state.canImportTableData = true;
      state.contextObjectTarget = { type: "table", name: "orders", schema: "public", database: "demo" };
    });
    expect(hasImportButton()).toBe(true);
    expect(button("contextMenu.importData").disabled).toBe(false);
    button("contextMenu.importData").click();
    expect(actions.emitContextObjectAction).toHaveBeenCalledExactlyOnceWith("import-data");

    // Uncached candidates keep the menu entry so clicking Import Data can verify live metadata.
    await open(() => {
      state.canImportTableData = true;
      state.contextObjectTarget = { name: "orders", database: "demo" };
    });
    expect(hasImportButton()).toBe(true);
    expect(button("contextMenu.importData").disabled).toBe(false);

    for (const target of [
      null,
      { type: "view" as const, name: "v_orders", database: "demo" },
      { type: "materialized_view" as const, name: "mv_orders", database: "demo" },
      { type: "function" as const, name: "calc_total", database: "demo" },
      { type: "procedure" as const, name: "sync_orders", database: "demo" },
    ]) {
      await open(() => {
        state.canImportTableData = true;
        state.readOnly = false;
        state.hideExecutionControls = false;
        state.contextObjectTarget = target;
      });
      expect(hasImportButton(), JSON.stringify(target)).toBe(false);
    }

    await open(() => {
      state.canImportTableData = false;
      state.contextObjectTarget = { type: "table", name: "orders", database: "demo" };
    });
    expect(hasImportButton()).toBe(false);

    await open(() => {
      state.canImportTableData = true;
      state.readOnly = true;
      state.contextObjectTarget = { type: "table", name: "orders", database: "demo" };
    });
    expect(hasImportButton()).toBe(false);

    await open(() => {
      state.canImportTableData = true;
      state.readOnly = false;
      state.hideExecutionControls = true;
      state.contextObjectTarget = { type: "table", name: "orders", database: "demo" };
    });
    expect(hasImportButton()).toBe(false);
  });

  it("integrates Import Data with grouped layout, pinning, hiding, and layout toggles", async () => {
    const { state, actions, open, settings } = mountMenu("grouped");
    state.canImportTableData = true;
    state.contextObjectTarget = { type: "table", name: "orders", database: "demo" };

    await open();
    expect([...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].some((entry) => entry.textContent?.includes("contextMenu.importData"))).toBe(false);
    button("common.more").click();
    await nextTick();
    button("contextMenu.importData").click();
    expect(actions.emitContextObjectAction).toHaveBeenCalledExactlyOnceWith("import-data");

    settings.editorSettings.sidebarMenuPinnedActions = { "sql-editor": ["editor.object.import-data"] };
    await open();
    expect(button("contextMenu.importData").disabled).toBe(false);

    settings.editorSettings.sidebarMenuPinnedActions = {};
    settings.editorSettings.sidebarMenuHiddenPrimaryActions = { "sql-editor": ["editor.object.import-data"] };
    await open();
    button("common.more").click();
    await nextTick();
    expect([...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].some((entry) => entry.textContent?.includes("contextMenu.importData"))).toBe(false);
  });

  it("shows code block actions in full and grouped layouts and preserves clicked block header offset", async () => {
    const { state, actions, open, onClose } = mountMenu("grouped");
    state.selectedSql = "SET @a = 1;";
    state.executableSql = "SET @a = 1;";
    state.canDefineCodeBlock = true;
    state.activeCodeBlock = { name: "Init Params", executable: true, headerFrom: 42 };
    onClose.mockImplementation(() => {
      state.activeCodeBlock = null;
    });

    await open();
    button("editor.contextMenu.defineCodeBlock").click();
    expect(actions.defineCodeBlockFromContextMenu).toHaveBeenCalledTimes(1);

    state.activeCodeBlock = { name: "Init Params", executable: true, headerFrom: 42 };
    await open();
    button("editor.contextMenu.executeCodeBlockNamed").click();
    expect(actions.executeCodeBlockFromContextMenu).toHaveBeenCalledExactlyOnceWith(42);

    state.activeCodeBlock = { name: "", executable: false, headerFrom: 80 };
    await open();
    expect(button("editor.contextMenu.executeCodeBlock").disabled).toBe(true);
    button("common.more").click();
    await nextTick();
    button("editor.contextMenu.removeCodeBlock").click();
    expect(actions.removeCodeBlockFromContextMenu).toHaveBeenCalledExactlyOnceWith(80);
  });
});
