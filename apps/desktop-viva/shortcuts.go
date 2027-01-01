package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/keymap"
	"github.com/vivaui/viva/ui"
)

// shortcutID is the name of an action in shortcutRegistry.ts of the web client, under which
// the settings have its keys.
type shortcutID string

// shortcutScope is where an action has its keys: two of one scope cannot share them.
type shortcutScope string

const (
	anywhere  shortcutScope = "global"
	inEditor  shortcutScope = "editor"
	inGrid    shortcutScope = "grid"
	inSidebar shortcutScope = "sidebar"
)

// switchToTab and a number is the name of an action.
const switchToTab = "switchToTab"

// shortcutAction is an action whose keys the user can choose. keys are those of before.
type shortcutAction struct {
	id    shortcutID
	scope shortcutScope
	keys  string
	label string
}

// shortcutActions are those of the web client's that this client has, in its order. What is
// not in here keeps its keys in the settings for the other clients.
func shortcutActions() []shortcutAction {
	closeOthers, goToLine, chat, history := "Shift+Alt+W", "Mod+G", "Ctrl+Alt+I", "Mod"
	scroll, fold := "Ctrl", "Shift+Alt"
	next, all := "Alt+J", "Ctrl+Alt+Shift+J"
	if onMac {
		closeOthers, goToLine, chat, history = "Alt+Mod+W", "Mod+Alt+G", "Ctrl+Mod+I", "Ctrl"
		scroll, fold = "Ctrl+Alt", "Ctrl+Alt"
		next, all = "Ctrl+G", "Ctrl+Mod+G"
	}
	tab := trIn("settings.shortcutSwitchToTab1", "Switch to tab 1")
	actions := []shortcutAction{
		{"newQuery", anywhere, "Mod+T", trIn("settings.shortcutNewQuery", "New query")},
		{"openSettings", anywhere, "Mod+,", trIn("settings.shortcutOpenSettings", "Open settings")},
		{"closeTab", anywhere, "Mod+W", trIn("settings.shortcutCloseTab", "Close tab")},
		{"reopenClosedTab", anywhere, "Shift+Mod+T", trIn("settings.shortcutReopenClosedTab", "Reopen closed tab")},
		{"openRecentTabs", anywhere, "", trIn("tabs.recentTabsTitle", "Recent Tabs")},
		{"openRecentTables", anywhere, "", trIn("tabs.recentTablesTitle", "Recent Tables")},
		{"closeOtherTabs", anywhere, closeOthers, trIn("contextMenu.closeOtherTabs", "Close Other Tabs")},
		{"closeAllTabs", anywhere, "", trIn("contextMenu.closeAllTabs", "Close All Tabs")},
		{"focusSearch", anywhere, "Mod+F", trIn("settings.shortcutFocusSearch", "Focus current view search")},
		{"quickOpen", anywhere, "Mod+P", trIn("settings.shortcutQuickOpen", "Quick open (search all database objects)")},
		{"globalSearch", anywhere, "Mod+Alt+F", trIn("settings.shortcutGlobalSearch", "Global file content search")},
		{"openConnectionPicker", anywhere, "Mod+Alt+C", trIn("settings.shortcutOpenConnectionPicker", "Open connection picker")},
		{"openDatabasePicker", anywhere, "Mod+Alt+D", trIn("settings.shortcutOpenDatabasePicker", "Open database picker")},
		{"openSchemaPicker", anywhere, "Mod+Alt+S", trIn("settings.shortcutOpenSchemaPicker", "Open schema picker")},
		{"toggleAiPanel", anywhere, chat, trIn("settings.shortcutToggleAiPanel", "Toggle AI panel")},
		{"navigateTabHistoryBack", anywhere, history + "+Alt+ArrowLeft", trIn("settings.shortcutNavigateTabHistoryBack", "Navigate back")},
		{"navigateTabHistoryForward", anywhere, history + "+Alt+ArrowRight", trIn("settings.shortcutNavigateTabHistoryForward", "Navigate forward")},
		{"tabSwitcher", anywhere, "Ctrl+Tab", trIn("settings.shortcutTabSwitcher", "Tab switcher (hold to show, release to switch)")},
		{"switchToPreviousTab", anywhere, "Shift+Mod+[", trIn("settings.shortcutSwitchToPreviousTab", "Switch to previous tab")},
		{"switchToNextTab", anywhere, "Shift+Mod+]", trIn("settings.shortcutSwitchToNextTab", "Switch to next tab")},
	}
	for _, number := range "123456789" {
		n := string(number)
		actions = append(actions, shortcutAction{shortcutID(switchToTab + n), anywhere, "Mod+" + n, strings.Replace(tab, "1", n, 1)})
	}
	return append(actions,
		shortcutAction{"refreshData", anywhere, "F5", trIn("settings.shortcutRefreshData", "Refresh data")},
		shortcutAction{"commitTransaction", anywhere, "", trIn("settings.shortcutCommitTransaction", "Commit transaction")},
		shortcutAction{"toggleResultsPane", anywhere, "", trIn("settings.shortcutToggleResultsPane", "Toggle results pane")},
		shortcutAction{"focusResultGrid", anywhere, "", trIn("settings.shortcutFocusResultGrid", "Focus result grid")},
		shortcutAction{"focusSqlEditor", anywhere, "", trIn("settings.shortcutFocusSqlEditor", "Focus SQL editor")},
		shortcutAction{"toggleSidebar", anywhere, "Mod+B", trIn("settings.shortcutToggleSidebar", "Toggle sidebar")},

		shortcutAction{"scrollLineUp", inEditor, scroll + "+ArrowUp", trIn("settings.shortcutScrollLineUp", "Scroll editor up one line (keep cursor)")},
		shortcutAction{"scrollLineDown", inEditor, scroll + "+ArrowDown", trIn("settings.shortcutScrollLineDown", "Scroll editor down one line (keep cursor)")},
		shortcutAction{"executeSql", inEditor, "Mod+Enter", trIn("settings.shortcutExecuteSql", "Execute SQL")},
		shortcutAction{"executeAllSql", inEditor, "Alt+X", trIn("settings.shortcutExecuteAllSql", "Execute all SQL")},
		shortcutAction{"executeSqlInNewResultTab", inEditor, "Mod+\\", trIn("settings.shortcutExecuteSqlInNewResultTab", "Execute SQL in new result tab")},
		shortcutAction{"explainSql", inEditor, "Mod+E", trIn("toolbar.explainPlan", "Explain plan")},
		shortcutAction{"formatSql", inEditor, "Shift+Mod+F", trIn("settings.shortcutFormatSql", "Format SQL")},
		shortcutAction{"expandSelectStar", inEditor, "Mod+Shift+X", trIn("settings.shortcutExpandSelectStar", "Expand * to columns")},
		shortcutAction{"sqlIntentionActions", inEditor, "Shift+Mod+Enter", trIn("settings.shortcutSqlIntentionActions", "SQL Intention Actions (Expand * / Qualify Identifier)")},
		shortcutAction{"renameSqlAlias", inEditor, "Shift+F6", trIn("settings.shortcutRenameSqlAlias", "Rename SQL alias")},
		shortcutAction{"toggleBookmark", inEditor, "Mod+F2", trIn("settings.shortcutToggleBookmark", "Toggle bookmark")},
		shortcutAction{"nextBookmark", inEditor, "F2", trIn("settings.shortcutNextBookmark", "Next bookmark")},
		shortcutAction{"previousBookmark", inEditor, "Shift+F2", trIn("settings.shortcutPreviousBookmark", "Previous bookmark")},
		shortcutAction{"toggleLineComment", inEditor, "Mod+/", trIn("settings.shortcutToggleLineComment", "Toggle line comment")},
		shortcutAction{"toggleBlockComment", inEditor, "Shift+Alt+A", trIn("settings.shortcutToggleBlockComment", "Toggle block comment")},
		shortcutAction{"saveSql", inEditor, "Mod+S", trIn("settings.shortcutSaveSql", "Save SQL")},
		shortcutAction{"acceptCompletion", inEditor, "Tab", trIn("settings.shortcutAcceptCompletion", "Accept completion")},
		shortcutAction{"triggerCompletion", inEditor, "Alt+/", trIn("settings.shortcutTriggerCompletion", "Trigger completion")},
		shortcutAction{"previousCompletion", inEditor, "Ctrl+P", trIn("settings.shortcutPreviousCompletion", "Previous completion item")},
		shortcutAction{"nextCompletion", inEditor, "Ctrl+N", trIn("settings.shortcutNextCompletion", "Next completion item")},
		shortcutAction{"indentMore", inEditor, "", trIn("settings.shortcutIndentMore", "Indent more")},
		shortcutAction{"indentLess", inEditor, "Shift+Tab", trIn("settings.shortcutIndentLess", "Indent less")},
		shortcutAction{"insertLineBelow", inEditor, "Shift+Enter", trIn("settings.shortcutInsertLineBelow", "Insert line below")},
		shortcutAction{"joinLines", inEditor, "Mod+J", trIn("settings.shortcutJoinLines", "Join lines")},
		shortcutAction{"duplicateLine", inEditor, "Mod+D", trIn("settings.shortcutDuplicateLine", "Duplicate current line")},
		shortcutAction{"deleteLine", inEditor, "Shift+Mod+K", trIn("settings.shortcutDeleteLine", "Delete current line")},
		shortcutAction{"moveLineUp", inEditor, "Alt+ArrowUp", trIn("settings.shortcutMoveLineUp", "Move line up")},
		shortcutAction{"moveLineDown", inEditor, "Alt+ArrowDown", trIn("settings.shortcutMoveLineDown", "Move line down")},
		shortcutAction{"copyLineUp", inEditor, "Shift+Alt+ArrowUp", trIn("settings.shortcutCopyLineUp", "Copy line up")},
		shortcutAction{"copyLineDown", inEditor, "Shift+Alt+ArrowDown", trIn("settings.shortcutCopyLineDown", "Copy line down")},
		shortcutAction{"selectCurrentStatement", inEditor, "Mod+Shift+E", trIn("settings.shortcutSelectCurrentStatement", "Select current statement")},
		shortcutAction{"previousStatement", inEditor, "Ctrl+Shift+ArrowUp", trIn("settings.shortcutPreviousStatement", "Go to previous statement")},
		shortcutAction{"nextStatement", inEditor, "Ctrl+Shift+ArrowDown", trIn("settings.shortcutNextStatement", "Go to next statement")},
		shortcutAction{"statementStart", inEditor, "Alt+Home", trIn("settings.shortcutStatementStart", "Go to statement start")},
		shortcutAction{"extendSelection", inEditor, "Alt+W", trIn("settings.shortcutExtendSelection", "Extend selection")},
		shortcutAction{"addNextSelectionOccurrence", inEditor, next, trIn("settings.shortcutAddNextSelectionOccurrence", "Add next occurrence")},
		shortcutAction{"selectAllSelectionOccurrences", inEditor, all, trIn("settings.shortcutSelectAllSelectionOccurrences", "Select all occurrences")},
		shortcutAction{"selectLineEnds", inEditor, "Alt+Shift+I", trIn("settings.shortcutSelectLineEnds", "Select line ends")},
		shortcutAction{"uppercaseSelection", inEditor, "Shift+Alt+U", trIn("settings.shortcutUppercaseSelection", "Convert selection to uppercase")},
		shortcutAction{"lowercaseSelection", inEditor, "Shift+Alt+L", trIn("settings.shortcutLowercaseSelection", "Convert selection to lowercase")},
		shortcutAction{"toggleCaseSelection", inEditor, "Mod+Shift+U", trIn("settings.shortcutToggleCaseSelection", "Toggle selection case")},
		shortcutAction{"convertNamingStyle", inEditor, "Shift+Alt+C", trIn("settings.shortcutConvertNamingStyle", "Toggle naming style")},
		shortcutAction{"exPasteSqlInCondition", inEditor, "", trIn("settings.shortcutExPasteSqlInCondition", "ExPaste: paste as IN condition")},
		shortcutAction{"toggleFold", inEditor, "Mod+.", trIn("settings.shortcutToggleFold", "Toggle fold")},
		shortcutAction{"foldAll", inEditor, fold + "+[", trIn("settings.shortcutFoldAll", "Fold all")},
		shortcutAction{"unfoldAll", inEditor, fold + "+]", trIn("settings.shortcutUnfoldAll", "Unfold all")},
		shortcutAction{"find", inEditor, "Mod+F", trIn("settings.shortcutFind", "Find")},
		shortcutAction{"gotoLine", inEditor, goToLine, trIn("settings.shortcutGotoLine", "Go to Line")},
		shortcutAction{"replace", inEditor, "Mod+R", trIn("settings.shortcutReplace", "Replace")},
		shortcutAction{"sendSelectionToAi", inEditor, "Mod+Shift+A", trIn("settings.shortcutSendSelectionToAi", "Send selection to AI")},

		shortcutAction{"openCellDetails", inGrid, "", trIn("grid.openCellDetailsDialog", "Open Cell Details")},
		shortcutAction{"openRowDetails", inGrid, "", trIn("grid.openRowDetailsDialog", "Open Row Details")},
		shortcutAction{"goToFirstPage", inGrid, "", trIn("settings.shortcutGoToFirstPage", "First page")},
		shortcutAction{"goToPreviousPage", inGrid, "", trIn("settings.shortcutGoToPreviousPage", "Previous page")},
		shortcutAction{"goToNextPage", inGrid, "", trIn("settings.shortcutGoToNextPage", "Next page")},
		shortcutAction{"goToLastPage", inGrid, "", trIn("settings.shortcutGoToLastPage", "Last page")},

		shortcutAction{"copySidebarSelection", inSidebar, "Mod+C", trIn("settings.shortcutCopySidebarSelection", "Copy sidebar selection")},
		shortcutAction{"editSidebarConnection", inSidebar, "Mod+E", trIn("settings.shortcutEditSidebarConnection", "Edit sidebar connection")},
		shortcutAction{"disconnectSidebarConnection", inSidebar, "Shift+Mod+E", trIn("settings.shortcutDisconnectSidebarConnection", "Disconnect sidebar connection")},
		shortcutAction{"viewTableDdl", inSidebar, "Shift+Mod+D", trIn("settings.shortcutViewTableDdl", "View table DDL")},
		shortcutAction{"editSidebarTableStructure", inSidebar, "F4", trIn("settings.shortcutEditSidebarTableStructure", "Edit table structure")},
		shortcutAction{"createSidebarTable", inSidebar, "Mod+Alt+N", trIn("contextMenu.createTable", "Create Table")},
		shortcutAction{"createSidebarDatabase", inSidebar, "Shift+F4", trIn("contextMenu.createDatabase", "Create Database")},
	)
}

// keysIn are the keys of an action in the settings chosen.
func (a *shortcutAction) keysIn(chosen map[string]any) string {
	keys, ok := chosen[string(a.id)].(string)
	switch {
	case !ok || a.id == "closeTab" && keys == "Meta+W": // what it was on a Mac once
		return a.keys
	case slices.Contains(otherSystems[a.id], keys):
		return a.keys // another system stored its own default
	}
	return keys
}

// otherSystems are the actions whose keys are others on a Mac, with all of them.
var otherSystems = map[shortcutID][]string{
	"closeOtherTabs":                {"Alt+Mod+W", "Shift+Alt+W"},
	"navigateTabHistoryBack":        {"Ctrl+Alt+ArrowLeft", "Mod+Alt+ArrowLeft"},
	"navigateTabHistoryForward":     {"Ctrl+Alt+ArrowRight", "Mod+Alt+ArrowRight"},
	"addNextSelectionOccurrence":    {"Ctrl+G", "Alt+J"},
	"selectAllSelectionOccurrences": {"Ctrl+Mod+G", "Ctrl+Alt+Shift+J"},
	"foldAll":                       {"Ctrl+Alt+[", "Shift+Alt+["},
	"unfoldAll":                     {"Ctrl+Alt+]", "Shift+Alt+]"},
	"toggleAiPanel":                 {"Ctrl+Mod+I", "Ctrl+Alt+I"},
	"gotoLine":                      {"Mod+G", "Mod+Alt+G"},
}

// chord are keys to press as ui.Shortcut takes them. An action without keys has none.
type chord struct {
	modifiers gfx.Modifiers
	key       string
}

var chordModifiers = map[string]gfx.Modifiers{
	"Mod": ui.Primary, "Ctrl": control, "Control": control, "Alt": alt, "Shift": shift, "Meta": gfx.ModifierMeta, "Cmd": gfx.ModifierMeta,
}

// webKeys are the keys that shortcutRegistry.ts calls something else than keymap.Parse, but for
// the letters that are in upper case.
var webKeys = map[string]string{
	"up": "ArrowUp", "down": "ArrowDown", "left": "ArrowLeft", "right": "ArrowRight", "page_up": "PageUp", "page_down": "PageDown", " ": "Space", "+": "Plus",
}

// parseChord reads "Shift+Mod+F". Two strokes, and a modifier alone, are keys that only the
// web client knows.
func parseChord(keys string) (c chord, ok bool) {
	if strings.HasSuffix(keys, "++") {
		keys = strings.TrimSuffix(keys, "+") + "Plus"
	}
	parts := strings.Split(keys, "+")
	last := len(parts) - 1
	for _, part := range parts[:last] {
		modifier, known := chordModifiers[part]
		if !known {
			return chord{}, false
		}
		c.modifiers |= modifier
	}
	c.key = strings.ToLower(parts[last])
	for name, web := range webKeys {
		if web == parts[last] {
			c.key = name
		}
	}
	_, ok = keymap.Parse(c.modifiers, c.key)
	return c, ok
}

// chordOf is what an event pressed, as shortcutRegistry.ts writes it, or nothing for what no
// shortcut can be: a letter alone has to stay typing.
func chordOf(event gfx.KeyEvent) string {
	c, ok := keymap.FromEvent(event)
	if !ok || c.Modifiers == 0 && c.Char != 0 {
		return ""
	}
	var parts []string
	for _, modifier := range []string{"Shift", "Ctrl", "Mod", "Alt"} {
		if c.Modifiers&chordModifiers[modifier] != 0 && (modifier != "Ctrl" || ui.Primary != control) {
			parts = append(parts, modifier)
		}
	}
	name := c.Name()
	return strings.Join(append(parts, cmp.Or(webKeys[name], strings.ToUpper(name[:1])+name[1:])), "+")
}

// The keys in use, by the action. They belong to the UI thread, as prefs does.
var (
	boundKeys   = map[shortcutID]string{}
	boundChords = map[shortcutID]chord{}
)

// bindShortcuts takes up the keys the user chose.
func bindShortcuts(chosen rawSetting) {
	fields := chosen.fields()
	clear(boundKeys)
	clear(boundChords)
	for _, action := range shortcutActions() {
		keys := action.keysIn(fields)
		boundKeys[action.id] = keys
		if c, ok := parseChord(keys); ok {
			boundChords[action.id] = c
		}
	}
	bindEditor()
}

func init() { bindShortcuts("") }

// pressed reports whether the keys of an action are pressed, wherever the keyboard is.
func pressed(id shortcutID) bool {
	c, bound := boundChords[id]
	return bound && ui.Shortcut(c.modifiers, c.key)
}

// pressedIn is pressed while the keyboard is in an area.
func pressedIn(area ui.Box, id shortcutID) bool {
	c, bound := boundChords[id]
	return bound && area.Shortcut(c.modifiers, c.key)
}

// withKeys is a hint such as "Refresh (%s)" with the keys of an action, or without the
// brackets when it has none.
func withKeys(hint string, id shortcutID, written func(string) string) string {
	if keys := boundKeys[id]; keys != "" {
		return trf(hint, written(keys))
	}
	return strings.TrimRight(strings.NewReplacer("()", "", "（）", "").Replace(trf(hint, "")), " ")
}

// showKeys writes the keys of an action at the end of its line in a menu.
func showKeys(item ui.MenuItem, id shortcutID) ui.MenuItem {
	if c, bound := boundChords[id]; bound {
		return item.Keys(c.modifiers, c.key)
	}
	return item
}

// sameKeys are the actions that share their keys with another one: in their own scope, which
// cannot be, and in another one, which the keyboard's place decides.
func sameKeys(chosen map[string]any) (conflicts map[shortcutID]shortcutAction, shared map[shortcutID][]shortcutAction) {
	conflicts, shared = map[shortcutID]shortcutAction{}, map[shortcutID][]shortcutAction{}
	byChord := map[chord][]shortcutAction{}
	for _, action := range shortcutActions() {
		if c, ok := parseChord(action.keysIn(chosen)); ok {
			byChord[c] = append(byChord[c], action)
		}
	}
	for _, actions := range byChord {
		for _, a := range actions {
			for _, b := range actions {
				switch {
				case a.id == b.id:
				case a.scope != b.scope:
					shared[a.id] = append(shared[a.id], b)
				default:
					conflicts[a.id] = b
				}
			}
		}
	}
	return conflicts, shared
}

// shortcutPreset are the keys of other programs (shortcutSettingsForPreset).
func shortcutPreset(name string) rawSetting {
	keys := map[string]string{}
	switch {
	case name == "jetbrains" && onMac:
		keys = map[string]string{"formatSql": "Mod+Alt+L", "gotoLine": "Mod+L", "deleteLine": "Mod+Backspace", "joinLines": "Ctrl+Shift+J"}
	case name == "jetbrains":
		keys = map[string]string{"formatSql": "Mod+Alt+L", "deleteLine": "Mod+Y", "joinLines": "Mod+Shift+J"}
	case name == "eclipse":
		keys = map[string]string{"gotoLine": "Mod+L", "deleteLine": "Mod+D", "duplicateLine": "", "copyLineUp": "Mod+Alt+ArrowUp", "copyLineDown": "Mod+Alt+ArrowDown"}
	}
	return rawOf(keys)
}

// reservedOnMac are the keys macOS hides windows with.
func reservedOnMac(keys string) bool {
	c, _ := parseChord(keys)
	return onMac && c.key == "h" && c.modifiers&^alt == gfx.ModifierMeta
}
