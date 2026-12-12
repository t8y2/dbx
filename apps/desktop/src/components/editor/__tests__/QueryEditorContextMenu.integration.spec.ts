// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditorContextMenu, { type QueryEditorContextMenuActions, type QueryEditorContextMenuState } from "../QueryEditorContextMenu.vue";
import { DEFAULT_SHORTCUT_SETTINGS } from "@/lib/editor/shortcutRegistry";
import { createPinia } from "pinia";
import { DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings, useSettingsStore } from "@/stores/settingsStore";

vi.mock("@/lib/backend/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/backend/api")>()), loadEditorSettings: vi.fn(async () => DEFAULT_EDITOR_SETTINGS), saveEditorSettings: vi.fn(async () => undefined) }));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function mountMenu() {
  const state = reactive<QueryEditorContextMenuState>({ readOnly: false, hideExecutionControls: false, databaseType: "mysql", selectedSql: "", executableSql: "", previewContextSql: "", contextObjectTarget: null, shortcuts: { ...DEFAULT_SHORTCUT_SETTINGS }, expandSelectStar: undefined });
  const actions = {
    executeFromContextMenu: vi.fn(),
    executeAllFromContextMenu: vi.fn(),
    executeAllWithoutClientTimeout: vi.fn(),
    executeScriptFromContextPosition: vi.fn(),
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

async function button(label: string) {
  const find = () => [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((candidate) => candidate.textContent?.trim() === label || candidate.textContent?.includes(label));
  let found = find();
  if (found) return found;
  const parents = [...document.querySelectorAll<HTMLButtonElement>('[data-menu-action^="menu.editor."], [data-menu-action="editor.contextMenu.folding"]')];
  for (const parent of parents) {
    if (parent.disabled) continue;
    parent.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true, clientX: 20, clientY: 20 }));
    await new Promise((resolve) => setTimeout(resolve, 340));
    await nextTick();
    found = find();
    if (found) return found;
  }
  expect(found, label).toBeDefined();
  return found!;
}

describe("QueryEditor extracted context menu", () => {
  it("offers copying the statement at the cursor next to selecting it", async () => {
    const { state, actions, open } = mountMenu();
    state.selectedSql = "SELECT 1";
    state.executableSql = "SELECT 1";
    await open();
    const select = await button("editor.contextMenu.selectCurrentStatement");
    expect(select).toBeDefined();
    const copy = await button("editor.contextMenu.copyCurrentStatement");
    expect(copy).toBeDefined();
    copy.click();
    expect(actions.copyCurrentStatementFromContextMenu).toHaveBeenCalledExactlyOnceWith();
  });

  it("routes the no-client-timeout entry to its own menu action", async () => {
    const { state, open, actions } = mountMenu();
    state.executableSql = "DECLARE l_count NUMBER; BEGIN NULL; END;";
    await open();
    expect(document.querySelector('[data-menu-action="toolbar.executeAllSqlNoTimeout"]')).toBeNull();
    (await button("editor.contextMenu.executeAllWithoutTimeout")).click();
    expect(actions.executeAllWithoutClientTimeout).toHaveBeenCalledOnce();
  });

  it("uses fixed defaults and removes the obsolete layout switch", async () => {
    const { state, actions, open } = mountMenu();
    state.selectedSql = "SELECT 1";
    state.executableSql = state.selectedSql;
    await open();
    expect(document.body.textContent).not.toContain("sidebarMenu.useFull");
    expect(document.querySelector('[data-menu-action="menu.customize"]')).not.toBeNull();
    (await button("editor.contextMenu.executeSelection")).click();
    expect(actions.executeFromContextMenu).toHaveBeenCalledTimes(1);
  });

  it("adds execution from the clicked position under the existing execute action", async () => {
    const { state, actions, open } = mountMenu();
    state.selectedSql = "SELECT 1";
    state.executableSql = state.selectedSql;
    state.showExecuteScriptFromHere = true;
    state.canExecuteScriptFromHere = true;
    await open();

    expect(document.querySelector('[data-menu-action="menu.editor.execute"]')).not.toBeNull();
    expect(document.querySelector('[data-menu-action="editor.contextMenu.executeScriptFromHere"]')).toBeNull();
    (await button("editor.contextMenu.executeScriptFromHere")).click();
    expect(actions.executeScriptFromContextPosition).toHaveBeenCalledExactlyOnceWith();
    expect(actions.executeFromContextMenu).not.toHaveBeenCalled();
    expect(actions.executeAllFromContextMenu).not.toHaveBeenCalled();
  });

  it("keeps clipboard expansion available when its default copy action is unavailable", async () => {
    const { actions, open } = mountMenu();
    await open();
    const parent = await button("menuCustomization.copyInfo");
    expect(parent.disabled).toBe(false);
    parent.click();
    await nextTick();
    expect(actions.copySelectedSqlFromContextMenu).not.toHaveBeenCalled();
    const current = await button("editor.contextMenu.copyCurrentStatement");
    current.click();
    expect(actions.copyCurrentStatementFromContextMenu).toHaveBeenCalledTimes(1);
  });

  it("shares only top-level editor preferences and ignores obsolete per-object entries", async () => {
    const { state, settings, open } = mountMenu();
    const old = {
      showExecutionTargetPicker: false,
      sidebarMenuPinnedActions: { "sql-editor": ["editor.contextMenu.uppercaseSelection"] },
      menuCustomization: { version: 2, editor: { hidden: ["text", "execute"], order: {} }, navigation: { hidden: ["view"], order: {} } },
    };
    settings.editorSettings = normalizeEditorSettings(old);
    state.selectedSql = "SELECT 1";
    state.executableSql = state.selectedSql;
    await open();
    expect(document.body.textContent).not.toContain("menuCustomization.text");
    expect(document.querySelector('[data-menu-action="menu.editor.execute"]')).toBeNull();
    expect(document.querySelector('[data-menu-action="toolbar.executeAllSqlNoTimeout"]')).toBeNull();
    expect(document.body.textContent).not.toContain("editor.contextMenu.uppercaseSelection");
    expect(settings.editorSettings.navigationMenuCustomization.hidden).toEqual(["view"]);
  });

  it("keeps unavailable result export disabled at its container", async () => {
    const { open } = mountMenu();
    await open();
    expect((await button("menuCustomization.exportResults")).disabled).toBe(true);
  });

  it("routes the upstream table structure peek action through the extracted menu", async () => {
    const { state, actions, open } = mountMenu();
    state.contextObjectTarget = { name: "users", database: "demo", schema: "public", type: "table" };
    await open();
    expect((await button("contextMenu.peekStructure")).disabled).toBe(false);
    (await button("contextMenu.peekStructure")).click();
    expect(actions.emitContextObjectAction).toHaveBeenCalledExactlyOnceWith("peek-table-structure");
  });

  it("reads freshly synchronized state before Vue flushes child props", async () => {
    const { state, open } = mountMenu();
    await open();
    expect((await button("editor.contextMenu.executeCurrent")).disabled).toBe(true);
    expect((await button("editor.contextMenu.copySelection")).disabled).toBe(true);
    await open(() => {
      state.selectedSql = "SELECT 1";
      state.executableSql = "SELECT 1";
    });
    expect((await button("editor.contextMenu.executeSelection")).disabled).toBe(false);
    expect((await button("editor.contextMenu.copySelection")).disabled).toBe(false);
    await open(() => {
      state.selectedSql = "";
      state.executableSql = "";
    });
    expect((await button("editor.contextMenu.executeCurrent")).disabled).toBe(true);
  });

  it("keeps whitespace copyable without treating it as executable SQL", async () => {
    const { state, open } = mountMenu();
    await open(() => {
      state.selectedSql = " \n ";
      state.executableSql = " \n ";
    });
    expect((await button("editor.contextMenu.executeCurrent")).disabled).toBe(true);
    expect((await button("editor.contextMenu.copySelection")).disabled).toBe(false);
  });

  it("keeps read-only and hidden-execution controls independent", async () => {
    const { state, open } = mountMenu();
    await open(() => {
      state.readOnly = true;
      state.hideExecutionControls = true;
      state.selectedSql = "SELECT 1";
    });
    expect(document.querySelector("[data-dbx-context-menu]")!.textContent).not.toContain("editor.contextMenu.executeSelection");
    expect((await button("menuCustomization.pasteObject")).disabled).toBe(true);
    for (const name of ["cutSelection", "commentSelection", "blockCommentSelection", "formatSelectionSql", "compressSelectionSql", "delimitedList", "deleteEmptyLines"]) {
      expect((await button(`editor.contextMenu.${name}`)).disabled, name).toBe(true);
    }
    expect((await button("editor.contextMenu.copySelection")).disabled).toBe(false);
  });

  it.each(["redis", "mongodb"] as const)("preserves unsupported SQL controls for %s", async (databaseType) => {
    const { state, open } = mountMenu();
    await open(() => {
      state.databaseType = databaseType;
      state.selectedSql = "command";
    });
    expect((await button("editor.contextMenu.blockCommentSelection")).disabled).toBe(true);
    expect((await button("editor.contextMenu.formatSelectionSql")).disabled).toBe(databaseType === "redis");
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
    (await button("editor.contextMenu.expandSelectStar")).click();
    await nextTick();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(expand).toHaveBeenCalledTimes(1);
  });

  it("reads the current preview SQL when invoking the action", async () => {
    const { state, actions, open } = mountMenu();
    state.previewContextSql = "UPDATE users SET name = 'before'";
    await open();
    state.previewContextSql = "UPDATE users SET name = 'after'";
    (await button("editor.previewChanges")).click();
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
    (await button(label)).click();
    expect(actions[action]).toHaveBeenCalledTimes(1);
  });

  it("offers Compare with Clipboard only while the editor has content, even when read-only", async () => {
    const { state, actions, open } = mountMenu();

    await open();
    expect((await button("editor.contextMenu.compareWithClipboard")).disabled).toBe(true);

    await open(() => {
      state.hasContent = true;
      state.readOnly = true;
    });
    expect((await button("editor.contextMenu.compareWithClipboard")).disabled).toBe(false);
    (await button("editor.contextMenu.compareWithClipboard")).click();
    expect(actions.openClipboardCompare).toHaveBeenCalledTimes(1);
  });

  it("offers Undo and Redo only while there is something to step through", async () => {
    const { state, actions, open } = mountMenu();
    await open();
    expect((await button("settings.shortcutUndo")).disabled).toBe(true);
    expect((await button("settings.shortcutRedo")).disabled).toBe(true);

    await open(() => {
      state.canUndo = true;
    });
    expect((await button("settings.shortcutRedo")).disabled).toBe(true);
    (await button("settings.shortcutUndo")).click();
    expect(actions.undoFromContextMenu).toHaveBeenCalledTimes(1);

    await open(() => {
      state.canRedo = true;
    });
    (await button("settings.shortcutRedo")).click();
    expect(actions.redoFromContextMenu).toHaveBeenCalledTimes(1);
  });

  it("enables explain plan only when executable SQL exists and explain is permitted", async () => {
    const { state, actions, open } = mountMenu();
    await open();
    expect((await button("toolbar.explainPlan")).disabled).toBe(true);

    await open(() => {
      state.executableSql = "SELECT * FROM users";
    });
    expect((await button("toolbar.explainPlan")).disabled).toBe(false);
    (await button("toolbar.explainPlan")).click();
    expect(actions.explainFromContextMenu).toHaveBeenCalledTimes(1);

    await open(() => {
      state.canExplain = false;
    });
    expect((await button("toolbar.explainPlan")).disabled).toBe(true);
  });

  it("dynamically switches format SQL label and enablement between selection and whole document", async () => {
    const { state, actions, open } = mountMenu();
    await open();
    expect((await button("toolbar.formatSql")).disabled).toBe(true);

    await open(() => {
      state.hasContent = true;
      state.executableSql = "SELECT 1";
    });
    expect((await button("toolbar.formatSql")).disabled).toBe(false);
    (await button("toolbar.formatSql")).click();
    expect(actions.formatCurrentSql).toHaveBeenCalledTimes(1);

    await open(() => {
      state.selectedSql = "SELECT 1";
    });
    expect((await button("editor.contextMenu.formatSelectionSql")).disabled).toBe(false);
    (await button("editor.contextMenu.formatSelectionSql")).click();
    expect(actions.formatCurrentSql).toHaveBeenCalledTimes(2);

    await open(() => {
      state.readOnly = true;
    });
    expect((await button("editor.contextMenu.formatSelectionSql")).disabled).toBe(true);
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
    (await button(label)).click();
    expect(actions.emitContextObjectAction).toHaveBeenCalledExactlyOnceWith(action);
    await open(() => {
      state.contextObjectTarget = null;
    });
    expect((await button("menuCustomization.view")).disabled).toBe(true);
  });

  it("routes folding actions from the folding submenu", async () => {
    const { actions, open } = mountMenu();
    await open();
    (await button("editor.contextMenu.folding")).dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    await nextTick();
    (await button("editor.contextMenu.toggleFold")).click();
    expect(actions.toggleFoldFromContextMenu).toHaveBeenCalledTimes(1);

    await open();
    (await button("editor.contextMenu.folding")).dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    await nextTick();
    (await button("editor.contextMenu.foldAll")).click();
    expect(actions.foldAllFromContextMenu).toHaveBeenCalledTimes(1);

    await open();
    (await button("editor.contextMenu.folding")).dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    await nextTick();
    (await button("editor.contextMenu.unfoldAll")).click();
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
});
