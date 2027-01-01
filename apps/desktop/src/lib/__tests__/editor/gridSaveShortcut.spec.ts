import { expect, it } from "vitest";
import { isGridSaveShortcut, isSaveShortcut, saveShortcutSurface } from "@/lib/editor/keyboardShortcuts";
import { findShortcutConflict, normalizeShortcutSettings } from "@/lib/editor/shortcutRegistry";

it("keeps SQL save and grid submit independent after rebinding, clearing and IME input", () => {
  const sql = { key: "s", ctrlKey: true };
  const grid = { ...sql, altKey: true };
  const shortcuts = normalizeShortcutSettings({ saveSql: "Ctrl+S", saveGridChanges: "Ctrl+Alt+S" });
  expect(isGridSaveShortcut(grid, shortcuts)).toBe(true);
  expect(isSaveShortcut(grid, shortcuts)).toBe(false);
  expect(isGridSaveShortcut(sql, shortcuts)).toBe(false);
  expect(isSaveShortcut(sql, shortcuts)).toBe(true);
  expect(isGridSaveShortcut({ ...grid, isComposing: true }, shortcuts)).toBe(false);
  expect(isGridSaveShortcut(sql, { ...shortcuts, saveGridChanges: "" })).toBe(false);
  expect(findShortcutConflict("saveGridChanges", "F2", shortcuts)).toBe("editCell");
});

it("does not fall through to the SQL dialog when the result grid has no pending changes", () => {
  expect(saveShortcutSurface({ activeTabMode: "query", gridFocused: true })).toBe("none");
  expect(saveShortcutSurface({ activeTabMode: "query", gridFocused: false })).toBe("query");
  expect(saveShortcutSurface({ activeTabMode: "query", settingsPageOpen: true, gridFocused: true })).toBe("settings");
});

it.each([
  ["F2", "editCell"],
  ["Delete", "deleteCurrentRow"],
  ["Ctrl+Shift+D", "editTableStructure"],
] as const)("does not migrate %s over the default grid binding for %s", (saveSql, action) => {
  const shortcuts = normalizeShortcutSettings({ saveSql }, "Win32");
  expect(shortcuts.saveSql).toBe(saveSql);
  expect(shortcuts.saveGridChanges).toBe("");
  expect(shortcuts[action]).toBe(normalizeShortcutSettings(undefined, "Win32")[action]);
});

it("inherits a legacy key released by the grid and keeps explicit bindings intact", () => {
  expect(normalizeShortcutSettings({ saveSql: "F2", editCell: "F3" }).saveGridChanges).toBe("F2");
  expect(normalizeShortcutSettings({ saveSql: "F2", saveGridChanges: "Alt+S" }).saveGridChanges).toBe("Alt+S");
});
