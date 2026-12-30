import { expect, it } from "vitest";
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
