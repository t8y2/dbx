package main

import (
	"fmt"
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// transposed shows rows of the grid as columns, a field in each row: a record with many
// fields is read from top to bottom. Its cells are those of the grid, turned.
type transposed struct {
	open bool
	grid datagrid.State
	rows []int // of the grid
}

// transpose turns the selected rows, or goes back.
func (view *resultGrid) transpose() {
	t := &view.turned
	if t.open {
		t.open = false
		return
	}
	view.finish()
	*t = transposed{open: true, rows: view.targetRows()}
	if len(t.rows) == 0 {
		t.rows = []int{0}
	}
}

// finish keeps what is being typed in either grid.
func (view *resultGrid) finish() {
	view.grid.Finish()
	view.turned.grid.Finish()
}

// cell is the cell of the grid a turned one shows.
func (t *transposed) cell(turned datagrid.Cell) datagrid.Cell {
	return datagrid.Cell{Row: t.rows[turned.Column], Column: turned.Row}
}

func (t *transposed) area(turned datagrid.Area) datagrid.Area {
	var area datagrid.Area
	for _, part := range turned {
		for column := part.From.Column; column <= part.To.Column; column++ {
			area = append(area, datagrid.Range{
				From: t.cell(datagrid.Cell{Row: part.From.Row, Column: column}), To: t.cell(datagrid.Cell{Row: part.To.Row, Column: column}),
			})
		}
	}
	return area
}

// step goes to the rows before or after.
func (t *transposed) step(by, rows int) {
	first, last := t.rows[0]+by, t.rows[len(t.rows)-1]+by
	if first < 0 || last >= rows {
		return
	}
	for i := range t.rows {
		t.rows[i] += by
	}
}

func (view *resultGrid) declareTransposed() {
	t, set := &view.turned, &view.set
	// The rows may be fewer since a filter or a refresh.
	for len(t.rows) > 0 && t.rows[len(t.rows)-1] >= set.rows() {
		t.rows = t.rows[:len(t.rows)-1]
	}
	if len(t.rows) == 0 {
		t.open = false
		ui.Canvas().RequestFrame()
		return
	}
	columns := make([]datagrid.Column, len(t.rows))
	for i, row := range t.rows {
		columns[i] = datagrid.Column{Title: strconv.Itoa(view.offset + row + 1), Width: 300}
	}
	style := gridStyle
	style.RowHeight, style.HeaderHeight, style.HeadingWidth = 58, 28, 110
	spec := datagrid.Spec{
		Label: "Transposed rows", Corner: "Column", Columns: columns, Rows: set.width(), Style: style,
		Text: func(cell datagrid.Cell) string { return view.text(t.cell(cell)) },
		Look: func(cell datagrid.Cell) datagrid.Look { return view.look(t.cell(cell)) },
		RowLook: func(row int) datagrid.RowLook {
			column := &view.columns[row]
			return datagrid.RowLook{Heading: column.Title, HeadingNote: column.Subtitle, HeadingNoteColor: column.SubtitleColor, HeadingColor: ink, HeadingBold: true}
		},
		Copy: func(area datagrid.Area) (string, bool) { return view.copy(t.area(area)) },
	}
	if set.editable {
		spec.Editable = func(cell datagrid.Cell) bool { return set.canEdit(t.cell(cell)) }
		spec.EditText = func(cell datagrid.Cell) string { return set.editText(t.cell(cell)) }
		spec.Commit = func(area datagrid.Area, text string) { set.commit(t.area(area), text) }
		spec.Clear = func(area datagrid.Area) { set.clear(t.area(area)) }
		spec.Revert = func(cell datagrid.Cell) { set.revert(t.cell(cell)) }
		spec.Choices = func(cell datagrid.Cell) []string { return view.choices(t.cell(cell)) }
		spec.Choose = func(cell datagrid.Cell, choice int) { view.choose(t.cell(cell), choice) }
		spec.Undo, spec.Redo = set.undoChange, set.redoChange
	}
	ui.Column().Fill().Children(func() {
		ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(barFill).Children(func() {
			ui.Icon(lucide.Rows3).Size(14, 14).Color(mutedInk)
			ui.Text("Transpose Row").FontSize(12).Weight(gfx.WeightMedium)
			label := "Row " + columns[0].Title
			if len(columns) > 1 {
				label = fmt.Sprintf("%d rows", len(columns))
			}
			ui.Text(label).FontSize(12).Color(mutedInk)
			ui.Spacer()
			if stepButton("Previous row", lucide.ChevronLeft, t.rows[0] > 0).Clicked() {
				t.step(-1, set.rows())
			}
			if stepButton("Next row", lucide.ChevronRight, t.rows[len(t.rows)-1]+1 < set.rows()).Clicked() {
				t.step(1, set.rows())
			}
			if iconButton("Close", lucide.X).Clicked() {
				t.open = false
			}
		})
		rule()
		t.grid.Declare(spec).FillWidth().Basis(0).Grow(1)
	})
}
