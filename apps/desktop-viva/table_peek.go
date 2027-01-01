package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tablePeek shows the columns of a table without opening anything that could change them:
// TableStructurePeekDialog.vue.
type tablePeek struct {
	table   *treeNode
	columns []treeColumn
	loading bool
	failure string
	find    string
}

func (w *workspace) peekTable(n *treeNode) {
	p := &w.tableForms.peek
	*p = tablePeek{table: n, loading: true}
	w.background.run(func() func() {
		var columns []treeColumn
		err := w.core.call("tree.columns", n.request(), &columns)
		return func() {
			if p.table != n {
				return
			}
			p.columns, p.loading = columns, false
			if err != nil {
				p.failure = said(err.Error())
			}
		}
	})
}

func (p *tablePeek) declare(w *workspace) {
	if p.table == nil {
		return
	}
	name := p.table.object.Name
	if schema := p.table.at.Schema; schema != "" {
		name = schema + "." + name
	}
	title := trf("Structure: %s", name)
	if comment := strings.Join(strings.Fields(p.table.comment), " "); comment != "" {
		title += " — " + comment
	}
	ui.Key("table peek")
	done := false
	dismissed, closed := dialog{title: title, width: 760, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			search := tr("Search columns...")
			ui.TextField(&p.find, search, search).Icon(lucide.Search).FillWidth().Height(32).AutoFocus()
			switch {
			case p.loading:
				ui.Row().FillWidth().Height(120).Items(ui.Center).Justify(ui.Center).Children(func() { ui.Spinner().Size(16, 16) })
			case p.failure != "":
				ui.Wrap(p.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth()
			default:
				p.declareColumns(w)
			}
		})
	}, func() {
		ui.Spacer()
		done = textButton(tr("Close"), outlineButton, nil).Clicked()
	})
	if done || dismissed || closed {
		p.table = nil
	}
}

// peekShares are the widths of the columns of the list.
var peekShares = []float32{3, 2.4, 1, 2.2, 3}

func (p *tablePeek) declareColumns(w *workspace) {
	line := func(key, copies bool, ink gfx.Color, cells ...string) {
		ui.Row().FillWidth().MinHeight(28).PadX(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			for i, cell := range cells {
				ui.KeyInt(i)
				box := ui.Row()
				if copies && cell != "" {
					box = ui.ButtonBase(cell).Justify(ui.Start).Radius(4).Hover(ui.Look{}.Background(accent)).Tooltip(tr("Copy"))
				}
				box.Basis(0).Grow(peekShares[i]).MinWidth(0).Height(24).PadX(4).Items(ui.Center).Gap(4).Children(func() {
					if key && i == 0 {
						ui.Icon(lucide.KeyRound).Size(12, 12).Shrink(0).Color(amber500)
					}
					ui.Text(cell).FontSize(12).Color(ink).Ellipsis()
				})
				if copies && box.Clicked() {
					ui.After(func() { w.copyText(cell) })
				}
			}
		})
	}
	find := strings.ToLower(strings.TrimSpace(p.find))
	shown := 0
	line(false, false, mutedInk, tr("Name"), tr("Type"), tr("Nullable"), tr("Default"), tr("Comment"))
	ui.Scroll().FillWidth().MaxHeight(360).Children(func() {
		for i, column := range p.columns {
			if find != "" && !strings.Contains(strings.ToLower(column.Name+"\n"+column.DataType+"\n"+column.Comment), find) {
				continue
			}
			shown++
			ui.KeyInt(i)
			nullable := tr("No")
			if column.Nullable {
				nullable = tr("Yes")
			}
			line(column.PrimaryKey, true, ink, column.Name, column.DataType, nullable, column.Default, column.Comment)
		}
		if shown == 0 {
			ui.Text(tr("No columns")).FontSize(12).Color(mutedInk).Margin(12)
		}
	})
}
