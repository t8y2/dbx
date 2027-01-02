package main

import (
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// settingEntry is a setting that can be searched for. label is that of its card, which is
// how the page finds it.
type settingEntry struct {
	section      settingsSection
	label, about string
}

var settingEntries = []settingEntry{
	{appearanceSettings, "Language / 语言", ""},
	{appearanceSettings, "Main window title (leave blank for DBX)", ""},
	{appearanceSettings, "Allow window managers to resize the main window below 760 × 600", "Restart DBX for this change to take effect."},
	{appearanceSettings, "Theme", ""},
	{editorSettings, "Font Size", ""},
	{editorSettings, "Line Height", ""},
	{editorSettings, "Show left-side run buttons", "Show per-statement run buttons in the SQL editor gutter. Keyboard shortcuts and context menu execution still work when disabled."},
	{editorSettings, "Show line numbers", "Show line numbers in the SQL editor gutter"},
	{editorSettings, "Show current statement frame", "When enabled, the SQL editor draws an outline around the current executable statement; when disabled, the outline is hidden."},
	{editorSettings, "Vim mode", "Use Vim-style modal editing in the SQL editor"},
	{editorSettings, "Show INSERT value column hints", "When enabled, the SQL editor shows column-name hints next to each value or SELECT projection in INSERT ... VALUES and INSERT ... SELECT clauses."},
	{editorSettings, "Execute mode", ""},
	{editorSettings, "Default transaction commit mode", "Default transaction commit mode for new SQL editors. Manual mode requires an explicit commit or rollback and applies only to database connections where DBX supports manual transactions in the SQL editor. Other connections still use auto-commit regardless of this setting."},
	{editorSettings, "Keep explicit auto-commit transactions", "After a BEGIN / START TRANSACTION in an auto-commit tab, keep the transaction open until you run COMMIT or ROLLBACK. When this is off, each execution rolls back the explicit transaction it left open, which stops a leftover transaction from pinning the tab's read view."},
	{editorSettings, "Auto-close brackets", "Automatically insert closing brackets and quotes when typing an opening one"},
	{editorSettings, "Insert a space after completion", "Append a space after accepting a keyword, table, or column completion when the next character allows it"},
	{editorSettings, "Automatically add table aliases", "When selecting a table completion in FROM or JOIN, insert a generated alias such as order_items AS oi."},
	{editorSettings, "Word wrap", "Wrap long lines within the editor width"},
	{editorSettings, "Insert snippet completions on a single line", "Insert unmodified built-in SQL snippets on one line. Custom and edited snippets keep their line breaks."},
	{editorSettings, "Default target for saved SQL", ""},
	{editorSettings, "Target editor for AI-generated SQL", ""},
	{editorSettings, "Confirm before closing unsaved SQL", "When disabled, SQL tabs with unsaved edits close or quit without the save confirmation dialog."},
	{editorSettings, "Continue on Error", "When enabled, multi-statement execution continues after an error instead of stopping at the first failure."},
	{formatterSettings, "Dialect", ""},
	{formatterSettings, "Keyword case", ""},
	{formatterSettings, "Function case", ""},
	{formatterSettings, "Data type case", ""},
	{formatterSettings, "Identifier case", ""},
	{formatterSettings, "Indent", ""},
	{formatterSettings, "Tab width", ""},
	{formatterSettings, "Indent style", ""},
	{formatterSettings, "Layout style", ""},
	{formatterSettings, "Logical operator newline", ""},
	{formatterSettings, "FROM clause layout", ""},
	{formatterSettings, "Comma position", ""},
	{formatterSettings, "CASE WHEN layout", ""},
	{formatterSettings, "Expression width", ""},
	{formatterSettings, "Lines between queries", ""},
	{formatterSettings, "Preserve empty lines", ""},
	{formatterSettings, "Dense operators", ""},
	{formatterSettings, "Semicolon on new line", ""},
	{formatterSettings, "Custom SQL rules", ""},
	{formatterSettings, "General list layout", ""},
	{formatterSettings, "SELECT list", ""},
	{formatterSettings, "INSERT list", ""},
	{formatterSettings, "UPDATE list", ""},
	{formatterSettings, "List continuation alignment", ""},
	{formatterSettings, "Blank lines", ""},
	{formatterSettings, "SELECT comma", ""},
	{formatterSettings, "INSERT comma", ""},
	{formatterSettings, "UPDATE comma", ""},
	{formatterSettings, "Align SELECT aliases", ""},
	{formatterSettings, "Align UPDATE assignments", ""},
	{formatterSettings, "Collapse short statements", ""},
	{formatterSettings, "WHERE logical operators", ""},
	{formatterSettings, "JOIN ON logical operators", ""},
	{formatterSettings, "Other expression logical operators", ""},
	{formatterSettings, "Newline before JOIN ON", ""},
	{navigationSettings, "Restore tabs on launch", ""},
	{navigationSettings, "Function / procedure / view open mode", "Open source in a new data tab, the same way as running SQL queries."},
	{navigationSettings, "DDL open mode", "Choose whether viewing table DDL opens a dialog or a new tab by default"},
	{dataSettings, "Query history retention", ""},
	{dataSettings, "MCP history retention", ""},
	{dataSettings, "Default rows per page when opening tables", ""},
	{dataSettings, "Default query rows per page", ""},
	{dataSettings, "Auto-keep query results by default", "Applying this setting updates open query tabs and sets the default for new ones. You can still toggle it per tab."},
	{dataSettings, "Pin a result tab when clicked", ""},
	{dataSettings, "Default view without result rows", ""},
	{dataSettings, "Default view for execution plan", ""},
	{dataSettings, "Show column comments under names", "Display table column comments directly below grid column names."},
	{dataSettings, "Show column types under names", "Display each column's data type directly below grid column names."},
	{dataSettings, "Show index indicators beside column names", "Use icons to indicate each column's index type in the grid header: primary key (orange), unique index (red), regular index (green)."},
	{dataSettings, "Zebra stripes", "When enabled, alternating rows in the data grid display different background colors."},
	{dataSettings, "Show thousands separators", "Show numbers such as 1,234,567.89 in the grid. Column-specific formatters take precedence."},
	{appearanceSettings, "Show tray/menu bar icon", "When disabled, no icon is shown, but closing the window still hides DBX in the background as before."},
	{appearanceSettings, "Start minimized to tray", "Keep the main window hidden on the next launch. Requires Show tray icon."},
	{appearanceSettings, "Quit when closing window", "When enabled, clicking the close button exits DBX completely instead of hiding it to the tray. You can change this later in Appearance settings."},
	{backupSettings, "Database Backups", ""},
	{tunnelSettings, "Tunnels", ""},
	{snippetSettings, "Snippet trigger key", "Choose the key used to trigger snippet expansion in the editor (Tab, Space, or Both)."},
	{syncSettings, "WebDAV Sync", "Upload or restore a DBX snapshot, including saved SQL library entries, from a WebDAV-compatible storage service."},
	{syncSettings, "S3 Sync", "Upload or restore a DBX snapshot, including saved SQL library entries, from Amazon S3 or an S3-compatible service such as MinIO, Cloudflare R2, or Alibaba Cloud OSS."},
	{syncSettings, "Snippet Sync", "Store the same DBX snapshot in a private code snippet. The first upload creates a snippet and saves its ID."},
	{syncSettings, "Local Backup", "Export connections, saved SQL, and selected settings to a DBX backup file, then preview and selectively restore it."},
	{syncSettings, "Data from before a download", ""},
	{syncSettings, "Sync encrypted secrets", "For WebDAV and S3, this password encrypts included credentials. GitHub, Gitee, and GitLab snippets use independent encryption and credential controls."},
	{aiSection, "AI Config List", ""},
	{aiSection, "Agent Turn Limit", "Maximum tool-call turns per API agent run before it pauses and asks you to continue. CLI providers use their own run limits."},
	{aiSection, "Default AI Mode", "Mode used when starting a new AI conversation. Switching mode in the current conversation does not change this setting."},
	{aiSection, "Restore last AI conversation", "When enabled, opening the AI assistant loads the most recently updated conversation instead of a blank one."},
	{aiSection, "Send query results to AI", "When enabled, includes a preview of the first 5 rows of query results in AI conversation context. Disabled by default to protect sensitive row data."},
	{aiSection, "Max Retries", "Number of automatic retries on transient API errors (rate limits, timeouts, network blips). Applies to all API-backed AI providers. CLI providers are unaffected."},
	{aiSection, "Auto Intent Routing by Default", "Start new AI conversations with the Auto action: the assistant detects your intent at send time and routes it to a concrete action. Does not change the current conversation."},
	{aiSection, "Web Search", "Allow the AI assistant to search public web content and database documentation."},
	{aiSection, "Enable web search", "When enabled, you can turn on web search for a chat from the composer."},
	{aiSection, "Composer button behavior", "Choose whether the composer Globe button applies only to the current message or stays on until you turn it off."},
	{aiSection, "Global Custom Instructions", ""},
	{updateSettings, "Update status", ""},
	{updateSettings, "Driver update reminders", "Show badges for available driver and JDBC updates. You can still check and install updates manually."},
	{updateSettings, "Update channel", "Stable is recommended. Beta receives newer builds earlier and may be less stable."},
	{updateSettings, "Update download source", ""},
	{updateSettings, "Changelog", ""},
	{aboutSettings, "Support information", ""},
	{aboutSettings, "Last crash", ""},
}

// settingsSearch finds settings in all sections.
type settingsSearch struct {
	text    string
	at      int
	reveal  bool
	sought  string // the label of the setting that was chosen
	until   time.Time
	shown   bool // it was scrolled into view
	content ui.Box
}

// foundSetting is a line of the results.
type foundSetting struct {
	section      settingsSection
	label, title string // as the source has it, and as it is shown
	about        string
	action       bool // it is an action whose keys can be chosen
}

func findSettings(text string) (found []foundSetting) {
	text = strings.ToLower(strings.TrimSpace(text))
	if text == "" {
		return nil
	}
	add := func(one foundSetting) {
		if strings.Contains(strings.ToLower(one.title+"\n"+one.about+"\n"+tr(string(one.section))), text) {
			found = append(found, one)
		}
	}
	for _, section := range settingsSections {
		for _, entry := range settingEntries {
			if entry.section == section {
				add(foundSetting{section, entry.label, tr(entry.label), tr(entry.about), false})
			}
		}
		if section == shortcutSettings {
			for _, action := range shortcutActions() {
				add(foundSetting{section, action.label, action.label, keyHint(boundKeys[action.id]), true})
			}
		}
	}
	return found
}

func (p *settingsPage) declareSearch() {
	s := &p.find
	field := ui.TextField(&s.text, tr("Search settings"), tr("Search settings")).Icon(lucide.Search).Width(280).Height(32).FontSize(13)
	found := findSettings(s.text)
	s.at = min(s.at, max(len(found)-1, 0))
	field.OnKey(listKeys(func(step int) {
		if len(found) > 0 {
			s.at, s.reveal = (s.at+step+len(found))%len(found), true
		}
	}))
	if field.Changed() {
		s.at = 0
	}
	if field.Submitted() && len(found) > 0 {
		p.goTo(found[s.at])
	}
}

// goTo shows a setting that was found.
func (p *settingsPage) goTo(one foundSetting) {
	p.find = settingsSearch{sought: one.label, until: time.Now().Add(2 * time.Second)}
	p.section = one.section
	if one.action {
		p.find.sought, p.keys.search = "", one.title
	}
	for _, method := range syncMethods {
		if one.section == syncSettings && one.label == method.title && p.sync.busy == "" {
			p.sync.places.Method = method.method
		}
	}
	p.formatter.writing, p.formatter.conditional = true, true // it may be one of those that are folded
}

func (p *settingsPage) declareFound() {
	s := &p.find
	found := findSettings(s.text)
	list := ui.Scroll().Basis(0).Grow(1)
	if settingsNarrow {
		list.FillWidth()
	} else {
		list.FillHeight()
	}
	list.Children(func() {
		ui.Column().FillWidth().PadSides(4, 23, 20, 20).Gap(4).Children(func() {
			if len(found) == 0 {
				ui.Row().FillWidth().PadY(48).Center().Radius(12).Border(1, hairline).Children(func() {
					ui.Text(tr("No matching settings")).FontSize(14).Color(mutedInk)
				})
			}
			section := settingsSection("")
			for i, one := range found {
				if one.section != section {
					section = one.section
					ui.Text(tr(string(section))).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).PadX(12).PadTop(12).PadBottom(4)
				}
				ui.KeyInt(i)
				row := ui.ButtonBase(one.title).Column().FillWidth().PadX(12).PadY(10).Gap(4).Radius(8).Items(ui.Start).Focus(focusLook())
				if i == s.at {
					row.Background(accent)
					if s.reveal {
						reveal(list, row, func() { s.reveal = false })
					}
				} else {
					row.Hover(ui.Look{}.Background(muted))
				}
				row.Children(func() {
					ui.Text(one.title).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					if one.about != "" {
						ui.Text(one.about).FontSize(12).Color(mutedInk).Ellipsis()
					}
				})
				if row.Clicked() {
					p.goTo(one)
				}
			}
		})
	})
}

// seek marks the card of the setting that was searched for, and scrolls to it. It is the
// settings of the window, as prefs are. out is how far the ring is from it.
var seek *settingsSearch

func markSought(card ui.Box, label string, out float32) {
	s := seek
	if s == nil || s.sought != label {
		return
	}
	if time.Now().After(s.until) {
		s.sought = ""
		return
	}
	card.DrawOver(func(d *ui.DrawContext) {
		d.Canvas.RoundedOutline(d.Rect.Inset(gfx.Insets{Top: -out, Right: -out, Bottom: -out, Left: -out}), 6, 2, primaryInk)
	})
	ui.Canvas().RequestFrameIn(100 * time.Millisecond)
	if !s.shown {
		reveal(s.content, card, func() { s.shown = true })
	}
}
