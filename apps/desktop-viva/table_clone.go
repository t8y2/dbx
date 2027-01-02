package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tableClone asks for the names of copies and what goes into them. Cloning a table and
// pasting tables that were copied in the tree are the same question.
type tableClone struct {
	open   bool
	pasted bool
	mode   cloneMode
	tables []writtenTable // Target is the name as typed
}

type cloneMode string

const (
	structureAndRows cloneMode = "structure-and-data"
	structureAlone   cloneMode = "structure-only"
	rowsAlone        cloneMode = "data-only"
)

// clonedTable has the statements that copy one table. One of them can be empty.
type clonedTable struct {
	Name   string `json:"name"`
	Create string `json:"create"`
	Fill   string `json:"fill"`
}

// copyNews is how far copies are; see CopyNews in tables.rs.
type copyNews struct {
	State   string `json:"state"`
	Name    string `json:"name"`
	Rows    *int   `json:"rows"`
	Error   string `json:"error"`
	Created bool   `json:"created"`
}

func copiedTables(nodes []*treeNode) []writtenTable {
	tables := writtenTables(nodes)
	for i := range tables {
		tables[i].Target = tables[i].Name + "_copy"
	}
	return tables
}

func (w *workspace) cloneTables(tables []writtenTable, pasted bool) {
	w.tableForms.clone = tableClone{open: true, pasted: pasted, mode: structureAndRows, tables: slices.Clone(tables)}
}

func (c *tableClone) named() bool {
	return !slices.ContainsFunc(c.tables, func(table writtenTable) bool { return strings.TrimSpace(table.Target) == "" })
}

func (c *tableClone) declare(w *workspace) {
	if !c.open {
		return
	}
	title := "Clone as New Table"
	switch {
	case c.pasted && len(c.tables) > 1:
		title = "Paste Tables"
	case c.pasted:
		title = "Paste Table"
	}
	ui.Key("clone table")
	cancel, agreed := false, false
	dismissed, closed := dialog{name: "clone table", title: tr(title), width: 500, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Row().FillWidth().Gap(12).Children(func() {
				for _, mode := range []struct {
					is    cloneMode
					label string
				}{{structureAndRows, "Structure and Data"}, {structureAlone, "Structure Only"}, {rowsAlone, "Data Only"}} {
					ui.Key(string(mode.is))
					radioLine(&c.mode, mode.is, mode.label, 14, func() ui.Box { return ui.Text(tr(mode.label)).FontSize(14).LineHeight(20).Color(ink) })
				}
			})
			ui.Scroll().FillWidth().MaxHeight(256).Gap(8).Children(func() {
				for i := range c.tables {
					ui.KeyInt(i)
					ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
						ui.Text(c.tables[i].Name).FontSize(14).Color(mutedInk).Ellipsis().Width(150).Shrink(0)
						ui.Text("→").FontSize(12).Color(mutedInk)
						field := ui.TextField(&c.tables[i].Target, tr("New table name"), tr("New table name"), ui.SelectAllOnFocus()).Basis(0).Grow(1).Height(32)
						if i == 0 {
							field.AutoFocus()
						}
						agreed = field.Submitted() || agreed
					})
				}
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Confirm"), primaryButton, nil), c.named()).Clicked() || agreed
	})
	switch {
	case agreed && c.named():
		c.open = false
		mode, tables := c.mode, c.tables
		ui.After(func() { w.copyTables(tables, mode) })
	case cancel || dismissed || closed:
		c.open = false
	}
}

// copyTables writes the statements of the copies, asks where a production or a read-only
// connection wants that, and runs them in the background.
func (w *workspace) copyTables(tables []writtenTable, mode cloneMode) {
	for i := range tables {
		tables[i].Target = strings.TrimSpace(tables[i].Target)
	}
	writeTables(w, "clone", tables, map[string]any{"mode": mode}, func(copies []clonedTable, err error) {
		if err != nil {
			w.reportOperation(err)
			return
		}
		var all []string
		for i := range copies {
			copies[i].Name = tables[i].Target
			for _, sql := range []string{copies[i].Create, copies[i].Fill} {
				if sql != "" {
					all = append(all, sql)
				}
			}
		}
		at := tables[0].target
		w.guardChange(at, fromSidebar, strings.Join(all, "\n"), func() { w.runCopies(at, copies) })
	})
}

func (w *workspace) runCopies(at target, copies []clonedTable) {
	task := &backgroundTask{icon: lucide.LoaderCircle, spins: true, title: tr("Copy tables")}
	if len(copies) == 1 {
		task.title = trf("Copy table: %s", copies[0].Name)
	}
	request := struct {
		target
		Copies []clonedTable `json:"copies"`
	}{at, copies}
	copied, created, failures := []string{}, false, []string{}
	runTask(w, task, "tables.copy", request, func(news copyNews) {
		switch news.State {
		case "creating", "filling":
			task.object = news.Name
			task.share = float32(len(copied)+len(failures)) / float32(len(copies))
		case "copied":
			copied = append(copied, news.Name)
			task.counts = fmt.Sprintf("%d / %d", len(copied), len(copies))
			if news.Rows != nil {
				task.counts += " · " + trf("%s rows", grouped(*news.Rows))
			}
		case "failed":
			failures = append(failures, news.Name+": "+said(news.Error))
			created = created || news.Created
		}
	}, func() {
		task.object = ""
		if len(failures) > 0 {
			task.detail = func() { ui.Wrap(strings.Join(failures, "\n")).FontSize(12).LineHeight(16).Color(danger).FillWidth() }
		}
		if task.state == taskDone && len(copied) == 0 && len(failures) > 0 {
			task.state, task.failure = taskFailed, failures[0] // the core only tells of each
		}
		w.historyChanged()
		if len(copied) > 0 || created {
			w.metadata.forget(at.ConnectionID)
			w.sidebar.schemaChanged(at)
			for _, name := range copied {
				w.rowsImported(at, name) // it was there before when only rows were copied
			}
		}
		switch {
		case task.state == taskFailed:
			w.reportOperation(fmt.Errorf("%s", task.failure))
		case task.state == taskCancelled:
		case len(failures) > 0:
			w.toaster.Show(trf("Pasted %d tables, %d failed", len(copied), len(failures)), failures[0], ui.ToastError)
		case len(copied) == 1:
			w.toast(trf(`Table cloned as "%s"`, copied[0]))
		default:
			w.toast(trf("Successfully pasted %d tables", len(copied)))
		}
	})
}

// cloneItems copy tables in the tree and paste them.
func (s *sidebar) cloneItems(menu *ui.MenuItems, n *treeNode) {
	if n.of != tableKind {
		return
	}
	if menu.Item(tr("Copy Table")).Icon(lucide.Copy).Clicked() {
		ui.After(func() {
			nodes := s.several(n, isTable)
			s.copied = copiedTables(nodes)
			s.workspace.copyText(strings.ReplaceAll(objectNames(nodes), ", ", ","))
		})
	}
	s.pasteItem(menu, n, lucide.Clipboard)
}

// pasteItem offers to paste what was copied: beside itself as copies, and elsewhere with a
// transfer.
func (s *sidebar) pasteItem(menu *ui.MenuItems, n *treeNode, icon gfx.Icon) {
	if _, view := s.copiedView(); view || len(s.copied) == 0 {
		return
	}
	w, tables := s.workspace, s.copied
	from := tables[0].target
	apart := slices.ContainsFunc(tables, func(table writtenTable) bool { return table.target != from })
	here := !apart && from == n.at
	if !here && (apart || w.connection(from.ConnectionID) == nil || !w.connection(from.ConnectionID).hasTables()) {
		return
	}
	if menu.Item(tr("Paste Table")).Icon(icon).Clicked() {
		ui.After(func() {
			if here {
				w.cloneTables(tables, true)
				return
			}
			names := make([]string, len(tables))
			for i, table := range tables {
				names[i] = table.Name
			}
			w.transferFrom(from, names...)
			w.dataTransfer.goTo(w, n.at)
		})
	}
}
