package main

import (
	"cmp"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sourceTab is the object whose source a query tab edits. Its SQL is written to the
// database instead of the library.
type sourceTab struct {
	workspace *workspace
	object    objectRequest
	label     string
	editable  bool
	draft     bool // it is a template, and no object has its name
	busy      bool // reading or writing
	confirm   sourceQuestion
	discard   resultDialog // before changes are lost
}

// openSource shows the source of an object in the tab that has it, or in a new one.
func (w *workspace) openSource(object objectRequest, label string) {
	w.openSourceThen(object, label, func(*queryTab) {})
}

func (w *workspace) openSourceThen(object objectRequest, label string, then func(*queryTab)) {
	for _, tab := range w.queryTabs() {
		if tab.source != nil && !tab.source.draft && tab.source.object == object {
			w.activate(tab)
			then(tab)
			return
		}
	}
	w.readSource(object, func(source objectSource, err error) {
		if err != nil {
			w.reportOperation(err)
			return
		}
		tab := w.openQuery(trf("Source - %s", label), object.target, source.Source)
		tab.source = &sourceTab{workspace: w, object: object, label: label, editable: source.Editable}
		then(tab)
	})
}

func (w *workspace) readSource(object objectRequest, then func(objectSource, error)) {
	w.background.run(func() func() {
		var source objectSource
		err := w.core.call("source.read", object, &source)
		return func() { then(source, err) }
	})
}

// writeSource puts text in place of the source of an object. The user has agreed to it;
// a production database asks once more, and done is not called when the user refuses.
func (w *workspace) writeSource(object objectRequest, text string, done func(error)) {
	w.background.run(func() func() {
		var statements []string
		err := w.core.call("source.statements", struct {
			objectRequest
			Source string `json:"source"`
		}{object, text}, &statements)
		return func() {
			if err != nil {
				done(err)
				return
			}
			w.runChange(changeQuestion{at: object.target, source: fromSource, subject: object.Name, statements: statements, done: func(outcome []error) {
				if err := outcome[len(outcome)-1]; err != nil {
					done(err)
					return
				}
				w.toast(tr("Source saved"))
				done(nil)
			}})
		}
	})
}

// save asks about what was changed and writes it to the database.
func (s *sourceTab) save(tab *queryTab, done func(saved bool)) {
	w, text := tab.workspace, tab.editor.text()
	if !s.editable || s.busy || text == tab.saved {
		done(text == tab.saved)
		return
	}
	s.confirm.ask(s.object, tab.saved, text, func() {
		write := w.writeSource
		if s.draft {
			write = s.create
		}
		write(s.object, text, func(err error) {
			if err != nil {
				w.reportOperation(err)
				done(false)
				return
			}
			if tab.saved == "" { // it was made
				w.sidebar.schemaChanged(tab.at)
			}
			tab.saved = text
			done(true)
		})
	})
	s.confirm.refuse = func() { done(false) }
}

// create makes an object from a template. The tab is that of the object from then on, when
// it is clear which one it is.
func (s *sourceTab) create(object objectRequest, text string, done func(error)) {
	w := s.workspace
	w.background.run(func() func() {
		var created struct {
			Statements []string `json:"statements"`
			Target     *struct {
				Schema string `json:"schema"`
				Name   string `json:"name"`
			} `json:"target"`
		}
		err := w.core.call("source.create", struct {
			objectRequest
			Source string `json:"source"`
		}{object, text}, &created)
		return func() {
			if err != nil {
				done(err)
				return
			}
			w.runChange(changeQuestion{at: object.target, source: fromSource, subject: object.Name, statements: created.Statements, done: func(outcome []error) {
				if err := outcome[len(outcome)-1]; err != nil {
					done(err)
					return
				}
				place := cmp.Or(object.Schema, object.Database)
				if target := created.Target; target != nil && cmp.Or(target.Schema, place) == place {
					s.object.Name, s.label, s.draft = target.Name, target.Name, false
				}
				w.toast(tr("Source saved"))
				w.sidebar.schemaChanged(object.target)
				done(nil)
			}})
		}
	})
}

// reload reads the source again, asking first when that loses changes.
func (s *sourceTab) reload(tab *queryTab) {
	w := tab.workspace
	read := func() {
		s.busy = true
		w.readSource(s.object, func(source objectSource, err error) {
			s.busy = false
			if err != nil {
				w.reportOperation(err)
				return
			}
			s.editable = source.Editable
			tab.editor.setText(source.Source)
			tab.saved = tab.editor.text()
		})
	}
	if !tab.sqlChanged() {
		read()
		return
	}
	s.discard = resultDialog{
		open: true, title: "Unsaved changes", action: "Discard", proceed: read,
		message: trf("\"%s\" has unsaved changes that will be lost.", fullTitle(tab)),
	}
}

// declareButtons are the buttons of the editor's bar that take the place of its own save.
func (s *sourceTab) declareButtons(tab *queryTab) {
	if s.editable {
		write := ui.ButtonBase(tr("Write to Database")).Height(24).Shrink(0).PadX(9).Gap(6).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(saveInk.WithAlpha(0.1))).Tooltip(trf("Write to Database (%s)", keyHint("Mod+S")))
		write.Children(func() {
			ui.Icon(EditorSave).Size(14, 14).Color(sourceInk)
			ui.Text(tr("Write to Database")).FontSize(12).Weight(gfx.WeightMedium).Color(sourceInk)
		})
		if enabled(write, !s.busy).Clicked() {
			ui.After(tab.editor.save)
		}
	}
	if (toolButton{icon: &lucide.RefreshCw, label: "Refresh Structure", tip: "Refresh Structure", color: runAllInk, disabled: s.busy || s.draft}).clicked() {
		ui.After(func() { s.reload(tab) })
	}
	s.confirm.declare()
	s.discard.declare()
}

var sourceInk gfx.Color // blue-600, and 400 in the dark

var _ = themed(func(pick shades) { sourceInk = pick(gfx.RGB(21, 93, 252), blue400) })

// icon is that of the object, for the tab.
func (s *sourceTab) icon() (gfx.Icon, gfx.Color) {
	icon := objectIcons[s.object.Kind]
	return *icon.icon, icon.color
}

// forgetSource makes queries of the tabs whose object is gone, so that saving one does not
// bring it back.
func (w *workspace) forgetSource(at target, object treeObject) {
	for _, tab := range w.queryTabs() {
		if tab.source != nil && tab.source.object.target == at && tab.source.object.Name == object.Name && tab.source.object.Kind == object.Kind {
			tab.source = nil
		}
	}
}
