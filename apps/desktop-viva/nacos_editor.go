package main

import (
	"cmp"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// nacosEditor is the configuration beside the list.
type nacosEditor struct {
	console  *nacosConsole
	shown    bool
	creating bool // it is not on the server yet
	config   nacosConfig
	before   nacosConfig // as it is on the server, or as the draft began
	code     codeText
	session  int // tells replies for this configuration from those for another
	pinned   bool
	last     *nacosConfigKey // what was open when the client was closed

	reading  bool
	saving   bool
	deleting bool
	notice   string // that it was stored
	advanced bool   // the less common settings show

	problems nacosProblems
	room     float32
}

func (e *nacosEditor) init(p *nacosConsole) {
	e.console = p
	e.code.save = func() { e.publish(func(bool) {}) }
}

func (e *nacosEditor) busy() bool { return e.saving || e.deleting }

func (e *nacosEditor) shows(key nacosConfigKey) bool {
	return e.shown && !e.creating && e.config.identity() == key.identity()
}

// openKey is the configuration to open again with the tab.
func (e *nacosEditor) openKey() *nacosConfigKey {
	if !e.shown || e.creating {
		return e.last
	}
	key := e.before.nacosConfigKey
	return &key
}

func (e *nacosEditor) reopen() {
	if key := e.last; key != nil && !e.shown {
		e.last = nil
		e.open(*key)
	}
}

// current is the configuration with what was typed.
func (e *nacosEditor) current() nacosConfig {
	config := e.config
	config.Content = e.content()
	return config
}

// content is the text with the ends of lines the server has: the editor has only one kind.
func (e *nacosEditor) content() string {
	text := e.code.text()
	if stored := e.before.Content; text == normalLines(stored) {
		return stored
	} else if strings.Contains(stored, "\r\n") && !strings.Contains(strings.ReplaceAll(stored, "\r\n", ""), "\n") {
		return strings.ReplaceAll(text, "\n", "\r\n")
	}
	return text
}

func (e *nacosEditor) changed() bool {
	if !e.shown {
		return false
	}
	now, before := &e.config, &e.before
	return e.creating && (now.DataID != "" && now.DataID != before.DataID || e.code.text() != "") || e.code.text() != normalLines(before.Content) ||
		now.Format != before.Format || now.Application != before.Application || now.Description != before.Description || now.Tags != before.Tags
}

func (e *nacosEditor) discard() {
	if e.creating {
		e.close()
		return
	}
	e.config = e.before
	e.code.show(e.before.Content, e.before.Format)
}

func (e *nacosEditor) close() {
	e.session++
	e.shown, e.creating, e.notice, e.reading = false, false, "", false
	e.config, e.before = nacosConfig{}, nacosConfig{}
	e.problems = nacosProblems{}
}

// leaving calls then, after the user agreed to lose what was not published.
func (e *nacosEditor) leaving(then func()) {
	if !e.changed() {
		then()
		return
	}
	name := firstText(e.config.DataID, tr("New config"))
	e.console.workspace.redis.question.ask(redisQuestion{
		title: "Unsaved changes", message: trf("%q has unsaved changes that will be lost if closed.", name), action: "Discard", proceed: then,
	})
}

// take shows a configuration.
func (e *nacosEditor) take(config nacosConfig) {
	config.Format = cmp.Or(config.format(), "text")
	e.shown, e.config, e.before = true, config, config
	e.code.readOnly = e.console.readOnly()
	e.code.show(config.Content, config.Format)
	e.problems = nacosProblems{}
}

func (e *nacosEditor) open(key nacosConfigKey) { e.openAt(key, "") }

// openAt reads a configuration and shows it, with the first place that has word selected.
func (e *nacosEditor) openAt(key nacosConfigKey, word string) {
	p := e.console
	e.session++
	session := e.session
	key.Namespace, key.Group = p.at.Database, cmp.Or(key.Group, defaultNacosGroup)
	e.reading, e.notice, p.configs.failure = true, "", ""
	askNacos(p.workspace, "config", p.at.ConnectionID, key, func(config nacosConfig, err error) {
		if e.session != session {
			return
		}
		if e.reading = false; err != nil {
			p.failed(err, func(message string) { p.configs.failure = message }, func() { e.openAt(key, word) })
			return
		}
		config.Namespace = cmp.Or(config.Namespace, key.Namespace)
		config.DataID, config.Group = cmp.Or(config.DataID, key.DataID), cmp.Or(config.Group, key.Group)
		e.creating = false
		e.take(config)
		p.configs.refreshed(config)
		e.problems.look(e)
		if at := strings.Index(e.code.text(), word); word != "" && at >= 0 {
			e.code.choose(at, at+len(word))
			e.code.find.query.SetText(word)
			e.code.find.open = true
		}
	})
}

// refreshed takes what the list does not have of a configuration.
func (c *nacosConfigs) refreshed(config nacosConfig) {
	for i := range c.items {
		if c.items[i].identity() == config.identity() {
			c.items[i].Application = cmp.Or(config.Application, c.items[i].Application)
			c.items[i].Format = cmp.Or(config.format(), c.items[i].Format)
		}
	}
	c.knowFormat(&config)
}

// begin starts a configuration that is not on the server, from what is looked for.
func (e *nacosEditor) begin() {
	c := &e.console.configs
	e.draft(nacosConfig{nacosConfigKey: nacosConfigKey{
		DataID: strings.TrimSpace(c.dataID.Text()), Group: cmp.Or(strings.TrimSpace(c.group.Text()), defaultNacosGroup),
	}}, "")
	e.before.DataID = e.config.DataID
}

func (e *nacosEditor) draft(config nacosConfig, before string) {
	e.session++
	config.Namespace = e.console.at.Database
	e.creating, e.advanced, e.notice, e.reading = true, false, "", false
	e.take(config)
	e.before.Content = before
}

// saveAs starts another configuration with the content of this one.
func (e *nacosEditor) saveAs() {
	config := e.current()
	if config.DataID != "" {
		config.DataID += ".copy"
	}
	e.draft(config, "")
}

// publish stores the configuration after the user has seen what changes, and tells done
// whether it did.
func (e *nacosEditor) publish(done func(bool)) {
	p := e.console
	if !e.shown || e.busy() || p.readOnly() || !e.creating && !e.changed() {
		done(!e.changed())
		return
	}
	if !e.creating && e.code.text() != normalLines(e.before.Content) {
		p.diff.show(diffDialog{action: "Publish", proceed: func() {
			p.diff.open = false
			e.store(done)
		}})
		p.diff.compare(p.workspace, e.before.Content, e.content())
		return
	}
	e.store(done)
}

func (e *nacosEditor) store(told func(bool)) {
	p := e.console
	config := e.current()
	config.DataID, config.Group = strings.TrimSpace(config.DataID), cmp.Or(strings.TrimSpace(config.Group), defaultNacosGroup)
	config.MD5 = ""
	if config.DataID == "" {
		p.configs.failure = tr("Data ID is required")
		told(false)
		return
	}
	session, creating, page := e.session, e.creating, p.configs.page
	p.workspace.guardNacos(p.at, "Publish", func() {
		e.saving, e.notice, p.configs.failure = true, "", ""
		askNacos(p.workspace, "publish", p.at.ConnectionID, config, func(_ done, err error) {
			e.saving = false
			if err != nil {
				p.configs.failure = err.Error()
				told(false)
				return
			}
			p.workspace.toast("Config saved")
			if creating {
				page = 1
			}
			pinned := e.pinned && !creating
			p.configs.loadThen(page, func() {
				if !pinned {
					p.configs.put(config)
				}
			})
			if e.session == session {
				later := e.current()
				e.creating, e.before, e.config.nacosConfigKey = false, config, config.nacosConfigKey
				if later.Content == config.Content && e.config.Format == config.Format && e.config.Application == config.Application && e.config.Description == config.Description && e.config.Tags == config.Tags {
					e.advanced = false
					e.notice = trf("Saved and refreshed %s", config.DataID)
					if creating {
						e.notice = trf("Created and loaded %s", config.DataID)
					}
				}
			}
			told(true)
		})
	})
}

func (e *nacosEditor) remove() {
	p := e.console
	key := e.before.nacosConfigKey
	p.workspace.askNacosLoss(p.at, redisQuestion{
		title: "Delete Nacos config", message: "This removes the selected config from Nacos.", details: key.lines(), action: "Delete",
		proceed: func() {
			e.deleting, e.notice, p.configs.failure = true, "", ""
			askNacos(p.workspace, "delete", p.at.ConnectionID, key, func(_ done, err error) {
				if e.deleting = false; err != nil {
					p.configs.failure = err.Error()
					return
				}
				p.workspace.toast("Config deleted")
				delete(p.configs.picked, key.identity())
				e.gone(key.identity())
				p.configs.load(p.configs.page)
			})
		},
	})
}

// gone closes a configuration that was deleted.
func (e *nacosEditor) gone(key nacosConfigKey) {
	if e.shows(key) {
		e.close()
	}
}

func (e *nacosEditor) copy() {
	w := e.console.workspace
	if err := app.SetClipboardText(firstText(e.code.selected(), e.code.text())); err != nil {
		w.report(err)
		return
	}
	w.toast("Copied")
}

func (e *nacosEditor) export() {
	w := e.console.workspace
	config := e.current()
	name := exportedName(config.DataID, config.Format)
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: name})
	if err != nil {
		w.reportPicker(err)
		return
	}
	if path == "" {
		return
	}
	w.writeExport(path, config.Content, "Exported to %s")
}

// writeExport writes a file the user chose and says so.
func (w *workspace) writeExport(path, text, message string) {
	w.background.run(func() func() {
		err := os.WriteFile(path, []byte(text), 0o644)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Export failed: %s", err), "", ui.ToastError)
				return
			}
			w.toast(trf(message, path))
		}
	})
}

var fileEnding = regexp.MustCompile(`\.[A-Za-z0-9][A-Za-z0-9_-]{0,15}$`)

// exportedName is the name of a file for a configuration.
func exportedName(name, format string) string {
	name = strings.Map(func(r rune) rune {
		if strings.ContainsRune(`<>:"/\|?*`, r) || unicode.IsControl(r) {
			return '_'
		}
		return r
	}, strings.TrimSpace(name))
	name = strings.Join(strings.Fields(name), " ")
	name = cmp.Or(strings.TrimRight(strings.TrimLeft(name, "._- "), "."), "nacos-config")
	if fileEnding.MatchString(name) {
		return name
	}
	if format = normalFormat(format); format == "text" || format == "" {
		format = "txt"
	}
	return name + "." + format
}

func (e *nacosEditor) useFormat(format string) {
	e.config.Format, e.notice = format, ""
	e.code.speak(format)
	e.problems = nacosProblems{text: e.problems.text}
	e.code.underline(nil, nil)
	e.problems.look(e)
}

// nacosProblems are what is wrong with a configuration. That of YAML is looked for while
// the user types, and that of the other formats when asked.
type nacosProblems struct {
	text   string // what was looked at, or is going to be
	asks   int
	found  []textProblem
	marked bool // they are underlined
	open   bool
}

type foundProblem struct {
	From, To     int // in UTF-16 units
	Line, Column int
	Message      string
	Severity     string
	Code         string
	Params       struct{ Key, Reason string }
}

// problem is what was found, in the language of the user where the web client has that.
func (f *foundProblem) problem(text string) textProblem {
	message := f.Message
	switch f.Code {
	case "duplicateKey":
		message = trf("Duplicate mapping key: %s", f.Params.Key)
	case "tabIndent":
		message = tr("YAML indentation must not use tab characters; use spaces instead")
	case "syntaxError":
		message = trf("YAML syntax error: %s", f.Params.Reason)
	case "parserWarning":
		message = trf("YAML parser warning: %s", f.Params.Reason)
	}
	place := func(units int) int { return textedit.ByteOffsetOf(text, textedit.RuneIndexAtUTF16(text, units)) }
	return textProblem{textedit.Span{Start: place(f.From), End: place(f.To)}, f.Line, f.Column, message, f.Severity == "warning"}
}

// check looks at the text and hands what is wrong to then, unless it has changed by then.
func (p *nacosProblems) check(e *nacosEditor, then func()) {
	p.asks++
	asks, text, format, session, w := p.asks, e.code.text(), e.config.Format, e.session, e.console.workspace
	p.text = text
	w.background.run(func() func() {
		var found []foundProblem
		err := w.core.call("nacos.validate", map[string]string{"text": text, "format": format}, &found)
		return func() {
			if p.asks != asks || e.session != session || e.code.text() != text {
				return
			}
			if err != nil {
				w.report(err)
				return
			}
			p.found = nil
			for i := range found {
				p.found = append(p.found, found[i].problem(text))
			}
			then()
		}
	})
}

// look underlines what is wrong with YAML.
func (p *nacosProblems) look(e *nacosEditor) {
	if e.config.Format == "yaml" || p.marked {
		p.check(e, func() { p.mark(e) })
	} else {
		p.text = e.code.text()
	}
}

func (p *nacosProblems) mark(e *nacosEditor) {
	e.code.underline(problemSpans(p.found))
	p.marked = e.config.Format != "yaml" && len(p.found) > 0
}

// follow looks at the text again once it was left alone for a moment.
func (p *nacosProblems) follow(e *nacosEditor) {
	text := e.code.text()
	if text == p.text {
		return
	}
	p.text, e.notice = text, ""
	e.code.underline(nil, nil)
	p.asks++
	asks := p.asks
	e.console.after(problemsDelay, func() {
		if p.asks == asks && e.shown {
			p.look(e)
		}
	})
}

// validate checks the text because the user asks.
func (p *nacosProblems) validate(e *nacosEditor) {
	p.check(e, func() {
		if len(p.found) == 0 {
			e.console.workspace.toast("Configuration syntax is valid")
			return
		}
		p.open = true
	})
}

func (p *nacosProblems) declare(e *nacosEditor) {
	if !p.open || len(p.found) == 0 {
		return
	}
	title, about := "Configuration has warnings", "These warnings do not block publishing, but review them before publishing this configuration."
	tint := warning
	for _, problem := range p.found {
		if !problem.doubtful {
			title, about = "Configuration syntax error", "Syntax diagnostics are advisory and do not block publishing. Check that the content meets the requirements of its consumers."
			tint = danger
		}
	}
	located, confirmed := false, false
	dismissed, closed := dialog{title: tr(title), width: 512}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Wrap(tr(about)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Scroll().FillWidth().MaxHeight(min(ui.PageBounds().Height/2, 384)).Radius(6).Border(1, tint.WithAlpha(0.3)).Background(tint.WithAlpha(0.05)).Children(func() {
				ui.Column().FillWidth().Children(func() {
					for i, problem := range p.found {
						ui.KeyInt(i)
						ink, kind := danger, "Error"
						if problem.doubtful {
							ink, kind = warning, "Warning"
						}
						ui.Column().FillWidth().Pad(16).Gap(8).DrawOver(drawLowerEdge).Children(func() {
							ui.Row().FillWidth().Gap(6).Children(func() {
								ui.Text(tr(kind)).FontSize(12).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Shrink(0)
								ui.Wrap(problem.message).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Basis(0).Grow(1)
							})
							ui.Text(trf("Line: %d", problem.line) + "   " + trf("Column: %d", problem.column)).FontSize(12).Color(mutedInk)
						})
					}
				})
			})
		})
	}, func() {
		ui.Spacer()
		located = textButton(tr("Locate error"), outlineButton, nil).Clicked()
		confirmed = textButton(tr("Confirm"), primaryButton, nil).Clicked()
	})
	if located {
		span := p.found[0].span
		p.mark(e)
		e.code.choose(span.Start, span.Start)
	}
	if located || confirmed || dismissed || closed {
		p.open = false
	}
}

func (e *nacosEditor) declareDialogs() { e.problems.declare(e) }

func (e *nacosEditor) declare() {
	p := e.console
	if !e.shown {
		declareNotice(tr(map[bool]string{false: "Select or create a config", true: "Loading..."}[e.reading]), mutedInk, e.reading)
		return
	}
	readOnly := p.readOnly()
	e.code.readOnly = readOnly
	e.problems.follow(e)
	area := ui.Column().Fill()
	area.Draw(func(d *ui.DrawContext) {
		if e.room != d.Rect.Width {
			e.room = d.Rect.Width
			d.Canvas.RequestFrame()
		}
	}).Children(func() {
		e.declareTitle(readOnly)
		if e.creating {
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(12).Background(muted.WithAlpha(muted.Alpha * 0.1)).DrawOver(drawLowerEdge).Children(func() {
				nacosInput(&e.config.DataID, "Data ID", "Data ID", true, false)
				nacosInput(&e.config.Group, "Group", "Group", true, false)
			})
		}
		e.declareMore(readOnly)
		e.declareTools(readOnly)
		ui.KeyInt(e.session)
		e.code.declare(tr("Content"))
	})
}

// nacosInput is a small field below its name.
func nacosInput(value *string, label, hint string, required, locked bool) ui.Box {
	var field ui.Box
	ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
		ui.Row().Gap(3).Children(func() {
			if required {
				ui.Text("*").FontSize(11).Color(danger)
			}
			ui.Text(tr(label)).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk)
		})
		field = ui.TextField(value, tr(label), tr(hint)).FillWidth().Height(32).Disabled(locked)
	})
	return field
}

func (e *nacosEditor) declareTitle(readOnly bool) {
	p := e.console
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(10).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Size(32, 32).Shrink(0).Radius(6).Border(1, hairline).Center().Background(muted.WithAlpha(muted.Alpha * 0.35)).Children(func() { ui.Icon(lucide.FileText).Size(16, 16).Color(mutedInk) })
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(firstText(e.config.DataID, tr("New config"))).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
				if e.creating {
					ui.Row().PadX(6).Height(18).Radius(4).Border(1, hairline).Items(ui.Center).Shrink(0).Children(func() {
						ui.Text(tr("Draft")).FontSize(10).Weight(gfx.WeightMedium).Color(mutedInk)
					})
				}
			})
			ui.Text(p.label() + "  /  " + cmp.Or(e.config.Group, defaultNacosGroup)).FontSize(11).Color(mutedInk).Ellipsis()
		})
		state := func(icon *gfx.Icon, text string, tint gfx.Color) {
			ui.Row().Shrink(0).MaxWidth(256).Gap(6).Items(ui.Center).Children(func() {
				if icon != nil {
					ui.Icon(*icon).Size(14, 14).Shrink(0).Color(tint)
				} else {
					ui.Slot().Size(6, 6).Radius(3).Shrink(0).Background(tint)
				}
				ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
			})
		}
		switch {
		case readOnly:
			nacosBadge(tr("Read-only"), mutedInk, hairline)
		case e.saving:
			state(&lucide.LoaderCircle, tr("Saving..."), mutedInk)
		case e.changed():
			state(nil, tr("Unsaved"), amberInk)
		case e.notice != "":
			state(&lucide.CircleCheck, e.notice, success)
		case e.creating:
			ui.Text(tr("Draft")).FontSize(12).Color(mutedInk)
		default:
			state(&lucide.CircleCheck, tr("Published"), mutedInk)
		}
	})
}

// declareMore are the settings that are folded away at first.
func (e *nacosEditor) declareMore(readOnly bool) {
	label, icon := "Advanced", lucide.ChevronDown
	if e.advanced {
		label, icon = "Collapse", lucide.ChevronUp
	}
	button := ui.ButtonBase(tr(label)).FillWidth().Height(33).Shrink(0).PadX(12).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook()).DrawOver(drawLowerEdge)
	button.Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		ui.Spacer()
		ui.Icon(icon).Size(14, 14).Color(mutedInk)
	})
	if button.Clicked() {
		e.advanced = !e.advanced
	}
	if !e.advanced {
		return
	}
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(12).Background(muted.WithAlpha(muted.Alpha * 0.1)).DrawOver(drawLowerEdge).Children(func() {
		nacosInput(&e.config.Tags, "Tags", "tag1,tag2", false, readOnly)
		nacosInput(&e.config.Application, "Application", "", false, readOnly)
		nacosInput(&e.config.Description, "Description", "", false, readOnly)
	})
}

func (e *nacosEditor) declareTools(readOnly bool) {
	p := e.console
	wide := e.room >= 960
	bar := ui.Column().Gap(8)
	if wide {
		bar = ui.Row().Gap(8).Items(ui.Center)
	}
	bar.FillWidth().Shrink(0).PadX(12).PadY(8).Background(muted.WithAlpha(muted.Alpha * 0.15)).DrawOver(drawLowerEdge).Children(func() {
		formats := ui.Row().FillWidth()
		if wide {
			formats = ui.Row().Basis(0).Grow(1)
		}
		formats.MinWidth(0).Height(24).Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr("Content")).FontSize(12).Weight(gfx.WeightSemibold).Color(ink).Shrink(0)
			ui.Slot().Size(1, 16).Shrink(0).Background(hairline)
			ui.Scroll().Sideways().Basis(0).Grow(1).MinWidth(0).Height(24).Children(func() {
				ui.Row().Gap(4).Children(func() {
					for _, format := range nacosFormats {
						button := ui.ButtonBase(formatLabel(format)).Height(24).PadX(8).Radius(4).Shrink(0).Center().Focus(focusLook()).Disabled(readOnly)
						tint := mutedInk
						if e.config.Format == format {
							button.Background(ink)
							tint = paper
						} else {
							button.Hover(ui.Look{}.Background(paper).Border(hairline))
						}
						button.Children(func() { ui.Text(formatLabel(format)).FontSize(11).Weight(gfx.WeightMedium).Color(tint) })
						if button.Clicked() && e.config.Format != format {
							ui.After(func() { e.useFormat(format) })
						}
					}
				})
			})
		})
		actions := ui.Row().Gap(6).Items(ui.Center)
		if !wide {
			actions.FillWidth()
		}
		actions.Height(32).Children(func() {
			bare := e.room > 0 && e.room < 560
			tool := func(label string, icon *gfx.Icon) ui.Box {
				return foldingButton(label, icon, outlineButton, bare).Height(32)
			}
			if tool("Copy", &lucide.Clipboard).Clicked() {
				ui.After(e.copy)
			}
			if tool("Export", &lucide.Download).Clicked() {
				ui.After(e.export)
			}
			history := enabled(tool("History", &lucide.History), !e.creating && p.history.reason() == "")
			if reason := p.history.reason(); reason != "" {
				history.Tooltip(reason)
			}
			if history.Clicked() {
				ui.After(p.history.show)
			}
			if enabled(tool("Save as", &lucide.Save), !readOnly).Clicked() {
				ui.After(func() { e.leaving(e.saveAs) })
			}
			ui.Spacer()
			ui.Slot().Size(1, 20).Shrink(0).Background(hairline)
			if enabled(pageButton("Validate", &lucide.CircleCheck, outlineButton).Height(32), !e.saving).Clicked() {
				ui.After(func() { e.problems.validate(e) })
			}
			label := "Save"
			if e.saving {
				label = "Saving..."
			}
			if enabled(pageButton(label, &lucide.Send, primaryButton).Height(32), !readOnly && !e.busy() && (e.creating || e.changed())).Clicked() {
				ui.After(func() { e.publish(func(bool) {}) })
			}
			if enabled(glyphButton("Delete", 32, lucide.Trash2, 14), !readOnly && !e.busy() && !e.creating).Clicked() {
				ui.After(e.remove)
			}
		})
	})
}

// shownAt is a time of the server as the lists show it.
func shownAt(text string) string {
	text = strings.TrimSpace(text)
	if strings.Trim(text, "0") == "" {
		return "-"
	}
	if number, err := strconv.ParseInt(text, 10, 64); err == nil && len(text) == 10 {
		return time.Unix(number, 0).Format(time.DateTime)
	} else if err == nil && len(text) == 13 {
		return time.UnixMilli(number).Format(time.DateTime)
	}
	if found := serverTime.FindStringSubmatch(text); found != nil {
		return found[1] + " " + found[2]
	}
	return text
}

var serverTime = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$`)
