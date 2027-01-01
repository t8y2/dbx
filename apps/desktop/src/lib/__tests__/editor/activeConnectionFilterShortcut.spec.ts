// @vitest-environment happy-dom
import { dispatchActiveConnectionFilterShortcut, nextActiveConnectionFilter } from "@/lib/sidebar/activeConnectionFilter";
import { expect, it, vi } from "vitest";
import { isToggleActiveConnectionFilterShortcut } from "@/lib/editor/keyboardShortcuts";
import { normalizeShortcutSettings } from "@/lib/editor/shortcutRegistry";

it("supports binding the active connection filter without reserving F12 or intercepting composition", () => {
  const event = { key: "F12" };
  const bindings = normalizeShortcutSettings({ toggleActiveConnectionFilter: "F12" });
  expect(isToggleActiveConnectionFilterShortcut(event)).toBe(false);
  expect(isToggleActiveConnectionFilterShortcut(event, bindings)).toBe(true);
  expect(isToggleActiveConnectionFilterShortcut({ ...event, isComposing: true }, bindings)).toBe(false);
  expect(isToggleActiveConnectionFilterShortcut({ ...event, shiftKey: true }, bindings)).toBe(false);
  expect(isToggleActiveConnectionFilterShortcut(event, { ...bindings, toggleActiveConnectionFilter: "" })).toBe(false);
});

it("dispatches modified or function bindings from search, without intercepting text entry, dialogs, repeats or disconnected sessions", () => {
  const toggleActiveConnectionFilter = vi.fn();
  const sidebar = { toggleActiveConnectionFilter };
  const input = document.createElement("input");
  const press = (binding: string, options: KeyboardEventInit, count = 1) => {
    const e = new KeyboardEvent("keydown", { cancelable: true, ...options });
    input.addEventListener("keydown", (event) => dispatchActiveConnectionFilterShortcut(event, normalizeShortcutSettings({ toggleActiveConnectionFilter: binding }), count, sidebar), { once: true });
    input.dispatchEvent(e);
    return e.defaultPrevented;
  };
  expect(press("F12", { key: "F12" })).toBe(true);
  expect(press("F12", { key: "F12", repeat: true })).toBe(true);
  expect(press("Ctrl+K", { key: "k", ctrlKey: true })).toBe(true);
  expect(press("K", { key: "k" })).toBe(false);
  expect(press("F12", { key: "F12" }, 0)).toBe(false);
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.appendChild(input);
  expect(press("F12", { key: "F12" })).toBe(false);
  expect(toggleActiveConnectionFilter).toHaveBeenCalledTimes(2);
});

it("refuses to enable the filter after the last connection closes", () => {
  expect(nextActiveConnectionFilter(false, 1)).toBe(true);
  expect(nextActiveConnectionFilter(true, 1)).toBe(false);
  expect(nextActiveConnectionFilter(false, 0)).toBe(false);
  expect(nextActiveConnectionFilter(true, 0)).toBe(false);
});
