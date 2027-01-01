// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { workspaceDialogShortcut } from "./workspaceDialogShortcut";
import { findShortcutConflict, normalizeShortcutSettings, shortcutSettingsForPreset } from "./shortcutRegistry";

afterEach(() => document.body.replaceChildren());

it("does not reserve workspace dialog combinations in built-in presets", () => {
  for (const preset of ["dbx", "jetbrains", "eclipse"] as const) {
    expect(shortcutSettingsForPreset(preset)).toMatchObject({ newConnection: "", openDataTransfer: "", openDataCompare: "" });
  }
});

it("retains separate bindings and detects existing and new global conflicts", () => {
  const shortcuts = normalizeShortcutSettings({ newConnection: "Shift+Alt+F7", openDataTransfer: "Shift+Alt+F8", openDataCompare: "Shift+Alt+F9" });
  expect(shortcuts).toMatchObject({ newConnection: "Shift+Alt+F7", openDataTransfer: "Shift+Alt+F8", openDataCompare: "Shift+Alt+F9" });
  expect(findShortcutConflict("newConnection", shortcuts.newQuery, shortcuts)).toBe("newQuery");
  expect(findShortcutConflict("openDataCompare", shortcuts.openDataTransfer, shortcuts)).toBe("openDataTransfer");
  expect(findShortcutConflict("openDataTransfer", "", shortcuts)).toBeNull();
});

function dispatch(target: HTMLElement, key: string, overrides: KeyboardEventInit = {}, hasConnections = true) {
  const shortcuts = normalizeShortcutSettings({ newConnection: "Shift+Alt+F7", openDataTransfer: "Shift+Alt+F8", openDataCompare: "Shift+Alt+F9" });
  const event = new KeyboardEvent("keydown", { key, shiftKey: true, altKey: true, ...overrides });
  let action: string | undefined;
  target.addEventListener("keydown", (e) => (action = workspaceDialogShortcut(e, shortcuts, hasConnections)), { once: true });
  target.dispatchEvent(event);
  return action;
}

it("resolves the configured entry only once outside modal and editing surfaces", () => {
  expect(dispatch(document.body, "F7")).toBe("newConnection");
  expect(dispatch(document.body, "F8")).toBe("openDataTransfer");
  expect(dispatch(document.body, "F9")).toBe("openDataCompare");
  expect(dispatch(document.body, "F9", { repeat: true })).toBeUndefined();
  expect(dispatch(document.body, "F7", { isComposing: true })).toBeUndefined();
  document.body.innerHTML = '<div data-slot="dialog-overlay" data-state="open"></div>';
  expect(dispatch(document.body, "F7")).toBeUndefined();
});

it.each(["<textarea></textarea>", "<input>", "<select></select>", '<div contenteditable="true"></div>', '<button data-shortcut-input="newConnection"></button>', '<button role="combobox"></button>'])("leaves %s in control of input", (html) => {
  document.body.innerHTML = html;
  expect(dispatch(document.body.firstElementChild as HTMLElement, "F8")).toBeUndefined();
});

it("honors the toolbar prerequisite for transfer and compare on an empty workspace", () => {
  expect(dispatch(document.body, "F7", {}, false)).toBe("newConnection");
  expect(dispatch(document.body, "F8", {}, false)).toBeUndefined();
  expect(dispatch(document.body, "F9", {}, false)).toBeUndefined();
});

it("accepts explicit bindings from the SQL body but leaves search, widgets and unrelated editors alone", () => {
  document.body.innerHTML = `
    <div data-query-editor-root>
      <input type="search">
      <div class="cm-content" contenteditable="true" role="textbox"><span>SELECT 1</span><input><span role="textbox"></span></div>
    </div>
    <div class="cm-content" contenteditable="true" role="textbox"></div>
  `;
  const sql = document.querySelector<HTMLElement>(".cm-content")!;
  expect(dispatch(sql, "F7")).toBe("newConnection");
  expect(dispatch(sql.firstElementChild as HTMLElement, "F8")).toBe("openDataTransfer");
  expect(dispatch(sql, "F9")).toBe("openDataCompare");
  expect(dispatch(sql, "F7", { isComposing: true })).toBeUndefined();
  expect(dispatch(sql, "F8", { repeat: true })).toBeUndefined();
  for (const field of document.querySelectorAll<HTMLElement>("input, span[role=textbox], body > .cm-content")) {
    expect(dispatch(field, "F8")).toBeUndefined();
  }
  sql.parentElement!.setAttribute("role", "dialog");
  expect(dispatch(sql, "F7")).toBeUndefined();
});
