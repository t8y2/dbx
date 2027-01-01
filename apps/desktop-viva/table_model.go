package main

import (
	"encoding/json"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// generatedModels is what the web client's code writes about the columns of a table.
type generatedModels struct {
	Shape        json.RawMessage `json:"shape"` // what a template is filled with
	ClassName    string          `json:"className"`
	UnknownTypes bool            `json:"unknownTypes"`
	Formats      []modelFormat   `json:"formats"`
	Templates    []struct {
		modelTemplate
		filledTemplate
	} `json:"templates"`
}

// modelFormat is a language, with the code without and with the comments above it.
type modelFormat struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Extension string `json:"extension"`
	Code      string `json:"code"`
	Commented string `json:"commented"`
}

// modelTemplate is a format of the user's own, as the settings of all clients have it.
type modelTemplate struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Extension string `json:"extension"`
	Body      string `json:"body"`
}

type filledTemplate struct {
	Code  string `json:"code"`
	Error string `json:"error"`
}

const (
	defaultModelFormat = "typescript"
	newTemplateBody    = "{{table.name}}\n{{#columns}}{{column.name}}: {{column.type}}\n{{/columns}}"
	modelLine          = 18.6
)

var templateExtension = regexp.MustCompile(`^[a-zA-Z0-9]+$`)

// modelDialog writes a table as a model of a programming language (ModelGenerateDialog.vue).
type modelDialog struct {
	table            []writtenTable // what it is about; none while it is closed
	loads            int            // tells the reply of the last load from one it replaced
	loading          bool
	failure          string
	models           generatedModels
	selected, search string
	comments         bool

	draft   *modelTemplate // that is edited
	preview filledTemplate // of the draft
	filled  string         // the body preview is of
	saving  bool

	code modelCode
}

// modelCode shows generated code in the colors of GitHub.
type modelCode struct {
	source, language string
	dark             bool
	view             *codeeditor.Editor
	style            components.CodeEditorStyle
}

var modelColorsDark bool

var _ = themed(func(pick shades) { modelColorsDark = pick(gfx.Color{}, ink) == ink })

// generateModel opens the dialog on a table.
func (w *workspace) generateModel(n *treeNode) {
	d := &w.tableForms.model
	*d = modelDialog{table: writtenTables([]*treeNode{n}), loads: d.loads, selected: defaultModelFormat}
	d.load(w)
}

func (d *modelDialog) load(w *workspace) {
	d.loads++
	load := d.loads
	d.loading, d.failure = true, ""
	writeTables(w, "model", d.table, nil, func(models generatedModels, err error) {
		if d.loads != load {
			return
		}
		d.loading = false
		if err != nil {
			d.models, d.failure = generatedModels{}, said(err.Error())
			return
		}
		d.models, d.filled = models, ""
	})
}

func (d *modelDialog) template() (modelTemplate, filledTemplate, bool) {
	for _, template := range d.models.Templates {
		if template.ID == d.selected {
			return template.modelTemplate, template.filledTemplate, true
		}
	}
	return modelTemplate{}, filledTemplate{}, false
}

func (d *modelDialog) format() modelFormat {
	if i := slices.IndexFunc(d.models.Formats, func(f modelFormat) bool { return f.ID == d.selected }); i >= 0 {
		return d.models.Formats[i]
	}
	return modelFormat{}
}

// shown is the code to show, the language to color it as, the extension of a file of it and
// the title above it.
func (d *modelDialog) shown() (code filledTemplate, language, extension, title string) {
	if d.draft != nil {
		return d.preview, "", d.draft.Extension, tr("Edit template")
	}
	if template, filled, ok := d.template(); ok {
		return filled, "", template.Extension, template.Name
	}
	format := d.format()
	code.Code = format.Code
	if d.comments {
		code.Code = format.Commented
	}
	return code, modelLanguage(format.ID), format.Extension, format.Label
}

// modelLanguage is the language modelCodeHighlighter.ts colors a format as.
func modelLanguage(format string) string {
	switch format {
	case "zod", "yup", "joi":
		return "typescript"
	case "pydantic", "python-dataclass":
		return "python"
	case "go-struct":
		return "go"
	case "rust-struct":
		return "rust"
	}
	return format
}

// fill has the draft written again when its body is another one.
func (d *modelDialog) fill(w *workspace) {
	if d.draft == nil || d.loading || d.failure != "" || d.filled == d.draft.Body {
		return
	}
	body := d.draft.Body
	d.filled = body
	writeTables(w, "modelTemplate", d.table, map[string]any{"shape": d.models.Shape, "body": body}, func(filled filledTemplate, err error) {
		if d.filled != body {
			return
		}
		if err != nil {
			filled = filledTemplate{Error: said(err.Error())}
		}
		d.preview = filled
	})
}

// keep stores the templates with one of them changed or removed, and reads them again.
func (d *modelDialog) keep(w *workspace, changed modelTemplate, remove bool) {
	templates := []modelTemplate{}
	for _, template := range d.models.Templates {
		if template.ID != changed.ID {
			templates = append(templates, template.modelTemplate)
		}
	}
	selected := defaultModelFormat
	if !remove {
		changed.Name = strings.TrimSpace(changed.Name)
		templates, selected = append(templates, changed), changed.ID
	}
	d.saving = true
	w.background.run(func() func() {
		err := w.core.updateSettings(settingsPatch{Editor: map[string]any{"modelGenerationTemplates": templates}})
		var stored storedSettings
		if err == nil {
			stored, err = w.core.settings()
		}
		return func() {
			d.saving = false
			if err != nil {
				w.report(err)
				return
			}
			w.settings.stored = stored
			if d.table != nil {
				d.selected, d.draft = selected, nil
				d.load(w)
			}
		}
	})
}

func (d *modelDialog) save(w *workspace, code, name string) {
	extension := name[strings.LastIndexByte(name, '.')+1:]
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: name, DefaultExtension: extension, Filters: []app.FileFilter{{Name: extension, Pattern: "*." + extension}}})
	if err != nil {
		w.reportPicker(err)
		return
	}
	if path == "" {
		return
	}
	if err := os.WriteFile(path, []byte(code), 0o600); err != nil {
		w.toaster.Show(trf("Export failed: %s", err), "", ui.ToastError)
		return
	}
	w.tasks.say(w, "Exported", path)
}

func (d *modelDialog) declare(w *workspace) {
	if d.table == nil {
		return
	}
	d.fill(w)
	ui.Key("model")
	page := ui.PageBounds()
	frame := dialog{name: "model", title: tr("Generate model") + " · " + d.table[0].Name, width: min(1180, page.Width*0.95), height: min(780, page.Height*0.9), fills: true, flush: true}
	dismissed, closed := frame.declare(func() {
		rule()
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			d.declareFormats(w)
			ui.Slot().Width(1).FillHeight().Shrink(0).Background(hairline)
			d.declareCode(w)
		})
	}, nil)
	if dismissed || closed {
		*d = modelDialog{loads: d.loads + 1}
	}
}

// declareFormats is the list at the side.
func (d *modelDialog) declareFormats(w *workspace) {
	ui.Column().Width(256).FillHeight().Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Column().FillWidth().Pad(12).Shrink(0).Children(func() {
			ui.TextField(&d.search, tr("Search languages"), tr("Search languages")).Icon(lucide.Search).FillWidth().Height(32).FontSize(14).AutoFocus()
		})
		rule()
		search := strings.ToLower(strings.TrimSpace(d.search))
		found := func(name string) bool { return strings.Contains(strings.ToLower(name), search) }
		ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Pad(8).Children(func() {
			ui.Column().FillWidth().Gap(4).Children(func() {
				heading := func(text string) {
					ui.Text(strings.ToUpper(tr(text))).FontSize(10).Weight(gfx.WeightSemibold).Color(mutedInk).PadX(8).PadY(4)
				}
				entry := func(id, name string) {
					ui.Key(id)
					chosen := d.selected == id && d.draft == nil
					button := ui.ButtonBase(name).FillWidth().Height(36).Shrink(0).PadX(12).Justify(ui.Start).Items(ui.Center).Radius(6).Focus(focusLook())
					tint, weight := ink, gfx.WeightRegular
					if chosen {
						button.Background(primaryInk.WithAlpha(0.1))
						tint, weight = primaryInk, gfx.WeightMedium
					} else {
						button.Hover(ui.Look{}.Background(muted))
					}
					button.Children(func() { ui.Text(name).FontSize(14).Weight(float32(weight)).Color(tint).Ellipsis() })
					if button.Clicked() {
						d.selected, d.draft = id, nil
						ui.Canvas().RequestFrame()
					}
				}
				listed := 0
				heading("Languages")
				for _, format := range d.models.Formats {
					if found(format.Label) {
						entry(format.ID, format.Label)
						listed++
					}
				}
				own := 0
				for _, template := range d.models.Templates {
					if !found(template.Name) {
						continue
					}
					if own++; own == 1 {
						ui.Slot().Height(8)
						heading("Custom templates")
					}
					entry(template.ID, template.Name)
				}
				if listed+own == 0 && !d.loading {
					ui.Wrap(tr("No matching languages or templates")).FontSize(12).Color(mutedInk).PadX(12).PadY(24).FillWidth()
				}
			})
		})
		rule()
		template, _, custom := d.template()
		deletes := custom && d.draft == nil
		refresh := func() {
			if enabled(sizedButton("Refresh", outlineButton, nil, 28, 12.8), !d.loading).Clicked() {
				ui.After(func() { d.load(w) })
			}
		}
		ui.Column().FillWidth().Pad(12).Gap(8).Shrink(0).Children(func() {
			ui.Row().FillWidth().Gap(8).Children(func() {
				label := "Add template"
				if custom {
					label = "Edit template"
				}
				if enabled(sizedButton(label, outlineButton, nil, 28, 12.8), d.models.Shape != nil).Clicked() {
					edited := template
					if !custom {
						edited = modelTemplate{ID: randomID(), Extension: "txt", Body: newTemplateBody}
					}
					d.draft, d.filled, d.preview = &edited, "", filledTemplate{}
					ui.Canvas().RequestFrame()
				}
				if !deletes {
					refresh()
					return
				}
				if enabled(sizedButton("Delete template", outlineButton, nil, 28, 12.8), !d.saving).Clicked() {
					ui.After(func() { d.keep(w, template, true) })
				}
			})
			if deletes { // three do not fit beside each other
				refresh()
			}
		})
	})
}

// declareCode is the code of the chosen format, and the form of a template.
func (d *modelDialog) declareCode(w *workspace) {
	code, language, extension, title := d.shown()
	name := d.models.ClassName + "." + extension
	ready := !d.loading && code.Code != "" && code.Error == ""
	ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Pad(20).Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Shrink(0).Children(func() {
			ui.Column().Children(func() {
				smallText(tr("Output format"))
				ui.Text(title).FontSize(18).LineHeight(28).Weight(gfx.WeightSemibold).Color(ink)
			})
			ui.Spacer()
			if _, _, custom := d.template(); !custom && d.draft == nil {
				ui.Checkbox(&d.comments, tr("Show header comments")).FontSize(12).Gap(8)
			}
		})
		if d.draft != nil {
			d.declareDraft(w)
		}
		switch {
		case d.loading:
			ui.Text(tr("Loading structure…")).FontSize(14).Color(mutedInk)
			ui.Spacer()
		case d.failure != "" || code.Error != "":
			ui.Wrap(d.failure + code.Error).FontSize(14).LineHeight(20).Color(danger).FillWidth()
			ui.Spacer()
		default:
			if d.models.UnknownTypes {
				smallText(tr("Some database types are unknown. Review their generated types before use.")).Shrink(0)
			}
			d.code.declare(code.Code, language)
		}
		ui.Row().FillWidth().Gap(8).Shrink(0).Children(func() {
			ui.Spacer()
			if enabled(textButton(tr("Copy code"), outlineButton, nil), ready).Clicked() {
				w.copyText(code.Code)
			}
			if enabled(wordedButton(tr("Save code")+" · "+name, primaryButton, nil, 32, 14), ready && !d.saving && templateExtension.MatchString(extension)).Clicked() {
				ui.After(func() { d.save(w, code.Code, name) })
			}
		})
	})
}

func (d *modelDialog) declareDraft(w *workspace) {
	draft := d.draft
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(8).Radius(10).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Row().FillWidth().Gap(8).Children(func() {
			field := func(label string, value *string) {
				ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
					ui.Text(tr(label)).FontSize(14).Color(ink)
					ui.TextField(value, tr(label), "").FillWidth().Height(32)
				})
			}
			field("Template name", &draft.Name)
			field("File extension", &draft.Extension)
		})
		ui.Wrap(tr("Variables: table.name, table.schema, table.comment, class.name; inside a columns section: column.name, column.type, column.originalType, column.comment, column.defaultValue, column.nullable, column.primaryKey. Use double braces for variables, #columns and /columns for loops, #column.nullable and /column.nullable for conditional sections.")).
			FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		ui.TextArea(&draft.Body, tr("Template source"), "").FillWidth().Height(112).FontSize(12).Radius(4).Mono()
		complete := strings.TrimSpace(draft.Name) != "" && templateExtension.MatchString(draft.Extension) && d.preview.Error == "" && d.filled == draft.Body
		ui.Row().Children(func() {
			if enabled(textButton(tr("Save"), primaryButton, nil), complete && !d.saving).Clicked() {
				changed := *draft
				ui.After(func() { d.keep(w, changed, false) })
			}
		})
	})
}

func (c *modelCode) declare(source, language string) {
	if c.view == nil || c.source != source || c.language != language || c.dark != modelColorsDark {
		c.source, c.language, c.dark = source, language, modelColorsDark
		c.view = codeeditor.New(textedit.NewEditor(strings.ReplaceAll(source, "\t", "    ")))
		c.view.Document.SetSelection(textedit.Range{})
		syntax := codeeditor.NewSyntax(language, c.view.Document.String(), c.dark)
		c.view.Snapshot = components.CodeEditorSnapshot{
			Style: &c.style, Gutter: &components.CodeEditorGutter{}, FontSize: 12, ReadOnly: true,
			HighlightLine: syntax.Line, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
		}
	}
	c.style = codeStyle
	c.style.ScrollPastEnd, c.style.GutterBorder, c.style.CurrentLine, c.style.TextInset = false, ui.Color{}, ui.Color{}, 0
	// The web client puts muted at 30% over the page; the editor paints one opaque color.
	mix := func(below, above float32) float32 { return below + (above-below)*0.3 }
	fill := gfx.Color{Red: mix(paper.Red, muted.Red), Green: mix(paper.Green, muted.Green), Blue: mix(paper.Blue, muted.Blue), Alpha: 1}
	c.style.LineHeight, c.style.Background = modelLine, fill
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Pad(16).Radius(10).Border(1, hairline).Background(fill).Children(func() {
		codeeditor.View(tr("Generated code"), c.view).Fill()
	})
}
