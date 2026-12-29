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

describe("QueryEditor named-region context menu", () => {
  it.each(["full", "grouped"] as const)("keeps the clicked block offset and disables execution for partial statements in the %s menu", async (layout) => {
    const { state, actions, open, onClose } = mountMenu(layout);
    const openMore = async () => {
      if (layout === "full") return;
      const parent = document.querySelector<HTMLButtonElement>('[data-dbx-context-menu] [data-menu-action="common.more"]');
      expect(parent).not.toBeNull();
      parent!.click();
      await nextTick();
      await nextTick();
    };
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
    await openMore();
    button("editor.contextMenu.removeCodeBlock").click();
    expect(actions.removeCodeBlockFromContextMenu).toHaveBeenCalledExactlyOnceWith(80);
  });
  it("honors the upstream hidden code-block menu actions", async () => {
    const { state, open, settings } = mountMenu("grouped");
    state.canDefineCodeBlock = true;
    state.activeCodeBlock = { name: "A", executable: true, headerFrom: 42 };
    const ids = ["editor.contextMenu.executeCodeBlock", "editor.contextMenu.defineCodeBlock", "editor.contextMenu.removeCodeBlock"];
    settings.editorSettings.sidebarMenuHiddenPrimaryActions = { "sql-editor": ids };
    await open();
    const more = document.querySelector<HTMLButtonElement>('[data-dbx-context-menu] [data-menu-action="common.more"]');
    expect(more).not.toBeNull();
    more!.click();
    await nextTick();
    await nextTick();
    for (const id of ids) {
      expect(document.querySelector(`[data-dbx-context-menu] [data-menu-action="${id}"]`)).toBeNull();
      expect([...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].some((item) => item.textContent?.includes(id))).toBe(false);
    }
  });
});
