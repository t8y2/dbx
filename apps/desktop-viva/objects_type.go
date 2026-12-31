package main

import (
	"cmp"
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type typeInfo struct {
	Kind    string       `json:"kind"`
	Comment string       `json:"comment"`
	Members []typeMember `json:"members"`
	Rules   struct {
		BaseType    string `json:"baseType"`
		NotNull     bool   `json:"notNull"`
		Default     string `json:"default"`
		Collation   string `json:"collation"`
		Constraints []struct {
			Name       string `json:"name"`
			Definition string `json:"definition"`
		} `json:"domainConstraints"`
		RangeSubtype    string `json:"rangeSubtype"`
		RangeMultirange string `json:"rangeMultirangeName"`
	} `json:"properties"`
	DDL struct {
		SQL      string   `json:"sql"`
		Complete bool     `json:"complete"`
		Warnings []string `json:"warnings"`
	} `json:"ddl"`
}

type typeMember struct {
	Name      string  `json:"name"`
	DataType  string  `json:"dataType"`
	Ordinal   int     `json:"ordinal"`
	Nullable  *bool   `json:"nullable"`
	Default   *string `json:"default"`
	Comment   *string `json:"comment"`
	EnumValue string  `json:"enumValue"`
}

type typeTab uint8

const (
	typeMembers typeTab = iota
	typeProperties
	typeDDL
)

// typePanel tells what a type of a schema is made of. It follows CustomTypeInfoPanel.vue.
type typePanel struct {
	workspace *workspace
	object    objectRequest
	tab       typeTab
	info      *typeInfo
	failure   string
	loads     int // tells the reply of the last load from one it replaced
	ddl       sqlPreview
	width     float32 // of the panel
}

func (p *typePanel) show(object objectRequest) {
	p.object, p.tab, p.info = object, typeMembers, nil
	p.load()
}

func (p *typePanel) load() {
	p.loads++
	p.failure = ""
	load, object, w := p.loads, p.object, p.workspace
	w.background.run(func() func() {
		info := &typeInfo{}
		err := w.core.call("tree.type", object, info)
		return func() {
			if p.loads != load {
				return
			}
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.info = info
			p.ddl.show(dialectFor(w.databaseType(object.target)), cmp.Or(info.DDL.SQL, "No DDL is available for this type."))
			if info.Kind != "composite" && info.Kind != "enum" {
				p.tab = max(p.tab, typeProperties)
			}
		}
	})
}

// declare shows the type below the header of the panel.
func (p *typePanel) declare() {
	switch {
	case p.failure != "":
		declareNotice(p.failure, danger, false)
		return
	case p.info == nil:
		declareNotice(tr("Loading..."), mutedInk, true)
		return
	}
	ui.Row().FillWidth().Height(33).Shrink(0).PadX(8).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		for tab, name := range []string{"Members", "Properties", "DDL"} {
			if typeTab(tab) == typeMembers && p.info.Kind != "composite" && p.info.Kind != "enum" {
				continue
			}
			button := ui.ButtonBase(tr(name)).Height(24).PadX(8).Radius(4).Items(ui.Center).Focus(focusLook())
			color := mutedInk
			if p.tab == typeTab(tab) {
				button.Background(accent)
				color = ink
			}
			button.Children(func() { ui.Text(tr(name)).FontSize(12).Color(color) })
			if button.Clicked() {
				p.tab = typeTab(tab)
			}
		}
		if p.tab == typeDDL && p.info.DDL.SQL != "" {
			ui.Spacer()
			if browserButton("Copy DDL", lucide.Copy, ink).Clicked() {
				p.workspace.copyText(p.info.DDL.SQL)
			}
		}
	})
	if p.tab == typeDDL {
		p.declareDDL()
		return
	}
	area := ui.Scroll().FillWidth().Basis(0).Grow(1).Sideways()
	area.Draw(func(d *ui.DrawContext) { p.width = d.Rect.Width })
	area.Children(func() {
		switch {
		case p.tab == typeProperties:
			p.declareProperties()
		case len(p.info.Members) == 0:
			ui.Row().FillWidth().PadY(32).Center().Children(func() { ui.Text(tr("This type has no members.")).FontSize(12).Color(mutedInk) })
		case p.info.Kind == "enum":
			for i, member := range p.info.Members {
				ui.KeyInt(i)
				typeRow([]float32{24, 0}, []string{fmt.Sprint(member.Ordinal), member.EnumValue}, 1)
			}
		default:
			p.declareFields()
		}
	})
}

// declareFields lists the fields of a composite type in columns as wide as what is in them.
func (p *typePanel) declareFields() {
	names := []string{"#", "Name", "Type", "Nullable", "Default", "Comment"}
	text := func(value *string) string { return cmp.Or(deref(value), "—") }
	lines := make([][]string, len(p.info.Members))
	widths := make([]float32, len(names))
	fit := func(column int, text string, cell float32) {
		widths[column] = max(widths[column], float32(textCells(text))*cell+8)
	}
	for column, name := range names {
		fit(column, name, 6)
	}
	for i, member := range p.info.Members {
		nullable := "—"
		if member.Nullable != nil {
			nullable = map[bool]string{true: "✓", false: "✗"}[*member.Nullable]
		}
		lines[i] = []string{fmt.Sprint(member.Ordinal), member.Name, member.DataType, nullable, text(member.Default), text(member.Comment)}
		for column, value := range lines[i] {
			fit(column, value, 7)
		}
	}
	width := float32(24 + 16*(len(widths)-1))
	for _, column := range widths {
		width += column
	}
	ui.Column().Width(max(width, p.width)).Children(func() {
		ui.Row().FillWidth().Height(28).PadX(12).Gap(16).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
			for i, name := range names {
				typeCell(widths[i]).Children(func() { ui.Text(tr(name)).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk) })
			}
		})
		for i, line := range lines {
			ui.KeyInt(i)
			typeRow(widths, line, 1)
		}
	})
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func typeCell(width float32) ui.Box {
	cell := ui.Row().Items(ui.Center)
	if width == 0 {
		return cell.Basis(0).Grow(1)
	}
	return cell.Width(width).Shrink(0)
}

// typeRow is a line of the panel. The first cells up to muting are muted.
func typeRow(widths []float32, cells []string, muting int) {
	ui.Row().FillWidth().PadX(12).PadY(6).Gap(16).Items(ui.Start).DrawOver(drawLowerEdge).Children(func() {
		for i, text := range cells {
			ui.KeyInt(i)
			typeCell(widths[i]).Children(func() {
				value := ui.Wrap(text).FontSize(11).LineHeight(16).Color(ink).FillWidth()
				if i < muting {
					value.Color(mutedInk)
				} else {
					value.Mono()
				}
			})
		}
	})
}

func (p *typePanel) declareProperties() {
	rules := &p.info.Rules
	lines := []detail{{name: tr("Comment"), value: p.info.Comment}, {name: tr("Base type"), value: rules.BaseType}}
	if rules.NotNull {
		lines = append(lines, detail{name: tr("Not null"), value: "true"})
	}
	lines = append(lines, detail{name: tr("Default"), value: rules.Default}, detail{name: tr("Collation"), value: rules.Collation})
	for _, constraint := range rules.Constraints {
		name := tr("Constraint")
		if constraint.Name != "" {
			name += " · " + constraint.Name
		}
		lines = append(lines, detail{name: name, value: constraint.Definition})
	}
	lines = append(lines, detail{name: tr("Range subtype"), value: rules.RangeSubtype}, detail{name: tr("Multirange type"), value: rules.RangeMultirange})
	any := false
	for i, line := range lines {
		if line.value == "" {
			continue
		}
		any = true
		ui.KeyInt(i)
		typeRow([]float32{120, 0}, []string{line.name, line.value}, 1)
	}
	if !any {
		ui.Text(tr("No attributes available.")).FontSize(12).Color(mutedInk).MarginX(12).MarginY(8)
	}
}

func (p *typePanel) declareDDL() {
	if !p.info.DDL.Complete && len(p.info.DDL.Warnings) > 0 {
		ui.Column().FillWidth().Shrink(0).PadX(12).PadY(6).Background(warning.WithAlpha(0.1)).DrawOver(drawLowerEdge).Children(func() {
			ui.Wrap(strings.Join(p.info.DDL.Warnings, "\n")).FontSize(11).Color(warning).FillWidth()
		})
	}
	p.ddl.fill(paper, previewLineHeight)
}

var typeKindNames = map[string]string{
	"base": "Base", "composite": "Composite", "domain": "Domain", "enum": "Enum", "range": "Range", "multirange": "Multirange",
}
