package main

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (d *dataDictionary) declare(w *workspace) {
	if !d.open {
		return
	}
	ui.Key("data dictionary")
	back, next, start := false, false, false
	_, closed := dialog{name: "data dictionary", title: tr("Export Data Dictionary"), width: 980, height: min(760, w.height*0.88), stays: true}.declare(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Shrink(0).Children(func() {
				for i, step := range dictionarySteps {
					line := ui.Text(fmt.Sprintf("%d. %s", i+1, tr(step))).FontSize(12).Color(mutedInk)
					if dictionaryStep(i) == d.step {
						line.Color(ink).Weight(gfx.WeightMedium)
					}
				}
				ui.Spacer()
				if workButton("Load profile", outlineButton, nil).Clicked() {
					ui.After(func() { d.loadProfile(w) })
				}
				if workButton("Save profile", outlineButton, nil).Clicked() {
					ui.After(func() { d.saveProfile(w) })
				}
			})
			rule()
			if d.loading {
				smallText(tr("Reading structure…"))
			}
			if d.failure != "" {
				ui.Wrap(d.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth().Shrink(0)
			}
			ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
				switch d.step {
				case placesStep:
					d.declarePlaces(w)
				case objectsStep:
					d.declareObjects()
				case templateStep:
					d.declareTemplates(w)
				case layoutStep:
					d.declareLayout(w)
				case fileStep:
					d.declareFile(w)
				}
			})
		})
	}, func() {
		ui.Spacer()
		if d.step > placesStep {
			back = textButton(trIn("dataDictionary.back", "Back"), outlineButton, nil).Clicked()
		}
		if d.step < fileStep {
			next = enabled(textButton(tr("Next"), primaryButton, nil), d.canGoOn()).Clicked()
		} else {
			start = enabled(textButton(trIn("dataDictionary.start", "Start"), primaryButton, nil), d.canGoOn()).Clicked()
		}
	})
	switch {
	case back:
		d.step, d.failure = d.step-1, ""
	case next:
		ui.After(func() { d.next(w) })
	case start:
		ui.After(func() { d.export(w) })
	case closed:
		d.open = false
		d.loads++
	}
}

func (d *dataDictionary) declarePlaces(w *workspace) {
	list := func(title string, places []dictionaryPlace, none string) (changed bool) {
		ui.Key(title)
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Gap(8).Children(func() {
			ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			if len(places) == 0 && !d.loading {
				ui.Text(tr(none)).FontSize(14).Color(mutedInk)
			}
			ui.Scroll().FillWidth().Basis(0).Grow(1).Gap(8).Lazy().Children(func() {
				for i := range places {
					place := &places[i]
					ui.Key(place.name())
					line := ui.ToggleBase(&place.on, place.name()).Row().FillWidth().Height(24).Shrink(0).Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
					line.Children(func() {
						declareSquare(place.on)
						ui.Text(place.name()).FontSize(14).Color(ink).Ellipsis()
					})
					changed = line.Changed() || changed
				}
			})
		})
		return changed
	}
	ui.Row().Fill().Gap(16).Children(func() {
		if list("Databases", d.databases, "No databases") && d.schemas {
			ui.After(func() { d.listSchemas(w, nil) })
		}
		if d.schemas {
			list("Schemas", d.places, "This database has no separate schemas.")
		}
	})
}

func (d *dataDictionary) declareObjects() {
	query := strings.ToLower(strings.TrimSpace(d.search))
	shown := func(i int) bool { return query == "" || strings.Contains(strings.ToLower(d.objects[i].path()), query) }
	row := func(content func()) {
		ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Children(content)
	}
	ui.Row().Fill().Gap(12).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Gap(8).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.TextField(&d.search, tr("Search objects"), tr("Search objects")).Basis(0).Grow(1).Height(28).FontSize(12)
				if workButton(trIn("dataDictionary.selectAll", "All"), outlineButton, nil).Clicked() {
					d.order = nil
					for i := range d.objects {
						if shown(i) {
							d.order = append(d.order, i)
						}
					}
				}
				if workButton(trIn("dataDictionary.selectNone", "None"), outlineButton, nil).Clicked() {
					d.order = slices.DeleteFunc(d.order, shown)
				}
			})
			ui.Scroll().FillWidth().Basis(0).Grow(1).Radius(4).Border(1, hairline).Lazy().Children(func() {
				for i, object := range d.objects {
					if !shown(i) {
						continue
					}
					ui.KeyInt(i)
					on := slices.Contains(d.order, i)
					line := ui.ToggleBase(&on, object.path()).FillWidth().Height(28).Shrink(0).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
					line.Children(func() {
						row(func() {
							declareSquare(on)
							ui.Text(object.path()).FontSize(13).Color(ink).Ellipsis().Basis(0).Grow(1)
							smallText(tr(dropNames[objectKind(object.Kind)]))
						})
					})
					if line.Changed() {
						d.order = slices.DeleteFunc(d.order, func(other int) bool { return other == i })
						if on {
							d.order = append(d.order, i)
						}
					}
				}
			})
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Gap(8).Children(func() {
			ui.Row().Height(28).Items(ui.Center).Children(func() {
				ui.Text(trf("Export order (%d)", len(d.order))).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			})
			ui.Scroll().FillWidth().Basis(0).Grow(1).Radius(4).Border(1, hairline).Lazy().Children(func() {
				for at, i := range d.order {
					ui.KeyInt(i)
					row(func() {
						ui.Text(d.objects[i].path()).FontSize(13).Color(ink).Ellipsis().Basis(0).Grow(1)
						if at > 0 && choiceIcon("Up", lucide.ChevronUp).Clicked() {
							ui.After(func() { d.order[at], d.order[at-1] = d.order[at-1], d.order[at] })
						}
						if at < len(d.order)-1 && choiceIcon("Down", ChevronDown).Clicked() {
							ui.After(func() { d.order[at], d.order[at+1] = d.order[at+1], d.order[at] })
						}
					})
				}
			})
		})
	})
}

func (d *dataDictionary) declareTemplates(w *workspace) {
	ui.Column().FillWidth().Gap(8).Children(func() {
		for _, template := range []struct{ id, name, about string }{
			{"standard", "Standard", "Cover, contents, introduction, and indexes."},
			{"detailed", "Detailed", "Landscape pages with indexes, foreign keys, and a longer introduction."},
			{"compact", "Compact", "Columns only, no cover or contents."},
			{"catalog", "Catalog", "Cover and contents, without indexes."},
			{"reference", "Reference", "Large landscape pages with indexes and contents."},
		} {
			ui.Key(template.id)
			card := ui.RadioBase(&d.template, template.id, template.name).FillWidth().PadX(12).PadY(8).Radius(4).Border(1, hairline).Items(ui.Start).Focus(focusLook())
			if d.template == template.id {
				card.Border(1, ink).Background(muted)
			}
			card.Children(func() {
				ui.Column().Gap(2).Children(func() {
					ui.Text(tr(template.name)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
					smallText(tr(template.about))
				})
			})
			if card.Changed() {
				ui.After(func() { d.choose(w, template.id) })
			}
		}
	})
}

func (d *dataDictionary) declareLayout(w *workspace) {
	l := &d.layout
	field := func(label string, value *string) {
		ui.Key(label)
		titled(label, func() { ui.TextField(value, tr(label), "").FillWidth().Height(32) }).FillWidth()
	}
	option := func(label string, on *bool) {
		ui.Key(label)
		checkLine(on, label)
	}
	column := func(content func()) {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(12).Children(content)
	}
	ui.Scroll().Fill().Children(func() {
		ui.Row().FillWidth().Gap(24).Items(ui.Start).PadSides(0, 12, 12, 2).Children(func() {
			column(func() {
				option("Include cover", &l.Cover)
				field("Header", &l.Header)
				field("Title", &l.Title)
				field("Subtitle", &l.Subtitle)
				field("Remarks", &l.Remarks)
				field("Cover footer", &l.CoverFooter)
				option("Include table of contents", &l.Contents)
				option("Include breadcrumbs header", &l.Breadcrumbs)
				option("Include left footer", &l.Footer)
				ui.TextField(&l.LeftFooter, tr("Include left footer"), "").FillWidth().Height(32)
			})
			column(func() {
				option("Include page number", &l.PageNumbers)
				option("Include introduction", &l.Introduces)
				ui.TextArea(&l.Introduction, tr("Include introduction"), "").FillWidth().Height(96).FontSize(14)
				option("Include indexes and foreign keys", &l.Details)
				titled("Paper", func() { choice("Paper", "", &l.Paper, []string{"A4", "A3", "Letter", "Legal"}, itself) }).FillWidth()
				titled("Orientation", func() {
					choice("Orientation", "", &l.Orientation, []string{"portrait", "landscape"}, func(name string) string {
						return tr(map[string]string{"portrait": "Portrait", "landscape": "Landscape"}[name])
					})
				}).FillWidth()
				field("Margin (cm)", &d.margin)
				if margin, err := strconv.ParseFloat(strings.TrimSpace(d.margin), 64); err == nil {
					l.Margin = min(max(margin, 0.5), 4)
				}
				titled("Font size", func() {
					size := 1
					if l.BodySize < 9 {
						size = 0
					} else if l.BodySize > 9 {
						size = 2
					}
					before := size
					choice("Font size", "", &size, []int{1, 0, 2}, func(size int) string {
						return trIn([]string{"dataDictionary.fontSmall", "dataDictionary.fontMedium", "dataDictionary.fontLarge"}[size], []string{"Small", "Medium", "Large"}[size])
					})
					if size != before { // setFontSize of the web client
						l.HeadingSize, l.BodySize = []int{14, 16, 18}[size], []int{8, 9, 10}[size]
					}
				}).FillWidth()
				if workButton("Preview", outlineButton, &lucide.Eye).Self(ui.Start).Clicked() {
					ui.After(func() { d.preview(w) })
				}
			})
		})
	})
}

func (d *dataDictionary) declareFile(w *workspace) {
	ui.Column().Width(576).Gap(12).Children(func() {
		titled("Format", func() {
			before := d.format
			var extensions []string
			names := map[string]string{}
			for _, format := range dictionaryFormats {
				extensions = append(extensions, format.extension)
				names[format.extension] = format.name
			}
			choice("Format", "", &d.format, extensions, func(extension string) string { return names[extension] })
			if d.format != before && d.path != "" {
				d.path = strings.TrimSuffix(d.path, "."+before) + "." + d.format
			}
		}).FillWidth()
		titled("Export to file", func() {
			ui.Row().FillWidth().Gap(8).Children(func() {
				ui.TextField(&d.path, tr("Export to file"), d.fileName()).Basis(0).Grow(1).Height(32)
				if textButton(tr("Browse"), outlineButton, nil).Clicked() {
					ui.After(func() { d.browse(w) })
				}
			})
		}).FillWidth()
		checkLine(&d.stamped, "Append timestamp to file name")
		checkLine(&d.replaces, "Overwrite existing file")
		checkLine(&d.goesOn, "Continue on error")
	})
}
