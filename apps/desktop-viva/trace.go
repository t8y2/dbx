package main

import (
	"encoding/json"
	"io"
	"maps"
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
	Deleted       []int
	Order         []int    // places in the result of the rows shown, when they are not all of them in order
	Area          [][4]int // what is selected: first row, first column, last row, last column
	Problem       string
	View          paneView
	Tabs          []string // as the tab bar shows them
	Active        string

	Tree       []tracedRow
	TreeScroll float32
}

func (t *trace) record(w *workspace) {
	if t == nil {
		return
	}
	tab := w.tab()
	if page, ok := w.page().(*documentsPage); ok {
		tab = page.rows
	}
	if tab == nil || tab.results.current() == nil {
		t.write(tracedTabs(w))
		return
	}
	pane := &tab.results
	current := pane.current()
	if pane.loading {
		return
	}
	view := &current.grid
	set := &view.set
	state := tracedTabs(w)
	state = tracedState{
		Tabs: state.Tabs, Active: state.Active, Tree: state.Tree, TreeScroll: state.TreeScroll,
		Rows: set.rows(), Columns: len(set.result.Columns), Editable: set.editable, SQL: current.ExecutedSQL,
		Scroll: [2]float32{view.grid.Scroll.OffsetX, view.grid.Scroll.Offset}, Pending: set.pending(),
	}
	if selected, ok := view.grid.Selection.Range(); ok {
		state.Selection = []int{selected.From.Row, selected.From.Column, selected.To.Row, selected.To.Column}
		anchor, focus := view.grid.Selection.Anchor(), view.grid.Selection.Focus()
		state.Anchor, state.Focus = []int{anchor.Row, anchor.Column}, []int{focus.Row, focus.Column}
	}
	for _, r := range view.grid.Selection.Area() {
		state.Area = append(state.Area, [4]int{r.From.Row, r.From.Column, r.To.Row, r.To.Column})
	}
	if len(state.Area) > 100 {
		state.Area = state.Area[:100]
	}
	state.Deleted, state.Order = slices.Sorted(maps.Keys(set.drafts.deleted)), set.order
	state.Problem, state.View = pane.problem.message, pane.view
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
	state.Origin = view.origin()
	t.write(state)
}

// tracedTabs is the state without that of a grid.
func tracedTabs(w *workspace) (state tracedState) {
	if page := w.page(); page != nil {
		state.Active = fullTitle(page)
	}
	for _, tab := range w.shownTabs() {
		state.Tabs = append(state.Tabs, fullTitle(tab))
	}
	state.Tree = w.sidebar.traced()
	if w.sidebar.tree.Scroll != nil {
		state.TreeScroll = w.sidebar.tree.Scroll.Offset
	}
	return state
}

func (t *trace) write(state tracedState) {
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

// origin is where the first cell is, or would be if it were not scrolled away.
func (view *resultGrid) origin() [2]float32 {
	scroll := &view.grid.Scroll
	for row := range view.set.rows() {
		var left float32
		for column := range view.columns {
			if rect, ok := view.grid.CellRect(datagrid.Cell{Row: row, Column: column}); ok {
				return [2]float32{rect.X + scroll.OffsetX - left, rect.Y + scroll.Offset - float32(row)*rect.Height}
			}
			left += view.columns[column].Width
		}
	}
	return [2]float32{}
}
