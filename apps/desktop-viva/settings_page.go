package main

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type settingsSection string

const (
	appearanceSettings settingsSection = "Appearance"
	editorSettings     settingsSection = "Editor"
	navigationSettings settingsSection = "Navigation"
	formatterSettings  settingsSection = "SQL Formatter"
	dataSettings       settingsSection = "Data"
	backupSettings     settingsSection = "Database Backups"
	tunnelSettings     settingsSection = "Tunnels"
	shortcutSettings   settingsSection = "Shortcuts"
	snippetSettings    settingsSection = "Snippets"
	updateSettings     settingsSection = "Update Management"
	syncSettings       settingsSection = "Sync"
	aboutSettings      settingsSection = "About"
	aiSection          settingsSection = "AI"
	mcpSection         settingsSection = "MCP"
)

var settingsSections = []settingsSection{
	appearanceSettings, editorSettings, formatterSettings, navigationSettings, dataSettings, backupSettings, tunnelSettings, shortcutSettings, snippetSettings, syncSettings, aiSection, mcpSection, updateSettings, aboutSettings,
}

// settingsDraft is what the page changes: nothing of it counts before Apply.
type settingsDraft struct {
	preferences
	retention, mcpRetention int
	window                  windowChoices
}

// settingsPage is the settings in a tab of their own, as in the web client.
type settingsPage struct {
	tunnels  tunnelManager
	keys     shortcutPage
	snippets snippetPage
	updates  updatePage
	sync     syncPage
	about    aboutPage
	find     settingsSearch
	shown    settingsSection // the one that was scrolled into view
	ai       aiPage
	mcp      mcpPage
	stored   storedSettings
	window   windowChoices // those in use, as the page was opened
	open     bool
	front    bool // it is the tab on screen
	section  settingsSection
	draft    settingsDraft

	fontSize, lineHeight ui.SliderState
	tableRows, queryRows string // as typed
	formatter            formatterForm
	variablesOf          string // the database type whose variables are shown
	asking               bool   // whether to drop the draft
	productionSearch     string
}

func (p *settingsPage) current() settingsDraft {
	return settingsDraft{prefs, p.stored.Retention, p.stored.MCPRetention, p.window}
}

func (p *settingsPage) changed() bool { return p.draft != p.current() || p.mcp.changed() }

// edit starts the page's controls from draft.
func (p *settingsPage) edit(draft settingsDraft) {
	p.draft = draft
	p.fontSize.Value, p.lineHeight.Value = draft.FontSize, draft.LineHeight
	p.tableRows, p.queryRows = strconv.Itoa(draft.TablePageSize), strconv.Itoa(draft.PageSize)
	p.formatter.width = strconv.Itoa(int(draft.Formatter.option("expressionWidth").(float64)))
}

// reset drafts the defaults of the section on screen.
func (p *settingsPage) reset() {
	draft, defaults := p.draft, defaultPreferences
	switch p.section {
	case editorSettings:
		// The editor has all of the settings but those of the other sections.
		defaults.WindowTitle, defaults.SmallWindow = draft.WindowTitle, draft.SmallWindow
		defaults.RestoreTabs, defaults.Formatter, defaults.Shortcuts = draft.RestoreTabs, draft.Formatter, draft.Shortcuts
		defaults.Snippets, defaults.SnippetKey = draft.Snippets, draft.SnippetKey
		defaults.DriverNews, defaults.UpdateChannel, defaults.DownloadSource = draft.DriverNews, draft.UpdateChannel, draft.DownloadSource
		defaults.TablePageSize, defaults.PageSize = draft.TablePageSize, draft.PageSize
		defaults.ColumnComments, defaults.ColumnTypes = draft.ColumnComments, draft.ColumnTypes
		defaults.IndexIndicators, defaults.StripedRows = draft.IndexIndicators, draft.StripedRows
		defaults.KeepResults, defaults.PinOnClick, defaults.EmptyOutput = draft.KeepResults, draft.PinOnClick, draft.EmptyOutput
		defaults.PlanView, defaults.GroupDigits, defaults.FreezeFirst = draft.PlanView, draft.GroupDigits, draft.FreezeFirst
		defaults.ConnectionNotes, defaults.GroupCounts = draft.ConnectionNotes, draft.GroupCounts
		draft.preferences = defaults
	case navigationSettings:
		draft.RestoreTabs = defaults.RestoreTabs
		draft.SourceOpenMode, draft.DDLOpenMode = defaults.SourceOpenMode, defaults.DDLOpenMode
	case formatterSettings:
		draft.Formatter = defaults.Formatter
	case shortcutSettings:
		draft.Shortcuts = defaults.Shortcuts
	case snippetSettings:
		draft.Snippets, draft.SnippetKey = defaults.Snippets, defaults.SnippetKey
	case updateSettings:
		draft.DriverNews, draft.UpdateChannel, draft.DownloadSource = defaults.DriverNews, defaults.UpdateChannel, defaults.DownloadSource
	case dataSettings:
		draft.TablePageSize, draft.PageSize = defaults.TablePageSize, defaults.PageSize
		draft.ColumnComments, draft.ColumnTypes = defaults.ColumnComments, defaults.ColumnTypes
		draft.IndexIndicators, draft.StripedRows = defaults.IndexIndicators, defaults.StripedRows
		draft.KeepResults, draft.PinOnClick, draft.EmptyOutput = defaults.KeepResults, defaults.PinOnClick, defaults.EmptyOutput
		draft.PlanView, draft.GroupDigits, draft.FreezeFirst = defaults.PlanView, defaults.GroupDigits, defaults.FreezeFirst
		draft.retention, draft.mcpRetention = defaultRetention, defaultRetention
	}
	p.edit(draft)
}

// openSettings shows the page with what is stored now, which another client may have
// changed.
func (w *workspace) openSettings() {
	p := &w.settings
	w.showAside(&p.front)
	if p.open {
		return
	}
	p.open, p.front, p.asking = true, true, false
	if p.section == "" {
		p.section = appearanceSettings
	}
	p.find, p.keys.search = settingsSearch{}, ""
	p.window = w.tray.choices
	p.edit(p.current())
	w.loadAI()
	w.loadMCP()
	w.background.run(func() func() {
		stored, err := w.core.settings()
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			untouched := !p.changed()
			p.stored = stored
			w.usePreferences(readPreferences(stored.Editor))
			if untouched {
				p.edit(p.current())
			}
		}
	})
}

// closeSettings closes the page, or asks when there is something to lose.
func (w *workspace) closeSettings() {
	p := &w.settings
	if p.changed() {
		p.front, p.asking = true, true
		return
	}
	p.open, p.front, p.asking = false, false, false
}

func (w *workspace) applySettings() {
	p := &w.settings
	w.applyMCP()
	draft := p.draft
	draft.preferences = draft.preferences.normal()
	patch := settingsPatch{Editor: draft.preferences.changed(prefs)}
	if draft.retention != p.stored.Retention {
		patch.Retention = &draft.retention
	}
	if draft.mcpRetention != p.stored.MCPRetention {
		patch.MCPRetention = &draft.mcpRetention
	}
	p.stored.Retention, p.stored.MCPRetention = draft.retention, draft.mcpRetention
	w.usePreferences(draft.preferences)
	if draft.window != p.window {
		draft.window.CloseAsked = true
		p.window = draft.window
		w.chooseWindow(draft.window)
	}
	p.edit(draft)
	w.background.run(func() func() {
		err := w.core.updateSettings(patch)
		return func() { w.report(err) }
	})
}

// declareSettingsTab is the page's tab, after those of the queries.
func (w *workspace) declareSettingsTab(show func(tab ui.Box)) {
	p := &w.settings
	ui.Key("settings")
	chosen, closing := asideTab(tr("Settings"), lucide.Settings, settingsIconColor, p.front, w.panes.layout.TabsAtBottom, show)
	if closing {
		w.closeSettings()
	} else if chosen {
		w.showAside(&p.front)
	}
}

var (
	settingsIconColor = gfx.RGB(0, 132, 209)
	settingSlider     ui.SliderStyle
)

var _ = themed(func(shades) {
	settingSlider = ui.SliderStyle{TrackHeight: 8, ThumbSize: 16, TrackColor: fieldLine, ActiveColor: primaryInk, ThumbColor: primaryInk, ThumbBorder: primaryInk}
})

// settingsSlim is the same for a control beside the text of its setting.
var settingsSlim bool

// settingsNarrow says that the page has no room for the sections beside the settings. It
// belongs to the UI thread, as prefs does.
var settingsNarrow bool

func (w *workspace) declareSettings() {
	p := &w.settings
	ui.Key("settings page")
	if p.keys.record == nil && ui.Shortcut(ui.Primary, "s") && p.changed() && p.keysConflict() == 0 {
		ui.After(w.applySettings)
	}
	ui.Column().Basis(0).Grow(1).FillWidth().PadSides(16, 17, 16, 16).Background(paper).Children(func() {
		ui.Row().FillWidth().Height(32).MarginY(-8).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Settings).Size(16, 16).Color(ink)
			ui.Text(tr("Settings")).FontSize(16).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			p.declareSearch()
		})
		var strip ui.Box // the sections, where they are beside each other
		body, sections := ui.Row(), func() ui.Box { return ui.Column().Width(175).Shrink(0).Gap(4) }
		if settingsNarrow {
			body = ui.Column()
			sections = func() ui.Box {
				strip = ui.Scroll().FillWidth().Height(44).Shrink(0).WheelSideways()
				return strip
			}
		}
		body.Basis(0).Grow(1).FillWidth().MarginTop(16).DrawOver(func(d *ui.DrawContext) {
			if narrow, slim := d.Rect.Width < 760, d.Rect.Width < 440; narrow != settingsNarrow || slim != settingsSlim {
				settingsNarrow, settingsSlim = narrow, slim
				d.Canvas.RequestFrame()
			}
		}).Children(func() {
			sections().Children(func() {
				row := ui.Column().Gap(4)
				if settingsNarrow {
					row = ui.Row().Gap(4)
				}
				row.Children(func() {
					for _, section := range settingsSections {
						button := p.declareSection(section)
						if settingsNarrow && section == p.section && p.shown != section {
							reveal(strip, button, func() { p.shown = p.section })
						}
					}
				})
			})
			line, top, side := ui.Slot().Shrink(0).Background(hairline), float32(4), float32(20)
			if settingsNarrow {
				line.FillWidth().Height(1)
				top, side = 16, 2
			} else {
				line.Width(1).FillHeight()
			}
			if p.find.text != "" {
				p.declareFound()
				return
			}
			ui.Key(string(p.section))
			area := ui.Scroll().Basis(0).Grow(1)
			if settingsNarrow {
				area.FillWidth()
			} else {
				area.FillHeight()
			}
			p.find.content, seek = area, &p.find
			area.Children(func() {
				ui.Column().FillWidth().PadSides(top, 23, 20, side).Gap(16).Children(func() {
					switch p.section {
					case appearanceSettings:
						w.declareAppearanceSettings()
					case editorSettings:
						w.declareEditorSettings()
					case navigationSettings:
						p.declareNavigationSettings()
					case formatterSettings:
						w.declareFormatterSettings()
					case dataSettings:
						p.declareDataSettings()
					case backupSettings:
						w.declareBackupSettings()
					case tunnelSettings:
						w.declareTunnelSettings()
					case shortcutSettings:
						w.declareShortcutSettings()
					case snippetSettings:
						w.declareSnippetSettings()
					case syncSettings:
						w.declareSyncSettings()
					case aboutSettings:
						w.declareAbout()
					case updateSettings:
						w.declareUpdateSettings()
					case aiSection:
						w.declareAISettings()
					case mcpSection:
						w.declareMCPSettings()
					}
				})
			})
		})
		ui.Slot().FillWidth().Height(1).MarginTop(16).Shrink(0).Background(hairline.WithAlpha(hairline.Alpha * 0.6))
		var buttons ui.Box
		if settingsSlim {
			buttons = ui.Flow()
		} else {
			buttons = ui.Row().Height(32).Items(ui.Center)
		}
		buttons.FillWidth().MarginTop(12).Shrink(0).Gap(8).Children(func() {
			if p.section != appearanceSettings && p.section != backupSettings && p.section != tunnelSettings && p.section != aiSection && p.section != mcpSection && p.section != syncSettings && p.section != aboutSettings && textButton(tr("Reset Defaults"), outlineButton, nil).Clicked() {
				p.reset()
			}
			if !settingsSlim {
				ui.Spacer()
			}
			conflicts := p.keysConflict()
			if conflicts > 0 {
				ui.Text(trf("%d conflicts", conflicts)).FontSize(12).Color(danger)
			}
			if p.section == mcpSection && textButton(tr("MCP guide"), outlineButton, &lucide.ExternalLink).Clicked() {
				ui.After(func() { w.report(app.OpenURL(mcpGuideAddress)) })
			}
			if textButton(tr("Close"), outlineButton, nil).Clicked() {
				w.closeSettings()
			}
			if enabled(textButton(tr("Apply"), primaryButton, nil), p.changed() && conflicts == 0).Clicked() {
				ui.After(w.applySettings)
			}
			if enabled(textButton(tr("Apply and Close"), primaryButton, nil), conflicts == 0).Clicked() {
				ui.After(func() {
					if p.changed() {
						w.applySettings()
					}
					w.closeSettings()
				})
			}
		})
	})
}

func (p *settingsPage) declareSection(section settingsSection) ui.Box {
	tint, active := mutedInk, p.section == section
	button := ui.ButtonBase(tr(string(section))).Height(36).Shrink(0).PadX(12).Items(ui.Center).Justify(ui.Start).Radius(6).Focus(focusLook())
	if !settingsNarrow {
		button.Width(148)
	}
	if active {
		tint = onPrimary
		button.Background(primaryInk)
	} else {
		button.Hover(ui.Look{}.Background(muted))
		if button.State().Hovered {
			tint = ink
		}
	}
	button.Tooltip(tr(string(section))).Children(func() { ui.Text(tr(string(section))).FontSize(14).Color(tint).Ellipsis().MinWidth(0) })
	if button.Clicked() {
		p.section = section
	}
	return button
}

func settingLabel(label string) { markSought(settingName(label), label, 4) }

func settingName(label string) ui.Box {
	return ui.Text(tr(label)).FontSize(14).LineHeight(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().MinWidth(0)
}

// settingCard is a setting: what it is called and does, and its control.
func settingCard(label, about string, control func()) ui.Box {
	var card ui.Box
	if settingsSlim {
		card = ui.Column().Gap(8)
	} else {
		card = ui.Row().Gap(16).Items(ui.Center)
	}
	card.FillWidth().Basis(0).Grow(1).PadX(12).PadY(8).Justify(ui.Between).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
		words := ui.Column().MinWidth(0).Gap(4)
		if settingsSlim {
			words.FillWidth()
		} else {
			words.Basis(0).Grow(1)
		}
		words.Children(func() {
			settingName(label)
			ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
		control()
	})
	markSought(card, label, 0)
	return card
}

func switchCard(label, about string, on *bool) {
	settingCard(label, tr(about), func() { settingSwitch(label, on, 32, 18) })
}

func settingSwitch(label string, on *bool, width, height float32) ui.Box {
	return switchFor(tr(label), on, width, height)
}

func switchFor(label string, on *bool, width, height float32) ui.Box {
	return ui.SwitchBase(on, label).Size(width, height).Shrink(0).Radius(height / 2).Focus(focusLook()).Draw(func(d *ui.DrawContext) {
		r, track, thumb := d.Rect, fieldLine, paper
		x := r.X + 1
		if *on {
			track, x = primaryInk, r.X+r.Width-r.Height+1
		}
		d.Canvas.Rounded(r, r.Height/2, track)
		d.Canvas.Rounded(gfx.Rect{X: x, Y: r.Y + 1, Width: r.Height - 2, Height: r.Height - 2}, r.Height/2-1, thumb)
	})
}

func settingRow(content func()) ui.Box {
	return ui.Row().FillWidth().Shrink(0).Gap(16).Items(ui.Stretch).Children(content)
}

// settingGrid is a settingRow of small settings, which are in two columns where the page is
// narrow.
func settingGrid(content func()) ui.Box {
	if settingsNarrow {
		return ui.Grid(200).FillWidth().Shrink(0).Gap(16).Children(content)
	}
	return settingRow(content)
}

// declareAppearanceSettings has the theme, which changes at once as in the web client.
func (w *workspace) declareAppearanceSettings() {
	ui.Column().Gap(8).Children(func() {
		settingLabel("Language / 语言")
		code := language.Code()
		var codes []string
		names := map[string]string{}
		for _, one := range language.Languages {
			codes = append(codes, one.Code)
			names[one.Code] = one.Name // each in its own words, for who cannot read the others
		}
		if ui.Select(&code, codes, func(code string) string { return names[code] }).Label(tr("Language / 语言")).Width(200).Height(32).Shrink(0).Changed() {
			w.setLanguage(code)
		}
	})
	w.declareWindowSettings()
	ui.Column().Gap(8).Children(func() {
		settingLabel("Main window title (leave blank for DBX)")
		ui.TextField(&w.settings.draft.WindowTitle, tr("Main window title (leave blank for DBX)"), tr("DBX")).Width(320).Height(32).FontSize(14)
	})
	switchCard("Allow window managers to resize the main window below 760 × 600", "Restart DBX for this change to take effect.", &w.settings.draft.SmallWindow)
	ui.Column().Gap(8).Children(func() {
		settingLabel("Theme")
		ui.Row().Gap(8).Children(func() {
			for _, choice := range []struct {
				mode  themeMode
				label string
				icon  gfx.Icon
			}{{lightMode, trIn("toolbar.themeLight", "Light"), lucide.Sun}, {darkMode, trIn("toolbar.themeDark", "Dark"), lucide.Moon}, {systemMode, "Follow System", lucide.SunMoon}} {
				button := ui.ButtonBase(tr(choice.label)).Height(32).PadX(12).Gap(6).Items(ui.Center).Radius(6).Border(1, hairline).
					Background(paper).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				if w.look.mode == choice.mode {
					button.Background(primaryInk.WithAlpha(0.1)).Border(1, primaryInk.WithAlpha(0.4)).Ring(1, primaryInk.WithAlpha(0.3))
				}
				button.Children(func() {
					ui.Icon(choice.icon).Size(14, 14).Color(ink)
					ui.Text(tr(choice.label)).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
				})
				if button.Clicked() && w.look.mode != choice.mode {
					w.setTheme(choice.mode)
				}
			}
		})
	})
}

func (w *workspace) declareEditorSettings() {
	p := &w.settings
	d := &p.draft
	if declareSetting("Font Size", trf("%gpx", d.FontSize), &p.fontSize, minFontSize, maxFontSize, 1) {
		d.FontSize = p.fontSize.Value
	}
	ui.Row().FillWidth().MarginTop(-8).Children(func() {
		ui.Text(trf("%dpx", minFontSize)).FontSize(12).Mono().Color(mutedInk)
		ui.Spacer()
		ui.Text(trf("%dpx", maxFontSize)).FontSize(12).Mono().Color(mutedInk)
	})
	if declareSetting("Line Height", fmt.Sprintf("%.1f×", d.LineHeight), &p.lineHeight, minLineHeight, maxLineHeight, 0.1) {
		d.LineHeight = float32(math.Round(float64(p.lineHeight.Value)*10) / 10)
	}
	settingGrid(func() {
		smallSwitch("Show left-side run buttons", "Show per-statement run buttons in the SQL editor gutter. Keyboard shortcuts and context menu execution still work when disabled.", &d.RunButtons)
		smallSwitch("Show line numbers", "Show line numbers in the SQL editor gutter", &d.LineNumbers)
		smallSwitch("Show current statement frame", "When enabled, the SQL editor draws an outline around the current executable statement; when disabled, the outline is hidden.", &d.StatementFrame)
		smallSwitch("Vim mode", "Use Vim-style modal editing in the SQL editor", &d.VimMode)
		smallSwitch("Show INSERT value column hints", "When enabled, the SQL editor shows column-name hints next to each value or SELECT projection in INSERT ... VALUES and INSERT ... SELECT clauses.", &d.InsertHints)
	}).Gap(8)
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	settingRow(func() {
		settingCard("Execute mode", trf("Run SQL shortcut: %s. Controls whether it executes all SQL or the statement at the cursor by default.", keyHint(cmp.Or(boundKeys["executeSql"], "—"))), func() {
			settingSelect("Execute mode", 192, &d.ExecuteMode, []string{executeAll, executeCurrent},
				map[string]string{executeAll: tr("Execute all SQL"), executeCurrent: tr("Execute statement at cursor")})
		})
	})
	settingRow(func() {
		settingCard("Default transaction commit mode", tr("Default transaction commit mode for new SQL editors. Manual mode requires an explicit commit or rollback and applies only to database connections where DBX supports manual transactions in the SQL editor. Other connections still use auto-commit regardless of this setting."), func() {
			settingSelect("Default transaction commit mode", 192, &d.TransactionMode, []string{automaticTransactions, manualTransactions},
				map[string]string{automaticTransactions: tr("Auto commit"), manualTransactions: tr("Manual transaction")})
		})
	})
	settingRow(func() {
		switchCard("Keep explicit auto-commit transactions", keepTransactionsAbout, &d.KeepTransactions)
		switchCard("Continue on Error", "When enabled, multi-statement execution continues after an error instead of stopping at the first failure.", &d.ContinueOnError)
	})
	settingRow(func() {
		switchCard("Auto-close brackets", "Automatically insert closing brackets and quotes when typing an opening one", &d.AutoClose)
		switchCard("Insert a space after completion", "Append a space after accepting a keyword, table, or column completion when the next character allows it", &d.SpaceAfterCompletion)
	})
	settingRow(func() {
		switchCard("Automatically add table aliases", "When selecting a table completion in FROM or JOIN, insert a generated alias such as order_items AS oi.", &d.AutoAlias)
		switchCard("Word wrap", "Wrap long lines within the editor width", &d.WordWrap)
	})
	settingRow(func() {
		switchCard("Insert snippet completions on a single line", "Insert unmodified built-in SQL snippets on one line. Custom and edited snippets keep their line breaks.", &d.SnippetsInLine)
	})
	settingRow(func() {
		about := "Use the connection, database, and schema stored with the SQL file."
		if d.SavedTarget == currentTarget {
			about = "Use the active tab’s connection, database, schema, and catalog when available; otherwise use the saved target."
		}
		settingCard("Default target for saved SQL", tr(about), func() {
			settingSelect("Default target for saved SQL", 144, &d.SavedTarget, []string{savedTarget, currentTarget},
				map[string]string{savedTarget: tr("Saved target"), currentTarget: tr("Current tab")})
		})
	})
	settingRow(func() {
		about := map[string]string{
			currentTab: "Prioritize the currently active editor when its connection, database, and schema match; otherwise reuse the first matching editor or create a new tab.",
			firstTab:   "Always apply to the first query editor matching the connection and database; create a new tab if none exists.",
			anotherTab: "Always open and apply AI-generated SQL in a newly created query tab.",
		}[d.AssistantTab]
		settingCard("Target editor for AI-generated SQL", tr(about), func() {
			settingSelect("Target editor for AI-generated SQL", 192, &d.AssistantTab, []string{currentTab, firstTab, anotherTab},
				map[string]string{currentTab: tr("Current editor (Recommended)"), firstTab: tr("First matching editor"), anotherTab: tr("Always new tab")})
		})
	})
	settingRow(func() {
		switchCard("Confirm before closing unsaved SQL", "When disabled, SQL tabs with unsaved edits close or quit without the save confirmation dialog.", &d.ConfirmClose)
	})
	w.declareProductionScopes()
	d.declareDangerSettings()
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	w.declareVariableSettings()
}

func (p *settingsPage) declareNavigationSettings() {
	settingRow(func() {
		settingCard("Function / procedure / view open mode", tr("Open source in a new data tab, the same way as running SQL queries."), func() {
			settingSelect("Function / procedure / view open mode", 192, &p.draft.SourceOpenMode, []string{openInQuery, openInDialog},
				map[string]string{openInQuery: tr("Data tab"), openInDialog: tr("Dialog window")})
		})
	})
	settingRow(func() {
		settingCard("DDL open mode", tr("Choose whether viewing table DDL opens a dialog or a new tab by default"), func() {
			settingSelect("DDL open mode", 192, &p.draft.DDLOpenMode, []string{openInDialog, openInTab},
				map[string]string{openInDialog: tr("Dialog (default)"), openInTab: tr("New tab")})
		})
	})
	settingRow(func() {
		settingCard("Restore tabs on launch", tr("Choose how DBX restores tabs that were open last time."), func() {
			settingSelect("Restore tabs on launch", 192, &p.draft.RestoreTabs, []string{restoreAll, restorePinned, restoreNone},
				map[string]string{restoreAll: tr("Keep all tabs"), restorePinned: tr("Keep pinned tabs only"), restoreNone: tr("Do not keep tabs")})
		})
	})
}

// declareSetting is a number on a slider. It reports a change.
func declareSetting(label, value string, state *ui.SliderState, least, most, step float32) (changed bool) {
	ui.Column().FillWidth().Shrink(0).Gap(8).Children(func() {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			settingLabel(label)
			ui.Spacer()
			ui.Text(tr(value)).FontSize(12).Mono().Color(mutedInk)
		})
		changed = ui.Slider(state).SliderStyle(&settingSlider).FillWidth().Label(tr(label)).Range(least, most).Step(step).Changed()
	})
	return changed
}

func smallSwitch(label, about string, on *bool) {
	card := ui.Row().Basis(0).Grow(1).MinWidth(0).Height(30).PadX(8).Gap(4).Items(ui.Center).Radius(6).Border(1, hairline).Background(barFill)
	markSought(card, label, 0)
	card.Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		settingHint(about)
		ui.Spacer()
		settingSwitch(label, on, 24, 14)
	})
}

func settingSelect[T comparable](label string, width float32, value *T, choices []T, names map[T]string) {
	ui.Select(value, choices, func(choice T) string { return names[choice] }).Label(tr(label)).Width(width).Height(32).Shrink(0)
}

const defaultRetention = 1000

// retentions are how many records of the history are kept, with 0 for all of them.
var retentions = []int{200, 1000, 5000, 10000, 0}

func declareRetention(label string, value *int) {
	names := map[int]string{0: tr("Unlimited")}
	choices := retentions
	if !slices.Contains(choices, *value) {
		choices = append(slices.Clone(choices), *value)
	}
	for _, count := range choices {
		if count > 0 {
			names[count] = strconv.Itoa(count)
		}
	}
	settingSelect(label, 160, value, choices, names)
}

func (p *settingsPage) declareDataSettings() {
	d := &p.draft
	settingRow(func() {
		settingCard("Query history retention", tr("Lowering the limit removes older records the next time query history is recorded. Increasing the limit or choosing Unlimited does not restore deleted records. The limit applies to all connections and execution sources."),
			func() { declareRetention("Query history retention", &d.retention) })
	})
	settingRow(func() {
		settingCard("MCP history retention", tr("Controls MCP call history independently from SQL history."),
			func() { declareRetention("MCP history retention", &d.mcpRetention) })
	})
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	ui.Text(tr("Data grid display")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(mutedInk)
	settingRow(func() {
		settingCard("Default rows per page when opening tables", tr("Rows loaded per page when opening a new table. Temporary changes do not update this default; only choosing “Set default” does."),
			func() { declareRows("Default rows per page when opening tables", &p.tableRows, &d.TablePageSize) })
	})
	settingRow(func() {
		settingCard("Default query rows per page", tr(trf("Rows loaded per query result page. The maximum supported page size is %s.", "1,000,000")),
			func() { declareRows("Default query rows per page", &p.queryRows, &d.PageSize) })
	})
	settingRow(func() {
		switchCard("Auto-keep query results by default", "Applying this setting updates open query tabs and sets the default for new ones. You can still toggle it per tab.", &d.KeepResults)
	})
	settingRow(func() {
		switchCard("Pin a result tab when clicked", "Clicking a result tab keeps that result when the next query runs. Turn this off if every execution should replace the current result; you can still pin results manually from the result tab menu.", &d.PinOnClick)
	})
	settingRow(func() {
		settingCard("Default view without result rows", tr("For a single SQL statement without a result set, Auto chooses based on the statement and its messages. With no messages, Summary is shown."), func() {
			settingSelect("Default view without result rows", 128, &d.EmptyOutput, []string{autoOutput, summaryOutput, messagesOutput},
				map[string]string{autoOutput: tr("Auto"), summaryOutput: tr("Summary"), messagesOutput: tr("Messages")})
		})
	})
	settingRow(func() {
		settingCard("Default view for execution plan", tr("Choose the default view displayed after running an execution plan (canvas, tree, summary, table, or raw)."), func() {
			settingSelect("Default view for execution plan", 128, &d.PlanView, []string{string(planCanvas), string(planTree), string(planSummary), string(planTable), string(planRaw)},
				map[string]string{string(planCanvas): trIn("explain.canvas", "Canvas"), string(planTree): tr("Tree"), string(planSummary): tr("Summary"), string(planTable): trIn("explain.standardTable", "Table"), string(planRaw): trIn("explain.raw", "Raw")})
		})
	})
	settingRow(func() {
		switchCard("Show column comments under names", "Display table column comments directly below grid column names.", &d.ColumnComments)
	})
	settingRow(func() {
		switchCard("Show column types under names", "Display each column's data type directly below grid column names.", &d.ColumnTypes)
	})
	settingRow(func() {
		switchCard("Show index indicators beside column names", "Use icons to indicate each column's index type in the grid header: primary key (orange), unique index (red), regular index (green).", &d.IndexIndicators)
	})
	settingRow(func() {
		switchCard("Zebra stripes", "When enabled, alternating rows in the data grid display different background colors.", &d.StripedRows)
	})
	settingRow(func() {
		switchCard("Show thousands separators", "Show numbers such as 1,234,567.89 in the grid. Column-specific formatters take precedence.", &d.GroupDigits)
	})
}

// declareRows is the field of a page size. What is no number changes nothing.
func declareRows(label string, typed *string, rows *int) {
	ui.TextField(typed, tr(label), "").Width(96).Height(28).FontSize(14).Shrink(0)
	if size, err := strconv.Atoi(strings.TrimSpace(*typed)); err == nil {
		*rows = min(max(size, minPageSize), maxPageSize)
	}
}

// declareSettingsQuestion asks before a draft is dropped.
func (w *workspace) declareSettingsQuestion() {
	p := &w.settings
	if !p.asking {
		return
	}
	ui.Key("settings question")
	ui.Part("keep")
	keepID := ui.ID()
	keep := false
	dismissed, closed := dialog{title: tr("Unsaved changes"), width: 420, focus: keepID}.declare(func() {
		ui.Wrap(tr("You have unsaved settings changes that will be lost if you close now. Discard these changes?")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		keep = textButton(tr("Keep editing"), outlineButton, nil).Hit(keepID, tr("Keep editing")).Clicked()
		if textButton(trIn("settings.unsavedChangesCloseDiscard", "Discard changes"), dangerButton, nil).Clicked() {
			p.edit(p.current())
			w.closeSettings()
		}
	})
	if keep || dismissed || closed {
		p.asking = false
	}
}
