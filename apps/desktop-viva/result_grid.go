package main

import (
	"cmp"
	"math"
	"math/big"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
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
	// A row that is to be deleted, before it is faded.
	deletedFill, deletedHeading, deletedInk gfx.Color
	// What a changed cell is filled with after it could not be saved.
	unsavedFill, unsavedSelected gfx.Color
)

var _ = themed(func(pick shades) {
	gridStyle = datagrid.Style{
		RowHeight: 26, HeadingWidth: 48, CellPadding: 12, FontSize: 13, SubtitleSize: 11, Ellipsis: "...",
		Background: paper, Line: hairline, Text: ink, Muted: mutedInk, Outline: primaryInk, EditLine: primaryInk,
		Stripe:      pick(gfx.RGB(242, 242, 242), gfx.RGB(40, 40, 43)),
		Header:      pick(gfx.RGB(239, 239, 239), gfx.RGB(32, 32, 34)),
		ActiveRow:   pick(gfx.RGB(219, 234, 254), gfx.RGB(27, 46, 70)),
		Hover:       pick(gfx.RGB(250, 250, 250), gfx.RGB(46, 47, 51)),
		Selected:    pick(gfx.RGB(196, 219, 255), gfx.RGB(30, 64, 96)),
		Heading:     pick(paper, gfx.RGB(35, 37, 42)),
		HeaderHover: pick(gfx.RGB(229, 231, 235), gfx.RGB(46, 47, 51)),
		Accent:      primaryInk, AccentText: onPrimary,
		SelectedRow: pick(gfx.RGB(200, 222, 255), gfx.RGB(30, 64, 100)),
		Reached:     pick(gfx.RGB(200, 222, 255), gfx.RGB(30, 64, 100)),
		Marker:      pick(gfx.RGB(77, 129, 240), gfx.RGB(96, 165, 250)),
		FrozenEdge:  gfx.RGB(100, 116, 139), FrozenHeader: pick(gfx.RGB(220, 225, 232), gfx.RGB(32, 32, 34)),
		Thumb: pick(gfx.RGB(181, 181, 181), gfx.RGB(78, 78, 81)),
		Face:  gridFace, Bars: components.ScrollBarStyle{Size: 10, Inset: 3},
	}
	editedFill = pick(gfx.RGBA(240, 177, 0, 0.1), gfx.RGB(94, 75, 26))
	editedSelected = pick(gfx.RGB(225, 219, 204), gfx.RGB(76, 66, 38))
	editedHeading = pick(gfx.RGB(255, 241, 226), gfx.RGB(48, 41, 28))
	editedInk = pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 210, 48))
	addedFill = pick(gfx.RGB(237, 248, 242), gfx.RGB(19, 37, 33))
	addedHeading = pick(gfx.RGB(227, 245, 235), gfx.RGB(33, 45, 40))
	addedInk = pick(gfx.RGB(0, 122, 85), gfx.RGB(94, 233, 181))
	deletedFill = pick(gfx.RGB(255, 242, 242), gfx.RGB(55, 31, 32))
	deletedHeading = pick(gfx.RGB(255, 222, 216), gfx.RGB(55, 31, 32))
	deletedInk = danger
	unsavedFill = pick(gfx.RGB(250, 212, 216), gfx.RGB(94, 56, 57))
	unsavedSelected = pick(gfx.RGB(240, 192, 198), gfx.RGB(114, 66, 67))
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
	// widths are the columns the user has sized.
	widths  map[int]float32
	fitting []int // the columns to size to their values
	last    bool  // the last row is to be selected and shown
	focus   bool  // the next paint gives it the keyboard
	// declared is how many rows the grid was last declared with.
	declared int
	// unsaved says the last save failed, which shows on the cells it was for.
	unsaved bool
	// offset is how many rows of the result come before its first here.
	offset int
	pane   *resultPane
	plain  bool // to look at only: it has no context menu
	// copied is the last copy: a paste of the same text takes its values.
	copied struct {
		text string
		rows [][]value
	}
	header headerMenus
	marks  highlights
	turned transposed
	// order is every column of the result as the user has arranged them.
	order  []int
	frozen frozenColumns
	at     target // where the result came from
	// formats show the values of the result's columns in another way, or are nil.
	formats []valueFormat
	// natural show the values of a column without a format, where that is not as they are.
	natural []valueFormat
	summed  summary
	doomed  doomedRows
	search  gridSearch
	floors  map[int]float32 // the widths of the columns before the rows were read again
}

// show shows a result from its top.
func (view *resultGrid) show(result queryResult) {
	view.set = resultSet{result: result, asText: view.asText}
	view.grid = datagrid.State{}
	view.widths, view.measured, view.order, view.frozen = nil, false, nil, frozenColumns{}
	view.floors = nil
	view.marks, view.turned = highlights{}, transposed{}
}

// replace shows the same query's rows read again: what the user has selected, sized
// and filtered stays. The drafts belonged to the rows it replaces.
func (view *resultGrid) replace(result queryResult) {
	set := &view.set
	same := slices.Equal(set.result.Columns, result.Columns)
	set.result = result
	if set.discard(); !same {
		view.show(result)
		return
	}
	view.floors = map[int]float32{}
	for i := range view.columns {
		view.floors[set.column(i)] = view.columns[i].Width
	}
	view.measured = false
}

func (view *resultGrid) describe(source resultSource) {
	view.set.describe(source)
	view.measured = false
}

// declare shows the grid, or its rows as columns.
func (view *resultGrid) declare() ui.Box {
	if !view.measured || view.themed != themeRevision {
		view.columns, view.measured, view.themed = view.layout(ui.Canvas()), true, themeRevision
	}
	view.fitColumns(ui.Canvas())
	view.updateSearch()
	view.markHeadings()
	if view.turned.open {
		return ui.Stack().Children(view.declareTransposed)
	}
	set := &view.set
	style := gridStyle
	style.HeaderHeight = gridHeaderHeight
	style.HeadingWidth = view.headingWidth(ui.Canvas())
	if !prefs.StripedRows {
		style.Stripe = style.Background
	}
	notes, typed := false, false
	for i := range view.columns {
		column := &view.columns[i]
		notes, typed = notes || column.Note != "", typed || column.Subtitle != ""
		column.Marks, column.Buttons = view.headerMarks(i), view.headerButtons(i)
	}
	switch {
	case notes && typed:
		style.HeaderHeight = 54.4
	case !notes && !typed: // as the web client, which keeps a line for types only when there is one
		style.HeaderHeight = 33
	}
	spec := datagrid.Spec{
		Label: "Query results", Columns: view.columns, Rows: set.rows(), Style: style,
		Text: view.text, Look: view.look, RowLook: view.rowLook, Copy: view.copy,
		Resize: view.resize, Fit: view.fit, PressButton: view.pressHeading, Menu: view.menu,
		Frozen: view.frozenCount(), Move: view.dragColumn,
		CellButton: &datagrid.CellButton{Icon: &lucide.Info, Label: tr("Open Cell Details"), Press: view.openCell},
	}
	if view.plain {
		spec.Menu, spec.CellButton = nil, nil
	}
	if set.editable {
		spec.Editable, spec.EditText, spec.Commit = set.canEdit, set.editText, set.commit
		spec.Paste, spec.Clear, spec.Revert = view.paste, set.clear, set.revert
		spec.Undo, spec.Redo = set.undoChange, set.redoChange
		spec.Choices, spec.Choose = view.choices, view.choose
		spec.DeleteRows = view.askToDelete
		if set.fixed {
			spec.Paste = nil
		}
		if set.grows() {
			spec.Below = func() { view.addRows(1, rowAtEnd) }
		}
		spec.FillFrom, spec.Fill = view.countsFrom, view.countDown
	}
	// The grid knows how many rows there are only once it has been declared with them.
	if set.rows() == 0 {
		view.last = false
	}
	if last := set.rows() - 1; view.last && view.declared == last+1 {
		view.last = false
		view.grid.Selection.SelectRows(last)
		view.grid.Reveal(datagrid.Cell{Row: last})
	} else if view.last {
		ui.Canvas().RequestFrame()
	}
	view.declared = set.rows()
	box := view.grid.Declare(spec)
	view.header.declare(view)
	return box
}

// countsFrom reports whether the numbers after that of a cell can be filled in under it.
func (view *resultGrid) countsFrom(cell datagrid.Cell) bool {
	set := &view.set
	v := set.at(cell)
	return !view.pane.loading && set.added(cell.Row) == nil && set.canEdit(cell) && isNumeric(set.typeName(set.column(cell.Column))) &&
		(v.kind == numberValue || v.kind == textValue) && wholeText.MatchString(v.text)
}

// countDown fills them in as far as a row. One row that takes no number keeps all of them
// out: the others would get numbers meant for another.
func (view *resultGrid) countDown(from datagrid.Cell, to int) {
	set := &view.set
	number, ok := new(big.Int).SetString(set.at(from).text, 10)
	for row := from.Row + 1; row <= to; row++ {
		ok = ok && set.added(row) == nil && set.canEdit(datagrid.Cell{Row: row, Column: from.Column})
	}
	if !ok {
		return
	}
	selection := &view.grid.Selection
	selection.Select(datagrid.Cell{Row: from.Row + 1, Column: from.Column})
	selection.Extend(datagrid.Cell{Row: to, Column: from.Column})
	view.generate(func(int) string { return number.Add(number, big.NewInt(1)).String() })
}

const minColumnWidth = 60

func (view *resultGrid) resize(column int, width float32) {
	if view.widths == nil {
		view.widths = map[int]float32{}
	}
	width = max(float32(math.Round(float64(width))), minColumnWidth)
	view.widths[view.set.column(column)], view.columns[column].Width = width, width
}

// fit makes a column as wide as its values, for a double click on its edge. Text is
// measured while painting, so the next paint does it.
func (view *resultGrid) fit(column int) { view.fitting = append(view.fitting, column) }

func (view *resultGrid) fitColumns(canvas *gfx.Canvas) {
	const maxFitted, maxCharacters = 1200, 160
	for _, column := range view.fitting {
		view.resize(column, view.widthOf(canvas, column, maxFitted, maxCharacters))
	}
	view.fitting = nil
}

func (view *resultGrid) paste(area datagrid.Area, text string) {
	fields := fieldsOf(text)
	if view.copied.rows != nil && text == view.copied.text {
		fields = copiedFields(view.copied.rows)
	}
	if dropped := view.set.paste(area, fields, len(view.grid.Selection.Columns()) > 0); dropped > 0 {
		view.pane.say(trf("Pasted %d row(s); %d row(s) were not pasted because new rows cannot be inserted here or the pending-row limit was reached.", len(fields)-dropped, dropped))
	} else {
		view.pane.say(tr("Pasted"))
	}
}

// openCell shows the details of the cell whose button was pressed.
func (view *resultGrid) openCell(cell datagrid.Cell) {
	view.grid.Selection.Select(cell)
	view.openDetail(cell)
}

// openDetail shows the panel of the selected cell, on the editor when it takes input.
func (view *resultGrid) openDetail(cell datagrid.Cell) {
	d := &view.pane.detail
	d.open, d.editor, d.version = true, view.set.canEdit(cell), -1
}

// addRow adds a row where new rows go and edits its first cell.
func (view *resultGrid) addRow() { view.addRows(1, view.pane.rows.where) }

// targetRows are the rows a row command is for: those selected by their headings, or
// those the selected block is in.
func (view *resultGrid) targetRows() []int {
	if rows := view.grid.Selection.Rows(); len(rows) > 0 {
		return rows
	}
	var rows []int
	if selected, ok := view.grid.Selection.Range(); ok {
		for row := selected.From.Row; row <= selected.To.Row; row++ {
			rows = append(rows, row)
		}
	}
	return rows
}

// askToDelete marks rows to delete once the user has agreed. Rows added and left empty
// go without asking.
func (view *resultGrid) askToDelete(rows []int) {
	if rows = view.set.deletable(rows); len(rows) == 0 {
		return
	}
	if !slices.ContainsFunc(rows, func(row int) bool { added := view.set.added(row); return added == nil || added.touched }) {
		view.set.deleteRows(rows)
		return
	}
	view.pane.dialog.confirmDelete(view, rows)
}

// choices are the values of a boolean or an enum column, after NULL.
func (view *resultGrid) choices(cell datagrid.Cell) []string {
	column := view.set.described(view.set.column(cell.Column))
	if column == nil {
		return nil
	}
	names := column.EnumValues
	if len(names) == 0 && typeKindOf(column.DataType) == booleanType && typeBase(column.DataType) != "bit" {
		names = []string{"TRUE", "FALSE"}
	}
	if len(names) == 0 {
		return nil
	}
	return append([]string{"NULL"}, names...)
}

func (view *resultGrid) choose(cell datagrid.Cell, choice int) {
	area := datagrid.Area{{From: cell, To: cell}}
	if choice == 0 {
		view.set.clear(area)
		return
	}
	text := view.choices(cell)[choice]
	view.set.fill(area, func(cell datagrid.Cell) value { return view.set.read(cell, text, typedInput) })
}

func deleteLabel(rows int) string {
	if rows > 1 {
		return trf("Delete %d Rows", rows)
	}
	return "Delete Row"
}

// placeholder is the default the database gives a cell of an added row that was left
// empty.
func (view *resultGrid) placeholder(cell datagrid.Cell) string {
	if column := view.set.described(view.set.column(cell.Column)); column != nil {
		return column.Default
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
	if place := view.set.column(cell.Column); place < len(view.formats) && view.formats[place] != nil {
		if text, ok := view.formats[place](v); ok {
			return text
		}
	} else if place < len(view.natural) && view.natural[place] != nil {
		if text, ok := view.natural[place](v); ok {
			return text
		}
	}
	switch {
	case v.shown != "":
		return v.shown
	case v.kind == boolValue:
		return strings.ToUpper(v.text)
	case v.kind == textValue && strings.Contains(v.text, "."):
		return padFraction(v.text, view.set.typeName(view.set.column(cell.Column)))
	}
	return v.String()
}

var (
	timestampType = regexp.MustCompile(`(?i)^timestamp(?:\s*\([^)]*\))?(?:\s+(?:with|without)\s+time\s+zone)?$`)
	shortFraction = regexp.MustCompile(`^(\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{1,2}:\d{1,2}\.)(\d{1,2})(Z|[+-]\d{2}:?\d{2})?$`)
)

// padFraction shows the tenths or hundredths of a timestamp as milliseconds.
func padFraction(text, typeName string) string {
	if parts := shortFraction.FindStringSubmatch(text); parts != nil && timestampType.MatchString(typeName) {
		return parts[1] + (parts[2] + "00")[:3] + parts[3]
	}
	return text
}

func (view *resultGrid) look(cell datagrid.Cell) datagrid.Look {
	var look datagrid.Look
	if view.set.at(cell).kind == nullValue {
		look.Color = mutedInk
	}
	if fill, ok := view.highlight(cell); ok {
		look.Fill = fill
	}
	if view.set.dirty(cell) {
		look.Fill, look.SelectedFill = editedFill, editedSelected
		if view.unsaved {
			look.Fill, look.SelectedFill = unsavedFill, unsavedSelected
		}
	}
	return view.searchLook(cell, look)
}

func (view *resultGrid) rowLook(row int) datagrid.RowLook {
	set := &view.set
	look := datagrid.RowLook{}
	if view.offset > 0 {
		look.Heading = strconv.Itoa(view.offset + row + 1)
	}
	if added := set.added(row); added != nil {
		look.Fill = addedFill
		if !added.touched {
			look.Heading = "*"
			return look
		}
		look.HeadingFill, look.HeadingColor, look.HeadingBold = addedHeading, addedInk, true
		return look
	}
	if set.deleted(row) {
		look.Fill, look.HeadingFill, look.HeadingColor = deletedFill, deletedHeading, deletedInk
		look.Strike, look.Opacity = true, 0.7
		return look
	}
	for column := range set.result.Columns {
		if _, edited := set.drafts.cells[datagrid.Cell{Row: set.place(row), Column: column}]; edited {
			look.HeadingFill, look.HeadingColor, look.HeadingBold = editedHeading, editedInk, true
			break
		}
	}
	return look
}

// headingWidth has room for the highest number of a row, as dataGridRowNumberColumnWidth does.
func (view *resultGrid) headingWidth(canvas *gfx.Canvas) float32 {
	last := strconv.Itoa(max(view.offset+view.set.rows(), 1))
	digits := canvas.TextWidthStyle(last, gfx.TextStyle{Face: gridFace, Size: gridStyle.FontSize})
	return max(gridStyle.HeadingWidth, float32(math.Ceil(float64(digits)))+16)
}

// doomedRows are how many rows a button would delete, while the selection stays.
type doomedRows struct {
	valid   bool
	version int
	rows    datagrid.Range
	count   int
}

// deletableRows is how many of the rows that a command is for can be deleted.
func (view *resultGrid) deletableRows() int {
	rows, ranged := view.grid.Selection.Range()
	if !ranged || !view.set.editable || view.set.saving {
		return len(view.set.deletable(view.targetRows()))
	}
	if d := &view.doomed; !d.valid || d.version != view.set.version || d.rows != rows {
		*d = doomedRows{true, view.set.version, rows, len(view.set.deletable(view.targetRows()))}
	}
	return view.doomed.count
}

// layout heads the columns and sizes them.
func (view *resultGrid) layout(canvas *gfx.Canvas) []datagrid.Column {
	set := &view.set
	columns := make([]datagrid.Column, set.width())
	view.columns = columns
	view.formats, view.natural = make([]valueFormat, len(set.result.Columns)), make([]valueFormat, len(set.result.Columns))
	for i := range view.formats {
		view.formats[i], view.natural[i] = view.savedFormat(i).compile(), nil
		// The rows of a table are read in parts, which changes the type of a long value.
		switch typeName := cmp.Or(view.set.typeName(i), view.set.typeOf(i)); typeKindOf(typeName) {
		case binaryType:
			view.natural[i] = binaryText(typeName, view.databaseType)
		case integerType, numericType:
			if prefs.GroupDigits {
				view.natural[i] = func(v value) (string, bool) {
					grouped, ok := plainNumber(v.text, true, nil)
					return grouped, ok && (v.kind == numberValue || v.kind == textValue)
				}
			}
		}
	}
	for shown := range columns {
		column, i := &columns[shown], set.column(shown)
		name := set.result.Columns[i]
		column.Title = name
		resultType := ""
		if i < len(set.result.ColumnTypes) {
			resultType = set.result.ColumnTypes[i]
		}
		column.Right = isNumeric(resultType)
		column.Subtitle = shortTypeName(resultType, headingNames)
		column.Hint = tr("Column") + "  " + name
		if i < len(set.table) && set.table[i] != nil {
			from := set.table[i]
			column.Subtitle, column.Note = from.headingLabel(view.databaseType), from.Comment
			if resultType == "" {
				column.Right = isNumeric(from.DataType)
			}
			column.Hint += "\n" + tr("Type") + "  " + column.Subtitle + "\n" + tr("Source") + "  " + set.source.Schema + "." + set.source.Name + "." + from.Name
			if column.Note != "" {
				column.Hint += "\n" + tr("Comment") + "  " + column.Note
			}
			nullable := tr("No")
			if from.Nullable {
				nullable = tr("Yes")
			}
			column.Hint += "\n" + tr("Nullable") + "  " + nullable
		} else if column.Subtitle != "" {
			column.Hint += "\n" + tr("Type") + "  " + column.Subtitle
		}
		column.SubtitleColor = typeColors[shownKind(column.Subtitle, view.databaseType)]
		switch set.indexOf(i) {
		case primaryIndex:
			column.Icon, column.IconColor = &KeyRound, gfx.RGB(255, 105, 0)
			column.Hint += "\n" + tr("Indexes") + "  " + tr("Primary key index")
		case uniqueIndex:
			column.Icon, column.IconColor = &Hash, gfx.RGB(251, 44, 54)
			column.Hint += "\n" + tr("Indexes") + "  " + tr("Unique index")
		case plainIndex:
			column.Icon, column.IconColor = &Hash, gfx.RGB(0, 201, 80)
			column.Hint += "\n" + tr("Indexes") + "  " + tr("Regular index")
		}
		hideInHeader(column)
		if width, ok := view.widths[i]; ok {
			column.Width = width
		} else {
			// A column does not shrink under the user.
			column.Width = max(view.widthOf(canvas, shown, 360, 40), view.floors[i])
		}
	}
	return columns
}

// widthOf sizes a column as dataGridColumnWidth.ts does at the standard density: wide
// enough for the heading and its buttons, for the type and comment, and for nine in
// ten of the first values, up to maxWidth. The first maxCharacters of a value count.
func (view *resultGrid) widthOf(canvas *gfx.Canvas, index int, maxWidth float64, maxCharacters int) float32 {
	const (
		maxHeading                   = 500
		headingControls, iconRoom    = 59, 16
		metadataPadding, maxComment  = 18, 200
		characterWidth, valuePadding = 8, 24 + 12
		samples                      = 50
	)
	column, place := &view.columns[index], view.set.column(index)
	width := func(text string, size, weight float32) float64 {
		return float64(canvas.TextWidthStyle(text, gfx.TextStyle{Face: gridFace, Size: size, Weight: weight}))
	}
	heading := math.Ceil(width(column.Title, gridStyle.FontSize, gfx.WeightSemibold)) + headingControls
	if column.Icon != nil {
		heading += iconRoom
	}
	metadata := max(width(column.Subtitle, gridStyle.SubtitleSize, gfx.WeightRegular),
		min(width(column.Note, gridStyle.SubtitleSize, gfx.WeightRegular), maxComment))
	heading = min(max(heading, math.Ceil(metadata)+metadataPadding), maxHeading)

	var values []float64
	for _, row := range sampled(view.set.result.Rows, samples) {
		if place < len(row) && row[place].kind != nullValue {
			characters := min(len(utf16.Encode([]rune(row[place].text))), maxCharacters)
			values = append(values, float64(characters*characterWidth+valuePadding))
		}
	}
	content := 0.0
	if len(values) > 0 {
		sort.Float64s(values)
		content = values[min(len(values)-1, len(values)*9/10)]
	}
	return float32(max(minColumnWidth, heading, min(content, maxWidth)))
}

// sampled is the first and last rows of a long result.
func sampled(rows [][]value, count int) [][]value {
	if len(rows) <= count {
		return rows
	}
	half := count / 2
	return append(append([][]value{}, rows[:count-half]...), rows[len(rows)-half:]...)
}
