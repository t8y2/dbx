package main

import (
	"encoding/json"
	"io"
	"slices"

	"github.com/vivaui/viva/ui/datagrid"
)

// trace writes the state of the active tab's result grid as JSON lines, one for each change, for a
// test that drives the window from outside and compares it with the web grid. A nil
// trace writes nothing.
type trace struct {
	out  *json.Encoder
	last string
}

func newTrace(out io.Writer) *trace {
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	return &trace{out: encoder}
}

type tracedCell struct {
	Row    int     `json:"row"`
	Column int     `json:"column"`
	Value  *string `json:"value"` // null is SQL NULL
}

type tracedState struct {
	Rows, Columns int
	Editable      bool
	SQL           string
	Selection     []int // first row, first column, last row, last column
	Anchor, Focus []int
	Editing       []int
	EditorText    string
	Drafts        []tracedCell
	Added         [][]*string
	Scroll        [2]float32 // across, down
	Origin        [2]float32 // where cell 0,0 is or would be
	Widths        []float32
	Pending       int
	Tabs          []string // as the tab bar shows them
	Active        string

	Tree       []tracedRow
	TreeScroll float32
}

func (t *trace) record(w *workspace) {
	if t == nil || w.tab() == nil {
		return
	}
	pane := &w.tab().results
	view := &pane.grid
	set := &view.set
	state := tracedState{
		Rows: set.rows(), Columns: len(set.result.Columns), Editable: set.editable, SQL: pane.executed,
		Scroll: [2]float32{view.grid.Scroll.OffsetX, view.grid.Scroll.Offset}, Pending: set.pending(),
	}
	state.Active = w.tab().fullTitle()
	for _, tab := range w.shownTabs() {
		state.Tabs = append(state.Tabs, tab.fullTitle())
	}
	if selected, ok := view.grid.Selection.Range(); ok {
		state.Selection = []int{selected.From.Row, selected.From.Column, selected.To.Row, selected.To.Column}
		anchor, focus := view.grid.Selection.Anchor(), view.grid.Selection.Focus()
		state.Anchor, state.Focus = []int{anchor.Row, anchor.Column}, []int{focus.Row, focus.Column}
	}
	if cell, ok := view.grid.Editing(); ok {
		state.Editing, state.EditorText = []int{cell.Row, cell.Column}, view.grid.EditedText()
	}
	for cell, draft := range set.drafts.cells {
		state.Drafts = append(state.Drafts, tracedCell{cell.Row, cell.Column, tracedValue(draft)})
	}
	slices.SortFunc(state.Drafts, func(a, b tracedCell) int {
		if a.Row != b.Row {
			return a.Row - b.Row
		}
		return a.Column - b.Column
	})
	for _, added := range set.drafts.added {
		var values []*string
		for _, v := range added.values {
			values = append(values, tracedValue(v))
		}
		state.Added = append(state.Added, values)
	}
	for _, column := range view.columns {
		state.Widths = append(state.Widths, column.Width)
	}
	for row := range set.rows() {
		if rect, ok := view.grid.CellRect(datagrid.Cell{Row: row, Column: 0}); ok {
			state.Origin = [2]float32{rect.X + state.Scroll[0], rect.Y + state.Scroll[1] - float32(row)*rect.Height}
			break
		}
	}
	state.Tree = w.sidebar.traced()
	if w.sidebar.tree.Scroll != nil {
		state.TreeScroll = w.sidebar.tree.Scroll.Offset
	}
	data, err := json.Marshal(state)
	if err != nil || string(data) == t.last {
		return
	}
	t.last = string(data)
	_ = t.out.Encode(state)
}

func tracedValue(v value) *string {
	if v.kind == nullValue {
		return nil
	}
	return &v.text
}
