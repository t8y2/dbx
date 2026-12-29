// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import en from "@/i18n/locales/en";
import type { QueryEditorProps } from "../queryEditorTypes";

vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
  readTextFromClipboard: vi.fn().mockResolvedValue(""),
}));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

async function mountEditor(modelValue: string, overrides: Partial<QueryEditorProps> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  useConnectionStore();
  settingsStore.editorSettings.sidebarMenuLayout = "full";
  const props = reactive<QueryEditorProps>({ modelValue, tabId: "rename-alias-test", databaseType: "mysql", dialect: "mysql", autoFocus: false, ...overrides });
  const editor = shallowRef<InstanceType<typeof QueryEditor>>();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        ref: editor,
        "onUpdate:modelValue": (value: string) => {
          props.modelValue = value;
        },
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  return { view, props, host, settingsStore, editor };
}

function pressShiftF6(view: EditorView): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "F6", keyCode: 117, code: "F6", shiftKey: true, bubbles: true, cancelable: true });
  Object.defineProperty(event, "keyCode", { get: () => 117 });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function placeCursor(view: EditorView, offset: number) {
  view.dispatch({ selection: { anchor: offset } });
}

async function typeAndSubmitRename(host: HTMLElement, value: string, key: "Enter" | "Escape" = "Enter") {
  const input = host.querySelector<HTMLInputElement>("[data-sql-rename-alias-input]");
  if (!input) throw new Error("Rename alias input not found");
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await nextTick();
}

describe("QueryEditor semantic SQL alias rename", () => {
  it("opens inline rename panel via Shift+F6, highlights scoped occurrences, applies atomically, and undoes in one step", async () => {
    const sql = ["SELECT u.id, u.name, 'u.id' AS lit", "FROM users u", "JOIN orders o ON o.user_id = u.id", "WHERE u.active = 1;", "SELECT u.id FROM other_users u;"].join("\n");
    const { view, host } = await mountEditor(sql);
    placeCursor(view, sql.indexOf("u.name"));

    pressShiftF6(view);
    await nextTick();

    const panel = host.querySelector("[data-sql-rename-alias-panel]");
    expect(panel).not.toBeNull();
    const input = host.querySelector<HTMLInputElement>("[data-sql-rename-alias-input]")!;
    expect(input.value).toBe("u");
    expect(host.querySelector("[data-sql-rename-alias-count]")?.textContent?.trim()).toBe("5 occurrences");
    // Highlight decorations mark all 5 occurrences in statement 1 only.
    expect(host.querySelectorAll(".cm-sql-rename-target").length).toBe(5);

    await typeAndSubmitRename(host, "usr", "Enter");

    await vi.waitFor(() => expect(host.querySelector("[data-sql-rename-alias-panel]")).toBeNull());
    expect(host.querySelectorAll(".cm-sql-rename-target").length).toBe(0);
    expect(view.state.doc.toString()).toBe(["SELECT usr.id, usr.name, 'u.id' AS lit", "FROM users usr", "JOIN orders o ON o.user_id = usr.id", "WHERE usr.active = 1;", "SELECT u.id FROM other_users u;"].join("\n"));

    // Single undo reverts every renamed occurrence at once.
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(sql);
  });

  it("shows validation error on conflicting or reserved alias and cancels cleanly on Escape", async () => {
    const sql = "SELECT u.id, o.total FROM users u JOIN orders o ON o.user_id = u.id";
    const { view, host } = await mountEditor(sql);
    placeCursor(view, sql.indexOf("u.id"));

    pressShiftF6(view);
    await nextTick();

    await typeAndSubmitRename(host, "o", "Enter");
    expect(host.querySelector("[data-sql-rename-alias-panel]")).not.toBeNull();
    expect(host.querySelector("[data-sql-rename-alias-error]")?.textContent).toContain('"o"');
    expect(view.state.doc.toString()).toBe(sql);

    await typeAndSubmitRename(host, "select", "Enter");
    expect(host.querySelector("[data-sql-rename-alias-error]")?.textContent).toContain("SQL keyword");
    expect(view.state.doc.toString()).toBe(sql);

    await typeAndSubmitRename(host, "usr", "Escape");
    await vi.waitFor(() => expect(host.querySelector("[data-sql-rename-alias-panel]")).toBeNull());
    expect(view.state.doc.toString()).toBe(sql);
  });

  it("exposes Rename alias in context menu only on renameable symbols and respects read-only mode", async () => {
    const sql = "SELECT u.id FROM users u";
    const { view, host } = await mountEditor(sql);
    const editorRoot = host.querySelector<HTMLElement>("[data-query-editor-root]")!;

    // happy-dom has no layout, so stub posAtCoords to fall back to the caret position.
    vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(null);

    // Right-click on non-alias keyword `SELECT` -> menu item is disabled.
    placeCursor(view, 2);
    editorRoot.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const disabledBtn = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((btn) => btn.textContent?.includes("Rename alias"));
      expect(found).toBeDefined();
      return found!;
    });
    expect(disabledBtn.disabled).toBe(true);

    // Right-click with cursor on alias `u` -> enabled context menu item opens rename panel.
    placeCursor(view, sql.indexOf("u.id"));
    editorRoot.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const renameBtn = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((btn) => btn.textContent?.includes("Rename alias"));
      expect(found).toBeDefined();
      expect(found!.disabled).toBe(false);
      return found!;
    });

    renameBtn.click();
    await nextTick();
    expect(host.querySelector("[data-sql-rename-alias-panel]")).not.toBeNull();
    await typeAndSubmitRename(host, "usr", "Enter");
    expect(view.state.doc.toString()).toBe("SELECT usr.id FROM users usr");

    // Read-only editor blocks Shift+F6 rename.
    const readonlyMount = await mountEditor(sql, { readOnly: true });
    placeCursor(readonlyMount.view, sql.indexOf("u.id"));
    pressShiftF6(readonlyMount.view);
    await nextTick();
    expect(readonlyMount.host.querySelector("[data-sql-rename-alias-panel]")).toBeNull();
  });

  it("honors customized keyboard shortcuts for renameSqlAlias", async () => {
    const sql = "SELECT u.id FROM users u";
    const { view, host, settingsStore } = await mountEditor(sql);
    settingsStore.updateEditorSettings({
      shortcuts: {
        ...settingsStore.editorSettings.shortcuts,
        renameSqlAlias: "Alt+Shift+R",
      },
    });
    await nextTick();
    placeCursor(view, sql.indexOf("u.id"));

    // Default Shift+F6 no longer opens rename panel.
    pressShiftF6(view);
    await nextTick();
    expect(host.querySelector("[data-sql-rename-alias-panel]")).toBeNull();

    // Custom Alt+Shift+R opens rename panel.
    const event = new KeyboardEvent("keydown", { key: "R", keyCode: 82, code: "KeyR", altKey: true, shiftKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(event, "keyCode", { get: () => 82 });
    view.contentDOM.dispatchEvent(event);
    await nextTick();
    expect(host.querySelector("[data-sql-rename-alias-panel]")).not.toBeNull();
  });
});
