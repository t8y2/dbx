package main

import (
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// documentDialog adds documents to a collection as JSON, or edits one of a row
// (DataGridJsonDocumentDialog.vue).
type documentDialog struct {
	open  bool
	page  *documentsPage
	of    *mongoDocuments // the page of documents the row is on
	row   int             // or -1 to add
	text  codeText
	wraps bool
	busy  bool
	// said is what came of the last check, and wrong whether that is a problem.
	said  string
	wrong bool
}

const noDocument = "{\n\n}" // the line between is where the user begins

func (w *workspace) addDocuments(p *documentsPage) { w.mongo.document.ask(p, -1, noDocument) }

// editDocument opens the dialog on the document of a row, once its text is there.
func (w *workspace) editDocument(p *documentsPage, row int) {
	documents := p.shown
	w.background.run(func() func() {
		var text documentText
		err := w.core.call("mongo.document", documents.Source.of(row), &text)
		return func() {
			if err != nil {
				w.report(err)
			} else if p.shown == documents {
				w.mongo.document.ask(p, row, text.Edited)
			}
		}
	})
}

func (d *documentDialog) ask(p *documentsPage, row int, text string) {
	d.open, d.page, d.of, d.row, d.said, d.busy = true, p, p.shown, row, "", false
	d.text.wraps = &d.wraps
	d.text.show(text, "json")
	d.text.find.open, d.text.find.refocus = false, true
	if row < 0 {
		d.text.choose(2, 2)
	}
}

// documentCheck is what a text has for documents; see checkDocuments in js/document-text.ts.
type documentCheck struct {
	Count int  `json:"count"`
	List  bool `json:"list"`
	Error *struct {
		Kind    string `json:"kind"`
		Message string `json:"message"`
		Line    int    `json:"line"`
		Column  int    `json:"column"`
	} `json:"error"`
}

func (c *documentCheck) problem(edits bool) string {
	switch {
	case c.Error == nil && !(edits && c.List):
		return ""
	case (c.Error == nil || c.Error.Kind == "not-object") && edits:
		return tr("The document must be a single JSON object.")
	case c.Error.Kind == "empty":
		return tr("Enter a JSON document.")
	case c.Error.Kind == "empty-array":
		return tr("The array has no documents.")
	case c.Error.Kind == "not-object":
		return tr("A document must be a JSON object, or an array of JSON objects.")
	case c.Error.Line > 0:
		return trf("Invalid JSON at line %d, column %d: %s", c.Error.Line, max(c.Error.Column, 1), c.Error.Message)
	}
	return trf("Invalid JSON: %s", c.Error.Message)
}

// check hands the number of documents of the text to then, or says why it has none.
func (d *documentDialog) check(then func(count int)) {
	w, text := d.page.workspace, d.text.text()
	w.background.run(func() func() {
		var check documentCheck
		err := w.core.call("documents.check", map[string]string{"text": text}, &check)
		return func() {
			if !d.open || d.text.text() != text {
				return
			}
			problem := check.problem(d.row >= 0)
			if err != nil {
				problem = err.Error()
			}
			if d.said, d.wrong = problem, true; problem == "" {
				then(check.Count)
			}
		}
	})
}

func (d *documentDialog) layOut() {
	w, text := d.page.workspace, d.text.text()
	w.background.run(func() func() {
		var laid *string
		err := w.core.call("documents.layout", map[string]string{"text": text}, &laid)
		return func() {
			switch {
			case !d.open || d.text.text() != text:
			case err != nil:
				w.report(err)
			case laid == nil:
				d.check(func(int) {})
			default:
				d.said = ""
				d.text.document.ReplaceRange(textedit.Range{End: d.text.document.RuneIndex(len(text))}, *laid)
			}
		}
	})
}

// submit writes the documents. With more the dialog stays for the next ones.
func (d *documentDialog) submit(more bool) {
	if d.busy {
		return
	}
	p := d.page
	d.check(func(count int) {
		if p.shown != d.of || p.rows.draftedRows() > 0 || p.rows.results.loading || p.rows.results.saving {
			d.said, d.wrong = tr("The grid or target changed. Finish any pending edits, then reopen the JSON editor."), true
			return
		}
		change := mongoSave{target: p.at, Name: p.object.Name, Kind: "insert", Changes: map[string]string{"text": d.text.text()}, Confirmed: true}
		shell := "db.getCollection(" + quoted(p.object.Name) + ").insertOne(…)"
		if d.row >= 0 {
			change.Kind = "replace"
			change.Changes = struct {
				mongoSource
				Text string `json:"text"`
			}{p.shown.Source.of(d.row), d.text.text()}
			shell = "db.getCollection(" + quoted(p.object.Name) + ").replaceOne({_id: " + p.shown.IDs[d.row] + "}, …)"
		}
		p.workspace.guardMongo(p.at, "Document browser", shell, func() { d.send(change, more, count) })
	})
}

func (d *documentDialog) send(change mongoSave, more bool, count int) {
	p := d.page
	w := p.workspace
	d.busy = true
	w.background.run(func() func() {
		err := w.core.call("mongo.save", change, new(saveReply))
		return func() {
			d.busy = false
			if err != nil {
				d.said, d.wrong = err.Error(), true
				if d.row < 0 { // some of them can be there already
					d.of = nil
					p.refresh()
				}
				return
			}
			p.refresh()
			if !more {
				d.open = false
				return
			}
			d.ask(p, -1, noDocument)
			d.said, d.wrong, d.of = trf("Added %d document(s).", count), false, nil
		}
	})
}

func (d *documentDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	p := d.page
	if d.of == nil && !p.rows.results.loading {
		d.of = p.shown // that came after the documents were added
	}
	title, action := "Insert JSON Document", "Add Document"
	if d.row >= 0 {
		title, action = "Document JSON Editor", "Update"
	}
	d.text.readOnly, d.text.save = d.busy, func() { d.submit(false) }
	dismissed, closed := dialog{title: tr(title), width: 760, height: min(600, w.height*0.85), stays: true}.declare(func() {
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Gap(12).Children(func() {
			ui.Row().FillWidth().Height(16).Shrink(0).Gap(4).Items(ui.Center).Children(func() {
				for i, part := range []string{w.connectionName(p.at.ConnectionID), p.at.Database, p.object.Name} {
					color, weight := mutedInk, gfx.WeightRegular
					if i > 0 {
						ui.Icon(lucide.ChevronRight).Size(12, 12).Color(mutedInk.WithAlpha(0.5))
					}
					if i == 2 {
						color, weight = ink, gfx.WeightMedium
					}
					ui.Text(part).FontSize(12).Weight(weight).Color(color).Ellipsis()
				}
			})
			ui.Row().FillWidth().Shrink(0).Children(func() {
				if resultButton("Find / Replace", lucide.Search, ink).Disabled(d.busy).Clicked() {
					ui.After(d.text.find.openFind)
				}
			})
			ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(4).Border(1, hairline).Clip().Children(func() { d.text.declare(tr(title)) })
			if d.said != "" {
				color := emeraldInk
				if d.wrong {
					color = danger
				}
				ui.Wrap(d.said).FontSize(12).LineHeight(16).Color(color).FillWidth()
			}
		})
	}, func() {
		if workButton("Validate JSON", outlineButton, nil).Disabled(d.busy).Clicked() {
			d.check(func(count int) { d.said, d.wrong = trf("Valid JSON (%d document(s)).", count), false })
		}
		if workButton("Format JSON", outlineButton, nil).Disabled(d.busy).Clicked() {
			d.layOut()
		}
		ui.Row().Gap(6).Items(ui.Center).Children(func() {
			ui.Checkbox(&d.wraps, tr("Enable word wrap")).Size(14, 14)
			ui.Text(tr("Enable word wrap")).FontSize(12)
		})
		ui.Spacer()
		if workButton("Cancel", outlineButton, nil).Disabled(d.busy).Clicked() {
			d.open = false
		}
		if d.row < 0 && workButton("Add & Continue", outlineButton, nil).Disabled(d.busy).Clicked() {
			d.submit(true)
		}
		if enabled(workButton(action, primaryButton, nil), !d.busy).Clicked() {
			d.submit(false)
		}
	})
	if (dismissed || closed) && !d.busy {
		d.open = false
	}
}

// declareDocumentRows are the commands that write documents as JSON, beside Add Row. Only
// the page of a collection of MongoDB has them.
func (p *resultPane) declareDocumentRows(current *statementResult, idle bool) {
	page := p.tab.documents
	if page == nil || page.elastic() {
		return
	}
	idle = idle && current.grid.set.pending() == 0
	trigger := ui.ButtonBase(tr("Insert JSON Document")).Size(18, 20).Shrink(0).MarginLeft(-5).Radius(6).Border(1, hairline).Center().Hover(ui.Look{}.Background(accent)).
		Children(func() { ui.Icon(ChevronDown).Size(12, 12).Color(ink) })
	if trigger.Clicked() {
		page.adding = !page.adding
	}
	ui.Menu(trigger, &page.adding, func(menu *ui.MenuItems) {
		smallMenu(menu)
		if menu.Item(tr("Insert JSON Document…")).Disabled(!idle).Clicked() {
			ui.After(func() { p.tab.workspace.addDocuments(page) })
		}
	})
	row, one := -1, false
	if rows := current.grid.targetRows(); idle && len(rows) == 1 && current.grid.set.added(rows[0]) == nil {
		row, one = current.grid.set.place(rows[0]), true
	}
	tip := tr("Edit Row")
	if !one {
		tip = tr("Select one saved row to edit it as JSON")
	}
	if p.actionButton("Edit Row", lucide.SquarePen, faint(ink, one)).Disabled(!one).Tooltip(tip).Clicked() {
		p.tab.workspace.editDocument(page, row)
	}
}
