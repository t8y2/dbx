package main

import (
	"math"
	"sort"
	"unicode/utf16"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"
)

// gridFace is Geist with digits of one width, so numbers line up between rows.
var gridFace = gfx.FontFamily("Geist Tabular")

// The look of the DBX web grid: --data-grid-* in DataGrid.vue.
var (
	gridStyle  datagrid.Style
	typeColors map[typeKind]gfx.Color

	editedFill, editedSelected        gfx.Color
	editedHeading, editedInk          gfx.Color
	addedFill, addedHeading, addedInk gfx.Color
)

var _ = themed(func(pick shades) {
	gridStyle = datagrid.Style{
		RowHeight: 26, HeadingWidth: 48, CellPadding: 12, FontSize: 13, SubtitleSize: 11, Ellipsis: "...",
		Background: paper, Line: hairline, Text: ink, Muted: mutedInk, Outline: primaryInk, EditLine: primaryInk,
		Stripe:    pick(gfx.RGB(242, 242, 242), gfx.RGB(40, 40, 43)),
		Header:    pick(gfx.RGB(239, 239, 239), gfx.RGB(32, 32, 34)),
		ActiveRow: pick(gfx.RGB(219, 234, 254), gfx.RGB(27, 46, 70)),
		Hover:     pick(gfx.RGB(250, 250, 250), gfx.RGB(46, 47, 51)),
		Selected:  pick(gfx.RGB(196, 219, 255), gfx.RGB(30, 64, 96)),
		Thumb:     pick(gfx.RGB(181, 181, 181), gfx.RGB(78, 78, 81)),
		Face:      gridFace, Bars: components.ScrollBarStyle{Size: 10, Inset: 3},
	}
	editedFill = pick(gfx.RGBA(240, 177, 0, 0.1), gfx.RGB(94, 75, 26))
	editedSelected = pick(gfx.RGB(225, 219, 204), gfx.RGB(76, 66, 38))
	editedHeading = pick(gfx.RGB(255, 241, 226), gfx.RGB(48, 41, 28))
	editedInk = pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 210, 48))
	addedFill = pick(gfx.RGB(237, 248, 242), gfx.RGB(19, 37, 33))
	addedHeading = pick(gfx.RGB(227, 245, 235), gfx.RGB(33, 45, 40))
	addedInk = pick(gfx.RGB(0, 122, 85), gfx.RGB(94, 233, 181))
	typeColors = map[typeKind]gfx.Color{
		unknownType:    mutedInk,
		integerType:    pick(gfx.RGB(0x1d, 0x4e, 0xd8), gfx.RGB(0x93, 0xc5, 0xfd)),
		numericType:    pick(gfx.RGB(0x0e, 0x74, 0x90), gfx.RGB(0x67, 0xe8, 0xf9)),
		stringType:     pick(gfx.RGB(0x16, 0x65, 0x34), gfx.RGB(0x86, 0xef, 0xac)),
		booleanType:    pick(gfx.RGB(0xc2, 0x41, 0x0c), gfx.RGB(0xfd, 0xba, 0x74)),
		temporalType:   pick(gfx.RGB(0x7e, 0x22, 0xce), gfx.RGB(0xd8, 0xb4, 0xfe)),
		structuredType: pick(gfx.RGB(0xbe, 0x18, 0x5d), gfx.RGB(0xf9, 0xa8, 0xd4)),
		identifierType: pick(gfx.RGB(0x92, 0x40, 0x0e), gfx.RGB(0xfc, 0xd3, 0x4d)),
		binaryType:     pick(gfx.RGB(0xb9, 0x1c, 0x1c), gfx.RGB(0xfc, 0xa5, 0xa5)),
		spatialType:    pick(gfx.RGB(0x04, 0x78, 0x57), gfx.RGB(0x6e, 0xe7, 0xb7)),
	}
})

// resultGrid shows a resultSet in a datagrid.
type resultGrid struct {
	set          resultSet
	databaseType string
	grid         datagrid.State
	columns      []datagrid.Column
	measured     bool // columns are sized for the result and its metadata
	themed       int  // the themeRevision whose colors the columns have
	extract      func(columns []string, rows [][]value) (string, error)
	failed       func(error)
	// copied is the last copy: a paste of the same text takes its values.
	copied struct {
		text string
		rows [][]value
	}
}

func (view *resultGrid) show(result queryResult) {
	view.set = resultSet{result: result}
	view.grid = datagrid.State{}
	view.measured = false
}

func (view *resultGrid) describe(source resultSource) {
	view.set.describe(source)
	view.measured = false
}

func (view *resultGrid) declare() ui.Box {
	if !view.measured || view.themed != themeRevision {
		view.columns, view.measured, view.themed = view.layout(ui.Canvas()), true, themeRevision
	}
	set := &view.set
	style := gridStyle
	style.HeaderHeight = 41.2
	for _, column := range view.columns {
		if column.Note != "" {
			style.HeaderHeight = 54.4
		}
	}
	spec := datagrid.Spec{
		Label: "Query results", Columns: view.columns, Rows: set.rows(), Style: style,
		Text: view.text, Look: view.look, RowLook: view.rowLook, Copy: view.copy,
	}
	if set.editable {
		spec.Editable, spec.EditText, spec.Commit = set.canEdit, set.editText, set.commit
		spec.Paste, spec.Clear, spec.Revert = view.paste, set.clear, set.revert
		spec.Undo, spec.Redo = set.undoChange, set.redoChange
		spec.Below = view.addRow
	}
	return view.grid.Declare(spec)
}

func (view *resultGrid) copy(area datagrid.Range) (string, bool) {
	names, rows := view.set.block(area)
	text, err := view.extract(names, rows)
	if err != nil {
		view.failed(err)
		return "", false
	}
	view.copied.text, view.copied.rows = text, rows
	return text, true
}

func (view *resultGrid) paste(area datagrid.Range, text string) {
	if view.copied.rows != nil && text == view.copied.text {
		view.set.paste(area, copiedFields(view.copied.rows))
		return
	}
	view.set.paste(area, fieldsOf(text))
}

// addRow adds a row for Down on the last one and edits its first cell.
func (view *resultGrid) addRow() {
	row := view.set.addRow()
	for column := range view.columns {
		if cell := (datagrid.Cell{Row: row, Column: column}); view.set.canEdit(cell) {
			view.grid.Edit(cell)
			return
		}
	}
}

// placeholder is the default the database gives a cell of an added row that was left
// empty.
func (view *resultGrid) placeholder(cell datagrid.Cell) string {
	if cell.Column < len(view.set.table) && view.set.table[cell.Column] != nil {
		return view.set.table[cell.Column].Default
	}
	return ""
}

func (view *resultGrid) text(cell datagrid.Cell) string {
	v := view.set.at(cell)
	if v.kind == nullValue && view.set.added(cell.Row) != nil {
		if text := view.placeholder(cell); text != "" {
			return text
		}
	}
	return v.String()
}

func (view *resultGrid) look(cell datagrid.Cell) datagrid.Look {
	var look datagrid.Look
	if view.set.at(cell).kind == nullValue {
		look.Color = mutedInk
	}
	if view.set.dirty(cell) {
		look.Fill, look.SelectedFill = editedFill, editedSelected
	}
	return look
}

func (view *resultGrid) rowLook(row int) datagrid.RowLook {
	if added := view.set.added(row); added != nil {
		look := datagrid.RowLook{Fill: addedFill, Heading: "*"}
		if added.touched {
			look.Heading, look.HeadingBold = "", true
			look.HeadingFill, look.HeadingColor = addedHeading, addedInk
		}
		return look
	}
	for column := range view.columns {
		if view.set.dirty(datagrid.Cell{Row: row, Column: column}) {
			return datagrid.RowLook{HeadingFill: editedHeading, HeadingColor: editedInk, HeadingBold: true}
		}
	}
	return datagrid.RowLook{}
}

// layout heads and sizes the columns as dataGridColumnWidth.ts does at the standard
// density: wide enough for the heading and its buttons, for the type and comment,
// and for nine in ten of the first values.
func (view *resultGrid) layout(canvas *gfx.Canvas) []datagrid.Column {
	const (
		minWidth, maxWidth, maxHeading = 60, 360, 500
		headingControls, iconRoom      = 59, 16
		metadataPadding, maxComment    = 18, 200
		characterWidth, valuePadding   = 8, 24 + 12
		maxCharacters, samples         = 40, 50
	)
	set := &view.set
	width := func(text string, size, weight float32) float64 {
		return float64(canvas.TextWidthStyle(text, gfx.TextStyle{Face: gridFace, Size: size, Weight: weight}))
	}
	columns := make([]datagrid.Column, len(set.result.Columns))
	for i, name := range set.result.Columns {
		column := &columns[i]
		column.Title = name
		column.Trailing = []*gfx.Icon{&ArrowUpDown, &ChevronDown}
		resultType := ""
		if i < len(set.result.ColumnTypes) {
			resultType = set.result.ColumnTypes[i]
		}
		column.Right = isNumeric(resultType)
		column.Subtitle = resultType
		if i < len(set.table) && set.table[i] != nil {
			column.Subtitle, column.Note = set.table[i].typeLabel(view.databaseType), set.table[i].Comment
			if resultType == "" {
				column.Right = isNumeric(set.table[i].DataType)
			}
		}
		column.SubtitleColor = typeColors[typeKindOf(column.Subtitle)]
		column.Hint = name + "\n" + column.Subtitle
		if column.Note != "" {
			column.Hint += "\n" + column.Note
		}

		heading := math.Ceil(width(name, gridStyle.FontSize, gfx.WeightSemibold)) + headingControls
		switch set.indexOf(i) {
		case primaryIndex:
			column.Icon, column.IconColor = &KeyRound, gfx.RGB(255, 105, 0)
		case uniqueIndex:
			column.Icon, column.IconColor = &Hash, gfx.RGB(251, 44, 54)
		case plainIndex:
			column.Icon, column.IconColor = &Hash, gfx.RGB(0, 201, 80)
		}
		if column.Icon != nil {
			heading += iconRoom
		}
		metadata := max(width(column.Subtitle, gridStyle.SubtitleSize, gfx.WeightRegular),
			min(width(column.Note, gridStyle.SubtitleSize, gfx.WeightRegular), maxComment))
		heading = min(max(heading, math.Ceil(metadata)+metadataPadding), maxHeading)

		var values []float64
		for _, row := range sampled(set.result.Rows, samples) {
			if i < len(row) && row[i].kind != nullValue {
				characters := min(len(utf16.Encode([]rune(row[i].text))), maxCharacters)
				values = append(values, float64(characters*characterWidth+valuePadding))
			}
		}
		content := 0.0
		if len(values) > 0 {
			sort.Float64s(values)
			content = values[min(len(values)-1, len(values)*9/10)]
		}
		column.Width = float32(max(minWidth, heading, min(content, maxWidth)))
	}
	return columns
}

// sampled is the first and last rows of a long result.
func sampled(rows [][]value, count int) [][]value {
	if len(rows) <= count {
		return rows
	}
	half := count / 2
	return append(append([][]value{}, rows[:count-half]...), rows[len(rows)-half:]...)
}
