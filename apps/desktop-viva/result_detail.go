package main

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// cellDetail is the panel under the grid with the whole value of the selected cell,
// to read or to edit where the cell has too little room.
type cellDetail struct {
	open    bool
	editor  bool // the value editor is shown, not the details
	text    ui.TextSelectionState
	field   ui.Field
	held    bool          // the field has had the keyboard
	set     *resultSet    // the result the field was filled from
	cell    datagrid.Cell // the cell in the field
	version int           // of the drafts the field was filled from
	filled  string        // what the field was filled with

	transform transformView
}

func (d *cellDetail) declare(p *resultPane, current *statementResult) {
	if !d.open {
		return
	}
	view := &current.grid
	set := &view.set
	selected, any := view.grid.Selection.Range()
	cell := selected.From
	// What was typed is kept for the cell it was about once the editor is left. The
	// selection moves before the keyboard does, so either one is the sign.
	if d.held && (set != d.set || cell != d.cell || !d.field.HasEditFocus()) {
		d.held = false
		d.commit()
		ui.Canvas().RequestFrame()
	}
	if any {
		d.transform.take(set, cell)
	}
	height := float32(240)
	if d.transform.open {
		height = max(height, min(300, ui.PageBounds().Height*0.4))
	}
	rule()
	ui.Column().FillWidth().Height(height).Shrink(0).Background(paper).Children(func() {
		ui.Row().FillWidth().Height(38).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(barFill).Children(func() {
			ui.Row().Basis(0).Grow(1).Height(26).Pad(2).Radius(6).Background(muted).Children(func() {
				d.tab("Cell Details", false)
				d.tab("Value Editor", true)
			})
			if iconButton("Close Cell Details", lucide.X).Clicked() {
				d.open = false
			}
		})
		switch {
		case !any:
			ui.Column().FillWidth().Grow(1).Items(ui.Center).Justify(ui.Center).Children(func() {
				ui.Text(tr("Select a cell to view its value.")).FontSize(12).Color(mutedInk)
			})
		case d.transform.open:
			d.transform.declare(p, view, cell)
		case d.editor && set.canEdit(cell):
			d.declareEditor(p, set, cell)
		default:
			d.declareDetails(p, view, cell)
		}
	})
}

func (d *cellDetail) tab(label string, editor bool) {
	tab := ui.ButtonBase(tr(label)).Basis(0).Grow(1).FillHeight().Radius(4).Items(ui.Center).Justify(ui.Center)
	tint := mutedInk
	if d.editor == editor {
		tab, tint = tab.Background(paper).Border(1, hairline), ink
	}
	tab.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
	if tab.Clicked() {
		d.editor, d.version = editor, -1
	}
}

func (d *cellDetail) declareDetails(p *resultPane, view *resultGrid, cell datagrid.Cell) {
	set, column, page := &view.set, &view.columns[cell.Column], ui.CurrentPage()
	v := set.at(cell)
	comment := column.Note
	if comment == "" {
		comment = tr("No comment")
	}
	ui.Column().FillWidth().Basis(0).Grow(1).PadX(12).PadY(10).Gap(8).Children(func() {
		ui.Row().FillWidth().Shrink(0).Pad(8).Gap(12).Radius(4).Border(1, hairline).Background(barFill).Children(func() {
			fact := func(grow float32, label, text string, tint gfx.Color) {
				ui.Column().Basis(0).Grow(grow).Gap(4).Children(func() {
					ui.Text(tr(label)).FontSize(12).Color(mutedInk)
					ui.Text(text).FontSize(12).Color(tint).Ellipsis()
				})
			}
			fact(1.6, "Column", column.Title, ink)
			fact(0.55, "Row", strconv.Itoa(view.offset+cell.Row+1), ink)
			fact(0.8, "Type", column.Subtitle, column.SubtitleColor)
			fact(0.55, "NULL", strconv.FormatBool(v.kind == nullValue), ink)
			fact(0.55, "Length", strconv.Itoa(len(utf16.Encode([]rune(v.text)))), ink)
			fact(1, "Comment", comment, ink)
		})
		ui.Row().FillWidth().Height(20).Items(ui.Center).Children(func() {
			ui.Text(tr("Value")).FontSize(12).Color(mutedInk)
			ui.Spacer()
			if iconButton("Copy value", lucide.Copy).Clicked() {
				_ = page.WriteClipboardText(v.text)
				p.say(tr("Copied"))
			}
		})
		ui.Scroll().FillWidth().Basis(0).Grow(1).Radius(4).Border(1, hairline).Background(barFill).Children(func() {
			ui.TextSelectionArea(&d.text).FillWidth().Pad(8).Children(func() {
				ui.Wrap(readable(v, set.typeName(set.column(cell.Column)))).FontSize(12).FontFace(gridFace)
			})
		})
	})
	d.declareCommands(set, cell, func() {
		d.declareTransform(p, set, cell)
		if resultButton("Copy Column Name", lucide.Copy, ink).Clicked() {
			_ = page.WriteClipboardText(column.Title)
			p.say(tr("Copied"))
		}
	})
}

func (d *cellDetail) declareEditor(p *resultPane, set *resultSet, cell datagrid.Cell) {
	if set != d.set || cell != d.cell || set.version != d.version {
		d.set, d.cell, d.version = set, cell, set.version
		text, ok := set.bytesText(cell)
		if d.filled = text; !ok {
			d.filled = readable(set.at(cell), set.typeName(set.column(cell.Column)))
		}
		if set.at(cell).kind == nullValue {
			d.filled = ""
		}
		d.field.SetText(d.filled)
	}
	ui.Column().FillWidth().Basis(0).Grow(1).PadX(12).PadTop(10).Children(func() {
		ui.TextArea(&d.field, tr("Value Editor"), "").FillWidth().Basis(0).Grow(1).FontSize(13).FontFace(gridFace).OnKey(func(event gfx.KeyEvent) gfx.EventResult {
			if event.Key != gfx.KeyEscape {
				return gfx.EventResult{}
			}
			d.field.SetText(d.filled)
			return gfx.EventResult{Handled: true, Repaint: true}
		})
	})
	d.held = d.held || d.field.HasEditFocus()
	d.declareCommands(set, cell, func() {
		d.declareTransform(p, set, cell)
		d.declareEncode(p, set, cell)
	})
}

func (d *cellDetail) declareTransform(p *resultPane, set *resultSet, cell datagrid.Cell) {
	w := p.tab.workspace
	binary := !offersTransform(set, cell)
	if binary && len(w.plugins.codecs(sqlSurface)) == 0 {
		return
	}
	label := "Convert preview"
	if binary {
		label = "Plugin decode"
	}
	if resultButton(label, lucide.WandSparkles, ink).Clicked() {
		d.transform.start(w, binary)
	}
}

// mostEncoded is the most text that is made bytes in one cell.
const mostEncoded = 16 << 20

// declareEncode turns what was typed for a BLOB of Oracle into hexadecimal digits, which is
// how it takes bytes. Text over readable bytes becomes bytes by itself.
func (d *cellDetail) declareEncode(p *resultPane, set *resultSet, cell datagrid.Cell) {
	_, readable := set.bytesText(cell)
	if readable || !isOracle(p.current().grid.databaseType) || !set.canEdit(cell) || typeBase(set.typeName(set.column(cell.Column))) != "blob" {
		return
	}
	text := d.field.Text()
	_, bytes := bytesOf(value{kind: textValue, text: text})
	if !resultButton("UTF-8 text to hex", lucide.CodeXml, faint(ink, text != "" && !bytes)).Disabled(text == "" || bytes).Clicked() {
		return
	}
	if len(text) > mostEncoded {
		p.say(trf("The encoded text exceeds %s and was not converted.", byteSize(mostEncoded)))
		return
	}
	d.held = false
	set.fill(datagrid.Area{{From: cell, To: cell}}, func(datagrid.Cell) value { return hexValue([]byte(text)) })
}

// commit drafts what was typed for the cell it was typed for.
func (d *cellDetail) commit() {
	if text := d.field.Text(); text != d.filled && d.cell.Row < d.set.rows() {
		d.set.commit(datagrid.Area{{From: d.cell, To: d.cell}}, text)
	}
}

// declareCommands are what can be done with the value as a whole.
func (d *cellDetail) declareCommands(set *resultSet, cell datagrid.Cell, more func()) {
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Gap(4).Items(ui.Center).Justify(ui.End).Children(func() {
		if set.canEdit(cell) {
			if resultButton("Set NULL", lucide.X, faint(ink, set.at(cell).kind != nullValue)).Disabled(set.at(cell).kind == nullValue).Clicked() {
				d.held = false
				set.clear(datagrid.Area{{From: cell, To: cell}})
			}
			if resultButton("Restore Original", lucide.RotateCcw, faint(ink, set.dirty(cell))).Disabled(!set.dirty(cell)).Clicked() {
				d.held = false
				set.revert(cell)
			}
		}
		if more != nil {
			more()
		}
	})
}

// readable is a value as text, with JSON laid out in lines.
func readable(v value, typeName string) string {
	if kind := typeKindOf(typeName); v.kind != nullValue && kind == structuredType && strings.Contains(strings.ToLower(typeName), "json") {
		var lines bytes.Buffer
		if json.Indent(&lines, []byte(v.text), "", "  ") == nil {
			return lines.String()
		}
	}
	return v.String()
}
