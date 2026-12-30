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
