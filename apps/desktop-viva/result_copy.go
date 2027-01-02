package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// copyFormat is a way DBX core writes selected cells as text.
type copyFormat struct {
	id, label string
	// keys is what INSERT statements do with the primary key.
	keys string
	// after puts a line before it in a menu.
	after bool
	// needsTable is a statement about the table, and needsKey one that finds its rows.
	needsTable, needsKey bool
}

// copyFormats are the formats of the web client's Copy menu.
var copyFormats = []copyFormat{
	{id: "raw", label: "Original Text (Single Column)"},
	{id: "tsv", label: "TSV"},
	{id: "tsv-with-headers", label: "TSV with Headers"},
	{id: "csv", label: "CSV"},
	{id: "csv-with-headers", label: "CSV with Headers"},
	{id: "pipe-separated", label: "Pipe-separated"},
	{id: "dsv", label: "DSV"},
	{id: "json", label: "JSON Array", after: true},
	{id: "json-lines", label: "JSON Lines"},
	{id: "one-row", label: "One-row"},
	{id: "sql-inserts", label: "SQL Inserts (with Primary Keys)", keys: "include", after: true, needsTable: true},
	{id: "sql-inserts", label: "SQL Inserts (without Generated Primary Keys)", keys: "exclude-generated", needsTable: true},
	{id: "sql-inserts", label: "SQL Inserts (without Any Primary Keys)", keys: "exclude-all", needsTable: true},
	{id: "sql-deletes", label: "SQL DELETE statements", needsTable: true, needsKey: true},
	{id: "sql-deletes-inserts", label: "SQL DELETE & INSERT", needsTable: true, needsKey: true},
	{id: "sql-updates", label: "SQL Updates", needsTable: true, needsKey: true},
	{id: "sql-select", label: "SQL Select", needsTable: true},
	{id: "where-clause", label: "Where Clause", needsTable: true},
	{id: "markdown", label: "Markdown", after: true},
	{id: "html", label: "HTML"},
	{id: "xml", label: "XML"},
	{id: "pretty", label: "Pretty Table"},
	{id: "dbunit", label: "DbUnit", after: true},
	{id: "php", label: "PHP"},
}

var inListFormat = copyFormat{id: "sql-in-list", label: "Copy selected values as SQL IN list"}

// extraction is what grid.extract takes: the columns there are values of, and which of
// them are wanted. The others are the key, which finds the rows.
type extraction struct {
	Version      int             `json:"version"`
	Extractor    string          `json:"extractor"`
	DatabaseType string          `json:"databaseType,omitempty"`
	Table        json.RawMessage `json:"tableMeta,omitempty"`
	TableName    string          `json:"sourceTableName,omitempty"`
	Columns      []extractColumn `json:"columns"`
	Selected     []int           `json:"selectedColumnIndexes"`
	Rows         [][]value       `json:"rows"`
	Kind         string          `json:"selectionKind"`
	Options      extractOptions  `json:"options"`
}

type extractColumn struct {
	DisplayName string `json:"displayName"`
	SourceName  string `json:"sourceName,omitempty"`
	SourceIndex int    `json:"sourceIndex"`
	DataType    string `json:"dataType,omitempty"`
}

type extractOptions struct {
	DSV struct {
		NullText string `json:"nullText"`
	} `json:"dsv"`
	SQL struct {
		Keys string `json:"primaryKeyMode,omitempty"`
	} `json:"sql"`
	JSON struct {
		Pretty bool `json:"pretty"`
	} `json:"json"`
}

type extracted struct {
	Text      string `json:"text"`
	Extension string `json:"fileExtension"`
}

func (core *coreSession) extract(request extraction) (extracted, error) {
	var output extracted
	err := core.call("grid.extract", request, &output)
	return output, err
}

// extraction asks for cells of the grid in a format. The columns are of the grid.
func (view *resultGrid) extraction(rows, columns []int, format copyFormat) extraction {
	set := &view.set
	request := extraction{Version: 1, Extractor: format.id, DatabaseType: view.databaseType, Kind: "cells", Rows: [][]value{}}
	request.Options.SQL.Keys, request.Options.JSON.Pretty = format.keys, true
	switch selection := &view.grid.Selection; {
	case len(selection.Rows()) > 0:
		request.Kind = "rows"
	case len(selection.Columns()) > 0:
		request.Kind = "columns"
	}
	var places []int
	for i, column := range columns {
		places = append(places, set.column(column))
		request.Selected = append(request.Selected, i)
	}
	if set.source != nil {
		request.Table, request.TableName = set.source.raw, set.source.Name
		for _, key := range set.keyColumns() {
			if !slices.Contains(places, key) {
				places = append(places, key)
			}
		}
	}
	for i, place := range places {
		column := extractColumn{DisplayName: set.result.Columns[place], SourceIndex: i, DataType: set.typeOf(place)}
		if described := set.described(place); described != nil {
			column.SourceName = described.Name
		}
		request.Columns = append(request.Columns, column)
	}
	for _, row := range rows {
		values := make([]value, len(places))
		for i, place := range places {
			values[i] = set.valueAt(datagrid.Cell{Row: set.place(row), Column: place})
		}
		request.Rows = append(request.Rows, values)
	}
	return request
}

// copy is what Primary+C puts on the clipboard: the value itself for one cell, and
// otherwise TSV that tells an empty string from NULL.
func (view *resultGrid) copy(area datagrid.Area) (string, bool) {
	if table := view.pane.tab.table; table != nil && table.fill.holdsCopy(table, view, area) {
		return "", false
	}
	rows, columns, ok := area.Block()
	if !ok {
		view.pane.say(tr("This extractor requires the same columns to be selected in every row."))
		return "", false
	}
	format := copyFormat{id: "tsv"}
	if len(rows) == 1 && len(columns) == 1 {
		format.id = "raw"
	}
	if chosen := chosenFormat(); chosen != nil && view.available(*chosen, columns) {
		format = *chosen
	}
	request := view.extraction(rows, columns, format)
	view.copied.rows = make([][]value, len(request.Rows))
	for i, row := range request.Rows {
		view.copied.rows[i] = slices.Clone(row[:len(columns)])
		for j, column := range columns {
			// Bytes that are shown as text are copied as text, but pasted here as the bytes.
			if text, ok := view.copiedBytes(view.set.column(column), row[j]); ok {
				row[j] = value{kind: textValue, text: text}
			}
		}
	}
	w, copied := view.pane.tab.workspace, view.copied.rows
	taken := func(text string, err error) bool {
		if err != nil {
			view.pane.say(trf("Copy failed: %s", err.Error()))
			return false
		}
		view.copied.rows, view.copied.text = copied, text
		view.pane.say(tr("Copied"))
		return true
	}
	if len(rows)*len(columns) > longCopy {
		w.background.run(func() func() {
			output, err := w.core.extract(request)
			return func() {
				if err == nil {
					err = app.SetClipboardText(output.Text)
				}
				taken(output.Text, err)
			}
		})
		return "", false
	}
	output, err := w.core.extract(request)
	return output.Text, taken(output.Text, err)
}

// longCopy is how many cells are written as text while the window waits. More of them reach
// the clipboard a moment later.
const longCopy = 50_000

func (view *resultGrid) copiedBytes(place int, v value) (string, bool) {
	if view.databaseType == "mysql" && fixedBinary.MatchString(view.set.typeOf(place)) {
		return "", false // its text has lost the zeros at the end
	}
	return view.asText(place, v)
}

// cellText is one cell for the clipboard: what it shows, but bytes in full.
func (view *resultGrid) cellText(cell datagrid.Cell) string {
	place, v := view.set.column(cell.Column), view.set.at(cell)
	if _, bytes := bytesOf(v); bytes && !view.formatted(place) {
		if text, ok := view.copiedBytes(place, v); ok {
			return text
		}
		return v.text
	}
	return view.text(cell)
}

func (view *resultGrid) put(page *ui.Page, text string, err error) {
	if err == nil {
		err = page.WriteClipboardText(text)
	}
	if err != nil {
		view.pane.say(trf("Copy failed: %s", err.Error()))
		return
	}
	view.pane.say(tr("Copied"))
}

// available reports whether cells can be written in a format.
func (view *resultGrid) available(format copyFormat, columns []int) bool {
	if len(view.grid.Selection.Rows()) > 0 && (format.id == "sql-select" || format.id == "where-clause") {
		return false // they are conditions on the selected values, not on rows
	}
	return !(format.id == "raw" && len(columns) != 1) && !(format.needsTable && view.set.source == nil) &&
		!(format.needsKey && len(view.set.keyColumns()) == 0)
}

// formatItems lists the formats and runs use with the one chosen.
func (view *resultGrid) formatItems(menu *ui.MenuItems, rows, columns []int, icon func(ui.MenuItem) ui.MenuItem, use func(copyFormat)) {
	block := len(rows) > 0 && len(columns) > 0
	for _, format := range copyFormats {
		if format.after {
			menu.Separator()
		}
		if icon(menu.Item(tr(format.label))).Disabled(!block || !view.available(format, columns)).Clicked() {
			use(format)
		}
	}
}

// chosenFormat is the one that Copy always writes, or nil when it goes by what is selected.
func chosenFormat() *copyFormat {
	for i := range copyFormats {
		if copyFormats[i].id == prefs.CopyFormat {
			return &copyFormats[i]
		}
	}
	if prefs.CopyFormat == inListFormat.id {
		return &inListFormat
	}
	return nil
}

// declareCopyFormat is the button with the menu that chooses what Copy writes.
func (p *resultPane) declareCopyFormat() {
	label := "Smart Copy"
	if chosen := chosenFormat(); chosen != nil {
		label = chosen.label
	}
	button := p.actionButton(label, lucide.Copy, ink).Tooltip(tr("Default copy behavior"))
	if !p.tight {
		button.Children(func() { ui.Icon(ChevronDown).Size(12, 12).Color(mutedInk) })
	}
	if button.Clicked() {
		p.copying = !p.copying
	}
	ui.Menu(button, &p.copying, func(menu *ui.MenuItems) {
		smallMenu(menu)
		choose := func(id, label string) {
			if menu.Item(tr(label)).Checked(prefs.CopyFormat == id).Clicked() {
				p.tab.workspace.keepPreferences(func(p *preferences) { p.CopyFormat = id })
			}
		}
		choose(smartCopy, "Smart Copy")
		choose(inListFormat.id, inListFormat.label)
		for i, format := range copyFormats {
			if format.after {
				menu.Separator()
			}
			if i == 0 || copyFormats[i-1].id != format.id { // the settings have one for INSERT
				choose(format.id, format.label)
			}
		}
	})
}

// copyItems is the Copy menu. cell is what it was opened on.
func (view *resultGrid) copyItems(menu *ui.MenuItems, cell datagrid.Cell) {
	page, set, core := ui.CurrentPage(), &view.set, view.pane.tab.workspace.core
	area := view.grid.Selection.Area()
	rows, columns, block := area.Block()
	icon := func(item ui.MenuItem) ui.MenuItem { return item.Icon(lucide.Copy) }
	copyAs := func(rows, columns []int, format copyFormat, null string) {
		view.inFull(rows, func() {
			request := view.extraction(rows, columns, format)
			request.Options.DSV.NullText = null
			output, err := core.extract(request)
			view.put(page, output.Text, err)
		})
	}
	if menu.Item(tr("Smart Copy")).Icon(lucide.Check).Keys(ui.Primary, "c").Clicked() {
		if text, ok := view.copy(area); ok {
			_ = page.WriteClipboardText(text)
		}
	}
	menu.Separator()
	if cell.Row >= 0 && cell.Column >= 0 && icon(menu.Item(tr("Copy Cell"))).Clicked() {
		view.inFull([]int{cell.Row}, func() { view.put(page, view.cellText(cell), nil) })
	}
	records := view.targetRows()
	label := "Copy Entire Row (JSON Object)"
	if len(records) > 1 {
		label = trf("Copy %d Rows (JSON Array)", len(records))
	}
	if icon(menu.Item(tr(label))).Disabled(len(records) == 0).Clicked() {
		view.inFull(records, func() {
			text, err := set.recordsJSON(records)
			view.put(page, text, err)
		})
	}
	if icon(menu.Item(tr(inListFormat.label))).Disabled(!block).Clicked() {
		copyAs(rows, columns, inListFormat, "")
	}
	menu.Separator()
	view.formatItems(menu, rows, columns, icon, func(format copyFormat) { copyAs(rows, columns, format, "") })
	menu.Separator()
	if icon(menu.Item(tr("Copy All (TSV)"))).Clicked() {
		copyAs(numbersTo(set.rows()), numbersTo(set.width()), copyFormat{id: "tsv-with-headers"}, `\N`)
	}
	view.columnNameItems(menu)
}

// columnNameItems copy the names of the columns the grid shows.
func (view *resultGrid) columnNameItems(menu *ui.MenuItems) {
	page := ui.CurrentPage()
	names := make([]string, view.set.width())
	for i := range names {
		names[i] = view.set.result.Columns[view.set.column(i)]
	}
	for _, item := range []struct{ label, quote, between string }{
		{"Copy Column Names", "", "\n"},
		{"Copy column names (comma separated)", "", ","},
		{"Copy column names (single-quoted, comma separated)", "'", ","},
	} {
		if menu.Item(tr(item.label)).Icon(lucide.Copy).Clicked() {
			quoted := make([]string, len(names))
			for i, name := range names {
				quoted[i] = item.quote + strings.ReplaceAll(name, item.quote, item.quote+item.quote) + item.quote
				if item.quote == "" {
					quoted[i] = name
				}
			}
			view.put(page, strings.Join(quoted, item.between), nil)
		}
	}
}

func numbersTo(count int) []int {
	numbers := make([]int, count)
	for i := range numbers {
		numbers[i] = i
	}
	return numbers
}

// recordsJSON is one row as an object of its columns, or several as an array of them.
func (set *resultSet) recordsJSON(rows []int) (string, error) {
	var text bytes.Buffer
	for i, row := range rows {
		if i > 0 {
			text.WriteByte(',')
		}
		text.WriteByte('{')
		for column := range set.width() {
			if column > 0 {
				text.WriteByte(',')
			}
			data, err := json.Marshal(set.at(datagrid.Cell{Row: row, Column: column}))
			if err != nil {
				return "", err
			}
			text.WriteString(quoteJSON(set.result.Columns[set.column(column)]) + ":")
			text.Write(data)
		}
		text.WriteByte('}')
	}
	whole := text.Bytes()
	if len(rows) != 1 {
		whole = append(append([]byte{'['}, whole...), ']')
	}
	var laid bytes.Buffer
	err := json.Indent(&laid, whole, "", "  ")
	return laid.String(), err
}

// exportItems is the Export menu: files of all results and of what is selected, and the
// selection in any format of the clipboard.
func (view *resultGrid) exportItems(menu *ui.MenuItems) {
	pane := view.pane
	scopes := view.scopes()
	if pane.tab.table == nil && pane.tab.documents == nil {
		if menu.Item(tr("Export to Database")).Icon(lucide.ArrowRightLeft).Clicked() {
			ui.After(pane.transfer)
		}
		menu.Separator()
	}
	for _, scope := range []exportScope{allResults, scopes[0]} {
		if scope == currentPage {
			continue
		}
		if scope != allResults {
			menu.Separator()
		}
		for _, format := range exportFormats {
			label := exportLabel(format, scope)
			if scope == allResults {
				label = strings.Replace(label, "Current Result Set All Data as ", "", 1)
			}
			if menu.Item(label).Icon(lucide.Upload).Clicked() {
				ui.After(func() { pane.export(format, scope) })
			}
		}
	}
	rows, columns, _ := view.grid.Selection.Area().Block()
	if len(rows) == 0 {
		return
	}
	menu.Separator()
	view.formatItems(menu, rows, columns, func(item ui.MenuItem) ui.MenuItem { return item.Icon(lucide.Upload) }, func(format copyFormat) {
		ui.After(func() {
			view.inFull(rows, func() { pane.saveText(view.extraction(rows, columns, format)) })
		})
	})
}

// saveText writes cells in a format of the clipboard to a file.
func (p *resultPane) saveText(request extraction) {
	toaster := &p.tab.workspace.toaster
	output, err := p.tab.workspace.core.extract(request)
	path := ""
	if err == nil {
		job := exportJob{label: p.current().title(p.shown), format: exportFormat{extension: output.Extension}}
		path, err = app.SaveFile(app.SaveFileOptions{SuggestedName: job.fileName(time.Now()), DefaultExtension: output.Extension})
	}
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	if err == nil {
		err = os.WriteFile(path, []byte(output.Text), 0o644)
	}
	if err != nil {
		toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
		return
	}
	toaster.Show(tr("Exported"), filepath.Base(path), ui.ToastSuccess)
}
