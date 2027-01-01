package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"
	"github.com/vivaui/viva/ui/markdown"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// messageLook is what a message is painted with.
type messageLook struct {
	source    string
	parts     []*messagePart
	thoughts  bool // its reasoning is on screen
	resending bool // the user is asked whether to send it again
	copied    copyMark
}

// messagePart is text in Markdown, or the code between two fences.
type messagePart struct {
	code     bool
	open     bool // its end has not come yet, so nobody should run it
	language string
	source   string

	text markdown.State
	view codeView
	use  blockRun
}

// messageParts splits a reply at its code. Code that has no end yet, as the reply is still
// coming, goes to the end.
func messageParts(source string) []*messagePart {
	var parts []*messagePart
	add := func(part messagePart) {
		part.source = strings.Trim(part.source, "\n")
		if part.code || strings.TrimSpace(part.source) != "" {
			parts = append(parts, &part)
		}
	}
	text, code := messagePart{}, messagePart{}
	fence, indent := "", 0
	for line := range strings.Lines(source) {
		trimmed := strings.TrimSpace(line)
		switch {
		case fence == "" && strings.HasPrefix(trimmed, "```"):
			name := strings.TrimLeft(trimmed, "`")
			fence, indent = trimmed[:len(trimmed)-len(name)], len(line)-len(strings.TrimLeft(line, " "))
			add(text)
			text, code = messagePart{}, messagePart{code: true, language: strings.ToLower(strings.TrimSpace(name))}
		case fence != "" && trimmed == fence:
			add(code)
			fence = ""
		case fence != "":
			// The code of an item of a list is as far to the right as the item.
			code.source += line[min(indent, len(line)-len(strings.TrimLeft(line, " "))):]
		default:
			text.source += line
		}
	}
	if fence != "" {
		code.open = true
		add(code)
	}
	add(text)
	return parts
}

// update splits the text anew when more of it has come. A part that did not change keeps
// what it was laid out with.
func (l *messageLook) update(source string) {
	if l.source == source && l.parts != nil {
		return
	}
	l.source = source
	parts := messageParts(source)
	for i, part := range parts {
		if i < len(l.parts) && l.parts[i].code == part.code && l.parts[i].language == part.language {
			l.parts[i].source, l.parts[i].open = part.source, part.open
			parts[i] = l.parts[i]
		}
	}
	l.parts = parts
}

const aiFont, aiLine = 12, 19.5

func (w *workspace) declareQuestion(at int) {
	c := w.chat()
	message := c.messages[at]
	if c.edit != nil && c.edit.at == at && c.run == nil {
		w.declareEdit(c)
		return
	}
	ui.Column().FillWidth().Items(ui.End).Gap(6).Children(func() {
		ui.Column().MaxWidth(0.9 * w.dock.messageRoom()).PadX(12).PadY(8).Gap(6).Items(ui.Start).Radius(10).Background(primaryInk).Children(func() {
			for i := range message.excerpts {
				ui.KeyInt(i)
				message.excerpts[i].declare(onPrimary, false)
			}
			for i := range message.mentions {
				ui.KeyInt(100 + i)
				mention := message.mentions[i]
				if slices.ContainsFunc(message.files, func(file *aiFile) bool { return file.mention() == mention }) {
					continue // there is a card of it
				}
				if nameChip(mention.label(), mention.Raw, mention.icon(), onPrimary, false) {
					ui.After(func() { w.openMention(mention) })
				}
			}
			if message.text != "" {
				ui.Wrap(message.text).FontSize(aiFont).LineHeight(16).Color(onPrimary).MaxWidth(0.9*w.dock.messageRoom() - 24)
			}
			if message.omitted && len(message.excerpts) == 0 || len(message.files) == 0 && slices.ContainsFunc(message.mentions, aiMention.isFile) {
				ui.Wrap(tr("Content unavailable after reload; it will not be sent again")).FontSize(11).LineHeight(14).Color(onPrimary.WithAlpha(0.7)).MaxWidth(0.9*w.dock.messageRoom() - 24)
			}
		})
		if len(message.files) > 0 {
			ui.Flow().MaxWidth(0.9 * w.dock.messageRoom()).Justify(ui.End).Gap(6).Children(func() {
				for i, file := range message.files {
					ui.KeyInt(i)
					file.declare(w, nil, false)
				}
			})
		}
		if message.routed != "" {
			w.declareRouted(c, message.routed)
		}
		ui.Row().Gap(8).Children(func() {
			if c.run == nil {
				if replyButton("Edit message", lucide.Pencil) {
					c.edit = &aiEdit{at: at, mentions: message.references(), files: message.files, focus: true}
					c.edit.text.SetText(message.text)
				}
				w.declareResend(c, at)
			}
			message.look.copied.declare("Copy message", message.text)
		})
	})
}

// references are the mentions of a message besides its files.
func (m *aiMessage) references() []aiMention {
	return slices.DeleteFunc(slices.Clone(m.mentions), aiMention.isFile)
}

// declareRouted shows the action that was found for a question. It is a button that
// chooses the action for the next ones.
func (w *workspace) declareRouted(c *aiChat, action string) {
	for _, mode := range []aiMode{c.mode, askMode, agentMode} {
		i := slices.IndexFunc(aiActions[mode], func(other aiAction) bool { return other.id == action })
		if i < 0 {
			continue
		}
		found := aiActions[mode][i]
		about := trf("Switch to %s", tr(found.label))
		chip := ui.ButtonBase(about).Height(18).PadX(6).Gap(4).Radius(9).Items(ui.Center).Border(1, hairline).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(about)
		chip.Children(func() {
			ui.Icon(lucide.Sparkles).Size(12, 12).Color(mutedInk)
			ui.Text(trf("Auto · %s", tr(found.label))).FontSize(10).Color(mutedInk)
		})
		if chip.Clicked() {
			c.mode, c.action, c.picked = mode, action, aiPick{mode, action}
		}
		return
	}
}

// declareResend sends a question again once the user has agreed to lose what is after it.
func (w *workspace) declareResend(c *aiChat, at int) {
	look := &c.messages[at].look
	button := ui.ButtonBase(tr("Resend this message")).Size(14, 14).Shrink(0).HitOutset(4, 4, 4, 4).Tooltip(tr("Resend this message"))
	button.Children(func() { ui.Icon(lucide.RefreshCw).Size(14, 14).Color(mutedInk) })
	if button.Clicked() {
		look.resending = !look.resending
	}
	ui.Popover(button, &look.resending, ui.PopoverSpec{Width: 280, Side: ui.PopoverTop, Align: ui.End, Offset: 8, Padding: 12, Instant: true, Radius: 6}, func() {
		ui.Wrap(tr("Resend this message? This turn and later replies will be replaced.")).FontSize(12).LineHeight(16).Color(ink).FillWidth()
		ui.Row().FillWidth().Gap(8).MarginTop(8).Children(func() {
			ui.Spacer()
			if messageButton(tr("Cancel"), outlineButton, nil).Clicked() {
				look.resending = false
			}
			if messageButton(trIn("ai.editResend", "Resend"), primaryButton, nil).Clicked() {
				look.resending = false
				message := c.messages[at]
				ui.After(func() {
					w.resend(c, at, aiRequest{text: message.text, mentions: message.references(), files: message.files})
				})
			}
		})
	})
}

// declareEdit lets the user change a question. Sending it takes the place of it and of all
// after it.
func (w *workspace) declareEdit(c *aiChat) {
	edit := c.edit
	send := func() {
		if text := strings.TrimSpace(edit.text.Text()); text != "" || len(edit.mentions)+len(edit.files) > 0 {
			w.resend(c, edit.at, aiRequest{text: text, mentions: edit.mentions, files: edit.files})
		}
	}
	keys := func(event gfx.KeyEvent) gfx.EventResult {
		switch {
		case event.Release || event.Modifiers != 0:
			return gfx.EventResult{}
		case event.Key == gfx.KeyEnter:
			send()
		case event.Key == gfx.KeyEscape:
			c.edit = nil
		default:
			return gfx.EventResult{}
		}
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	ui.Column().FillWidth().Items(ui.End).Gap(6).Children(func() {
		if edit.mentions = declareMentions(edit.mentions); len(edit.mentions) > 0 {
			ui.Slot().Height(0)
		}
		edit.files = w.declareFiles(edit.files)
		ui.Key("edit")
		field := ui.TextArea(&edit.text, tr("Edit message"), "").Width(0.9 * w.dock.messageRoom()).Height(72).FontSize(12).EnterRouting(true).OnKey(keys)
		if edit.focus {
			edit.focus = false
			end := edit.text.GetEditor().RuneIndex(len(edit.text.Text()))
			edit.text.Select(end, end)
			ui.Canvas().RequestFocus(field.N().ID)
		}
		ui.Row().Gap(8).Children(func() {
			if messageButton(trIn("ai.editCancel", "Cancel"), quietButton, nil).Clicked() {
				c.edit = nil
			}
			if messageButton(trIn("ai.editResend", "Resend"), primaryButton, nil).Clicked() {
				ui.After(send)
			}
		})
	})
}

// declareMentions shows what a question is about, and returns what is left of it.
func declareMentions(mentions []aiMention) []aiMention {
	if len(mentions) == 0 {
		return nil
	}
	gone := -1
	ui.Flow().FillWidth().PadX(4).Gap(4).Children(func() {
		for i := range mentions {
			ui.KeyInt(i)
			if nameChip(mentions[i].label(), mentions[i].Raw, mentions[i].icon(), mutedInk, true) {
				gone = i
			}
		}
	})
	if gone >= 0 {
		return slices.Delete(mentions, gone, gone+1)
	}
	return mentions
}

// messageRoom is the width of the chat.
func (d *dock) messageRoom() float32 {
	if d.maximized {
		return d.room - 24
	}
	return d.width - 24
}

func replyButton(label string, icon gfx.Icon) bool {
	button := ui.ButtonBase(tr(label)).Size(14, 14).Shrink(0).HitOutset(4, 4, 4, 4).Tooltip(tr(label))
	color := mutedInk
	if button.State().Hovered {
		color = ink
	}
	button.Children(func() { ui.Icon(icon).Size(14, 14).Color(color) })
	return button.Clicked()
}

// copyMark is a button that copies, and shows for a moment that it has.
type copyMark struct{ done bool }

func (m *copyMark) declare(label, text string) {
	icon := lucide.Copy
	if m.done {
		icon = lucide.Check
	}
	if replyButton(label, icon) {
		m.done = app.SetClipboardText(text) == nil
	}
}

func (w *workspace) declareReply(message *aiMessage) {
	look := &message.look
	look.update(message.text)
	if message.text == "" && message.reasoning == "" && len(message.steps) == 0 {
		return
	}
	ui.Column().FillWidth().Items(ui.Start).Gap(6).Children(func() {
		ui.Column().Width(0.95 * w.dock.messageRoom()).PadX(12).PadY(8).Gap(8).Radius(10).Background(muted).Children(func() {
			if message.reasoning != "" {
				look.declareThoughts(message.reasoning)
			}
			for i, step := range message.steps {
				ui.KeyInt(i)
				step.declare(w, message)
			}
			for i, part := range look.parts {
				ui.KeyInt(1000 + i)
				if part.code {
					part.declareCode(w)
				} else {
					part.declareText(w)
				}
			}
			if message.kind == truncatedKind {
				ui.Wrap(tr("Output reached the model limit and is incomplete. Continue to generate the rest.")).FontSize(11).LineHeight(16).Color(warning).FillWidth()
				if c := w.chat(); c.run == nil && c.queued == "" && message == c.messages[len(c.messages)-1] {
					ui.Row().Children(func() {
						if messageButton(tr("Continue generating"), outlineButton, &lucide.Play).Clicked() {
							ui.After(func() { w.continueReply(c, message) })
						}
					})
				}
			}
			w.declareProposal(message)
		})
		ui.Row().Width(0.95 * w.dock.messageRoom()).Gap(8).Items(ui.Center).Children(func() {
			if message.input+message.output > 0 {
				ui.Text(fmt.Sprintf("↑%s ↓%s tokens", grouped(message.input), grouped(message.output))).FontSize(10).Color(mutedInk)
			}
			ui.Spacer()
			if message.text != "" {
				look.copied.declare("Copy message", message.text)
				if replyButton("Export as Markdown", lucide.FileDown) {
					ui.After(func() { w.exportChat("markdown", &message.text) })
				}
			}
		})
	})
}

func (l *messageLook) declareThoughts(text string) {
	icon := lucide.ChevronRight
	if l.thoughts {
		icon = lucide.ChevronDown
	}
	head := ui.DisclosureBase(&l.thoughts, tr("Thinking process")).Height(18).Gap(4).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
	head.Children(func() {
		ui.Icon(icon).Size(12, 12).Color(mutedInk)
		ui.Text(tr("Thinking process")).FontSize(11).Color(mutedInk)
		if !l.thoughts {
			ui.Textf("%d %s", len([]rune(text)), tr("chars")).FontSize(11).Color(mutedInk.WithAlpha(mutedInk.Alpha * 0.7))
		}
	})
	if l.thoughts {
		ui.Row().FillWidth().PadLeft(16).Draw(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 2, Height: d.Rect.Height}, hairline)
		}).Children(func() { ui.Wrap(strings.TrimSpace(text)).FontSize(11).LineHeight(18).Color(mutedInk).Basis(0).Grow(1) })
	}
}

// name is that of the tool, and of the plugin in front of it: formatAgentToolName.
func (s *aiStep) name() string {
	if plugin, tool, ok := strings.Cut(s.tool, "__"); ok && plugin != "" && tool != "" {
		return plugin + " › " + tool
	}
	return s.tool
}

// declare shows a tool that was used. What it was given and gave is under it on demand.
func (s *aiStep) declare(w *workspace, message *aiMessage) {
	label, tint, icon := "Calling tool...", mutedInk, lucide.Wrench
	switch {
	case s.failed:
		label, tint, icon = "Tool error", danger, lucide.TriangleAlert
	case s.done:
		label, tint, icon = "Tool completed", succeededFill, lucide.ShieldCheck
	}
	ui.Column().FillWidth().Radius(6).Border(1, tint.WithAlpha(0.3)).Background(tint.WithAlpha(0.1)).Children(func() {
		head := ui.DisclosureBase(&s.open, tr(label)+": "+s.name()).FillWidth().Height(28).PadX(8).Gap(4).Items(ui.Center).Radius(6).Focus(focusLook())
		head.Children(func() {
			if s.done {
				ui.Icon(icon).Size(12, 12).Color(tint)
			} else {
				ui.Spinner().Size(12, 12)
			}
			ui.Text(tr(label)).FontSize(10).Weight(gfx.WeightMedium).Color(tint)
			ui.Text(": " + s.name()).FontSize(10).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
			if s.done {
				ui.Textf("%.1fs", s.took.Seconds()).FontSize(10).Color(mutedInk)
			}
			arrow := lucide.ChevronRight
			if s.open {
				arrow = lucide.ChevronDown
			}
			ui.Icon(arrow).Size(12, 12).Color(tint)
		})
		if s.approval != nil {
			session := ""
			if run := w.chat().run; run != nil && run.message == message {
				session = run.session
			}
			s.approval.declare(w, session)
		}
		if !s.open {
			return
		}
		ui.Column().FillWidth().PadSides(2, 8, 8, 8).Gap(6).Children(func() {
			for _, text := range []string{s.args, s.result} {
				if text == "" || text == "{}" {
					continue
				}
				codeBox(text)
			}
		})
	})
}

func (p *messagePart) declareText(w *workspace) {
	state := &p.text
	state.Source, state.AutoHeight, state.Selectable = p.source, true, true
	state.Style = markdown.Style{Size: aiFont, CodeSize: 11, LineHeight: aiLine, FillTables: true, InlineCodePadX: 4}
	state.Look = markdownLook
	if state.Pointer == nil {
		state.Pointer = w.followLink(state)
	}
	markdown.View(tr("AI"), state).FillWidth()
}

// followLink opens the links of a text.
func (w *workspace) followLink(state *markdown.State) func(gfx.PointerEvent) gfx.EventResult {
	return func(event gfx.PointerEvent) gfx.EventResult {
		if i, ok := state.LinkIndex(event.Target); ok && event.Kind == gfx.PointerUp {
			if link := state.Link(i); strings.HasPrefix(link, "https://") || strings.HasPrefix(link, "http://") {
				w.openURL(link)
			}
			return gfx.EventResult{Handled: true, Repaint: true}
		}
		return gfx.EventResult{}
	}
}

var markdownLook markdown.Look

var _ = themed(func(pick shades) {
	markdownLook = markdown.Look{
		Text: ink, Muted: mutedInk, Link: pick(gfx.RGB(37, 99, 235), gfx.RGB(96, 165, 250)), CodeFill: paper, InlineCodeFill: muted.Mix(ink, 0.04), Line: hairline.Mix(ink, 0.06),
		Selection: selectionFill, Radius: 6,
	}
})

// codeView shows code in a card, as high as it is.
type codeView struct {
	editor    *codeeditor.Editor
	highlight highlighter
	style     components.CodeEditorStyle
	source    string
	breaks    []int   // where its lines are wrapped
	room      float32 // for which width they are
	copied    bool
}

// speaksSQL reports whether the name after a fence is one of SQL: aiMessageRender.ts.
func speaksSQL(language string) bool {
	switch language {
	case "sql", "mysql", "postgresql", "postgres", "sqlite", "tsql", "plsql", "clickhouse", "":
		return true
	}
	return false
}

func (p *messagePart) declareCode(w *workspace) {
	v, name := &p.view, strings.ToUpper(p.language)
	if name == "" {
		name = "SQL"
	}
	if v.editor == nil || v.source != p.source {
		v.source, v.copied, v.room = p.source, false, 0
		v.editor = codeeditor.New(textedit.NewEditor(p.source))
		v.editor.Document.SetSelection(textedit.Range{})
		v.editor.Snapshot = components.CodeEditorSnapshot{
			Style: &v.style, Gutter: &components.CodeEditorGutter{}, FontSize: aiFont, ReadOnly: true, Wrap: true,
			ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
		}
		if speaksSQL(p.language) {
			databaseType := ""
			if connection := w.connection(w.chat().at.ConnectionID); connection != nil {
				databaseType = connection.DatabaseType
			}
			v.highlight.update(dialectFor(databaseType), p.source)
			v.editor.Snapshot.HighlightLine = v.highlight.line
		}
	}
	v.style = codeStyle
	v.style.ScrollPastEnd, v.style.GutterBorder, v.style.CurrentLine, v.style.TextInset = false, ui.Color{}, ui.Color{}, 0
	v.style.LineHeight, v.style.Background = aiLine, barFill
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Background(barFill).Children(func() {
		ui.Row().FillWidth().Height(30).PadLeft(12).PadRight(8).Gap(6).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Database).Size(12, 12).Color(mutedInk)
			ui.Text(name).FontSize(10).Weight(gfx.WeightMedium).Color(mutedInk)
			ui.Spacer()
			redis := w.databaseType(w.chat().at) == "redis"
			if sql := p.source; !p.open && (redis || speaksSQL(p.language)) {
				use := &p.use
				if !redis && replyButton("Run without modifying editor", lucide.FlaskConical) {
					ui.After(func() { w.runBlock(use, sql, false) })
				}
				if replyButton("Execute SQL", lucide.Play) {
					ui.After(func() { w.runBlock(use, sql, true) })
				}
				if replyButton("Apply to Editor", lucide.ArrowDownToLine) {
					ui.After(func() { w.applyBlock(use, sql) })
				}
			}
			icon, label := lucide.Copy, "Copy Code"
			if speaksSQL(p.language) {
				label = "Copy SQL"
			}
			if v.copied {
				icon = lucide.Check
			}
			if replyButton(label, icon) {
				v.copied = app.SetClipboardText(p.source) == nil
			}
		})
		rule()
		// How the lines break is known one frame after the code got its width.
		v.breaks = v.editor.Code.SoftWrapOffsets(v.breaks)
		if room := w.dock.messageRoom(); v.room != room {
			v.room = room
			ui.Canvas().RequestFrame()
		}
		rows := strings.Count(p.source, "\n") + 1 + len(v.breaks)
		ui.Column().FillWidth().PadX(12).PadY(8).Height(float32(rows)*aiLine + 24).Children(func() {
			codeeditor.View(name, v.editor).Fill()
		})
		p.use.declare()
	})
}
