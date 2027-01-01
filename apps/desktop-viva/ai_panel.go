package main

import (
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiPanel is the chat beside the page.
type aiPanel struct {
	focus bool // the next paint gives the prompt the keyboard
	toEnd bool // the next paint shows the end of the chat

	connection, database, schema picker
	choosing                     bool // the menu of modes and actions is open
	models                       bool // and the one of the models
	search                       ui.Field
	mention                      mentionList
	export                       bool
	keys                         func(gfx.KeyEvent) gfx.EventResult
}

func (p *aiPanel) declare(w *workspace) {
	c := w.chat()
	c.follow(w.tab())
	p.declareHeader(w)
	p.declareMessages(w)
	p.declareComposer(w)
}

func (p *aiPanel) declareHeader(w *workspace) {
	d, c := &w.dock, w.chat()
	ui.Row().FillWidth().Height(35).Shrink(0).PadLeft(12).PadRight(8).Gap(8).Items(ui.Center).Children(func() {
		ui.Text(c.title()).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
		p.declareExport(w)
		if aiButton("New Chat", lucide.MessageSquarePlus) {
			ui.After(w.newChat)
		}
		w.ai.past.declare(w)
		if aiButton("Clear Chat", lucide.Trash2) {
			ui.After(w.newChat)
		}
		size, icon := "Maximize", lucide.Maximize2
		if d.maximized {
			size, icon = "Restore", lucide.Minimize2
		}
		if aiButton(size, icon) {
			d.maximized = !d.maximized
		}
		if aiButton("Close", lucide.X) {
			ui.After(func() { w.openDock(noDock) })
		}
	})
	rule()
}

func (p *aiPanel) declareExport(w *workspace) {
	button := ui.ButtonBase(tr("Export conversation")).Size(24, 24).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Export conversation"))
	button.Children(func() { ui.Icon(lucide.FileDown).Size(16, 16).Color(ink) })
	ui.Menu(button, &p.export, func(menu *ui.MenuItems) {
		for _, kind := range [][2]string{{"Export as Markdown", "markdown"}, {"Export as HTML", "html"}} {
			if menu.Item(tr(kind[0])).Clicked() {
				ui.After(func() { w.exportChat(kind[1], nil) })
			}
		}
	})
}

func aiButton(label string, icon gfx.Icon) bool {
	button := ui.ButtonBase(tr(label)).Size(24, 24).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	button.Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
	return button.Clicked()
}

// newChat begins another chat, on what the user works with.
func (w *workspace) newChat() {
	w.ai.chat = newAIChat(w.ai.settings.Selection.DefaultMode)
	w.ai.panel.focus = true
}

func (p *aiPanel) declareMessages(w *workspace) {
	c := w.chat()
	if len(c.messages) == 0 {
		ui.Column().FillWidth().Basis(0).Grow(1).Center().Gap(12).Children(func() {
			ui.Icon(lucide.Bot).Size(40, 40).Color(mutedInk.WithAlpha(mutedInk.Alpha * 0.3))
			ui.Wrap(tr("Tell me what you'd like to understand, and I'll help you analyze it")).TextCenter().FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
		})
		return
	}
	ui.Stack().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Key("messages")
		area := ui.Scroll().Fill()
		area.Children(func() {
			ui.Column().FillWidth().PadSides(12, 12, 12, 12).Gap(12).Children(func() {
				for i, message := range c.messages {
					if message.kind == summaryKind {
						continue
					}
					ui.KeyInt(i)
					if message.user {
						w.declareQuestion(i)
					} else {
						w.declareReply(message)
					}
				}
				if run := c.run; run != nil && !run.ended {
					ui.Row().Height(18).Gap(6).Items(ui.Center).Children(func() {
						ui.Spinner().Size(12, 12)
						ui.Text(run.status()).FontSize(12).Color(mutedInk)
					})
					ui.Canvas().RequestFrameIn(time.Second)
				}
			})
		})
		scroll := area.ScrollState()
		scroll.Follow(c.edit == nil)
		if p.toEnd {
			p.toEnd = false
			scroll.ScrollToEnd()
		}
		if !scroll.Following() && scroll.Max()-scroll.Offset > 80 {
			back := ui.ButtonBase(tr("Back to bottom")).Absolute().Right(14).Bottom(10).Size(28, 28).Radius(14).Center().
				Background(paper).Border(1, hairline).Shadow(gfx.ShadowMD).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Back to bottom"))
			back.Children(func() { ui.Icon(lucide.ArrowDown).Size(16, 16).Color(ink) })
			if back.Clicked() {
				scroll.ScrollToEnd()
			}
		}
	})
}

// aiAction is what the user wants done; see aiSkills.ts.
type aiAction struct {
	id, label, placeholder string
	icon                   gfx.Icon
}

const generalAction = "general"

var general = aiAction{generalAction, "General", "Ask a question and I'll help you analyze it...", lucide.MessageSquarePlus}

var aiActions = map[aiMode][]aiAction{
	askMode: {
		general,
		{"generate", "Generate SQL", "Describe what you want to query, e.g. orders per user in the last 7 days", lucide.WandSparkles},
		{"explain", "Explain SQL", "Optional: add what you want to understand", lucide.CircleQuestionMark},
		{"optimize", "Optimize SQL", "Optional: add a goal, e.g. reduce full table scans", lucide.Zap},
		{"fix", "Fix Error", "Paste the error or describe the expected result", lucide.Wrench},
		{"convert", "Convert Dialect", "e.g. convert to PostgreSQL / MySQL / SQL Server", lucide.ArrowRightLeft},
		{"sampleData", "Sample Data", "Describe the sample data or test statements to generate", lucide.TestTube},
	},
	agentMode: {
		general,
		{"query", "Query Data", "Describe what to query or count, e.g. order totals by region this month", lucide.Search},
		{"exploreSchema", "Inspect Schema", "Describe the table or structure to inspect, e.g. columns and indexes of orders", lucide.Table},
		{"executeAndExplain", "Run & Explain", "Optional: add what to focus on in the explanation", lucide.Play},
		{"generate", "Generate (no run)", "Describe what you want to query, e.g. orders per user in the last 7 days", lucide.WandSparkles},
	},
}

func (c *aiChat) doing() aiAction {
	for _, action := range aiActions[c.mode] {
		if action.id == c.action {
			return action
		}
	}
	return general
}

func (p *aiPanel) declareComposer(w *workspace) {
	c := w.chat()
	if p.keys == nil {
		p.keys = func(event gfx.KeyEvent) gfx.EventResult {
			if p.mention.key(w, event) {
				return gfx.EventResult{Handled: true, Repaint: true}
			}
			if event.Key != gfx.KeyEnter || event.Modifiers != 0 || event.Release {
				return gfx.EventResult{}
			}
			w.ask()
			return gfx.EventResult{Handled: true, Repaint: true}
		}
	}
	p.mention.follow(w)
	p.mention.declare(w)
	ui.Column().FillWidth().Shrink(0).PadSides(0, 8, 8, 8).Gap(6).Children(func() {
		p.declareQueued(w)
		ui.Column().FillWidth().Pad(4).Gap(4).Radius(10).Border(1, hairline).Background(paper).DrawOver(func(d *ui.DrawContext) { p.mention.bounds = d.Rect }).Children(func() {
			ui.Row().FillWidth().Height(24).Gap(2).Items(ui.Center).Children(func() { p.declareTarget(w) })
			ui.Row().FillWidth().PadX(4).Children(func() { w.ai.templates.declare(w) })
			c.mentions = declareMentions(c.mentions)
			if len(c.excerpts) > 0 {
				ui.Flow().FillWidth().PadX(4).Gap(4).Children(func() {
					gone := -1
					for i := range c.excerpts {
						ui.KeyInt(i)
						if c.excerpts[i].declare(mutedInk, true) {
							gone = i
						}
					}
					if gone >= 0 {
						c.excerpts = slices.Delete(c.excerpts, gone, gone+1)
					}
				})
			}
			ui.Key("prompt")
			field := ui.TextArea(&c.prompt, tr("Ask a question"), tr(c.doing().placeholder)+" "+tr("Type @ to add available objects or files as context")).Border(0, gfx.Color{}).Shadow(gfx.ShadowNone).FillWidth().Height(84).PadX(4).FontSize(12).EnterRouting(true).OnKey(p.keys)
			if p.focus {
				p.focus = false
				ui.Canvas().RequestFocus(field.N().ID)
			}
			ui.Row().FillWidth().Height(32).PadX(4).Gap(6).Items(ui.Center).Children(func() {
				p.declareAction(w)
				ui.Spacer()
				p.declareModels(w)
				p.declareSend(w)
			})
		})
	})
}

// declareTarget chooses the database that the chat is about.
func (p *aiPanel) declareTarget(w *workspace) {
	c := w.chat()
	retarget := func(at target) { c.at, c.chosen, c.mentions = at, true, nil }
	name, brand := tr("Select connection"), ""
	names := make([]string, len(w.connections))
	for i, connection := range w.connections {
		names[i] = connection.Name
		if connection.ID == c.at.ConnectionID {
			name, brand = connection.Name, connection.brand()
		}
	}
	p.connection.names = names
	look := pickerLook{brand: brand, label: name, tight: true, width: 300, search: "Search connections...", empty: "No matches"}
	if brand == "" {
		look.icon, look.tint = &lucide.Server, mutedInk
	}
	if i, ok := p.connection.declare(look, name); ok {
		retarget(target{ConnectionID: w.connections[i].ID, Database: w.connections[i].Database})
	}
	if w.connection(c.at.ConnectionID) == nil {
		return
	}
	p.database.load(w, target{ConnectionID: c.at.ConnectionID}, w.core.databases)
	look = pickerLook{tight: true, icon: &lucide.Database, tint: mutedInk, label: c.at.Database, width: 239, search: "Search databases...", empty: "No matches"}
	if look.label == "" {
		look.label = tr("Select database")
	}
	if i, ok := p.database.declare(look, c.at.Database); ok {
		retarget(target{ConnectionID: c.at.ConnectionID, Database: p.database.names[i]})
	}
	if !kindOf(w.connection(c.at.ConnectionID).DatabaseType, "").hasSchemas() {
		return
	}
	p.schema.load(w, target{ConnectionID: c.at.ConnectionID, Database: c.at.Database}, w.core.schemas)
	look = pickerLook{tight: true, icon: &EditorFolderClosed, tint: schemaTint, label: c.at.Schema, width: 239, search: "Search schemas...", empty: "No matches"}
	if look.label == "" {
		look.label = tr("Select schema")
	}
	if i, ok := p.schema.declare(look, c.at.Schema); ok {
		at := c.at
		at.Schema = p.schema.names[i]
		retarget(at)
	}
}

// menuChip is a small button with a border that opens a menu.
func menuChip(label string, mark func()) ui.Box {
	button := ui.ButtonBase(label).Height(22.5).PadX(8).Gap(4).Radius(10).Items(ui.Center).Border(1, hairline).MinWidth(0).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() {
		mark()
		ui.Text(label).FontSize(11).Color(mutedInk).Ellipsis().MinWidth(0)
		ui.Icon(lucide.ChevronDown).Size(12, 12).Shrink(0).Color(mutedInk.WithAlpha(mutedInk.Alpha * 0.6))
	})
}

func (p *aiPanel) declareAction(w *workspace) {
	c := w.chat()
	doing := c.doing()
	icon := lucide.MessageSquarePlus
	if c.mode == agentMode {
		icon = lucide.Bot
	}
	button := menuChip(c.mode.label()+" · "+tr(doing.label), func() { ui.Icon(icon).Size(12, 12).Shrink(0).Color(mutedInk) })
	if enabled(button, c.run == nil).Clicked() {
		p.choosing = !p.choosing
	}
	ui.Popover(button, &p.choosing, ui.PopoverSpec{Width: 224, Side: ui.PopoverTop, Align: ui.Start, Offset: 4, Padding: 6, Instant: true, Radius: 6}, func() {
		ui.Row().FillWidth().Height(26).Gap(4).MarginBottom(6).Children(func() {
			for _, mode := range []aiMode{askMode, agentMode} {
				icon, color := lucide.MessageSquarePlus, mutedInk
				if mode == agentMode {
					icon = lucide.Bot
				}
				tab := ui.ButtonBase(mode.label()).Basis(0).Grow(1).FillHeight().Gap(6).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				if mode == c.mode {
					color = ink
					tab.Background(muted)
				}
				tab.Children(func() {
					ui.Icon(icon).Size(14, 14).Color(color)
					ui.Text(mode.label()).FontSize(12).Weight(gfx.WeightMedium).Color(color)
				})
				if tab.Clicked() && mode != c.mode {
					c.mode, c.action, c.picked = mode, generalAction, aiPick{mode, generalAction}
				}
			}
		})
		rule()
		ui.Column().FillWidth().PadTop(6).Children(func() {
			for _, action := range aiActions[c.mode] {
				ui.Key(action.id)
				if choiceRow(tr(action.label), action.id == c.action, func() { ui.Icon(action.icon).Size(14, 14).Color(mutedInk) }) {
					c.action, c.picked, p.choosing, p.focus = action.id, aiPick{c.mode, action.id}, false, true
				}
			}
		})
	})
}

// choiceRow is an entry of a menu of the composer, with a mark when it is the chosen one.
func choiceRow(label string, chosen bool, mark func()) bool {
	row := ui.ButtonBase(label).FillWidth().Height(28).PadX(8).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if chosen {
		row.Background(muted)
	}
	row.Children(func() {
		mark()
		ui.Text(label).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
		if chosen {
			ui.Icon(lucide.Check).Size(14, 14).Color(ink)
		}
	})
	return row.Clicked()
}

// declareModels chooses the model that answers.
func (p *aiPanel) declareModels(w *workspace) {
	settings := &w.ai.settings
	config, model := settings.model()
	label := model
	if label == "" {
		label = tr("Select a model")
	}
	button := menuChip(label, func() {
		if config != nil {
			providerLogo(config.Provider, 16)
		}
	})
	if button.Clicked() {
		p.models = !p.models
		p.search.SetText("")
	}
	ui.Popover(button, &p.models, ui.PopoverSpec{Width: 320, Side: ui.PopoverTop, Align: ui.End, Offset: 4, Padding: 8, Instant: true, Radius: 6}, func() {
		ui.TextField(&p.search, tr("Search models"), tr("Search models")).Icon(lucide.Search).FillWidth().Height(28).FontSize(12).AutoFocus()
		shown := 0
		ui.Scroll().FillWidth().MaxHeight(300).MarginTop(4).Children(func() {
			for i := range settings.Configs {
				other := &settings.Configs[i]
				if other.runsCommand() {
					continue
				}
				ui.Key(other.ID)
				matching := matchingNames(other.models(), p.search.Text())
				if len(matching) == 0 {
					continue
				}
				shown += len(matching)
				ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Children(func() {
					providerLogo(other.Provider, 16)
					ui.Text(other.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
					if other.Default {
						ui.Text(trIn("ai.default", "Default")).FontSize(11).Color(mutedInk)
					}
				})
				for _, name := range matching {
					ui.Key(other.ID + "/" + name)
					if choiceRow(name, other == config && name == model, func() { ui.Slot().Size(16, 16).Shrink(0) }) {
						choice := aiChoice{other.ID, name}
						settings.Selection.Active = &choice
						w.changeAI(aiSettingsPatch{Selection: map[string]any{"active": choice}})
						p.models, p.focus = false, true
					}
				}
			}
		})
		if shown == 0 {
			ui.Text(tr("No matching models")).FontSize(12).Color(mutedInk).MarginTop(8)
		}
		rule()
		if choiceRow(tr("Settings"), false, func() { ui.Icon(lucide.Settings).Size(14, 14).Color(mutedInk) }) {
			p.models = false
			w.settings.section = aiSection
			ui.After(w.openSettings)
		}
	})
}

// declareQueued shows the message that waits for the end of the reply.
func (p *aiPanel) declareQueued(w *workspace) {
	c := w.chat()
	if c.queued == "" {
		return
	}
	ui.Row().FillWidth().MinHeight(28).PadX(9).PadY(4).Gap(6).Items(ui.Center).Radius(7).Border(1, primaryInk.WithAlpha(0.3)).Background(primaryInk.WithAlpha(0.06)).Children(func() {
		ui.Icon(lucide.Hourglass).Size(14, 14).Shrink(0).Color(ink)
		label := "Queued to send — %s"
		if c.run != nil {
			label = "Waiting — %s"
		}
		ui.Text(trf(label, strings.Join(strings.Fields(c.queued), " "))).FontSize(11).Color(ink).Ellipsis().Basis(0).Grow(1)
		if c.run == nil && textButton(tr("Send queued message"), primaryButton, nil).Height(22).FontSize(10).Clicked() {
			ui.After(func() { w.sendQueued(c) })
		}
		if replyButton("Edit queued message", lucide.Pencil) {
			c.prompt.SetText(c.queued)
			c.queued, p.focus = "", true
			ui.After(func() { w.keepChat(c) })
		}
		if replyButton("Remove queued message", lucide.X) {
			c.queued = ""
			ui.After(func() { w.keepChat(c) })
		}
	})
}

func (p *aiPanel) declareSend(w *workspace) {
	c := w.chat()
	button := func(label string, icon gfx.Icon, fill, tint gfx.Color, on bool) bool {
		b := ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Radius(14).Center().Background(fill).Focus(focusLook()).Tooltip(tr(label))
		b.Children(func() { ui.Icon(icon).Size(16, 16).Color(tint) })
		return enabled(b, on).Clicked()
	}
	written := strings.TrimSpace(c.prompt.Text()) != ""
	if c.run != nil && button("Stop generating", lucide.Square, danger, gfx.RGB(255, 255, 255), !c.run.stopping) {
		p.focus = true
		c.stop()
	}
	if (c.run == nil || written) && button("Send", lucide.ArrowUp, primaryInk, onPrimary, written || len(c.excerpts)+len(c.mentions) > 0) {
		p.focus = true
		ui.After(w.ask)
	}
}
