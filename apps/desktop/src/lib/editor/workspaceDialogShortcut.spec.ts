// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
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
