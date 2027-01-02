package main

import (
	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The settings of how DDL and sources are opened and shown, by the names of settingsStore.ts.
const (
	openInDialog = "dialog"
	openInTab    = "tab"
	openInQuery  = "query-tab" // of a source

	ddlFormatted = "formatted"
	ddlOriginal  = "original"
)

var ddlOpenModes = map[string]string{openInDialog: "Open in dialog", openInTab: "Open in new tab"}

// ddlTexts are the statements of a table or a view, as they were read and laid out.
type ddlTexts struct {
	Original  string `json:"original"`
	Formatted string `json:"formatted"`
}

func (t ddlTexts) in(mode string) string {
	if mode == ddlOriginal {
		return t.Original
	}
	return t.Formatted
}

// ddlCache keeps the DDL that was read, until something says that names or structures
// may have changed.
type ddlCache struct {
	revision int // of the metadata when the first of them was read
	texts    map[objectRequest]ddlTexts
}

// ddlDialog shows the DDL of a table or a view (DdlViewDialog.vue).
type ddlDialog struct {
	open    bool
	node    *treeNode
	loading bool
	failure string
	texts   ddlTexts
	mode    string
	loads   int
	editor  sourceEditor // which only shows it
	find    textFind
}

// viewDDL shows the DDL of a table or a view where the settings say.
func (s *sidebar) viewDDL(n *treeNode) {
	if prefs.DDLOpenMode == openInTab {
		s.readDDL(n, false, func(texts ddlTexts, err error) {
			if err != nil {
				s.workspace.reportOperation(err)
				return
			}
			s.openTab(n, trf("DDL - %s", n.label), texts.in(prefs.DDLDisplayMode))
		})
		return
	}
	d := &s.ddl
	loads := d.loads
	*d = ddlDialog{open: true, node: n, mode: prefs.DDLDisplayMode, loads: loads}
	d.load(s, false)
}

// readDDL has the web client's code read and lay out the DDL. What was read before does
// again unless it is forced or the settings say to read each time.
func (s *sidebar) readDDL(n *treeNode, force bool, then func(ddlTexts, error)) {
	w, object := s.workspace, n.request()
	cache := &s.ddlRead
	if cache.texts == nil || cache.revision != w.metadata.revision {
		*cache = ddlCache{revision: w.metadata.revision, texts: map[objectRequest]ddlTexts{}}
	}
	if texts, ok := cache.texts[object]; ok && !force && !prefs.RefreshDDL {
		then(texts, nil)
		return
	}
	writeTables(w, "viewer", writtenTables([]*treeNode{n}), nil, func(texts ddlTexts, err error) {
		if err == nil && cache.revision == w.metadata.revision {
			cache.texts[object] = texts
		}
		then(texts, err)
	})
}

func (d *ddlDialog) load(s *sidebar, force bool) {
	d.loads++
	load := d.loads
	d.loading, d.failure = true, ""
	d.editor = sourceEditor{workspace: s.workspace, object: d.node.request(), unwrapped: true, find: &d.find}
	s.readDDL(d.node, force, func(texts ddlTexts, err error) {
		if d.loads != load || !d.open {
			return
		}
		d.loading, d.texts = false, texts
		if err != nil {
			d.failure = err.Error()
			return
		}
		d.show(d.mode)
		d.find.refocus = true // the keys that find are the text's
	})
}

func (d *ddlDialog) show(mode string) {
	d.mode = mode
	d.editor.setText(d.texts.in(mode))
}

func (d *ddlDialog) declare(s *sidebar) {
	if !d.open {
		return
	}
	ready := !d.loading && d.failure == ""
	leave := false
	ui.Key("ddl dialog")
	height := min(720, ui.PageBounds().Height-32)
	dismissed, closed := dialog{title: trf("DDL - %s", d.node.label), width: 980, height: height, flush: true, foot: 104}.declare(func() {
		if ready {
			ui.Row().FillWidth().Shrink(0).PadX(17).Gap(4).Items(ui.Center).Children(func() {
				ui.Text(tr("DDL display")).FontSize(14).Color(mutedInk)
				ui.Spacer()
				for _, mode := range []struct{ value, label string }{{ddlFormatted, "Formatted"}, {ddlOriginal, "Original"}} {
					button := textButton(mode.label, outlineButton, nil)
					if d.mode == mode.value {
						button.Background(accent).Border(1, primaryInk)
					}
					if button.Clicked() {
						ui.After(func() { d.show(mode.value) })
					}
				}
			})
		}
		ui.Column().FillWidth().Basis(0).Grow(1).PadX(17).PadTop(12).PadBottom(1).Children(func() {
			switch {
			case d.loading:
				declareNotice(tr("Loading DDL..."), mutedInk, true)
			case d.failure != "":
				declareNotice(d.failure, danger, false)
			default:
				ui.Column().FillWidth().Basis(0).Grow(1).Pad(1).Radius(6).Border(1, hairline).Children(d.editor.declare)
			}
		})
	}, func() {
		d.declareFoot(s, ready, &leave)
	})
	if leave || dismissed || closed {
		d.open = false
	}
}

// declareFoot has the settings of the dialog and its buttons, in two lines as the web
// client wraps them.
func (d *ddlDialog) declareFoot(s *sidebar, ready bool, leave *bool) {
	w := s.workspace
	text := d.texts.in(d.mode)
	ui.Column().Basis(0).Grow(1).Gap(9).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			const refresh = "Refresh each time it opens"
			refreshes := prefs.RefreshDDL
			if settingSwitch(refresh, &refreshes, 24, 14).Changed() {
				w.keepPreferences(func(p *preferences) { p.RefreshDDL = refreshes })
				if refreshes {
					ui.After(func() { d.load(s, true) })
				}
			}
			ui.Text(tr(refresh)).FontSize(14).Color(mutedInk)
			settingHint("When enabled, DDL is reloaded from the database each time it opens; when disabled, cached data is preferred")
			ui.Text(tr("DDL open mode")).FontSize(14).Color(mutedInk).MarginLeft(12)
			open := prefs.DDLOpenMode
			if ui.Select(&open, []string{openInDialog, openInTab}, func(mode string) string { return tr(ddlOpenModes[mode]) }).
				Label(tr("DDL open mode")).Width(160).Height(32).Shrink(0).Changed() {
				w.keepPreferences(func(p *preferences) { p.DDLOpenMode = open })
			}
			ui.Spacer()
			if textButton("Close", outlineButton, nil).Clicked() {
				*leave = true
			}
			if enabled(textButton("Open in New Tab", outlineButton, &lucide.ExternalLink), ready && text != "").Clicked() {
				*leave = true
				ui.After(func() { s.openTab(d.node, trf("DDL - %s", d.node.label), text) })
			}
			if enabled(textButton("Refresh Structure", outlineButton, &lucide.RefreshCw), !d.loading).Clicked() {
				ui.After(func() { d.load(s, true) })
			}
		})
		ui.Row().FillWidth().Justify(ui.End).Children(func() {
			if enabled(textButton("Copy DDL", outlineButton, &lucide.Clipboard), ready && text != "").Clicked() {
				if app.SetClipboardText(text) == nil {
					w.toaster.Show(tr("DDL copied"), "", ui.ToastSuccess)
				}
			}
		})
	})
}

// sourceDialog shows the source of a view or a routine over the page, for those who choose
// that over a tab (ObjectSourceDialog.vue). It is read laid out until it is edited.
type sourceDialog struct {
	open, asking bool // asking: before changes are lost
	view         bool // the source is of a view
	editor       sourceEditor
}

func (d *sourceDialog) show(w *workspace, object objectRequest, label string, editing bool) {
	view := object.Kind == viewKind || object.Kind == materializedViewKind
	*d = sourceDialog{open: true, view: view, editor: sourceEditor{workspace: w, loads: d.editor.loads, reading: !editing}}
	d.editor.show(object, label)
}

// read loads the source again, to be read or to be edited.
func (d *sourceDialog) read(editing bool) {
	d.editor.reading = !editing
	d.editor.load()
}

func (d *sourceDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	e := &d.editor
	leave := false
	ui.Key("source dialog")
	height := min(760, ui.PageBounds().Height-32)
	edit := "Edit Object"
	if d.view {
		edit = "Edit View"
	}
	title := "View Source"
	if !e.reading && e.mayEdit {
		title = edit
	}
	dismissed, closed := dialog{title: tr(title) + " - " + e.label, width: 900, height: height, flush: true, foot: 64, stays: e.changed()}.declare(func() {
		ui.Column().FillWidth().Basis(0).Grow(1).PadX(17).PadBottom(1).Children(func() {
			ui.Column().FillWidth().Basis(0).Grow(1).Pad(1).Radius(6).Border(1, hairline).Children(e.declare)
		})
	}, func() {
		ui.Spacer()
		if textButton("Close", outlineButton, nil).Clicked() {
			leave = true
		}
		if enabled(textButton("Refresh Structure", outlineButton, &lucide.RefreshCw), !e.loading && !e.changed()).Clicked() {
			ui.After(e.load)
		}
		if e.reading {
			if enabled(textButton("Copy", outlineButton, &lucide.Clipboard), e.text() != "").Clicked() {
				w.copyText(e.text())
			}
			if e.mayEdit && enabled(textButton(edit, outlineButton, &lucide.Pencil), !e.loading && !w.readOnlyNow(e.object.ConnectionID)).Clicked() {
				ui.After(func() { d.read(true) })
			}
			return
		}
		if textButton("Cancel", outlineButton, nil).Clicked() {
			ui.After(func() { d.read(false) })
		}
		if enabled(textButton("Save", primaryButton, nil), e.changed()).Clicked() {
			ui.After(func() {
				e.save(func(saved bool) {
					if saved {
						d.read(false)
					}
				})
			})
		}
	})
	e.confirm.declare()
	if leave || dismissed || closed {
		if d.asking = e.changed(); !d.asking {
			d.open = false
		}
	}
	d.declareQuestion()
}

// declareQuestion asks before the dialog closes on source that was changed.
func (d *sourceDialog) declareQuestion() {
	if !d.asking {
		return
	}
	cancelID := dialogPart("source dialog changes", "cancel")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Unsaved changes"), icon: &lucide.TriangleAlert, width: 448, focus: cancelID}.declare(func() {
		ui.Wrap(trf("\"%s\" has unsaved changes that will be lost if closed.", d.editor.label)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		cancel = textButton("Cancel", quietButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		ui.Spacer()
		agreed = textButton("Discard", dangerButton, nil).Clicked()
	})
	if agreed {
		d.open = false
	}
	if agreed || cancel || dismissed || closed {
		d.asking = false
	}
}
