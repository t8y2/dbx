package main

import (
	"bytes"
	"cmp"
	_ "image/gif"  // pictures that can be in a cell
	_ "image/jpeg" //
	_ "image/png"  //

	"fmt"
	"image"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// transformView makes something else of the value in the cell details, to be read or copied:
// DataGridValueTransform.vue.
type transformView struct {
	open    bool
	options transformOptions
	zones   timeZones

	set    *resultSet // whose value is shown, and where it is
	cell   datagrid.Cell
	source ui.Field

	made    bool // the result is that of source and did
	did     transformOptions
	from    string
	result  transformed
	problem string
	text    ui.Field
	picked  string // the type the user gave a file, by its name
	picture gfx.Bitmap

	decoding bool // a plugin is asked
	asked    int
}

// pictures numbers what was decoded, so that the canvas tells one from the other.
var pictures uint64

func (t *transformView) start(w *workspace, binary bool) {
	if t.open = true; t.options.kind == "" {
		t.options = transformOptions{kind: timestampTransform, unit: "auto", zone: "UTC", pattern: "YYYY-MM-DD HH:mm:ss", from: 10, to: 16}
	}
	if binary { // which the others cannot read
		t.options.kind = pluginTransform
	} else if t.options.kind == pluginTransform && len(w.plugins.codecs(sqlSurface)) == 0 {
		t.options.kind = timestampTransform
	}
	if t.zones.Names != nil {
		return
	}
	w.background.run(func() func() {
		zones, err := w.core.timeZones()
		return func() {
			if w.report(err); err == nil {
				t.zones, t.options.zone = zones, zones.Local
			}
		}
	})
}

// take follows the selection. Another cell is not what the user asked for.
func (t *transformView) take(set *resultSet, cell datagrid.Cell) {
	if t.set != set || t.cell != cell {
		if t.set != nil {
			t.open = false
		}
		t.set, t.cell, t.options.clean = set, cell, false
	}
	if text := set.at(cell).text; !t.made && text != t.source.Text() || t.made && (text != t.from || t.options != t.did) {
		t.source.SetText(text)
		t.source.Select(0, 0) // its start is shown, not its end
		t.made, t.picked, t.picture, t.decoding = false, "", gfx.Bitmap{}, false
	}
}

// blocked is why there is nothing to convert, or "".
func (t *transformView) blocked(set *resultSet, cell datagrid.Cell) string {
	switch v := set.at(cell); {
	case v.kind == nullValue:
		return tr("NULL has no text to convert.")
	case set.shortened(cell):
		return tr("The full value has not loaded. Wait for it to load or reopen the cell details.")
	case t.options.kind == pluginTransform:
		if t.options.codec == "" {
			return tr("Choose a decoder first.")
		}
		if len(v.text) > mostPluginValue {
			return tr("The value exceeds the 2 MiB plugin decoding limit.")
		}
		return ""
	case len(v.text) > t.options.kind.limit() && characters(v.text) > t.options.kind.limit():
		return transformProblem(errTransformSize, t.options.kind)
	}
	return ""
}

// decode has a plugin read the value of a cell.
func (t *transformView) decode(p *resultPane, set *resultSet, cell datagrid.Cell) {
	w, v, column := p.tab.workspace, set.at(cell), set.column(cell.Column)
	typeName := cmp.Or(set.typeName(column), set.typeOf(column))
	data := []byte(v.text)
	if !offersTransform(set, cell) {
		read, ok := bytesOf(v)
		if !ok {
			t.made, t.did, t.from, t.problem = true, t.options, v.text, tr("The original bytes of this binary value cannot be read.")
			return
		}
		data = read
	}
	about := map[string]string{"dbType": w.databaseType(p.tab.at), "columnName": set.result.Columns[column], "columnType": typeName}
	t.asked++
	asked, options := t.asked, t.options
	t.decoding, t.made = true, false
	w.background.run(func() func() {
		decoded, err := w.core.decodeValue(sqlSurface, options.codec, data, about)
		return func() {
			if t.asked != asked || !t.decoding {
				return
			}
			t.decoding, t.made, t.did, t.from, t.result, t.problem = false, true, options, v.text, transformed{text: decoded.Text}, ""
			if err != nil {
				t.problem = trf("Plugin decoding failed: %s", err.Error())
				return
			}
			t.text.SetText(decoded.Text)
			t.text.Select(0, 0)
		}
	})
}

func (t *transformView) convert(source string) {
	result, err := transform(source, t.options)
	t.made, t.did, t.from, t.result, t.problem = true, t.options, source, result, ""
	if err != nil {
		t.problem = transformProblem(err, t.options.kind)
		return
	}
	t.text.SetText(result.text)
	t.text.Select(0, 0)
	t.showPicture()
}

// file is the decoded file as what the user says it is, where nobody else knows.
func (t *transformView) file() *decodedFile {
	file := t.result.file
	if file == nil || file.known {
		return file
	}
	for _, kind := range fileKinds {
		if kind.mime == t.picked {
			return &decodedFile{file.data, kind, false}
		}
	}
	return file
}

func (t *transformView) showPicture() {
	t.picture = gfx.Bitmap{}
	if file := t.file(); file != nil && file.kind.image() {
		if size, _, err := image.DecodeConfig(bytes.NewReader(file.data)); err != nil || size.Width*size.Height > mostPixels {
			return // it can still be saved
		}
		if picture, _, err := image.Decode(bytes.NewReader(file.data)); err == nil {
			pictures++
			t.picture = toBitmap(picture)
			t.picture.ID = 0xce1<<32 | pictures
		}
	}
}

// mostPixels is the largest picture that is shown. A small file can claim to be huge.
const mostPixels = 64 << 20

// offers reports whether the value of a cell can be read as text at all.
func offersTransform(set *resultSet, cell datagrid.Cell) bool {
	column := set.column(cell.Column)
	typeName := cmp.Or(set.typeName(column), set.typeOf(column))
	return !formatsBytes(typeName) && typeKindOf(typeName) != binaryType
}

func (t *transformView) declare(p *resultPane, view *resultGrid, cell datagrid.Cell) {
	set, o := &view.set, &t.options
	why := t.blocked(set, cell)
	ui.Column().FillWidth().Basis(0).Grow(1).PadX(12).PadY(8).Gap(6).Children(func() {
		ui.Row().FillWidth().Height(20).Shrink(0).Items(ui.Center).Children(func() {
			ui.Text(tr("Convert preview")).FontSize(12).Weight(gfx.WeightMedium).Basis(0).Grow(1)
			if iconButton("Exit preview", lucide.X).Clicked() {
				t.open = false
			}
		})
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Gap(12).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Gap(4).Children(func() {
				ui.Text(tr("Source value")).FontSize(12).Color(mutedInk)
				ui.TextArea(&t.source, tr("Source value"), "").ReadOnly(true).FillWidth().Basis(0).Grow(1).FontSize(12).FontFace(gridFace)
			})
			ui.Scroll().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() {
				ui.Column().FillWidth().Gap(8).Children(func() {
					ui.Row().FillWidth().Gap(8).Children(func() {
						kinds, codecs := transformKinds, p.tab.workspace.plugins.codecs(sqlSurface)
						if !offersTransform(set, cell) {
							kinds = []transformKind{pluginTransform}
						} else if len(codecs) > 0 {
							kinds = append(slices.Clone(kinds), pluginTransform)
						}
						if len(codecs) == 1 {
							o.codec = codecs[0].key()
						}
						ui.Select(&o.kind, kinds, func(kind transformKind) string { return tr(transformNames[kind]) }).
							Label(tr("Conversion")).Basis(0).Grow(1).Height(28).FontSize(12)
						if enabled(ui.Button(tr("Convert")).Small().Height(28).FontSize(12).Background(primaryInk).Color(onPrimary), why == "" && !t.decoding).Clicked() {
							if o.kind == pluginTransform {
								t.decode(p, set, cell)
							} else {
								t.convert(set.at(cell).text)
							}
						}
					})
					t.declareOptions(p.tab.workspace)
					if about := transformHints[o.kind]; about != "" {
						formatHint(about)
					}
					switch {
					case why != "":
						ui.Wrap(why).FontSize(12).Color(mutedInk).FillWidth()
					case t.decoding:
						ui.Text(tr("Decoding…")).FontSize(12).Color(mutedInk)
					case t.made && t.problem != "":
						ui.Wrap(t.problem).FontSize(12).Color(danger).FillWidth()
					case t.made && t.result.file != nil:
						t.declareFile(p, view, cell)
					case t.made:
						t.declareText(p)
					}
				})
			})
		})
	})
}

var transformHints = map[transformKind]string{
	stripTransform:     "Includes line breaks and tabs. Literal escape sequences stay intact. Only the preview changes.",
	radixTransform:     "Integers only. Enter digits without a 0x, 0o or 0b prefix; an optional sign is supported.",
	encodeURLTransform: "URL component encoding (UTF-8). Decoding preserves + as a literal plus sign.",
	decodeURLTransform: "URL component encoding (UTF-8). Decoding preserves + as a literal plus sign.",
	pluginTransform:    "Only this cell's value is sent to the selected plugin when you convert. The result is a read-only preview and is never written back.",
	file64Transform:    "Binary content is decoded as raw bytes; recognized formats are labeled, everything else saves as .bin.",
}

func (t *transformView) declareOptions(w *workspace) {
	o := &t.options
	base := func(label string, value *int) {
		labeled(label, func() {
			ui.Select(value, []int{2, 8, 10, 16}, func(base int) string { return fmt.Sprint(base) }).Label(tr(label)).FillWidth().Height(28).FontSize(12)
		}).Basis(0).Grow(1)
	}
	switch o.kind {
	case pluginTransform:
		if codecs := w.plugins.codecs(sqlSurface); len(codecs) > 1 {
			labeled("Decoder", func() {
				keys, labels := []string{""}, map[string]string{"": tr("Choose a decoder…")}
				for _, codec := range codecs {
					keys, labels[codec.key()] = append(keys, codec.key()), codec.label
				}
				ui.Select(&o.codec, keys, func(key string) string { return labels[key] }).Label(tr("Decoder")).FillWidth().Height(28).FontSize(12)
			})
		}
	case stripTransform:
		ui.Checkbox(&o.clean, tr("Format JSON")).FontSize(12)
	case radixTransform:
		ui.Row().FillWidth().Gap(8).Children(func() {
			base("Source base", &o.from)
			base("Target base", &o.to)
		})
	case timestampTransform:
		ui.Row().FillWidth().Gap(8).Children(func() {
			labeled("Timestamp unit", func() {
				ui.Select(&o.unit, timestampUnits, transformUnit).Label(tr("Timestamp unit")).FillWidth().Height(28).FontSize(12)
			}).Basis(0).Grow(1)
			labeled("Time zone", func() {
				names := t.zones.Names
				if !slices.Contains(names, o.zone) {
					names = append([]string{o.zone}, names...)
				}
				ui.Combobox(&o.zone, names, nil, tr("Time zone")).FillWidth().Height(28).FontSize(12)
			}).Basis(0).Grow(1)
			labeled("Date format", func() {
				ui.Select(&o.pattern, momentPatterns, func(pattern string) string { return pattern }).Label(tr("Date format")).FillWidth().Height(28).FontSize(12)
			}).Basis(0).Grow(1.3)
		})
	}
}

func transformUnit(unit string) string {
	if unit == "auto" {
		return tr("Auto (10/13 digits)")
	}
	return tr(timestampUnitNames[unit])
}

func (t *transformView) declareText(p *resultPane) {
	page := ui.CurrentPage()
	ui.Row().FillWidth().Height(24).Gap(8).Items(ui.Center).Children(func() {
		title := trIn("cellTransform.result", "Result")
		if t.result.unit != "" {
			title += " · " + transformUnit(t.result.unit)
		}
		ui.Text(title).FontSize(12).Basis(0).Grow(1)
		if outlined(resultButton("Copy result", lucide.Copy, ink)).Height(24).Clicked() {
			_ = page.WriteClipboardText(t.result.text)
			p.say(tr("Copied"))
		}
	})
	ui.TextArea(&t.text, trIn("cellTransform.result", "Result"), "").ReadOnly(true).FillWidth().Height(96).FontSize(12).FontFace(gridFace)
}

func (t *transformView) declareFile(p *resultPane, view *resultGrid, cell datagrid.Cell) {
	if !t.result.file.known {
		formatHint("Format not recognized. Choose one manually to preview it and save with the matching extension.")
		var types []string
		for _, kind := range fileKinds {
			types = append(types, kind.mime)
		}
		choice(tr("Choose format"), "Select a format…", &t.picked, types, func(mime string) string {
			for _, kind := range fileKinds {
				if kind.mime == mime {
					return strings.ToUpper(kind.extension) + " · " + mime
				}
			}
			return mime
		})
	}
	file := t.file()
	ui.Row().FillWidth().Height(24).Gap(8).Items(ui.Center).Children(func() {
		ui.Text(strings.ToUpper(file.kind.extension) + " · " + byteSize(len(file.data))).FontSize(12).Basis(0).Grow(1)
		if outlined(resultButton("Save file", lucide.Download, ink)).Height(24).Clicked() {
			name := cellFileName(view.columns[cell.Column].Title, view.offset+cell.Row+1, file.kind.extension)
			ui.After(func() { p.tab.workspace.saveDecoded(name, *file) })
		}
	})
	if t.picked != "" && t.picture.Pix == nil && file.kind.image() {
		t.showPicture() // it was just said to be one
	}
	if picture := t.picture; picture.Pix != nil && file.kind.image() {
		// As wide as there is room for, and no taller than what is beside it.
		scale := min(1, 300/float32(picture.Width), 140/float32(picture.Height))
		ui.Image(picture).Size(float32(picture.Width)*scale, float32(picture.Height)*scale).Radius(4).Border(1, hairline)
	}
}

var notInCellFile = regexp.MustCompile(`[\\/:*?"<>|\x00-\x1f]+`)

// cellFileName is what a file from a cell is called at first.
func cellFileName(column string, row int, extension string) string {
	column = strings.Join(strings.Fields(notInCellFile.ReplaceAllString(column, "-")), "_")
	if runes := []rune(column); len(runes) > 48 {
		column = string(runes[:48])
	}
	if column == "" {
		column = "cell"
	}
	return fmt.Sprintf("%s-row-%d.%s", column, row, extension)
}

func (w *workspace) saveDecoded(name string, file decodedFile) {
	extension := file.kind.extension
	path, ok := w.askForFile(app.SaveFileOptions{
		SuggestedName: name, DefaultExtension: extension, Filters: []app.FileFilter{{Name: strings.ToUpper(extension), Pattern: "*." + extension}},
	})
	if !ok {
		return
	}
	w.background.run(func() func() {
		err := os.WriteFile(path, file.data, 0o600)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			w.toaster.Show(trf("Saved to %s", path), "", ui.ToastSuccess)
		}
	})
}
