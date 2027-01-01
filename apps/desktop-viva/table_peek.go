package main

import (
	"slices"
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
	sort    int  // 1 + the column the list is sorted by, or 0
	down    bool // from the last to the first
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
				p.declareColumns(360, false, func(box ui.Box, cell string) {
					if box.Tooltip(tr("Copy")); box.Clicked() {
						ui.After(func() { w.copyText(cell) })
					}
				})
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

// declareColumns lists the columns that the search finds, in a list of at most height, or
// one that takes the room there is when that is 0. press is told of each cell that can be
// used. sortable makes the headings sort.
func (p *tablePeek) declareColumns(height float32, sortable bool, press func(box ui.Box, cell string)) {
	line := func(key bool, ink gfx.Color, cells ...string) {
		ui.Row().FillWidth().MinHeight(28).Shrink(0).PadX(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			for i, cell := range cells {
				ui.KeyInt(i)
				// Each cell is the same kind of box, or they would not line up.
				shown, color := cell, ink
				if cell == "" {
					shown, color = "—", mutedInk.WithAlpha(0.6)
				}
				box := ui.ButtonBase(shown).Justify(ui.Start).Radius(4)
				if cell != "" {
					box.Hover(ui.Look{}.Background(accent))
				}
				box.Basis(0).Grow(peekShares[i]).MinWidth(0).Height(24).PadX(4).Items(ui.Center).Gap(4).Children(func() {
					if key && i == 0 {
						ui.Icon(lucide.KeyRound).Size(12, 12).Shrink(0).Color(amber500)
					}
					ui.Text(shown).FontSize(12).Color(color).Ellipsis()
				})
				if cell != "" {
					press(box, cell)
				}
			}
		})
	}
	ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		for i, heading := range []string{"Name", "Type", "Nullable", "Default", "Comment"} {
			ui.KeyInt(i)
			box, sorted := ui.Row(), false
			if sortable {
				box = ui.ButtonBase(tr(heading)).Justify(ui.Start).Radius(4).Hover(ui.Look{}.Background(accent))
				sorted = p.sort == i+1
			}
			box.Basis(0).Grow(peekShares[i]).MinWidth(0).Height(24).PadX(4).Gap(4).Items(ui.Center).Children(func() {
				ui.Text(tr(heading)).FontSize(12).Color(mutedInk).Ellipsis()
				if sorted {
					arrow := lucide.ArrowUp
					if p.down {
						arrow = lucide.ArrowDown
					}
					ui.Icon(arrow).Size(12, 12).Shrink(0).Color(mutedInk)
				}
			})
			if sortable && box.Clicked() {
				ui.After(func() { p.sortBy(i + 1) })
			}
		}
	})
	scroll := ui.Scroll().FillWidth()
	if height > 0 {
		scroll.MaxHeight(height)
	} else {
		scroll.Basis(0).Grow(1)
	}
	scroll.Children(func() {
		shown := p.shown()
		for _, i := range shown {
			column := p.columns[i]
			ui.KeyInt(i)
			line(column.PrimaryKey, ink, column.Name, column.DataType, yesNo(column.Nullable), column.Default, column.Comment)
		}
		if len(shown) == 0 {
			ui.Text(tr("No columns")).FontSize(12).Color(mutedInk).Margin(12)
		}
	})
}

func yesNo(yes bool) string {
	if yes {
		return tr("Yes")
	}
	return tr("No")
}

// sortBy sorts by a column, then the other way round, and then not at all.
func (p *tablePeek) sortBy(column int) {
	switch {
	case p.sort != column:
		p.sort, p.down = column, false
	case !p.down:
		p.down = true
	default:
		p.sort, p.down = 0, false
	}
}

// shown are the places of the columns that the search finds, in the order of the list.
func (p *tablePeek) shown() []int {
	find := strings.ToLower(strings.TrimSpace(p.find))
	var places []int
	for i, column := range p.columns {
		if find == "" || strings.Contains(strings.ToLower(column.Name+"\n"+column.DataType+"\n"+column.Comment), find) {
			places = append(places, i)
		}
	}
	if p.sort > 0 {
		text := func(i int) string {
			c := p.columns[i]
			return [...]string{c.Name, c.DataType, yesNo(c.Nullable), c.Default, c.Comment}[p.sort-1]
		}
		slices.SortStableFunc(places, func(a, b int) int {
			order := compareNatural(text(a), text(b))
			if p.down {
				return -order
			}
			return order
		})
	}
	return places
}
