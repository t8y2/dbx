package main

import (
	"encoding/json"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// documentSide shows the document of the selected row beside the grid, or all of the page,
// as JSON (DataGridMongoJsonPreview.vue).
type documentSide struct {
	open  bool
	whole bool // the page, and not only the selected document
	split ui.SplitterState

	of   *mongoSource // what the text was made of
	row  int          // or -1 for all
	all  bool
	asks int
	text string
	view jsonView
	find textFind
}

// storedDocuments are the documents the rows of a result were made of, or nil.
func (p *resultPane) storedDocuments(current *statementResult) *mongoSource {
	switch page := p.tab.documents; {
	case current == nil || page != nil && (!page.mongo() || page.shown == nil):
		return nil
	case page != nil:
		return &page.shown.Source
	case current.Documents != nil:
		return &current.Documents.mongoSource
	}
	return nil
}

// declareSideButton opens the panel.
func (p *resultPane) declareSideButton(current *statementResult) {
	if p.storedDocuments(current) == nil {
		return
	}
	declare := p.actionButton
	if p.compact { // it loses its name with the buttons beside it, as in the web client
		declare = bareButton
	}
	button := declare("JSON Preview", lucide.CodeXml, ink)
	if p.side.open {
		button = button.Background(accent)
	}
	if button.Clicked() {
		p.side.open = !p.side.open
	}
}

// beside declares the grid, and next to it the panel when that is open.
func (s *documentSide) beside(p *resultPane, current *statementResult, grid func()) {
	source := p.storedDocuments(current)
	if !s.open || source == nil {
		grid()
		return
	}
	if s.split.Ratio == 0 {
		s.split.Ratio = max(0.3, 1-420/max(p.width, p.tab.documentsRoom(), 840))
	}
	s.follow(p, current, source)
	ui.Row().Width(s.split.Pos).Shrink(0).FillHeight().Children(grid)
	ui.SplitterBase(&s.split).Mins(240, 280).Label(tr("JSON Preview")).SplitterThickness(7).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
	})
	ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Background(paper).Children(func() {
		ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(barFill).DrawOver(drawLowerEdge).Children(func() {
			ui.Icon(lucide.CodeXml).Size(14, 14).Color(mutedInk)
			ui.Text(tr("JSON Preview")).FontSize(12).Weight(gfx.WeightMedium).Ellipsis().Basis(0).Grow(1)
			if glyphButton("Copy JSON", 20, lucide.Copy, 12).Disabled(s.text == "").Clicked() {
				p.tab.workspace.copyText(s.text)
			}
			if glyphButton("Close", 20, lucide.X, 12).Clicked() {
				s.open = false
			}
		})
		ui.Row().FillWidth().Shrink(0).Pad(6).Gap(4).DrawOver(drawLowerEdge).Children(func() {
			for i, label := range []string{"Selected document", "Current page"} {
				button := ui.ButtonBase(tr(label)).Height(24).PadX(10).Radius(6).Center().Hover(ui.Look{}.Background(accent))
				if s.whole == (i == 1) {
					button = button.Background(muted)
				}
				if button.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium) }).Clicked() {
					s.whole = i == 1
				}
			}
		})
		if s.text == "" {
			ui.Column().FillWidth().Basis(0).Grow(1).PadX(24).Center().Children(func() {
				ui.Wrap(tr("Select a MongoDB document to preview.")).FontSize(12).Color(mutedInk).TextCenter()
			})
			return
		}
		shown := s.text[:min(len(s.text), mostPageText)]
		s.find.over(&s.view.sqlView, func() ui.Box { return s.view.declare(tr("JSON Preview"), shown).FillWidth().Basis(0).Grow(1) })
		if len(shown) < len(s.text) {
			ui.Wrap(trf("Only the first %d characters are shown. Copy JSON has all of it.", mostPageText)).FontSize(11).Color(mutedInk).Pad(8)
		}
	})
}

// documentsRoom is the width of the page of documents, or 0.
func (tab *queryTab) documentsRoom() float32 {
	if tab.documents == nil {
		return 0
	}
	return tab.documents.room
}

// follow asks for the JSON of what is selected once that is something else.
func (s *documentSide) follow(p *resultPane, current *statementResult, source *mongoSource) {
	row := -1
	if selected, ok := current.grid.grid.Selection.Range(); ok && !s.whole && current.grid.set.added(selected.From.Row) == nil {
		row = current.grid.set.place(selected.From.Row)
	}
	if s.of == source && s.row == row && s.all == s.whole {
		return
	}
	s.of, s.row, s.all = source, row, s.whole
	s.asks++
	if !s.whole && (row < 0 || row >= len(source.Documents)) {
		s.text = ""
		return
	}
	documents := source.Documents
	if !s.whole {
		documents = documents[row : row+1]
	} else if rows := current.grid.set.rows(); rows < len(documents) { // some are filtered out
		documents = nil
		for i := range rows {
			if current.grid.set.added(i) == nil {
				documents = append(documents, source.Documents[current.grid.set.place(i)])
			}
		}
	}
	asks, w := s.asks, p.tab.workspace
	request := struct {
		Documents []json.RawMessage `json:"documents"`
		Page      bool              `json:"page"`
	}{documents, s.whole}
	w.background.run(func() func() {
		var text string
		err := w.core.call("mongo.relaxed", request, &text)
		return func() {
			if s.asks != asks {
				return
			}
			s.text = text
			w.report(err)
		}
	})
}
