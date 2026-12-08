// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import {
  eventToModifierOnlyShortcut,
  eventToShortcut,
  isBrowserTaskManagerShortcut,
  isCaretBrowsingShortcut,
  shouldBlockCaretBrowsing,
  isConvertNamingStyleShortcut,
  isCommitTransactionShortcut,
  copyResultColumnIndexFromShortcut,
  isEditCellShortcut,
  isEditSidebarTableStructureShortcut,
  isEditTableStructureShortcut,
  isExecuteSqlInNewResultTabShortcut,
  isExecuteSqlShortcut,
  isDefaultQueryShortcutTarget,
  isGoToColumnShortcut,
  isFocusWhereShortcut,
  isGoToFirstPageShortcut,
  isGoToLastPageShortcut,
  isGoToNextPageShortcut,
  isGoToPreviousPageShortcut,
  isToggleZenModeShortcut,
  isOpenConnectionPickerShortcut,
  isOpenDatabasePickerShortcut,
  isOpenSchemaPickerShortcut,
  isSidebarFocusedTarget,
  isToggleAiPanelShortcut,
  matchesModifierOnlyShortcut,
  matchesShortcut,
  saveShortcutSurface,
  tabSwitcherDirectionFromShortcut,
  tabSwitcherReverseShortcut,
} from "@/lib/editor/keyboardShortcuts";
import { formatShortcutDisplay, isMacShortcutPlatform } from "@/lib/editor/shortcutDisplay";
import { shortcutToCodeMirrorKey } from "@/lib/editor/shortcutRegistry";

describe("keyboard shortcut matching", () => {
  it("routes Cmd+Enter by focus surface while preserving editor execution", () => {
    const sidebar = document.createElement("div");
    sidebar.dataset.appSidebar = "";
    const row = document.createElement("button");
    sidebar.append(row);
    document.body.append(sidebar);

    expect(isExecuteSqlShortcut({ key: "Enter", metaKey: true }, undefined)).toBe(true);
    expect(isSidebarFocusedTarget(row, false)).toBe(true);
    expect(isSidebarFocusedTarget(document.body, true)).toBe(true);
    const editor = document.createElement("div");
    editor.dataset.queryEditorRoot = "";
    document.body.append(editor);
    expect(isSidebarFocusedTarget(editor, false)).toBe(false);
    expect(isSidebarFocusedTarget(document.createElement("textarea"), false)).toBe(false);
    const objectSearch = document.createElement("input");
    objectSearch.dataset.objectSearchInput = "";
    document.body.append(objectSearch);
    expect(isDefaultQueryShortcutTarget(objectSearch, false)).toBe(true);
    expect(isDefaultQueryShortcutTarget(editor, false)).toBe(false);

    sidebar.remove();
    editor.remove();
    objectSearch.remove();
  });

  it("matches configured WHERE focus on macOS and Windows while respecting a cleared binding", () => {
    expect(isFocusWhereShortcut({ key: "L", metaKey: true, shiftKey: true }, { focusWhere: "Mod+Shift+L" }, "MacIntel")).toBe(true);
    expect(isFocusWhereShortcut({ key: "L", ctrlKey: true, shiftKey: true }, { focusWhere: "Mod+Shift+L" }, "Win32")).toBe(true);
    expect(isFocusWhereShortcut({ key: "L", ctrlKey: true, shiftKey: true }, { focusWhere: "" }, "Win32")).toBe(false);
    expect(isFocusWhereShortcut({ key: "L", ctrlKey: true, shiftKey: true }, undefined, "Win32")).toBe(false);
    expect(isFocusWhereShortcut({ key: "L", metaKey: true, shiftKey: true }, undefined, "MacIntel")).toBe(false);
  });

  it("records modifier-only mouse shortcut settings", () => {
    expect(eventToModifierOnlyShortcut({ key: "Alt", altKey: true })).toBe("Alt");
    expect(eventToModifierOnlyShortcut({ key: "Shift", shiftKey: true })).toBe("Shift");
    expect(eventToModifierOnlyShortcut({ key: "Control", ctrlKey: true }, "Win32")).toBe("Mod");
    expect(eventToModifierOnlyShortcut({ key: "Meta", metaKey: true }, "Win32")).toBe("Meta");
    expect(eventToModifierOnlyShortcut({ key: "Meta", metaKey: true }, "MacIntel")).toBe("Mod");
    expect(eventToModifierOnlyShortcut({ key: "Control", ctrlKey: true }, "MacIntel")).toBe("Ctrl");
    expect(eventToModifierOnlyShortcut({ key: "A", altKey: true })).toBeNull();
  });

  it("matches a configured mouse modifier exactly", () => {
    expect(matchesModifierOnlyShortcut({ altKey: true }, "Alt")).toBe(true);
    expect(matchesModifierOnlyShortcut({ ctrlKey: true }, "Mod")).toBe(true);
    expect(matchesModifierOnlyShortcut({ metaKey: true }, "Mod")).toBe(true);
    expect(matchesModifierOnlyShortcut({ ctrlKey: true }, "Ctrl")).toBe(true);
    expect(matchesModifierOnlyShortcut({ metaKey: true }, "Meta")).toBe(true);
    expect(matchesModifierOnlyShortcut({ altKey: true, shiftKey: true }, "Alt")).toBe(false);
    expect(matchesModifierOnlyShortcut({ shiftKey: true }, "")).toBe(false);
  });

  it("records the plus key without losing it to the separator", () => {
    expect(eventToShortcut({ key: "+", ctrlKey: true }, "Win32")).toBe("Mod+Plus");
    expect(eventToShortcut({ key: "+", ctrlKey: true, shiftKey: true }, "Win32")).toBe("Shift+Mod+Plus");
  });

  it("records shifted punctuation by its unshifted key so CodeMirror can resolve the binding", () => {
    // CodeMirror registers and looks up "Shift-" bindings against the physical
    // key ("/"), never the shifted character ("?"), so recording "?" produced a
    // binding that could never fire.
    expect(eventToShortcut({ key: "?", code: "Slash", ctrlKey: true, shiftKey: true }, "Win32")).toBe("Shift+Mod+/");
    expect(shortcutToCodeMirrorKey(eventToShortcut({ key: "?", code: "Slash", ctrlKey: true, shiftKey: true }, "Win32")!)).toBe("Shift-Mod-/");

    expect(eventToShortcut({ key: "!", code: "Digit1", ctrlKey: true, shiftKey: true }, "Win32")).toBe("Shift+Mod+1");
    expect(eventToShortcut({ key: ":", code: "Semicolon", altKey: true, shiftKey: true }, "Win32")).toBe("Shift+Alt+;");
  });

  it("matches a press against a shortcut stored with the unshifted key", () => {
    const press = { key: "?", code: "Slash", ctrlKey: true, shiftKey: true };
    expect(matchesShortcut(press, "Shift+Mod+/", "Win32")).toBe(true);
    // The shifted character still matches, so shortcuts saved by older versions keep working.
    expect(matchesShortcut(press, "Shift+Mod+?", "Win32")).toBe(true);
    // A different physical key must not match.
    expect(matchesShortcut({ key: "?", code: "Period", ctrlKey: true, shiftKey: true }, "Shift+Mod+/", "Win32")).toBe(false);
  });

  it("leaves unshifted and letter keys untouched", () => {
    expect(eventToShortcut({ key: "/", code: "Slash", ctrlKey: true }, "Win32")).toBe("Mod+/");
    expect(eventToShortcut({ key: "A", code: "KeyA", ctrlKey: true, shiftKey: true }, "Win32")).toBe("Shift+Mod+A");
  });

  it("records Mod+/ from Windows Chinese IME punctuation, Process keys, and numpad divide", () => {
    // Chinese IME converts "/" to "、" (Ideographic comma)
    expect(eventToShortcut({ key: "、", code: "Slash", ctrlKey: true }, "Win32")).toBe("Mod+/");
    // Windows IME keydown with "Process" key
    expect(eventToShortcut({ key: "Process", code: "Slash", ctrlKey: true }, "Win32")).toBe("Mod+/");
    expect(eventToShortcut({ key: "Process", code: "Slash", ctrlKey: true, isComposing: true }, "Win32")).toBe("Mod+/");
    // Numpad divide key (which may report "Divide" or "/")
    expect(eventToShortcut({ key: "Divide", code: "NumpadDivide", ctrlKey: true }, "Win32")).toBe("Mod+/");
    expect(eventToShortcut({ key: "/", code: "NumpadDivide", ctrlKey: true }, "Win32")).toBe("Mod+/");
  });

  it("matches Mod+/ against Chinese IME punctuation, Process keys, and numpad divide", () => {
    expect(matchesShortcut({ key: "、", code: "Slash", ctrlKey: true }, "Mod+/", "Win32")).toBe(true);
    expect(matchesShortcut({ key: "Process", code: "Slash", ctrlKey: true }, "Mod+/", "Win32")).toBe(true);
    expect(matchesShortcut({ key: "Process", code: "Slash", ctrlKey: true, isComposing: true }, "Mod+/", "Win32")).toBe(true);
    expect(matchesShortcut({ key: "Divide", code: "NumpadDivide", ctrlKey: true }, "Mod+/", "Win32")).toBe(true);
    expect(matchesShortcut({ key: "/", code: "NumpadDivide", ctrlKey: true }, "Mod+/", "Win32")).toBe(true);
  });

  it.each([
    ["¨", "KeyU", "Shift+Alt+U"],
    ["Ò", "KeyL", "Shift+Alt+L"],
  ])("records macOS Option-modified %s by physical letter", (key, code, expected) => {
    expect(eventToShortcut({ key, code, altKey: true, shiftKey: true }, "MacIntel")).toBe(expected);
  });

  it("matches the naming style shortcut by physical key and rejects extra modifiers", () => {
    const macEvent = { key: "Ç", code: "KeyC", altKey: true, shiftKey: true };
    expect(isConvertNamingStyleShortcut(macEvent, undefined, "MacIntel")).toBe(true);
    expect(isConvertNamingStyleShortcut({ key: "c", code: "KeyC", altKey: true, shiftKey: true }, undefined, "Win32")).toBe(true);

    // Extra Ctrl/Meta held must not fire the Shift+Alt+C default binding.
    expect(isConvertNamingStyleShortcut({ ...macEvent, ctrlKey: true }, undefined, "MacIntel")).toBe(false);
    expect(isConvertNamingStyleShortcut({ ...macEvent, metaKey: true }, undefined, "MacIntel")).toBe(false);

    // Custom settings are honored.
    expect(isConvertNamingStyleShortcut({ key: "n", code: "KeyN", altKey: true, shiftKey: true }, { convertNamingStyle: "Shift+Alt+N" }, "Win32")).toBe(true);
    expect(isConvertNamingStyleShortcut({ key: "c", code: "KeyC", altKey: true, shiftKey: true }, { convertNamingStyle: "Shift+Alt+N" }, "Win32")).toBe(false);
  });

  it("keeps Control distinct from Command when recording macOS shortcuts", () => {
    const controlShortcut = eventToShortcut({ key: "b", ctrlKey: true }, "MacIntel");

    expect(controlShortcut).toBe("Ctrl+B");
    expect(formatShortcutDisplay(controlShortcut!, "MacIntel")).toBe("⌃ B");
    expect(matchesShortcut({ key: "b", ctrlKey: true }, controlShortcut!, "MacIntel")).toBe(true);
    expect(matchesShortcut({ key: "b", metaKey: true }, controlShortcut!, "MacIntel")).toBe(false);
    expect(eventToShortcut({ key: "b", metaKey: true }, "MacIntel")).toBe("Mod+B");
    expect(matchesShortcut({ key: "b", metaKey: true }, "Mod+B", "MacIntel")).toBe(true);
    expect(matchesShortcut({ key: "b", ctrlKey: true }, "Mod+B", "MacIntel")).toBe(false);
    expect(matchesShortcut({ key: "b", ctrlKey: true, metaKey: true }, "Mod+B", "MacIntel")).toBe(false);
  });

  it("preserves non-macOS Mod recording compatibility", () => {
    expect(eventToShortcut({ key: "b", ctrlKey: true }, "Win32")).toBe("Mod+B");
    expect(eventToShortcut({ key: "b", metaKey: true }, "Win32")).toBe("Mod+B");
    expect(matchesShortcut({ key: "b", ctrlKey: true }, "Mod+B", "Win32")).toBe(true);
    expect(matchesShortcut({ key: "b", metaKey: true }, "Mod+B", "Win32")).toBe(true);
  });

  it("preserves combined platform modifiers", () => {
    const combinedShortcut = eventToShortcut({ key: "b", ctrlKey: true, metaKey: true, shiftKey: true, altKey: true }, "MacIntel");

    expect(combinedShortcut).toBe("Shift+Ctrl+Mod+Alt+B");
    expect(
      matchesShortcut(
        {
          key: "b",
          ctrlKey: true,
          metaKey: true,
          shiftKey: true,
          altKey: true,
        },
        combinedShortcut!,
        "MacIntel",
      ),
    ).toBe(true);
    expect(matchesShortcut({ key: "b", ctrlKey: true, shiftKey: true, altKey: true }, combinedShortcut!, "MacIntel")).toBe(false);
    expect(matchesShortcut({ key: "b", metaKey: true, shiftKey: true, altKey: true }, combinedShortcut!, "MacIntel")).toBe(false);

    const nonMacCombinedShortcut = eventToShortcut({ key: "b", ctrlKey: true, metaKey: true, shiftKey: true, altKey: true }, "Win32");
    expect(nonMacCombinedShortcut).toBe("Shift+Mod+Meta+Alt+B");
    expect(
      matchesShortcut(
        {
          key: "b",
          ctrlKey: true,
          metaKey: true,
          shiftKey: true,
          altKey: true,
        },
        nonMacCombinedShortcut!,
        "Win32",
      ),
    ).toBe(true);
    expect(matchesShortcut({ key: "b", ctrlKey: true, shiftKey: true, altKey: true }, nonMacCombinedShortcut!, "Win32")).toBe(false);
    expect(matchesShortcut({ key: "b", metaKey: true, shiftKey: true, altKey: true }, nonMacCombinedShortcut!, "Win32")).toBe(false);
  });

  it("matches canonical plus-key shortcuts", () => {
    expect(matchesShortcut({ key: "+", ctrlKey: true }, "Mod+Plus", "Win32")).toBe(true);
    expect(matchesShortcut({ key: "+", ctrlKey: true, shiftKey: true }, "Shift+Mod+Plus", "Win32")).toBe(true);
  });

  it("matches the configurable execute-in-new-result-tab shortcut", () => {
    const isMac = isMacShortcutPlatform();
    const platformModEvent = isMac ? { key: "\\", metaKey: true } : { key: "\\", ctrlKey: true };

    expect(
      isExecuteSqlInNewResultTabShortcut(platformModEvent, {
        executeSqlInNewResultTab: "Mod+\\",
      }),
    ).toBe(true);
    expect(isExecuteSqlInNewResultTabShortcut({ ...platformModEvent, shiftKey: true }, { executeSqlInNewResultTab: "Mod+\\" })).toBe(false);
    expect(isExecuteSqlInNewResultTabShortcut({ key: "\\", ctrlKey: true }, { executeSqlInNewResultTab: "Mod+\\" })).toBe(!isMac);
    expect(isExecuteSqlInNewResultTabShortcut({ key: "\\", metaKey: true }, { executeSqlInNewResultTab: "Mod+\\" })).toBe(true);
  });

  it("matches the configurable Zen mode shortcut", () => {
    const platformModEvent = isMacShortcutPlatform() ? { key: "F12", metaKey: true, shiftKey: true } : { key: "F12", ctrlKey: true, shiftKey: true };

    expect(
      isToggleZenModeShortcut(platformModEvent, {
        toggleZenMode: "Shift+Mod+F12",
      }),
    ).toBe(true);
    expect(isToggleZenModeShortcut({ ...platformModEvent, shiftKey: false }, { toggleZenMode: "Shift+Mod+F12" })).toBe(false);
    expect(isToggleZenModeShortcut(platformModEvent, { toggleZenMode: "" })).toBe(false);
  });

  it("matches the toolbar picker shortcuts by default and with custom bindings", () => {
    const modEvent = (key: string) => (isMacShortcutPlatform() ? { key, metaKey: true, altKey: true } : { key, ctrlKey: true, altKey: true });

    expect(isOpenConnectionPickerShortcut(modEvent("c"))).toBe(true);
    expect(isOpenDatabasePickerShortcut(modEvent("d"))).toBe(true);
    expect(isOpenSchemaPickerShortcut(modEvent("s"))).toBe(true);
    expect(isOpenConnectionPickerShortcut(modEvent("d"))).toBe(false);
    expect(isOpenConnectionPickerShortcut({ ...modEvent("c"), altKey: false })).toBe(false);
    expect(isOpenDatabasePickerShortcut({ key: "b", ctrlKey: true, altKey: true }, { openDatabasePicker: "Mod+Alt+B" })).toBe(true);
    expect(isOpenDatabasePickerShortcut(modEvent("d"), { openDatabasePicker: "Mod+Alt+B" })).toBe(false);
    expect(isOpenSchemaPickerShortcut(modEvent("s"), { openSchemaPicker: "" })).toBe(false);
    expect(isOpenSchemaPickerShortcut({ ...modEvent("s"), isComposing: true })).toBe(false);
  });

  it("matches the platform-specific AI panel shortcut", () => {
    expect(isToggleAiPanelShortcut({ key: "i", ctrlKey: true, metaKey: true }, undefined, "MacIntel")).toBe(true);
    expect(isToggleAiPanelShortcut({ key: "i", ctrlKey: true, altKey: true }, undefined, "Win32")).toBe(true);
    expect(isToggleAiPanelShortcut({ key: "a", ctrlKey: true, shiftKey: true }, { toggleAiPanel: "Mod+Shift+A" }, "Win32")).toBe(true);
    expect(isToggleAiPanelShortcut({ key: "i", ctrlKey: true, metaKey: true }, { toggleAiPanel: "" }, "MacIntel")).toBe(false);
  });

  it("matches legacy plus-key shortcuts saved with plus as a separator", () => {
    expect(matchesShortcut({ key: "+", ctrlKey: true }, "Mod++", "Win32")).toBe(true);
    expect(matchesShortcut({ key: "+", ctrlKey: true, shiftKey: true }, "Shift+Mod++", "Win32")).toBe(true);
  });

  it("matches only the configured go-to-column shortcut", () => {
    expect(isGoToColumnShortcut({ key: "g", ctrlKey: true }, { goToColumn: "Mod+G" }, "Win32")).toBe(true);
    expect(isGoToColumnShortcut({ key: "g", ctrlKey: true, shiftKey: true }, { goToColumn: "Mod+G" }, "Win32")).toBe(false);
    expect(isGoToColumnShortcut({ key: "j", ctrlKey: true }, { goToColumn: "Mod+G" }, "Win32")).toBe(false);
  });

  it("does not match an empty or composing go-to-column shortcut", () => {
    expect(isGoToColumnShortcut({ key: "g", ctrlKey: true })).toBe(false);
    expect(isGoToColumnShortcut({ key: "g", ctrlKey: true }, { goToColumn: "" })).toBe(false);
    expect(isGoToColumnShortcut({ key: "g", ctrlKey: true, isComposing: true }, { goToColumn: "Mod+G" })).toBe(false);
  });

  it("matches the edit-cell shortcut F2 by default on Windows and macOS", () => {
    expect(isEditCellShortcut({ key: "F2" }, undefined, "Win32")).toBe(true);
    expect(isEditCellShortcut({ key: "F2" }, undefined, "MacIntel")).toBe(true);
    expect(isEditCellShortcut({ key: "F2", ctrlKey: true }, undefined, "Win32")).toBe(false);
    expect(isEditCellShortcut({ key: "F2", shiftKey: true }, undefined, "Win32")).toBe(false);
    expect(isEditCellShortcut({ key: "F2", altKey: true }, undefined, "Win32")).toBe(false);
    expect(isEditCellShortcut({ key: "F3" }, undefined, "Win32")).toBe(false);
  });

  it("honors custom and disabled edit-cell shortcuts", () => {
    expect(isEditCellShortcut({ key: "e", ctrlKey: true }, { editCell: "Mod+E" }, "Win32")).toBe(true);
    expect(isEditCellShortcut({ key: "F2" }, { editCell: "Mod+E" }, "Win32")).toBe(false);
    expect(isEditCellShortcut({ key: "F2" }, { editCell: "" }, "Win32")).toBe(false);
    expect(isEditCellShortcut({ key: "F2", isComposing: true }, undefined, "Win32")).toBe(false);
  });

  it("matches the edit-table-structure shortcut on Windows and macOS", () => {
    expect(isEditTableStructureShortcut({ key: "d", ctrlKey: true, shiftKey: true }, undefined, "Win32")).toBe(true);
    expect(isEditTableStructureShortcut({ key: "d", metaKey: true, shiftKey: true }, undefined, "MacIntel")).toBe(true);
    expect(isEditTableStructureShortcut({ key: "d", ctrlKey: true }, undefined, "Win32")).toBe(false);
    expect(isEditTableStructureShortcut({ key: "d", ctrlKey: true }, undefined, "MacIntel")).toBe(false);
  });

  it("honors custom and disabled edit-table-structure shortcuts", () => {
    expect(isEditTableStructureShortcut({ key: "e", ctrlKey: true, shiftKey: true }, { editTableStructure: "Shift+Mod+E" }, "Win32")).toBe(true);
    expect(isEditTableStructureShortcut({ key: "d", ctrlKey: true }, { editTableStructure: "Shift+Mod+E" }, "Win32")).toBe(false);
    expect(isEditTableStructureShortcut({ key: "d", ctrlKey: true }, { editTableStructure: "" }, "Win32")).toBe(false);
    expect(isEditTableStructureShortcut({ key: "d", ctrlKey: true, isComposing: true }, undefined, "Win32")).toBe(false);
  });

  it("matches the sidebar edit-table-structure shortcut F4", () => {
    expect(isEditSidebarTableStructureShortcut({ key: "F4" }, undefined, "Win32")).toBe(true);
    expect(isEditSidebarTableStructureShortcut({ key: "F4" }, undefined, "MacIntel")).toBe(true);
    expect(isEditSidebarTableStructureShortcut({ key: "F4", ctrlKey: true }, undefined, "Win32")).toBe(false);
  });

  it("honors custom and disabled sidebar edit-table-structure shortcuts", () => {
    expect(isEditSidebarTableStructureShortcut({ key: "s", ctrlKey: true, altKey: true }, { editSidebarTableStructure: "Mod+Alt+S" }, "Win32")).toBe(true);
    expect(isEditSidebarTableStructureShortcut({ key: "F4" }, { editSidebarTableStructure: "Mod+Alt+S" }, "Win32")).toBe(false);
    expect(isEditSidebarTableStructureShortcut({ key: "F4" }, { editSidebarTableStructure: "" }, "Win32")).toBe(false);
    expect(isEditSidebarTableStructureShortcut({ key: "F4", isComposing: true }, undefined, "Win32")).toBe(false);
  });

  it.each([
    ["goToFirstPage", isGoToFirstPageShortcut, "F1"],
    ["goToPreviousPage", isGoToPreviousPageShortcut, "F2"],
    ["goToNextPage", isGoToNextPageShortcut, "F3"],
    ["goToLastPage", isGoToLastPageShortcut, "F4"],
  ] as const)("matches only the configured pagination shortcut for %s", (actionId, matcher, key) => {
    const shortcuts = { [actionId]: `Alt+${key}` };

    expect(matcher({ key, altKey: true }, shortcuts)).toBe(true);
    expect(matcher({ key }, shortcuts)).toBe(false);
    expect(matcher({ key: "F8", altKey: true }, shortcuts)).toBe(false);
    expect(matcher({ key, altKey: true, isComposing: true }, shortcuts)).toBe(false);
    expect(matcher({ key, altKey: true })).toBe(false);
  });

  it("matches only the configured commit-transaction shortcut", () => {
    const shortcuts = { commitTransaction: "Shift+Mod+C" } as const;

    expect(isCommitTransactionShortcut({ key: "C", ctrlKey: true, shiftKey: true }, shortcuts)).toBe(true);
    expect(isCommitTransactionShortcut({ key: "C", ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isCommitTransactionShortcut({ key: "C", ctrlKey: true }, shortcuts)).toBe(false);
    expect(isCommitTransactionShortcut({ key: "C", shiftKey: true }, shortcuts)).toBe(false);
    expect(isCommitTransactionShortcut({ key: "C", ctrlKey: true, shiftKey: true }, { commitTransaction: "" })).toBe(false);
    expect(isCommitTransactionShortcut({ key: "C", ctrlKey: true, shiftKey: true, isComposing: true }, shortcuts)).toBe(false);
  });
});

describe("copyResultColumnIndexFromShortcut", () => {
  it("leaves every result-column action unassigned until configured", () => {
    for (const digit of [1, 2, 3, 4, 5]) {
      expect(copyResultColumnIndexFromShortcut({ key: String(digit), altKey: true })).toBeNull();
    }
  });

  it("ignores digits beyond five, plain digits, and extra modifiers", () => {
    expect(copyResultColumnIndexFromShortcut({ key: "6", altKey: true })).toBeNull();
    expect(copyResultColumnIndexFromShortcut({ key: "0", altKey: true })).toBeNull();
    expect(copyResultColumnIndexFromShortcut({ key: "1" })).toBeNull();
    // AltGr presses report Ctrl+Alt together and must not trigger the copy.
    expect(copyResultColumnIndexFromShortcut({ key: "1", altKey: true, ctrlKey: true })).toBeNull();
    expect(copyResultColumnIndexFromShortcut({ key: "1", altKey: true, shiftKey: true })).toBeNull();
  });

  it("follows customized bindings in either direction", () => {
    const shortcuts = { copyResultColumn1: "Alt+9" } as const;

    expect(copyResultColumnIndexFromShortcut({ key: "9", altKey: true }, shortcuts)).toBe(1);
    expect(copyResultColumnIndexFromShortcut({ key: "1", altKey: true }, shortcuts)).toBeNull();
  });

  it("ignores cleared bindings and IME composition", () => {
    expect(copyResultColumnIndexFromShortcut({ key: "2", altKey: true }, { copyResultColumn2: "" })).toBeNull();
    expect(copyResultColumnIndexFromShortcut({ key: "2", altKey: true, isComposing: true })).toBeNull();
  });
});

describe("tabSwitcherDirectionFromShortcut", () => {
  it("advances forward on the default Ctrl+Tab", () => {
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab", ctrlKey: true }, { tabSwitcher: "Ctrl+Tab" })).toBe(1);
  });

  it("moves backward when Shift is added to the configured shortcut", () => {
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab", ctrlKey: true, shiftKey: true }, { tabSwitcher: "Ctrl+Tab" })).toBe(-1);
  });

  it("ignores unrelated keys and modifiers", () => {
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab" }, { tabSwitcher: "Ctrl+Tab" })).toBeNull();
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab", ctrlKey: true, altKey: true }, { tabSwitcher: "Ctrl+Tab" })).toBeNull();
    expect(tabSwitcherDirectionFromShortcut({ key: "w", ctrlKey: true }, { tabSwitcher: "Ctrl+Tab" })).toBeNull();
  });

  it("honors a remapped shortcut and does not reverse when it already uses Shift", () => {
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab", ctrlKey: true, shiftKey: true }, { tabSwitcher: "Shift+Ctrl+Tab" })).toBe(1);
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab", ctrlKey: true }, { tabSwitcher: "Shift+Ctrl+Tab" })).toBeNull();
  });

  it("matches native prototype-getter KeyboardEvents for Ctrl+Shift+Tab across platforms", () => {
    // Real browser/WebView KeyboardEvents expose key/code/ctrlKey/shiftKey on
    // KeyboardEvent.prototype rather than as own enumerable properties, so
    // `{ ...event, shiftKey: false }` would drop every key field.
    const protoEvent = (props: { key: string; code?: string; ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean }) => {
      const proto = {
        get key() {
          return props.key;
        },
        get code() {
          return props.code ?? "";
        },
        get ctrlKey() {
          return !!props.ctrlKey;
        },
        get shiftKey() {
          return !!props.shiftKey;
        },
        get metaKey() {
          return !!props.metaKey;
        },
        get altKey() {
          return !!props.altKey;
        },
        get isComposing() {
          return !!props.isComposing;
        },
      };
      return Object.assign(Object.create(proto), { isTrusted: true });
    };

    const ctrlShiftTab = protoEvent({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    expect(Object.keys(ctrlShiftTab)).toEqual(["isTrusted"]);
    for (const platform of ["Win32", "Linux x86_64", "MacIntel"]) {
      expect(tabSwitcherDirectionFromShortcut(protoEvent({ key: "Tab", code: "Tab", ctrlKey: true }), { tabSwitcher: "Ctrl+Tab" }, platform)).toBe(1);
      expect(tabSwitcherDirectionFromShortcut(ctrlShiftTab, { tabSwitcher: "Ctrl+Tab" }, platform)).toBe(-1);
    }
  });

  it("handles Linux ISO_Left_Tab and non-composing IME Tab events while ignoring active composition", () => {
    expect(tabSwitcherDirectionFromShortcut({ key: "ISO_Left_Tab", code: "Tab", ctrlKey: true, shiftKey: true }, { tabSwitcher: "Ctrl+Tab" }, "Linux x86_64")).toBe(-1);
    expect(tabSwitcherDirectionFromShortcut({ key: "Process", code: "Tab", ctrlKey: true, shiftKey: true, isComposing: false }, { tabSwitcher: "Ctrl+Tab" }, "Win32")).toBe(-1);
    expect(tabSwitcherDirectionFromShortcut({ key: "Unidentified", code: "Tab", ctrlKey: true, isComposing: false }, { tabSwitcher: "Ctrl+Tab" }, "Win32")).toBe(1);
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true, isComposing: true }, { tabSwitcher: "Ctrl+Tab" }, "Win32")).toBeNull();
    expect(tabSwitcherDirectionFromShortcut({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }, { tabSwitcher: "" }, "Win32")).toBeNull();
    expect(eventToShortcut({ key: "ISO_Left_Tab", code: "Tab", ctrlKey: true, shiftKey: true }, "Linux x86_64")).toBe("Shift+Mod+Tab");
    expect(eventToShortcut({ key: "Process", code: "Tab", ctrlKey: true, shiftKey: true }, "MacIntel")).toBe("Shift+Ctrl+Tab");
  });
});

describe("tabSwitcherReverseShortcut", () => {
  it("adds Shift before the key for single-stroke shortcuts without Shift", () => {
    expect(tabSwitcherReverseShortcut("Ctrl+Tab")).toBe("Ctrl+Shift+Tab");
    expect(tabSwitcherReverseShortcut("Mod+Tab")).toBe("Mod+Shift+Tab");
    expect(tabSwitcherReverseShortcut("Alt+Q")).toBe("Alt+Shift+Q");
    expect(tabSwitcherReverseShortcut("F6")).toBe("Shift+F6");
  });

  it("returns empty when Shift is already present, shortcut is unbound, or multi-stroke", () => {
    expect(tabSwitcherReverseShortcut("Shift+Ctrl+Tab")).toBe("");
    expect(tabSwitcherReverseShortcut("Ctrl+Shift+Tab")).toBe("");
    expect(tabSwitcherReverseShortcut("")).toBe("");
    expect(tabSwitcherReverseShortcut("   ")).toBe("");
    expect(tabSwitcherReverseShortcut("Ctrl+K Ctrl+T")).toBe("");
  });
});

describe("isBrowserTaskManagerShortcut", () => {
  it("matches Shift+Escape combinations and rejects regular Escape or extra modifiers", () => {
    expect(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true })).toBe(true);
    expect(isBrowserTaskManagerShortcut({ key: "Esc", shiftKey: true })).toBe(true);
    expect(isBrowserTaskManagerShortcut({ code: "Escape", shiftKey: true, key: "Unidentified" })).toBe(true);

    expect(isBrowserTaskManagerShortcut({ key: "Escape" })).toBe(false);
    expect(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: false })).toBe(false);
    expect(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, ctrlKey: true })).toBe(false);
    expect(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, metaKey: true })).toBe(false);
    expect(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, altKey: true })).toBe(false);
    expect(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, isComposing: true })).toBe(false);
    expect(isBrowserTaskManagerShortcut({ key: "x", shiftKey: true })).toBe(false);
  });
});

describe("isCaretBrowsingShortcut", () => {
  it("matches F7 key and code without modifiers", () => {
    expect(isCaretBrowsingShortcut({ key: "F7" })).toBe(true);
    expect(isCaretBrowsingShortcut({ code: "F7", key: "Unidentified" })).toBe(true);
    expect(isCaretBrowsingShortcut({ key: "F7", code: "F7" })).toBe(true);

    expect(isCaretBrowsingShortcut({ key: "F7", ctrlKey: true })).toBe(false);
    expect(isCaretBrowsingShortcut({ key: "F7", metaKey: true })).toBe(false);
    expect(isCaretBrowsingShortcut({ key: "F7", altKey: true })).toBe(false);
    expect(isCaretBrowsingShortcut({ key: "F7", shiftKey: true })).toBe(false);
    expect(isCaretBrowsingShortcut({ key: "F7", isComposing: true })).toBe(false);
    expect(isCaretBrowsingShortcut({ key: "F8" })).toBe(false);
  });
});

describe("shouldBlockCaretBrowsing", () => {
  it("blocks F7 when caretBrowsingEnabled is false or unset", () => {
    expect(shouldBlockCaretBrowsing({ key: "F7" })).toBe(true);
    expect(shouldBlockCaretBrowsing({ key: "F7" }, { caretBrowsingEnabled: false })).toBe(true);
  });

  it("does not block when caretBrowsingEnabled is true", () => {
    expect(shouldBlockCaretBrowsing({ key: "F7" }, { caretBrowsingEnabled: true })).toBe(false);
  });

  it("does not block non-F7 keys or modified keys", () => {
    expect(shouldBlockCaretBrowsing({ key: "F5" })).toBe(false);
    expect(shouldBlockCaretBrowsing({ key: "F7", ctrlKey: true })).toBe(false);
    expect(shouldBlockCaretBrowsing({ key: "F7", shiftKey: true })).toBe(false);
  });

  it("does not block when F7 is bound to a custom shortcut action", () => {
    expect(shouldBlockCaretBrowsing({ key: "F7" }, { caretBrowsingEnabled: false, shortcuts: { executeSql: "F7" } })).toBe(false);
    expect(shouldBlockCaretBrowsing({ key: "F7" }, { caretBrowsingEnabled: false, shortcuts: { executeSql: "Ctrl+Enter" } })).toBe(true);
  });
});

describe("saveShortcutSurface", () => {
  it("applies the settings draft while the settings page owns the window", () => {
    expect(saveShortcutSurface({ settingsPageOpen: true, activeTabMode: "query" })).toBe("settings");
  });

  it("keeps sending Ctrl+S to the save-SQL dialog for an active query tab", () => {
    expect(saveShortcutSurface({ activeTabMode: "query" })).toBe("query");
  });

  it("stays out of the query branch while the save-SQL dialog is already open", () => {
    expect(saveShortcutSurface({ activeTabMode: "query", saveSqlDialogOpen: true })).toBe("none");
  });

  it("does nothing for a non-query tab", () => {
    expect(saveShortcutSurface({ activeTabMode: "table" })).toBe("none");
    expect(saveShortcutSurface({ activeTabMode: null })).toBe("none");
    expect(saveShortcutSurface({})).toBe("none");
  });

  // The plugin center and driver store also replace the content area while the
  // previously active query tab stays active, so the active tab alone used to
  // send Ctrl+S down the save-SQL branch (#13020).
  it("does nothing while the plugin center or driver store is open", () => {
    expect(saveShortcutSurface({ pluginCenterOpen: true, activeTabMode: "query" })).toBe("none");
    expect(saveShortcutSurface({ driverStoreOpen: true, activeTabMode: "query" })).toBe("none");
  });

  it("prefers the settings page over the other browsing surfaces", () => {
    expect(saveShortcutSurface({ settingsPageOpen: true, pluginCenterOpen: true, driverStoreOpen: true, activeTabMode: "query" })).toBe("settings");
  });
});
