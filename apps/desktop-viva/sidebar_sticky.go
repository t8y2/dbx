package main

import (
	"slices"

	"github.com/vivaui/viva/ui"
)

// stickyRow is a row that stays at the top while what is in it scrolls by.
type stickyRow struct {
	row int
	top float32 // below the top of the tree; the next section pushes it out
}

// stickyRows are the rows that stay when the tree is scrolled down: the connection the
// first visible row is in, and below it the schema, or the database where there are no
// schemas. The connection comes last, as it is over the other.
func stickyRows(rows []treeRow, scroll float32) []stickyRow {
	if scroll <= 0 || len(rows) == 0 {
		return nil
	}
	var sticky []stickyRow
	stick := func(top float32, kinds ...nodeKind) {
		i := min(int((scroll+top)/treeRowHeight), len(rows)-1)
		for depth := rows[i].depth + 1; i >= 0; i-- {
			if rows[i].depth < depth {
				if depth = rows[i].depth; slices.Contains(kinds, rows[i].node.kind) {
					break
				}
			}
		}
		if i < 0 || !rows[i].expanded || float32(i)*treeRowHeight >= scroll+top {
			return
		}
		end := i + 1
		for end < len(rows) && rows[end].depth > rows[i].depth {
			end++
		}
		if end < len(rows) {
			top = min(top, float32(end)*treeRowHeight-scroll-treeRowHeight)
		}
		sticky = append(sticky, stickyRow{i, top})
	}
	stick(0, connectionNode)
	stick(float32(len(sticky))*treeRowHeight, schemaNode, databaseNode)
	slices.Reverse(sticky)
	return sticky
}

func (s *sidebar) stickyRows() []stickyRow {
	if s.search.query != "" || s.tree.Scroll == nil {
		return nil
	}
	return stickyRows(s.rows, s.tree.Scroll.Offset)
}

// declareSticky shows the rows that stay over the tree. They do what the rows they
// stand for do.
func (s *sidebar) declareSticky() {
	for _, sticky := range s.stickyRows() {
		row := s.rows[sticky.row]
		n := row.node
		ui.KeyInt(n.id)
		box := ui.Row().Absolute().Left(0).Top(sticky.top).WidthPercent(100).Height(treeRowHeight).Items(ui.Center).
			PadLeft(7+float32(row.depth)*treeIndent).PadRight(8).Hit(ui.ID(), n.shown())
		box.Draw(func(d *ui.DrawContext) {
			d.Canvas.Fill(d.Rect, chrome)
			s.paintRow(d.Canvas, d.Rect, sticky.row, ui.TreeHighlight{Selected: n == s.selected, Hovered: d.State.Hovered})
		})
		box.Children(func() {
			chevron := ui.ButtonBase(trf("Collapse %s", n.shown())).Size(14, 16).Shrink(0).TabStop(false)
			chevron.Children(func() { ui.Icon(ChevronDown).Size(14, 14).Shrink(0).Color(mutedInk) })
			ui.Row().Width(7).Shrink(0)
			s.declareContent(row)
			if chevron.Clicked() {
				s.selected = n
				ui.After(func() { s.toggle(row) })
			}
		})
		if box.Clicked() {
			s.selected = n
			ui.After(func() { s.activate(row, false) })
		}
		s.declareMenu(box, n)
	}
}

// uncover scrolls a row the keyboard went to out from under the rows that stay.
func (s *sidebar) uncover(i int) {
	covered := float32(len(s.stickyRows())) * treeRowHeight
	if top := float32(i) * treeRowHeight; s.tree.Scroll != nil && top < s.tree.Scroll.Offset+covered {
		s.tree.Scroll.ScrollTo(max(top-covered, 0))
	}
}
