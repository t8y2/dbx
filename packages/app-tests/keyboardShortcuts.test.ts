import { strict as assert } from "node:assert";
import { afterAll, beforeAll, test, vi } from "vitest";
import {
  eventToShortcut,
  handleTabHistoryNavigationShortcut,
  isBrowserReloadShortcut,
  isBrowserTaskManagerShortcut,
  isCancelSearchShortcut,
  isCloseOtherTabsShortcut,
  isCloseTabShortcut,
  isCloseWindowShortcut,
  isCopySidebarSelectionShortcut,
  isDisconnectSidebarConnectionShortcut,
  isExecuteSqlShortcut,
  isEditSidebarConnectionShortcut,
  isFocusSearchShortcut,
  isModRShortcut,
  isNavigateTabHistoryBackShortcut,
  isNavigateTabHistoryForwardShortcut,
  isNewQueryShortcut,
  isObjectSourceSaveShortcutTarget,
  isOpenSettingsShortcut,
  isPasteSidebarSelectionShortcut,
  isResetZoomShortcut,
  isRefreshDataShortcut,
  isSaveShortcut,
  isSwitchToNextTabShortcut,
  isSwitchToPreviousTabShortcut,
  isCopyCurrentRowShortcut,
  isDeleteCurrentRowShortcut,
  isEditCellShortcut,
  isToggleResultsPaneShortcut,
  isToggleTransposeShortcut,
  isZoomInShortcut,
  isZoomOutShortcut,
  matchesShortcut,
  switchToTabIndexFromShortcut,
} from "../../apps/desktop/src/lib/editor/keyboardShortcuts.ts";
import { DEFAULT_SHORTCUT_SETTINGS, findShortcutConflict, needsTabNavigationHistoryShortcutMigration, normalizeShortcutSettings, shortcutToCodeMirrorKey, tabNavigationHistoryDefaultShortcut } from "../../apps/desktop/src/lib/editor/shortcutRegistry.ts";

beforeAll(() => vi.stubGlobal("navigator", { platform: "Linux x86_64" }));
afterAll(() => vi.unstubAllGlobals());

test("matches Cmd+Enter for SQL execution", () => {
  assert.equal(isExecuteSqlShortcut({ key: "Enter", metaKey: true }), true);
});

test("matches custom shortcut settings for SQL execution", () => {
  assert.equal(isExecuteSqlShortcut({ key: "Enter", metaKey: true }, { executeSql: "Shift+Mod+Enter" } as any), false);
  assert.equal(
    isExecuteSqlShortcut(
      { key: "Enter", metaKey: true, shiftKey: true } as any,
      {
        executeSql: "Shift+Mod+Enter",
      } as any,
    ),
    true,
  );
});

test("records custom shortcuts from keydown events", () => {
  assert.equal(eventToShortcut({ key: "r", metaKey: true, shiftKey: true } as any, "MacIntel"), "Shift+Mod+R");
  assert.equal(eventToShortcut({ key: "r", ctrlKey: true, shiftKey: true } as any, "MacIntel"), "Shift+Ctrl+R");
  assert.equal(eventToShortcut({ key: "r", ctrlKey: true, shiftKey: true } as any, "Win32"), "Shift+Mod+R");
  assert.equal(eventToShortcut({ key: "r", metaKey: true, shiftKey: true } as any, "Win32"), "Shift+Mod+R");
  assert.equal(eventToShortcut({ key: "r", ctrlKey: true, metaKey: true, shiftKey: true } as any, "Win32"), "Shift+Mod+Meta+R");
  assert.equal(eventToShortcut({ key: "F2" } as any), "F2");
  assert.equal(eventToShortcut({ key: "Control", ctrlKey: true } as any), null);
});

test("converts custom shortcuts to CodeMirror key names", () => {
  assert.equal(shortcutToCodeMirrorKey("Shift+Mod+R"), "Shift-Mod-r");
  assert.equal(shortcutToCodeMirrorKey("Mod+/"), "Mod-/");
});

test("matches Ctrl+Enter for SQL execution", () => {
  assert.equal(isExecuteSqlShortcut({ key: "Enter", ctrlKey: true }), true);
});

test("matches Cmd+T for opening a new query", () => {
  assert.equal(isNewQueryShortcut({ key: "t", metaKey: true }), true);
});

test("matches Shift+Mod+brackets for switching adjacent tabs", () => {
  assert.equal(isSwitchToPreviousTabShortcut({ key: "[", metaKey: true, shiftKey: true }), true);
  assert.equal(isSwitchToPreviousTabShortcut({ key: "[", ctrlKey: true, shiftKey: true }), true);
  assert.equal(isSwitchToNextTabShortcut({ key: "]", metaKey: true, shiftKey: true }), true);
  assert.equal(isSwitchToNextTabShortcut({ key: "]", ctrlKey: true, shiftKey: true }), true);
  assert.equal(isSwitchToPreviousTabShortcut({ key: "[", metaKey: true }), false);
  assert.equal(isSwitchToNextTabShortcut({ key: "]", metaKey: true }), false);
});

test("navigates backward and forward through tab visit history with Ctrl+Alt+Arrow keys", () => {
  assert.equal(isNavigateTabHistoryBackShortcut({ key: "ArrowLeft", ctrlKey: true, altKey: true }), true);
  assert.equal(isNavigateTabHistoryForwardShortcut({ key: "ArrowRight", ctrlKey: true, altKey: true }), true);
  assert.equal(isNavigateTabHistoryBackShortcut({ key: "ArrowLeft", ctrlKey: true, altKey: true }, undefined, "Win32"), true);
  assert.equal(isNavigateTabHistoryBackShortcut({ key: "ArrowLeft", metaKey: true, altKey: true }, undefined, "Win32"), true);
  assert.equal(isNavigateTabHistoryBackShortcut({ key: "ArrowLeft", ctrlKey: true }), false);
  assert.equal(isNavigateTabHistoryForwardShortcut({ key: "ArrowRight", altKey: true }), false);
});

test("keeps Ctrl and Mod distinct for tab history shortcuts on macOS", () => {
  const event = { key: "ArrowLeft", ctrlKey: true, altKey: true };

  assert.equal(isNavigateTabHistoryBackShortcut(event, undefined, "MacIntel"), true);
  assert.equal(isNavigateTabHistoryBackShortcut({ ...event, metaKey: true }, undefined, "MacIntel"), false);
});

test("matches tab history defaults to the recorded shortcut format on each platform", () => {
  const backEvent = { key: "ArrowLeft", ctrlKey: true, altKey: true };
  const forwardEvent = { key: "ArrowRight", ctrlKey: true, altKey: true };

  assert.equal(tabNavigationHistoryDefaultShortcut("back", "Win32"), "Mod+Alt+ArrowLeft");
  assert.equal(tabNavigationHistoryDefaultShortcut("forward", "Linux x86_64"), "Mod+Alt+ArrowRight");
  assert.equal(tabNavigationHistoryDefaultShortcut("back", "MacIntel"), "Ctrl+Alt+ArrowLeft");
  assert.equal(tabNavigationHistoryDefaultShortcut("forward", "MacIntel"), "Ctrl+Alt+ArrowRight");
  assert.equal(eventToShortcut(backEvent, "Win32"), tabNavigationHistoryDefaultShortcut("back", "Win32"));
  assert.equal(eventToShortcut(forwardEvent, "Linux x86_64"), tabNavigationHistoryDefaultShortcut("forward", "Linux x86_64"));
  assert.equal(eventToShortcut(backEvent, "MacIntel"), tabNavigationHistoryDefaultShortcut("back", "MacIntel"));
  assert.equal(eventToShortcut(forwardEvent, "MacIntel"), tabNavigationHistoryDefaultShortcut("forward", "MacIntel"));
});

test("reports Ctrl and Mod as equivalent conflicts on Windows/Linux but not macOS", () => {
  const backShortcut = eventToShortcut({ key: "ArrowLeft", ctrlKey: true, altKey: true }, "Win32")!;
  const forwardShortcut = eventToShortcut({ key: "ArrowRight", ctrlKey: true, altKey: true }, "Win32")!;
  const backSettings = { ...DEFAULT_SHORTCUT_SETTINGS, navigateTabHistoryBack: backShortcut, quickOpen: "Ctrl+Alt+ArrowLeft" };
  const forwardSettings = { ...DEFAULT_SHORTCUT_SETTINGS, navigateTabHistoryForward: forwardShortcut, quickOpen: "Ctrl+Alt+ArrowRight" };

  assert.equal(findShortcutConflict("quickOpen", backShortcut, backSettings, "Win32"), "navigateTabHistoryBack");
  assert.equal(findShortcutConflict("quickOpen", forwardShortcut, forwardSettings, "Linux x86_64"), "navigateTabHistoryForward");
  assert.equal(findShortcutConflict("quickOpen", "Mod+Alt+ArrowLeft", { ...DEFAULT_SHORTCUT_SETTINGS, navigateTabHistoryBack: "Ctrl+Alt+ArrowLeft", quickOpen: "Mod+Alt+ArrowLeft" }, "MacIntel"), null);
});

test("restores the local tab history default format after cross-platform sync", () => {
  const currentBackDefault = tabNavigationHistoryDefaultShortcut("back");
  const currentForwardDefault = tabNavigationHistoryDefaultShortcut("forward");
  const otherBackDefault = currentBackDefault.startsWith("Mod+") ? "Ctrl+Alt+ArrowLeft" : "Mod+Alt+ArrowLeft";
  const otherForwardDefault = currentForwardDefault.startsWith("Mod+") ? "Ctrl+Alt+ArrowRight" : "Mod+Alt+ArrowRight";
  const normalized = normalizeShortcutSettings({
    navigateTabHistoryBack: otherBackDefault,
    navigateTabHistoryForward: otherForwardDefault,
  });

  assert.equal(normalized.navigateTabHistoryBack, currentBackDefault);
  assert.equal(normalized.navigateTabHistoryForward, currentForwardDefault);
});

test("preserves existing actions and unbinds new history actions when defaults conflict", () => {
  const normalized = normalizeShortcutSettings({
    switchToPreviousTab: "Ctrl+Alt+ArrowLeft",
    switchToNextTab: "Mod+Alt+ArrowRight",
  });

  assert.equal(normalized.switchToPreviousTab, "Ctrl+Alt+ArrowLeft");
  assert.equal(normalized.switchToNextTab, "Mod+Alt+ArrowRight");
  assert.equal(normalized.navigateTabHistoryBack, "");
  assert.equal(normalized.navigateTabHistoryForward, "");
});

test("uses platform-aware defaults when migrating legacy shortcut settings", () => {
  const windows = normalizeShortcutSettings({ switchToPreviousTab: "Ctrl+Alt+ArrowLeft" }, "Win32");
  const mac = normalizeShortcutSettings({ switchToPreviousTab: "Mod+Alt+ArrowLeft" }, "MacIntel");

  assert.equal(windows.navigateTabHistoryBack, "");
  assert.equal(mac.navigateTabHistoryBack, "Ctrl+Alt+ArrowLeft");
});

test("only handles tab history shortcuts when navigation succeeds", () => {
  const event = { key: "ArrowLeft", ctrlKey: true, altKey: true };
  const directions: number[] = [];
  let prevented = false;

  prevented = handleTabHistoryNavigationShortcut(
    event,
    undefined,
    (direction) => {
      directions.push(direction);
      return false;
    },
    "Win32",
  );
  assert.equal(prevented, false);
  assert.deepEqual(directions, [-1]);

  prevented = handleTabHistoryNavigationShortcut(
    event,
    undefined,
    (direction) => {
      directions.push(direction);
      return true;
    },
    "Win32",
  );
  assert.equal(prevented, true);
  assert.deepEqual(directions, [-1, -1]);
});

test("requests tab history migration only when legacy shortcut settings exist", () => {
  assert.equal(needsTabNavigationHistoryShortcutMigration(), false);
  assert.equal(needsTabNavigationHistoryShortcutMigration({}), true);
});

test("adds default bindings for new history actions when legacy shortcuts do not conflict", () => {
  const normalized = normalizeShortcutSettings({
    switchToPreviousTab: "Shift+Mod+[",
    switchToNextTab: "Shift+Mod+]",
  });

  assert.equal(normalized.navigateTabHistoryBack, tabNavigationHistoryDefaultShortcut("back"));
  assert.equal(normalized.navigateTabHistoryForward, tabNavigationHistoryDefaultShortcut("forward"));
});

test("preserves explicitly configured tab history shortcuts during migration", () => {
  const backShortcut = tabNavigationHistoryDefaultShortcut("back");
  const normalized = normalizeShortcutSettings({
    navigateTabHistoryBack: backShortcut,
    switchToPreviousTab: backShortcut,
  });

  assert.equal(normalized.navigateTabHistoryBack, backShortcut);
  assert.equal(normalized.switchToPreviousTab, backShortcut);
});

test("clears the gotoLine default when an explicit editor binding already owns its key", () => {
  // Ctrl+G was a legal explicit binding slot before gotoLine adopted it on
  // Windows/Linux; the user's explicit choice must keep winning over the new
  // default (which registers earlier in the runtime keymap).
  const windows = normalizeShortcutSettings({ formatSql: "Ctrl+G" }, "Win32");
  assert.equal(windows.gotoLine, "");
  assert.equal(windows.formatSql, "Ctrl+G");

  // macOS defaults (⌘⌥G) never collide, and an explicit gotoLine config wins.
  const mac = normalizeShortcutSettings({ formatSql: "Ctrl+G" }, "MacIntel");
  assert.equal(mac.gotoLine, "Mod+Alt+G");
  const explicit = normalizeShortcutSettings({ gotoLine: "Ctrl+G" }, "Win32");
  assert.equal(explicit.gotoLine, "Ctrl+G");
});

test("clears the renameSqlAlias default when an explicit editor binding already owns Shift+F6", () => {
  const occupied = normalizeShortcutSettings({ toggleCaseSelection: "Shift+F6" }, "Win32");
  assert.equal(occupied.renameSqlAlias, "");
  assert.equal(occupied.toggleCaseSelection, "Shift+F6");

  const fresh = normalizeShortcutSettings(undefined, "MacIntel");
  assert.equal(fresh.renameSqlAlias, "Shift+F6");

  const explicit = normalizeShortcutSettings({ renameSqlAlias: "Alt+Shift+R" }, "Win32");
  assert.equal(explicit.renameSqlAlias, "Alt+Shift+R");
});

test("matches Mod+number for switching to numbered tabs", () => {
  assert.equal(switchToTabIndexFromShortcut({ key: "1", metaKey: true }), 0);
  assert.equal(switchToTabIndexFromShortcut({ key: "5", ctrlKey: true }), 4);
  assert.equal(switchToTabIndexFromShortcut({ key: "9", metaKey: true }), 8);
  assert.equal(switchToTabIndexFromShortcut({ key: "0", metaKey: true }), null);
  assert.equal(switchToTabIndexFromShortcut({ key: "1", metaKey: true, altKey: true }), null);
});

test("matches custom shortcut settings for tab switching", () => {
  const shortcuts = {
    switchToPreviousTab: "Alt+ArrowLeft",
    switchToNextTab: "Alt+ArrowRight",
    switchToTab3: "Shift+Mod+3",
  } as any;

  assert.equal(isSwitchToPreviousTabShortcut({ key: "[", metaKey: true }, shortcuts), false);
  assert.equal(isSwitchToPreviousTabShortcut({ key: "ArrowLeft", altKey: true }, shortcuts), true);
  assert.equal(isSwitchToNextTabShortcut({ key: "ArrowRight", altKey: true }, shortcuts), true);
  assert.equal(switchToTabIndexFromShortcut({ key: "3", metaKey: true }, shortcuts), null);
  assert.equal(switchToTabIndexFromShortcut({ key: "3", metaKey: true, shiftKey: true }, shortcuts), 2);
});

test("matches custom shortcut settings for opening a new query", () => {
  assert.equal(isNewQueryShortcut({ key: "t", metaKey: true }, { newQuery: "Shift+Mod+N" } as any), false);
  assert.equal(isNewQueryShortcut({ key: "n", ctrlKey: true, shiftKey: true } as any, { newQuery: "Shift+Mod+N" } as any), true);
});

test("matches Mod+Comma for opening settings", () => {
  assert.equal(isOpenSettingsShortcut({ key: ",", metaKey: true }), true);
  assert.equal(isOpenSettingsShortcut({ key: ",", ctrlKey: true }), true);
  assert.equal(isOpenSettingsShortcut({ key: ",", altKey: true }), false);
});

test("matches custom shortcut settings for opening settings", () => {
  assert.equal(isOpenSettingsShortcut({ key: ",", metaKey: true }, { openSettings: "Shift+Mod+P" } as any), false);
  assert.equal(
    isOpenSettingsShortcut(
      { key: "p", ctrlKey: true, shiftKey: true } as any,
      {
        openSettings: "Shift+Mod+P",
      } as any,
    ),
    true,
  );
});

test("ignores Enter without modifier", () => {
  assert.equal(isExecuteSqlShortcut({ key: "Enter" }), false);
});

test("ignores composing input events", () => {
  assert.equal(isExecuteSqlShortcut({ key: "Enter", metaKey: true, isComposing: true }), false);
});

test("matches the platform modifier for closing query tabs", () => {
  assert.equal(isCloseTabShortcut({ key: "w", metaKey: true }), true);
  assert.equal(isCloseTabShortcut({ key: "w", ctrlKey: true }), true);
  assert.equal(isCloseTabShortcut({ key: "w", ctrlKey: true }, { closeTab: "Meta+W" } as any), true);
});

test("matches the shortcut for closing window", () => {
  assert.equal(isCloseWindowShortcut({ key: "W", metaKey: true, shiftKey: true }), true);
  assert.equal(isCloseWindowShortcut({ key: "W", ctrlKey: true, shiftKey: true }), true);
  assert.equal(isCloseWindowShortcut({ key: "w", metaKey: true, shiftKey: true }), true);
  assert.equal(isCloseWindowShortcut({ key: "w", ctrlKey: true, shiftKey: true }), true);
  assert.equal(isCloseWindowShortcut({ key: "q", ctrlKey: true }, { closeWindow: "Mod+Q" }), true);
});

test("matches platform shortcuts for closing other tabs", () => {
  // macOS 默认 ⌥⌘W：Option 会把 event.key 变形（⌥W → "∑"），按 code 回退匹配。
  // 平台默认集合内的值会被 normalize 按本机平台还原（云同步自愈），因此
  // 默认组合的匹配行为用 matchesShortcut 直接断言，自定义组合走完整入口
  assert.equal(matchesShortcut({ key: "∑", code: "KeyW", altKey: true, metaKey: true }, "Alt+Mod+W", "MacIntel"), true);
  assert.equal(matchesShortcut({ key: "w", metaKey: true }, "Alt+Mod+W", "MacIntel"), false);
  // Windows/Linux 默认 Shift+Alt+W（不含 Ctrl+Alt 避开 AltGr；不含 Ctrl+Shift+W 避开浏览器关窗保留键）
  assert.equal(matchesShortcut({ key: "W", altKey: true, shiftKey: true }, "Shift+Alt+W", "Win32"), true);
  assert.equal(matchesShortcut({ key: "w", altKey: true }, "Shift+Alt+W", "Win32"), false);
  // 非拉丁布局（俄文 Ц 在物理 KeyW 上）：无 Ctrl 的 Alt 组合按 code 回退匹配，默认键不失效
  assert.equal(matchesShortcut({ key: "Ц", code: "KeyW", altKey: true, shiftKey: true }, "Shift+Alt+W", "Win32"), true);
  // 用户自定义组合（非平台默认集合）经完整入口匹配
  assert.equal(isCloseOtherTabsShortcut({ key: "o", ctrlKey: true, shiftKey: true }, { closeOtherTabs: "Shift+Mod+O" }, "Win32"), true);
});

test("altgr character input never triggers close other tabs on windows layouts", () => {
  // 波兰语等布局：AltGr+W（= Ctrl+Alt+W）产生字符 "ł"，event.key 不是 "w"。
  // 即使用户自定义了 Alt+Mod+W，code 回退在非 macOS 平台禁用，不得按物理
  // KeyW 强制匹配——否则用户输入文本会误触发关闭其他标签页
  assert.equal(matchesShortcut({ key: "ł", code: "KeyW", altKey: true, ctrlKey: true }, "Alt+Mod+W", "Win32"), false);
  assert.equal(matchesShortcut({ key: "ę", code: "KeyE", altKey: true, ctrlKey: true }, "Alt+Mod+E", "Linux x86_64"), false);
  // 显式按下字母本身（key 就是 "w"）仍正常匹配自定义组合
  assert.equal(matchesShortcut({ key: "w", altKey: true, ctrlKey: true }, "Alt+Mod+W", "Win32"), true);
  // 经完整入口：非平台默认集合的自定义组合在 AltGr 布局下同样不误触发
  assert.equal(isCloseOtherTabsShortcut({ key: "ę", code: "KeyE", altKey: true, ctrlKey: true }, { closeOtherTabs: "Alt+Mod+E" }, "Win32"), false);
});

test("matches Ctrl+F for focusing search", () => {
  assert.equal(isFocusSearchShortcut({ key: "f", ctrlKey: true }), true);
});

test("matches Cmd+F for focusing search", () => {
  assert.equal(isFocusSearchShortcut({ key: "F", metaKey: true }), true);
});

test("matches F5 for refreshing data", () => {
  assert.equal(isRefreshDataShortcut({ key: "F5" }), true);
});

test("keeps the results pane shortcut unbound until the user configures it", () => {
  const configured = { toggleResultsPane: "Mod+G" } as any;

  assert.equal(DEFAULT_SHORTCUT_SETTINGS.toggleResultsPane, "");
  assert.equal(normalizeShortcutSettings({}).toggleResultsPane, "");
  assert.equal(isToggleResultsPaneShortcut({ key: "g", ctrlKey: true }), false);
  assert.equal(isToggleResultsPaneShortcut({ key: "g", ctrlKey: true }, configured), true);
  assert.equal(isToggleResultsPaneShortcut({ key: "g", ctrlKey: true, isComposing: true }, configured), false);
  assert.equal(isToggleResultsPaneShortcut({ key: "g", ctrlKey: true }, { toggleResultsPane: "" } as any), false);
});

test("reports conflicts for a configured global results pane shortcut", () => {
  const shortcuts = { ...DEFAULT_SHORTCUT_SETTINGS, toggleResultsPane: "Mod+F" };

  assert.equal(findShortcutConflict("toggleResultsPane", "Mod+F", shortcuts), "focusSearch");
});

test("matches configurable shortcut for toggling transpose view", () => {
  assert.equal(isToggleTransposeShortcut({ key: "Tab" }), true);
  assert.equal(isToggleTransposeShortcut({ key: "Tab" }, { toggleTranspose: "Alt+T" } as any), false);
  assert.equal(isToggleTransposeShortcut({ key: "t", altKey: true }, { toggleTranspose: "Alt+T" } as any), true);
});

test("matches custom shortcut settings for refreshing data", () => {
  assert.equal(isRefreshDataShortcut({ key: "F5" }, { refreshData: "Shift+Mod+R" } as any), false);
  assert.equal(isRefreshDataShortcut({ key: "r", metaKey: true, shiftKey: true } as any, { refreshData: "Shift+Mod+R" } as any), true);
});

test("detects browser reload shortcuts for desktop suppression", () => {
  assert.equal(isBrowserReloadShortcut({ key: "r", ctrlKey: true }), true);
  assert.equal(isBrowserReloadShortcut({ key: "R", metaKey: true, shiftKey: true }), true);
  assert.equal(isBrowserReloadShortcut({ key: "F5" }), true);
  assert.equal(isBrowserReloadShortcut({ key: "r", altKey: true, ctrlKey: true }), false);
  assert.equal(isBrowserReloadShortcut({ key: "r", ctrlKey: true, isComposing: true }), false);
});

test("detects browser task manager shortcut (Shift+Escape) for suppression", () => {
  assert.equal(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true }), true);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Esc", shiftKey: true }), true);
  assert.equal(isBrowserTaskManagerShortcut({ code: "Escape", shiftKey: true, key: "Unidentified" }), true);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Escape" }), false);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: false }), false);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, ctrlKey: true }), false);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, metaKey: true }), false);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, altKey: true }), false);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Escape", shiftKey: true, isComposing: true }), false);
  assert.equal(isBrowserTaskManagerShortcut({ key: "Tab", shiftKey: true }), false);
});

test("matches Mod-R without shift or alt for scoped refresh and replace", () => {
  assert.equal(isModRShortcut({ key: "r", ctrlKey: true }), true);
  assert.equal(isModRShortcut({ key: "R", metaKey: true }), true);
  assert.equal(isModRShortcut({ key: "R", metaKey: true, shiftKey: true }), false);
  assert.equal(isModRShortcut({ key: "r", ctrlKey: true, altKey: true }), false);
});

test("matches desktop UI zoom shortcuts", () => {
  assert.equal(isZoomInShortcut({ key: "=", ctrlKey: true }), true);
  assert.equal(isZoomInShortcut({ key: "NumpadAdd", ctrlKey: true }), true);
  assert.equal(isZoomOutShortcut({ key: "-", ctrlKey: true }), true);
  assert.equal(isZoomOutShortcut({ key: "NumpadSubtract", metaKey: true }), true);
  assert.equal(isResetZoomShortcut({ key: "0", ctrlKey: true }), true);
  assert.equal(isResetZoomShortcut({ key: "Numpad0", metaKey: true }), true);
});

test("matches configurable desktop UI zoom shortcuts", () => {
  assert.equal(isZoomInShortcut({ key: "i", ctrlKey: true }, { zoomInUi: "Mod+I" } as any), true);
  assert.equal(isZoomOutShortcut({ key: "o", metaKey: true }, { zoomOutUi: "Mod+O" } as any), true);
  assert.equal(isResetZoomShortcut({ key: "9", ctrlKey: true }, { resetUiZoom: "Mod+9" } as any), true);
});

test("ignores desktop UI zoom shortcuts with the wrong modifiers", () => {
  assert.equal(isZoomInShortcut({ key: "=", ctrlKey: true, altKey: true }), false);
  assert.equal(isZoomOutShortcut({ key: "-", isComposing: true, ctrlKey: true }), false);
  assert.equal(isResetZoomShortcut({ key: "0", metaKey: true, shiftKey: true }), false);
});

test("ignores focus search shortcut while composing", () => {
  assert.equal(isFocusSearchShortcut({ key: "f", ctrlKey: true, isComposing: true }), false);
});

test("ignores Alt+F for focusing search", () => {
  assert.equal(isFocusSearchShortcut({ key: "f", altKey: true }), false);
});

test("matches Cmd+S for saving", () => {
  assert.equal(isSaveShortcut({ key: "s", metaKey: true }), true);
});

test("matches copy current row Mod+D by default while honoring custom shortcuts", () => {
  assert.equal(isCopyCurrentRowShortcut({ key: "d", metaKey: true }), true);
  assert.equal(isCopyCurrentRowShortcut({ key: "d", altKey: true }, { copyCurrentRow: "Alt+D" }), true);
});

test("matches edit cell F2 by default while honoring custom shortcuts", () => {
  assert.equal(isEditCellShortcut({ key: "F2" }), true);
  assert.equal(isEditCellShortcut({ key: "e", ctrlKey: true }, { editCell: "Mod+E" } as any), true);
  assert.equal(isEditCellShortcut({ key: "F2" }, { editCell: "Mod+E" } as any), false);
  assert.equal(isEditCellShortcut({ key: "F2", ctrlKey: true }), false);
});

test("matches Delete for deleting current row", () => {
  assert.equal(isDeleteCurrentRowShortcut({ key: "Delete" }), true);
});

test("matches Ctrl+S for saving", () => {
  assert.equal(isSaveShortcut({ key: "S", ctrlKey: true }), true);
});

test("ignores save shortcut while composing", () => {
  assert.equal(isSaveShortcut({ key: "s", metaKey: true, isComposing: true }), false);
});

test("ignores Alt+S for saving", () => {
  assert.equal(isSaveShortcut({ key: "s", altKey: true }), false);
});

test("detects object source editor targets for contextual save", () => {
  const target = {
    closest: (selector: string) => (selector === "[data-object-source-editor], [data-object-source-preview]" ? {} : null),
  };

  assert.equal(isObjectSourceSaveShortcutTarget(target), true);
});

test("ignores regular editor targets for contextual object source save", () => {
  const target = {
    closest: () => null,
  };

  assert.equal(isObjectSourceSaveShortcutTarget(target), false);
});

test("matches Escape for cancelling search", () => {
  assert.equal(isCancelSearchShortcut({ key: "Escape" }), true);
});

test("ignores cancelling search while composing", () => {
  assert.equal(isCancelSearchShortcut({ key: "Escape", isComposing: true }), false);
});

test("matches configurable sidebar shortcuts", () => {
  assert.equal(isCopySidebarSelectionShortcut({ key: "c", metaKey: true }), true);
  assert.equal(isPasteSidebarSelectionShortcut({ key: "v", ctrlKey: true }), true);
  assert.equal(isEditSidebarConnectionShortcut({ key: "e", metaKey: true }), true);
  assert.equal(isDisconnectSidebarConnectionShortcut({ key: "e", metaKey: true, shiftKey: true }), true);
  assert.equal(isDisconnectSidebarConnectionShortcut({ key: "e", ctrlKey: true, shiftKey: true }), true);

  const shortcuts = {
    copySidebarSelection: "Alt+C",
    pasteSidebarSelection: "Alt+V",
    editSidebarConnection: "Shift+Mod+E",
    disconnectSidebarConnection: "Alt+D",
  } as any;

  assert.equal(isCopySidebarSelectionShortcut({ key: "c", metaKey: true }, shortcuts), false);
  assert.equal(isCopySidebarSelectionShortcut({ key: "c", altKey: true }, shortcuts), true);
  assert.equal(isPasteSidebarSelectionShortcut({ key: "v", altKey: true }, shortcuts), true);
  assert.equal(isEditSidebarConnectionShortcut({ key: "e", metaKey: true }, shortcuts), false);
  assert.equal(isEditSidebarConnectionShortcut({ key: "e", ctrlKey: true, shiftKey: true }, shortcuts), true);
  assert.equal(isDisconnectSidebarConnectionShortcut({ key: "e", metaKey: true, shiftKey: true }, shortcuts), false);
  assert.equal(isDisconnectSidebarConnectionShortcut({ key: "d", altKey: true }, shortcuts), true);
});

test("defaults and normalizes select-line-ends shortcut", () => {
  const defaults = DEFAULT_SHORTCUT_SETTINGS;
  assert.equal(defaults.selectLineEnds, "Alt+Shift+I");
  assert.equal(normalizeShortcutSettings({ selectLineEnds: "Shift+Alt+L" }).selectLineEnds, "Shift+Alt+L");
  assert.equal(shortcutToCodeMirrorKey(defaults.selectLineEnds), "Alt-Shift-i");
});

test("normalizeShortcutSettings serves repeated input from a cache without sharing mutable results", () => {
  const input = { executeSql: "Shift+Mod+Enter" };
  const first = normalizeShortcutSettings(input, "Win32");
  first.executeSql = "mutated by a caller";
  const second = normalizeShortcutSettings({ ...input }, "Win32");
  assert.equal(second.executeSql, "Shift+Mod+Enter");
  assert.notEqual(second, first);
});

test("normalizeShortcutSettings reflects changed settings and platform immediately", () => {
  const before = normalizeShortcutSettings({ executeSql: "Shift+Mod+Enter" }, "Win32");
  const after = normalizeShortcutSettings({ executeSql: "Mod+Alt+Enter" }, "Win32");
  assert.equal(before.executeSql, "Shift+Mod+Enter");
  assert.equal(after.executeSql, "Mod+Alt+Enter");
  assert.deepEqual(normalizeShortcutSettings(undefined, "MacIntel"), normalizeShortcutSettings({}, "MacIntel"));
  assert.notDeepEqual(normalizeShortcutSettings(undefined, "MacIntel"), normalizeShortcutSettings(undefined, "Win32"));
});
