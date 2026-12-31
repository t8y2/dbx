package main

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type extensionInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	Schema  string `json:"schema"`
	Comment string `json:"comment"`
}

// extensionDialog installs and drops the extensions of a database. It follows
// InstallExtensionDialog.vue.
type extensionDialog struct {
	open                 bool
	at                   target
	loading              bool
	loads                int // tells the reply of the last load from one it replaced
	available, installed []extensionInfo
	schemas              []string
	schema               string // to install into, or that of the server when empty
	busy                 string // the extension that is being installed
}

func (w *workspace) manageExtensions(at target) {
	d := &w.admin.extensions
	*d = extensionDialog{open: true, at: at, loads: d.loads}
	d.load(w)
}

func (d *extensionDialog) load(w *workspace) {
	d.loads++
	d.loading = true
	load, at := d.loads, d.at
	w.background.run(func() func() {
		var found struct{ Available, Installed []extensionInfo }
		var schemas []treeSchema
		err := w.core.call("admin.extensions", at, &found)
		if err == nil {
			err = w.core.call("tree.schemas", at, &schemas)
		}
		return func() {
			if d.loads != load {
				return
			}
			d.loading, d.busy = false, ""
			if err != nil {
				w.reportOperation(err)
				return
			}
			d.available, d.installed = found.Available, found.Installed
			d.schemas = nil
			for _, schema := range schemas {
				d.schemas = append(d.schemas, schema.Name)
			}
			if !slices.Contains(d.schemas, d.schema) {
				d.schema = ""
				if slices.Contains(d.schemas, "public") {
					d.schema = "public"
				}
			}
		}
	})
}

func (d *extensionDialog) changed(w *workspace) {
	d.load(w)
	w.sidebar.extensionsChanged(d.at)
}

func (d *extensionDialog) install(w *workspace, name string) {
	at, schema := d.at, d.schema
	w.background.run(func() func() {
		sql, err := w.core.adminStatement(at, installExtension, name, schema)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.guardChange(at, fromExtensions, sql, func() {
				d.busy = name
				w.background.run(func() func() {
					err := w.core.runStatement(at, sql, name)
					return func() {
						w.historyChanged()
						d.busy = ""
						if err != nil {
							w.reportOperation(err)
							return
						}
						d.changed(w)
					}
				})
			})
		}
	})
}

// drop asks first, which the web client leaves out.
func (d *extensionDialog) drop(w *workspace, name string) {
	at := d.at
	w.changes.ask(w, changeQuestion{
		at: at, source: fromExtensions, subject: name, title: "Drop Extension", action: "Drop Extension",
		message: trf(`Are you sure you want to drop "%s"?`, name),
		write: func() ([]string, error) {
			sql, err := w.core.adminStatement(at, dropExtension, name, "")
			return []string{sql}, err
		},
		done: w.changed(trf(`"%s" dropped`, name), func() { d.changed(w) }),
	})
}

func (d *extensionDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	closeID := dialogPart("extensions", "leave")
	leave := false
	height := min(760, w.height-32) - 137 // without the title and the buttons
	dismissed, closed := dialog{title: tr("Manage Extensions"), width: 768, focus: closeID}.declare(func() {
		ui.Column().FillWidth().Height(height).Gap(12).Children(func() {
			if d.loading && d.available == nil && d.installed == nil {
				declareNotice(tr("Loading..."), mutedInk, true)
				return
			}
			d.declareBar()
			ui.Row().FillWidth().Basis(0).Grow(1).Gap(12).Children(func() {
				d.declareList("Available", "All available extensions are already installed.", d.available, func(e *extensionInfo) {
					button := extensionButton("Install", lucide.Plus, e.Name)
					if enabled(button, d.busy == "").Clicked() {
						ui.After(func() { d.install(w, e.Name) })
					}
				}, func(e *extensionInfo) string { return cmp.Or(e.Comment, e.Version) })
				d.declareList("Installed", "No extensions installed.", d.installed, func(e *extensionInfo) {
					if extensionButton("Drop", lucide.Trash2, e.Name).Clicked() {
						ui.After(func() { d.drop(w, e.Name) })
					}
				}, (*extensionInfo).summary)
			})
		})
	}, func() {
		ui.Spacer()
		leave = textButton(tr("Close"), outlineButton, nil).Hit(closeID, tr("Close")).Clicked()
	})
	if leave || dismissed || closed {
		d.open = false
	}
}

func (e *extensionInfo) summary() string {
	parts := []string{e.Version}
	if e.Schema != "" {
		parts = append(parts, "schema: "+e.Schema)
	}
	if e.Comment != "" {
		parts = append(parts, e.Comment)
	}
	return strings.Join(parts, " - ")
}

func (d *extensionDialog) declareBar() {
	ui.Row().FillWidth().Height(50).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		count := func(name string, number int) {
			ui.Text(tr(name)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			ui.Text(fmt.Sprint(number)).FontSize(12).Color(mutedInk)
		}
		count("Available", len(d.available))
		ui.Text("/").FontSize(12).Color(hairline)
		count("Installed", len(d.installed))
		ui.Spacer()
		formLabel("Schema")
		ui.Select(&d.schema, append([]string{""}, d.schemas...), func(schema string) string { return cmp.Or(schema, tr("Default")) }).
			Label(tr("Schema")).Width(128).Height(32)
	})
}

func extensionButton(label string, icon gfx.Icon, name string) ui.Box {
	button := ui.ButtonBase(tr(label)+" "+name).Height(28).Shrink(0).PadX(10).Gap(4).Radius(6).Border(1, hairline).Background(raised).Items(ui.Center).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	button.Children(func() {
		ui.Icon(icon).Size(12, 12).Color(ink).MarginRight(4)
		ui.Text(tr(label)).FontSize(12.8).Weight(gfx.WeightMedium).Color(ink)
	})
	return button
}

func (d *extensionDialog) declareList(title, empty string, extensions []extensionInfo, button func(*extensionInfo), about func(*extensionInfo) string) {
	ui.Key(title)
	ui.Column().Basis(0).Grow(1).FillHeight().Radius(8).Border(1, hairline).Clip().Children(func() {
		ui.Row().FillWidth().Height(44).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
			ui.Icon(lucide.Package).Size(16, 16).Color(mutedInk)
			ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			ui.Spacer()
			ui.Row().Height(20).PadX(8).Radius(10).Border(1, hairline).Background(paper).Items(ui.Center).Children(func() {
				ui.Text(fmt.Sprint(len(extensions))).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			})
		})
		if len(extensions) == 0 {
			ui.Row().FillWidth().PadX(24).PadY(48).Center().Children(func() { ui.Wrap(tr(empty)).FontSize(14).Color(mutedInk) })
			return
		}
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			for i := range extensions {
				extension := &extensions[i]
				ui.Key(extension.Name)
				row := ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(12).Items(ui.Center).
					Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
				if i < len(extensions)-1 {
					row.PadBottom(11).DrawOver(drawLowerEdge)
				}
				row.Children(func() {
					ui.Column().Basis(0).Grow(1).Children(func() {
						ui.Text(extension.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
						ui.Wrap(about(extension)).FontSize(12).LineHeight(16).Color(mutedInk).MaxLines(2).FillWidth()
					})
					button(extension)
				})
			}
		})
	})
}

// extensionsChanged lists the extensions of a database again when they are open.
func (s *sidebar) extensionsChanged(at target) {
	for _, root := range s.contents.roots {
		if database := root.find(databaseNode, at.Database); root.at.ConnectionID == at.ConnectionID && database != nil {
			if extensions := database.find(extensionsNode, "Extensions"); extensions != nil && extensions.loaded {
				s.contents.refresh(extensions)
				s.stale = true
			}
		}
	}
}
