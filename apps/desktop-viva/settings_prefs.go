package main

import (
	"cmp"
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"unicode"

	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"
)

// preferences are the settings of the other DBX clients that this one follows, by their
// names in settingsStore.ts. The storage has only those that were changed.
type preferences struct {
	FontSize       float32 `json:"fontSize"`
	LineHeight     float32 `json:"sqlLineHeight"` // as a multiple of the font size
	RunButtons     bool    `json:"showStatementRunButtons"`
	LineNumbers    bool    `json:"showLineNumbers"`
	StatementFrame bool    `json:"showCurrentStatementFrame"`
	InsertHints    bool    `json:"showInsertValueHints"`
	Diagnostics    string  `json:"sqlSemanticDiagnosticsMode"`
	WordWrap       bool    `json:"wordWrap"`
	VimMode        bool    `json:"vimModeEnabled"`
	AutoClose      bool    `json:"autoCloseBrackets"`

	ExecuteMode string `json:"executeMode"`
	// ExecuteVersion tells a choice of ExecuteMode from the default of an old DBX, which
	// ran all of the SQL.
	ExecuteVersion int `json:"executeModeDefaultVersion"`

	TransactionMode  string `json:"defaultTransactionMode"`
	KeepTransactions bool   `json:"keepExplicitTransactionInAutoCommit"` // for MySQL
	ContinueOnError  bool   `json:"continueOnErrorOnBatch"`

	AutoAlias            bool `json:"autoAliasTables"`
	SpaceAfterCompletion bool `json:"insertSpaceAfterCompletion"`

	ConfirmDangerous bool `json:"confirmDangerousSqlExecution"`
	BlockDDL         bool `json:"blockDdlExecution"` // only while it asks at all
	BlockRedis       bool `json:"blockDangerousRedisCommands"`
	RedisPreview     int  `json:"redisValuePreviewLimitKiB"`

	Formatter    rawSetting `json:"sqlFormatter"`
	Substitution bool       `json:"sqlVariableSubstitutionEnabled"`
	Variables    rawSetting `json:"sqlVariableSyntaxOverrides"`

	SavedTarget  string `json:"savedSqlOpenTargetMode"`
	AssistantTab string `json:"aiSqlApplyTargetMode"`
	ConfirmClose bool   `json:"confirmUnsavedSqlClose"`

	RestoreTabs string `json:"openTabsRestoreMode"`
	WindowTitle string `json:"mainWindowTitle"`
	SmallWindow bool   `json:"allowSmallMainWindow"` // read when the window opens

	TablePageSize   int  `json:"tableOpenPageSize"`
	PageSize        int  `json:"pageSize"`
	ColumnComments  bool `json:"showColumnCommentsInHeader"`
	ColumnTypes     bool `json:"showColumnTypesInHeader"`
	IndexIndicators bool `json:"showIndexIndicatorsInHeader"`
	StripedRows     bool `json:"dataGridStripedRows"`
	FreezeFirst     bool `json:"dataGridFreezeFirstColumn"`
	PinOnClick      bool `json:"pinResultTabOnClick"`
	KeepResults     bool `json:"defaultAutoKeepResults"`
	// EmptyOutput is what shows a single statement without rows: "auto", "summary" or
	// "messages".
	EmptyOutput string `json:"nonTabularOutput"`
	// SearchMode is whether a search in a result hides the rows without the text.
	SearchMode string `json:"dataGridSearchMode"`
	// CopyFormat is what Copy in a grid writes: "smart" or the format of a copyFormat.
	CopyFormat string `json:"dataGridCopyExtractor"`
	// GroupDigits writes numbers as 1,234,567.
	GroupDigits bool `json:"globalNumberGrouping"`
	// PlanView is the view of an explain plan that is shown first.
	PlanView string `json:"defaultExplainView"`

	ObjectView      string `json:"objectBrowserViewMode"`
	DocumentView    string `json:"mongoViewMode"`
	ObjectChecks    bool   `json:"objectBrowserShowCheckbox"`
	ObjectDetails   bool   `json:"objectBrowserAutoOpenDetailPanel"`
	ConnectionNotes bool   `json:"sidebarShowConnectionNotes"`
	GroupCounts     bool   `json:"sidebarShowGroupConnectionCounts"`

	DriverNews     bool   `json:"driverUpdateNotificationsEnabled"`
	UpdateChannel  string `json:"updateChannel"`        // "stable" or "beta"
	DownloadSource string `json:"updateDownloadSource"` // "official" or "cnb"

	Snippets       rawSnippets `json:"snippets"`
	SnippetKey     string      `json:"snippetTriggerKey"`           // "tab", "space" or "both"
	SnippetsInLine bool        `json:"snippetCompletionSingleLine"` // those the client came with

	Shortcuts    rawSetting `json:"shortcuts"`                // the keys that were chosen, by the action
	TargetGroups rawSetting `json:"sqlExecutionTargetGroups"` // of databases to run SQL on

	PluginShortcuts rawSetting `json:"pluginShortcuts"` // see plugin_shortcuts.go
	// The columns of the keys and the tasks of Meilisearch that are shown. They are
	// all shown when there is nothing.
	MeiliKeyColumns string `json:"meilisearchKeyColumns,omitempty"`
	HBaseRows       int    `json:"hbaseRowLimit,omitempty"` // that are read at most

	// Where DDL and sources are opened, and which DDL is shown first; see ddl_dialog.go.
	DDLOpenMode    string `json:"ddlOpenMode"`
	DDLDisplayMode string `json:"ddlDisplayMode"`
	SourceOpenMode string `json:"routineSourceOpenMode"`
	RefreshDDL     bool   `json:"refreshDdlOnOpen"`

	// The layout of the menus of the sidebar, and by the kind of row what was chosen for
	// the grouped one; see sidebar_layout.go.
	MenuLayout       string     `json:"sidebarMenuLayout"`
	MenuPinned       rawSetting `json:"sidebarMenuPinnedActions"`
	MenuHidden       rawSetting `json:"sidebarMenuHiddenPrimaryActions"`
	MenuOrder        rawSetting `json:"sidebarMenuOrder"`
	MeiliTaskColumns string     `json:"meilisearchTaskColumns,omitempty"`
}

const (
	executeCurrent = "current"
	executeAll     = "all"

	savedTarget   = "saved"
	currentTarget = "current"

	autoOutput     = "auto"
	summaryOutput  = "summary"
	messagesOutput = "messages"

	smartCopy = "smart"

	filterRows       = "filter"
	highlightMatches = "highlight"

	restoreAll    = "all"
	restorePinned = "pinned"
	restoreNone   = "none"

	automaticTransactions = "auto"
	manualTransactions    = "manual"

	executeModeVersion = 1
)

var defaultPreferences = preferences{
	FontSize: 13, LineHeight: 1.6, RunButtons: true, LineNumbers: true, StatementFrame: true, InsertHints: true, AutoClose: true,
	ExecuteMode: executeCurrent, ExecuteVersion: executeModeVersion, TransactionMode: automaticTransactions, AutoAlias: true, SpaceAfterCompletion: true,
	ConfirmDangerous: true, BlockRedis: true, RedisPreview: 1024, Substitution: true, SavedTarget: savedTarget, AssistantTab: currentTab, ConfirmClose: true, RestoreTabs: restoreAll, TablePageSize: 100, PageSize: 100,
	ColumnComments: true, ColumnTypes: true, IndexIndicators: true, StripedRows: true, GroupCounts: true, PinOnClick: true, EmptyOutput: autoOutput, SearchMode: filterRows, CopyFormat: smartCopy, PlanView: string(planCanvas),
	ObjectView: listView, ObjectDetails: true, MenuLayout: groupedMenu,
	DDLOpenMode: openInDialog, DDLDisplayMode: ddlFormatted, SourceOpenMode: openInQuery, SnippetKey: "tab", DriverNews: true, UpdateChannel: "stable", DownloadSource: "official",
}

// The least and most of the settings that are numbers.
const (
	minFontSize, maxFontSize     = 10, 24
	minLineHeight, maxLineHeight = 1.2, 2.4
	maxRedisPreview              = 65536
)

// prefs are the settings in use. They belong to the UI thread, as the theme's colors do.
var prefs = defaultPreferences

// normal brings settings that another version stored into range.
func (p preferences) normal() preferences {
	p.FontSize = min(max(p.FontSize, minFontSize), maxFontSize)
	p.LineHeight = min(max(float32(math.Round(float64(p.LineHeight)*10)/10), minLineHeight), maxLineHeight)
	if p.ExecuteMode != executeAll || p.ExecuteVersion < executeModeVersion {
		p.ExecuteMode, p.ExecuteVersion = executeCurrent, executeModeVersion
	}
	if p.TransactionMode != manualTransactions {
		p.TransactionMode = automaticTransactions
	}
	if p.SavedTarget != currentTarget {
		p.SavedTarget = savedTarget
	}
	if p.AssistantTab != firstTab && p.AssistantTab != anotherTab {
		p.AssistantTab = currentTab
	}
	if p.RestoreTabs != restorePinned && p.RestoreTabs != restoreNone {
		p.RestoreTabs = restoreAll
	}
	if p.SnippetKey != "space" && p.SnippetKey != "both" {
		p.SnippetKey = "tab"
	}
	if p.UpdateChannel != "beta" {
		p.UpdateChannel = "stable"
	}
	if p.DownloadSource != "cnb" {
		p.DownloadSource = "official"
	}
	if p.EmptyOutput != summaryOutput && p.EmptyOutput != messagesOutput {
		p.EmptyOutput = autoOutput
	}
	switch planView(p.PlanView) {
	case planCanvas, planTree, planSummary, planRaw, planTable:
	default:
		p.PlanView = string(planCanvas)
	}
	if p.DDLOpenMode != openInTab {
		p.DDLOpenMode = openInDialog
	}
	if p.DDLDisplayMode != ddlOriginal {
		p.DDLDisplayMode = ddlFormatted
	}
	if p.SourceOpenMode != openInDialog {
		p.SourceOpenMode = openInQuery
	}
	if p.MenuLayout != fullMenu {
		p.MenuLayout = groupedMenu
	}
	p.WindowTitle = windowTitle(p.WindowTitle)
	p.BlockDDL = p.BlockDDL && p.ConfirmDangerous
	p.Formatter, p.Variables = p.Formatter.sparse(), p.Variables.sparseVariables()
	p.TablePageSize = min(max(p.TablePageSize, minPageSize), maxPageSize)
	p.PageSize = min(max(p.PageSize, minPageSize), maxPageSize)
	p.RedisPreview = min(max(p.RedisPreview, 1), maxRedisPreview)
	if p.ObjectView != gridView && p.ObjectView != compactView {
		p.ObjectView = listView
	}
	return p
}

// use puts the settings to work. Do it between paints.
func (p preferences) use() {
	if p.Shortcuts != prefs.Shortcuts {
		bindShortcuts(p.Shortcuts)
	}
	prefs = p.normal()
	codeStyle.LineHeight = prefs.codeLine()
	themeRevision++ // what is made for a paint of before is made again
}

// codeLine is the height of a line of SQL.
func (p preferences) codeLine() float32 { return p.FontSize * p.LineHeight }

// codeTextBottom is from the top of a line of SQL to the bottom of its text.
func (p preferences) codeTextBottom() float32 { return p.codeLine()/2 + p.FontSize*0.508 }

// popupFont is the size of the text in the list of completions.
func (p preferences) popupFont() float32 { return min(max(p.FontSize, 12), 14) }

// changed are the settings that differ from those of before, by their names.
func (p preferences) changed(before preferences) map[string]any {
	changed := map[string]any{}
	now, then := reflect.ValueOf(p), reflect.ValueOf(before)
	for i := range now.NumField() {
		if value := now.Field(i).Interface(); value != then.Field(i).Interface() {
			changed[now.Type().Field(i).Tag.Get("json")] = value
		}
	}
	if _, ok := changed["executeMode"]; ok {
		changed["executeModeDefaultVersion"] = executeModeVersion
	}
	return changed
}

// storedSettings are the settings in the core's storage.
type storedSettings struct {
	Editor       json.RawMessage `json:"editor"`
	Retention    int             `json:"historyRetention"`
	MCPRetention int             `json:"mcpHistoryRetention"`
}

func (core *coreSession) settings() (stored storedSettings, err error) {
	return stored, core.call("settings.load", struct{}{}, &stored)
}

type settingsPatch struct {
	Editor       map[string]any `json:"editor"`
	Retention    *int           `json:"historyRetention,omitempty"`
	MCPRetention *int           `json:"mcpHistoryRetention,omitempty"`
}

func (core *coreSession) updateSettings(patch settingsPatch) error {
	return core.call("settings.update", patch, new(any))
}

// readPreferences are stored settings over the defaults. One that is not of its type
// keeps its default.
func readPreferences(stored json.RawMessage) preferences {
	read := defaultPreferences
	if err := json.Unmarshal(stored, &read); err == nil {
		read.keepVersion(stored)
		return read.normal()
	}
	read = defaultPreferences
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(stored, &fields)
	for name, value := range fields {
		one := read
		if field, err := json.Marshal(map[string]json.RawMessage{name: value}); err == nil && json.Unmarshal(field, &one) == nil {
			read = one
		}
	}
	read.keepVersion(stored)
	return read.normal()
}

// keepVersion takes back the default version from settings that have none.
func (p *preferences) keepVersion(stored json.RawMessage) {
	var version struct {
		ExecuteVersion int `json:"executeModeDefaultVersion"`
	}
	_ = json.Unmarshal(stored, &version)
	p.ExecuteVersion = version.ExecuteVersion
}

// loadPreferences takes up the stored settings, before the first paint.
func (w *workspace) loadPreferences() {
	stored, err := w.core.settings()
	w.report(err)
	w.settings.stored = stored
	readPreferences(stored.Editor).use()
	if json.Unmarshal(stored.Editor, &formats) != nil {
		formats = columnFormats{}
	}
}

// usePreferences puts settings to work in the open tabs too. Do it between paints.
func (w *workspace) usePreferences(p preferences) {
	if p == prefs {
		return
	}
	if p.WindowTitle != prefs.WindowTitle && w.native != nil {
		w.report(w.native.SetTitle(cmp.Or(p.WindowTitle, defaultTitle)))
	}
	keep := p.KeepResults != prefs.KeepResults
	if p.GroupDigits != prefs.GroupDigits {
		themeRevision++ // the columns of every grid are laid out again
	}
	p.use()
	for _, tab := range w.queryTabs() {
		tab.editor.followPreferences()
		if keep {
			tab.results.keeper.on = p.KeepResults
		}
	}
}

// keepPreferences changes settings after this paint and stores what changed.
func (w *workspace) keepPreferences(change func(*preferences)) {
	ui.After(func() { w.changePreferences(change) })
}

// changePreferences is keepPreferences between paints.
func (w *workspace) changePreferences(change func(*preferences)) {
	p := prefs
	change(&p)
	changed := p.normal().changed(prefs)
	if len(changed) == 0 {
		return
	}
	w.usePreferences(p.normal())
	w.background.run(func() func() {
		err := w.core.updateSettings(settingsPatch{Editor: changed})
		return func() { w.report(err) }
	})
}

// keepPageSize makes size the default for tabs like this one.
func (tab *queryTab) keepPageSize(size int) {
	tab.workspace.keepPreferences(func(p *preferences) {
		if tab.table != nil {
			p.TablePageSize = size
		} else {
			p.PageSize = size
		}
	})
}

// hideInHeader takes out of a column's heading what the settings do not show. Its hint
// has all of it.
func hideInHeader(column *datagrid.Column) {
	if !prefs.ColumnTypes {
		column.Subtitle = ""
	}
	if !prefs.ColumnComments {
		column.Note = ""
	}
	if !prefs.IndexIndicators {
		column.Icon = nil
	}
}

// windowTitle is a title as mainWindowTitle.ts of the web client takes it: in one line, not
// too long, and without marks that turn the direction of text.
func windowTitle(typed string) string {
	line := strings.Map(func(r rune) rune {
		if unicode.In(r, unicode.Cc, unicode.Zl, unicode.Zp) || r >= '\u202a' && r <= '\u202e' || r >= '\u2066' && r <= '\u2069' {
			return ' '
		}
		return r
	}, typed)
	letters := []rune(strings.TrimSpace(line))
	return string(letters[:min(len(letters), 96)])
}
