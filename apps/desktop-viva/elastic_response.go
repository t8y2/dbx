package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// responseView is a way to look at the answer to a request.
type responseView uint8

const (
	responseJSON responseView = iota
	responseRaw
	responseHits
)

// responsePane shows the answer to a request to Elasticsearch: one that is no rows, and that
// of a search in place of its rows.
type responsePane struct {
	open bool // in place of the rows
	of   *statementResult
	view responseView

	status int
	body   string
	laid   string // the body laid out, or "" when it is no JSON
	hits   []responseHit
	hit    int
	hitten string // the document that is shown, laid out

	json, doc jsonView
	raw       sqlView
	rawStyle  components.CodeEditorStyle
	list      ui.ListState
	find      textFind

	profile profilePane
}

type responseHit struct {
	label string
	text  json.RawMessage
}

// ofRequest reports whether the result is of a request to Elasticsearch, and not of SQL.
func (r *statementResult) ofRequest() bool {
	return speaksElastic(r.grid.databaseType) && isRequest(r.SQL)
}

// answer is the status and the body of an answer that is no rows.
func (r *statementResult) answer() (status int, body string, ok bool) {
	set := &r.result
	if len(set.Columns) != 2 || set.Columns[0] != "status" || set.Columns[1] != "response" || len(set.Rows) != 1 || !r.ofRequest() {
		return 0, "", false
	}
	status, err := strconv.Atoi(set.Rows[0][0].text)
	return status, set.Rows[0][1].text, err == nil
}

// refused reports whether the answer to a request says that it failed.
func (run *statementRun) refused() bool {
	set := &run.result
	if !isRequest(run.SQL) || len(set.Columns) == 0 || set.Columns[0] != "status" || len(set.Rows) == 0 {
		return false
	}
	status, err := strconv.Atoi(set.Rows[0][0].text)
	return err == nil && status >= 400
}

// showsGrid reports whether the rows of a result are on screen.
func (p *resultPane) showsGrid(current *statementResult) bool {
	return p.view == tableData && current != nil && current.hasRows() && !p.showsResponse(current)
}

// showsResponse reports whether an answer is, in their place.
func (p *resultPane) showsResponse(current *statementResult) bool {
	if p.view != tableData || current == nil || current.Error != "" {
		return false
	}
	_, _, bare := current.answer()
	return bare || p.response.open && current.result.Body != ""
}

// follow takes up the answer of a result. Another one is shown as rows first.
func (v *responsePane) follow(r *statementResult) {
	if v.of == r && (r.result.Body == v.body || r.result.Body == "") {
		return
	}
	*v = responsePane{of: r, status: 200, body: r.result.Body}
	if status, body, ok := r.answer(); ok {
		v.status, v.body = status, body
	}
	var laid bytes.Buffer
	if json.Indent(&laid, []byte(v.body), "", "  ") != nil {
		v.view = responseRaw
		return
	}
	v.laid = laid.String()
	var response struct {
		Hits struct {
			Hits []json.RawMessage `json:"hits"`
		} `json:"hits"`
	}
	if json.Unmarshal([]byte(v.body), &response) != nil {
		return
	}
	for i, text := range response.Hits.Hits {
		var hit struct {
			ID string `json:"_id"`
		}
		if json.Unmarshal(text, &hit) != nil {
			continue
		}
		if hit.ID == "" {
			hit.ID = strconv.Itoa(i + 1)
		}
		v.hits = append(v.hits, responseHit{hit.ID, text})
	}
	v.choose(0)
}

func (v *responsePane) choose(hit int) {
	if v.hit, v.hitten = hit, ""; hit < len(v.hits) {
		var laid bytes.Buffer
		if json.Indent(&laid, v.hits[hit].text, "", "  ") == nil {
			v.hitten = laid.String()
		}
	}
}

func (v *responsePane) declare(p *resultPane, r *statementResult) {
	v.follow(r)
	_, _, bare := r.answer()
	paneBar(func() {
		paneBadge(lucide.CodeXml)
		ui.Row().Height(28).Shrink(0).Pad(2).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.45)).Children(func() {
			choice := func(view responseView, label string, enabled bool) {
				if paneChoice(tr(label), v.view == view).Disabled(!enabled).Clicked() {
					v.view = view
				}
			}
			choice(responseRaw, "Raw content", true)
			choice(responseJSON, "JSON view", v.laid != "")
			if len(v.hits) > 0 {
				choice(responseHits, "Document View", true)
			}
			if !bare && paneChoice(tr("Table Data"), true).Clicked() {
				v.open = false
			}
		})
		ui.Spacer()
		tint := statusTint(v.status)
		ui.Row().Height(21).Shrink(0).PadX(8).Radius(11).Border(1, tint.line).Background(tint.fill).Items(ui.Center).Children(func() {
			ui.Text(fmt.Sprintf("HTTP %s", strconv.Itoa(v.status))).FontSize(11).Mono().Weight(gfx.WeightMedium).Color(tint.ink)
		})
		if paneTool("Copy JSON", lucide.Copy, true) {
			text := v.body
			if v.view == responseHits {
				text = v.hitten
			}
			p.tab.workspace.copyText(text)
		}
	})
	rule()
	switch v.view {
	case responseRaw:
		v.rawStyle = codeStyle
		v.rawStyle.GutterBorder, v.rawStyle.ScrollPastEnd = gfx.Color{}, false
		ui.Column().FillWidth().Basis(0).Grow(1).PadX(12).PadTop(16).Children(func() {
			v.find.over(&v.raw, func() ui.Box {
				return v.raw.show(tr("Raw content"), v.body, components.CodeEditorSnapshot{
					FontSize: 14, TabWidth: 2, Style: &v.rawStyle, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
				}).FillWidth().Basis(0).Grow(1)
			})
		})
	case responseJSON:
		v.find.over(&v.json.sqlView, func() ui.Box { return v.json.declare(tr("JSON view"), v.laid).FillWidth().Basis(0).Grow(1) })
	case responseHits:
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			ui.Column().Width(208).FillHeight().Shrink(0).Pad(6).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
				ui.List(&v.list, len(v.hits), func(row ui.ListRow) {
					hit := &v.hits[row.Index]
					line := row.Element.Height(28).PadX(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.6)))
					color := mutedInk
					if row.Index == v.hit {
						line.Background(accent)
						color = ink
					}
					line.Children(func() { ui.Text(hit.label).FontSize(12).Mono().Color(color).Ellipsis().FillWidth() })
					if line.Clicked() {
						v.choose(row.Index)
					}
				}).Fill()
			})
			ui.Row().Width(1).FillHeight().Background(hairline)
			ui.Column().Basis(0).Grow(1).FillHeight().Children(func() {
				v.find.over(&v.doc.sqlView, func() ui.Box { return v.doc.declare(tr("Document View"), v.hitten).FillWidth().Basis(0).Grow(1) })
			})
		})
	}
}

// tint is the colors of a small mark.
type tint struct{ line, fill, ink gfx.Color }

var okTint, movedTint, refusedTint tint

var _ = themed(func(pick shades) {
	of := func(base, ink gfx.Color) tint { return tint{base.WithAlpha(0.4), base.WithAlpha(0.1), ink} }
	okTint = of(gfx.RGB(0, 188, 125), pick(gfx.RGB(0, 122, 85), gfx.RGB(94, 233, 181)))
	movedTint = of(gfx.RGB(0, 166, 244), pick(gfx.RGB(0, 105, 168), gfx.RGB(116, 212, 255)))
	refusedTint = of(gfx.RGB(254, 154, 0), pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 210, 48)))
})

func statusTint(status int) tint {
	switch {
	case status >= 500:
		return tint{danger.WithAlpha(0.4), danger.WithAlpha(0.1), danger}
	case status >= 400:
		return refusedTint
	case status >= 300:
		return movedTint
	}
	return okTint
}

// paneBar is the bar over an answer and over a profile.
func paneBar(content func()) {
	ui.Row().FillWidth().Height(43).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.25)).Children(content)
}

func paneBadge(icon gfx.Icon) {
	ui.Row().Size(24, 24).Shrink(0).Center().Radius(6).Border(1, hairline).Background(paper).Shadow(gfx.ShadowSM).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(mutedInk)
	})
}

// paneChoice is one of the choices in the bar.
func paneChoice(label string, chosen bool) ui.Box {
	button := ui.ButtonBase(label).Height(22).PadX(8).Radius(4).Shrink(0).Items(ui.Center)
	color, weight := mutedInk, gfx.WeightRegular
	if chosen {
		button.Background(paper).Shadow(gfx.ShadowSM)
		color, weight = ink, gfx.WeightMedium
	}
	return button.Children(func() { ui.Text(label).FontSize(12).Weight(weight).Color(color).Ellipsis().MaxWidth(144) })
}

func paneTool(label string, icon gfx.Icon, enabled bool) bool {
	return ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Radius(6).Center().Disabled(!enabled).Hover(ui.Look{}.Background(muted)).Tooltip(tr(label)).
		Children(func() { ui.Icon(icon).Size(16, 16).Color(faint(ink, enabled)) }).Clicked()
}

func textOnlyButton(label string) ui.Box {
	return ui.ButtonBase(tr(label)).Height(20).Shrink(0).PadX(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).
		Children(func() { ui.Text(tr(label)).FontSize(12).Color(mutedInk) })
}
