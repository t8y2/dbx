package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// writtenTable is a table as the script of tables.rs takes it.
type writtenTable struct {
	target
	Name      string     `json:"name"`
	Kind      objectKind `json:"kind"`
	TableType string     `json:"tableType,omitempty"`
	Comment   string     `json:"comment,omitempty"`
	Target    string     `json:"target,omitempty"` // the name of a copy
}

func writtenTables(nodes []*treeNode) []writtenTable {
	tables := make([]writtenTable, len(nodes))
	for i, n := range nodes {
		tables[i] = writtenTable{target: n.at, Name: n.object.Name, Kind: n.object.Kind, TableType: n.object.TableType, Comment: n.object.Comment}
	}
	return tables
}

// editorSettings are the settings of the editor as a script of the web client takes them.
func (w *workspace) editorSettings() any {
	if settings := w.settings.stored.Editor; len(settings) > 0 && string(settings) != "null" {
		return settings
	}
	return struct{}{}
}

// writeTables has the web client's code write something about tables of one connection, and
// hands it to then, or why it could not.
func writeTables[R any](w *workspace, action string, tables []writtenTable, more map[string]any, then func(R, error)) {
	settings := w.editorSettings()
	w.background.run(func() func() {
		request := map[string]any{"connectionId": tables[0].ConnectionID, "action": action, "tables": tables, "settings": settings}
		for name, value := range more {
			request[name] = value
		}
		var reply R
		err := w.core.call("tables.write", request, &reply)
		return func() { then(reply, err) }
	})
}

// generatedSQL is statements to start from, with the key columns of which rows would be
// alike.
type generatedSQL struct {
	SQL       string   `json:"sql"`
	Conflicts []string `json:"conflicts"`
}

const ddlStatement = "DDL"

// generateSQL writes a statement for each of the tables, into a new tab or the clipboard.
func (w *workspace) generateSQL(nodes []*treeNode, statement string, rows int, copied bool) {
	action := "template"
	if statement == ddlStatement {
		action = "ddl"
	}
	writeTables(w, action, writtenTables(nodes), map[string]any{"kind": statement, "rows": rows}, func(generated generatedSQL, err error) {
		switch {
		case err != nil:
			w.reportOperation(err)
			return
		case strings.TrimSpace(generated.SQL) == "":
			return
		case copied:
			w.copyText(generated.SQL)
			return
		}
		if len(generated.Conflicts) > 0 {
			w.toaster.Show(trf("Heads up: primary key column(s) %s cannot hold %d distinct values; some INSERT statements will conflict on execution. Adjust the values or the row count.",
				strings.Join(generated.Conflicts, ", "), rows), "", ui.ToastDefault)
		}
		title := ""
		if len(nodes) > 1 || statement == ddlStatement {
			title = statement + " - " + objectNames(nodes)
		}
		tab := w.openQuery(title, nodes[0].at, generated.SQL)
		tab.saved = "" // nobody has it yet
	})
}

func objectNames(nodes []*treeNode) string {
	names := make([]string, len(nodes))
	for i, n := range nodes {
		names[i] = n.object.Name
	}
	return strings.Join(names, ", ")
}

// statementItems are the entries of the sidebar's menu that write statements for a table.
func (s *sidebar) statementItems(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	rowed, tables := s.several(n, hasRows), s.several(n, isTable)
	for _, copied := range []bool{false, true} {
		name := tr("Generate SQL")
		if copied {
			name = tr("Copy generated SQL")
		}
		item := func(statement string, icon gfx.Icon, nodes []*treeNode) {
			if menu.Item(name + " · " + statement).Icon(icon).Clicked() {
				ui.After(func() { w.generateSQL(nodes, statement, 1, copied) })
			}
		}
		item("SELECT", lucide.SquareTerminal, rowed)
		if n.of == tableKind {
			item("INSERT", lucide.FilePlus, tables)
			if !copied && menu.Item(name+" · INSERT (N)…").Icon(lucide.ListPlus).Clicked() {
				ui.After(func() { w.tableForms.inserts = insertCount{nodes: tables, rows: "1"} })
			}
			item("UPDATE", lucide.SquarePen, tables)
			item("DELETE", lucide.ListX, tables)
		}
		item(ddlStatement, lucide.FileCode, rowed)
	}
}

// insertCount asks how many INSERT statements to write for each table.
type insertCount struct {
	nodes []*treeNode
	rows  string // as typed
}

const mostInserts = 1000

func (f *insertCount) declare(w *workspace) {
	if f.nodes == nil {
		return
	}
	ui.Key("insert rows")
	cancel, agreed := false, false
	rows := typedNumber(f.rows, 0, mostInserts, 0)
	dismissed, closed := dialog{title: tr("Generate INSERT Rows"), width: 420, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			ui.Wrap(tr("Generates the given number of INSERT template rows for each selected table; placeholder values are numbered per row when more than one row is generated.")).
				FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			formLabel("Row count")
			agreed = ui.TextField(&f.rows, tr("Row count"), "", ui.SelectAllOnFocus()).Width(160).Height(32).AutoFocus().Submitted()
			if f.rows != "" && rows < 1 {
				ui.Text(trf("Enter an integer between 1 and %d", mostInserts)).FontSize(14).Color(danger)
			}
			smallText(trf("Up to %d rows", mostInserts))
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Generate"), primaryButton, nil), rows > 0).Clicked() || agreed
	})
	switch {
	case agreed && rows > 0:
		nodes := f.nodes
		*f = insertCount{}
		ui.After(func() { w.generateSQL(nodes, "INSERT", rows, false) })
	case cancel || dismissed || closed:
		*f = insertCount{}
	}
}

// structureLabels are the words of a structure that is copied as a table.
func structureLabels() map[string]string {
	return map[string]string{
		"structureDocTable": tr("Table"), "structureDocColumn": tr("Column"), "structureDocType": tr("Type"),
		"structureDocPrimaryKey": tr("Primary Key"), "structureDocNullable": trIn("contextMenu.structureDocNullable", "Nullable"),
		"structureDocDefault": tr("Default"), "structureDocComment": tr("Comment"), "structureDocYes": tr("Yes"), "structureDocNo": tr("No"),
	}
}

// copyItems are the entries under Copy for a table.
func (s *sidebar) copyItems(menu *ui.MenuItems, n *treeNode) {
	w, nodes := s.workspace, s.several(n, hasRows)
	if menu.Item(tr("Copy Name · Copy Qualified Name")).Icon(lucide.Copy).Clicked() {
		ui.After(func() {
			writeTables(w, "names", writtenTables(nodes), nil, func(names []*string, err error) {
				lines := make([]string, len(names))
				for i, name := range names {
					if name == nil {
						err = fmt.Errorf("Cannot resolve a qualified name for %s.", nodes[i].object.Name)
						break
					}
					lines[i] = *name
				}
				if err != nil {
					w.reportOperation(err)
					return
				}
				w.copyText(strings.Join(lines, "\n"))
			})
		})
	}
	structure := func(name, format string) {
		if menu.Item(tr("Copy Structure As · " + name)).Icon(lucide.Clipboard).Clicked() {
			ui.After(func() {
				writeTables(w, "document", writtenTables(nodes), map[string]any{"format": format, "labels": structureLabels()}, func(text string, err error) {
					if err != nil {
						w.reportOperation(err)
						return
					}
					w.copyText(text)
				})
			})
		}
	}
	structure("TSV (for Excel)", "tsv")
	structure("Markdown Table", "markdown")
	s.cloneItems(menu, n)
}

// tableForms are the dialogs of the menus of tables.
type tableForms struct {
	inserts   insertCount
	structure structureExport
	clone     tableClone
	peek      tablePeek
	model     modelDialog
}

func (f *tableForms) declare(w *workspace) {
	f.inserts.declare(w)
	f.structure.declare(w)
	f.clone.declare(w)
	f.peek.declare(w)
	f.model.declare(w)
}
