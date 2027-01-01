package main

import (
	"cmp"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/text/find"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// gridSearch finds texts in the cells of a result, or in the names of its columns, and
// replaces them (DataGridSearchBar.vue and useDataGridSearch.ts). While it looks in the
// cells the grid shows only the rows that have the text, when the settings say so.
type gridSearch struct {
	open, headings, replacing bool
	sensitive                 bool // to case, for columns and replacing
	query, replacement        ui.Field
	scope                     replaceScope
	column                    int // of the result, when the scope is one column
	focus                     bool
	keys, replaceKeys         func(gfx.KeyEvent) gfx.EventResult

	// What was looked for last, and in which version of the rows.
	asked   searchQuery
	typed   searchQuery // what the query is now, and since when
	since   time.Time
	version int
	matches []datagrid.Cell // from the top and the left; a heading has row headingRow
	current int
	// suggestion is the chosen one of the column names that are offered.
	suggestion int
}

type searchQuery struct {
	text                           string
	headings, replacing, sensitive bool
	scope                          replaceScope
	column                         int
}

type replaceScope uint8

const (
	replaceLoaded replaceScope = iota
	replaceColumn
	replaceSelected
)

const headingRow = -1

// longResult is how many cells are searched while the user types; for more the search waits
// for a pause.
const (
	longResult  = 50_000
	searchPause = 150 * time.Millisecond
)

var foundFill, foundHere, foundLine gfx.Color

var _ = themed(func(pick shades) {
	foundFill = pick(gfx.RGB(253, 245, 184), gfx.RGB(72, 57, 8))
	foundHere = pick(gfx.RGB(254, 238, 151), gfx.RGB(116, 87, 0))
	foundLine = pick(gfx.RGBA(234, 179, 8, 0.82), gfx.RGB(239, 177, 0))
})

func (view *resultGrid) openSearch() {
	s := &view.search
	s.query.Select(0, utf8.RuneCountInString(s.query.Text()))
	s.open, s.focus = true, true
}

func (view *resultGrid) closeSearch() {
	scope := view.search.scope
	view.search = gridSearch{scope: scope}
	view.showMatching("")
	view.focus = true
}

// showMatching has the grid show only the rows with a text, or all for none.
func (view *resultGrid) showMatching(text string) {
	if view.set.view.search != text {
		view.set.view.search = text
		view.set.arrange()
	}
}

// foldedText is what a search without regard to case compares.
func foldedText(text string) string { return strings.ToLower(text) }

// holdsFolded reports whether text has a text that foldedText gave, without regard to case.
// It makes no copy of plain text: a search reads every cell.
func holdsFolded(text, folded string) bool {
	if len(text) < len(folded) {
		return !isPlain(text) && strings.Contains(foldedText(text), folded)
	}
	if !isPlain(text) {
		return strings.Contains(foldedText(text), folded)
	}
	first, upper := folded[0], byte(unicode.ToUpper(rune(folded[0])))
	for i := 0; i+len(folded) <= len(text); i++ {
		if (text[i] == first || text[i] == upper) && strings.EqualFold(text[i:i+len(folded)], folded) {
			return true
		}
	}
	return false
}

func isPlain(text string) bool {
	for i := range len(text) {
		if text[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// searched is the text of a value that a search looks in. NULL has none.
func (v value) searched() string {
	if v.kind == nullValue {
		return ""
	}
	return v.String()
}

// updateSearch finds again after the query or the rows changed.
func (view *resultGrid) updateSearch() {
	s, set := &view.search, &view.set
	if !s.open {
		return
	}
	now := searchQuery{s.query.Text(), s.headings, s.replacing, s.sensitive, s.scope, s.column}
	if !now.replacing {
		now.text = strings.TrimSpace(now.text)
	}
	if now != s.typed {
		s.typed, s.since, s.suggestion = now, time.Now(), 0
	}
	if now != s.asked {
		if left := searchPause - time.Since(s.since); left > 0 && now.text != "" && len(set.result.Rows)*set.width() > longResult {
			ui.Canvas().RequestFrameIn(left)
			return
		}
		s.asked = now
		filter := ""
		if prefs.SearchMode != highlightMatches && !now.headings && !now.replacing {
			filter = foldedText(now.text)
		}
		view.showMatching(filter)
		view.collectMatches()
		s.current = 0
		view.revealMatch()
		return
	}
	if s.version != set.version {
		// A change of the rows leaves the place alone, and does not scroll.
		var kept datagrid.Cell
		if s.current < len(s.matches) {
			kept = s.matches[s.current]
		}
		view.collectMatches()
		s.current = min(s.current, max(len(s.matches)-1, 0))
		for i, match := range s.matches {
			if match == kept {
				s.current = i
			}
		}
	}
}

func (view *resultGrid) collectMatches() {
	s, set := &view.search, &view.set
	s.version, s.matches = set.version, nil
	query := s.asked
	if query.text == "" {
		return
	}
	folded := foldedText(query.text)
	holds := func(text string) bool {
		if query.sensitive && (query.headings || query.replacing) {
			return strings.Contains(text, query.text)
		}
		return holdsFolded(text, folded)
	}
	if query.headings {
		// The names come before the comments.
		for _, part := range []func(column int) bool{
			func(column int) bool { return holds(set.result.Columns[set.column(column)]) },
			func(column int) bool {
				from := set.described(set.column(column))
				return from != nil && (holds(from.Name) || holds(from.Comment))
			},
		} {
			for column := range set.width() {
				if cell := (datagrid.Cell{Row: headingRow, Column: column}); !slices.Contains(s.matches, cell) && part(column) {
					s.matches = append(s.matches, cell)
				}
			}
		}
		return
	}
	for row := range set.rows() {
		for column := range set.width() {
			cell := datagrid.Cell{Row: row, Column: column}
			v := set.at(cell)
			if query.replacing && !view.replaceable(cell, v) {
				continue
			}
			if text := v.searched(); text != "" && holds(text) {
				s.matches = append(s.matches, cell)
			}
		}
	}
}

// replaceable reports whether a replacement may be written into a cell: into text only, as
// canReplaceGridCell in DataGrid.vue has it, and within the scope.
func (view *resultGrid) replaceable(cell datagrid.Cell, v value) bool {
	s, set := &view.search, &view.set
	switch column := set.column(cell.Column); {
	case v.kind != textValue || !set.canEdit(cell) || set.added(cell.Row) != nil || isNumeric(set.typeName(column)):
		return false
	case s.asked.scope == replaceColumn:
		return column == s.asked.column
	case s.asked.scope == replaceSelected:
		return view.grid.Selection.Contains(cell)
	}
	return true
}

// columnAtHand is the column to replace in before the user chooses one: that of the
// selection, and otherwise of the match or the first.
func (view *resultGrid) columnAtHand() int {
	s, set := &view.search, &view.set
	if area := view.grid.Selection.Area(); len(area) > 0 {
		return set.column(area[0].From.Column)
	}
	if s.current < len(s.matches) {
		return set.column(s.matches[s.current].Column)
	}
	return set.column(0)
}

func (view *resultGrid) revealMatch() {
	s := &view.search
	if s.current >= len(s.matches) {
		return
	}
	if match := s.matches[s.current]; match.Row == headingRow {
		view.grid.RevealColumn(match.Column)
	} else {
		view.grid.Reveal(match)
	}
}

// step goes to the next match or the one before, round at the ends.
func (view *resultGrid) stepSearch(by int) {
	s := &view.search
	if count := len(s.matches); count > 0 {
		s.current = (s.current + by + count) % count
		view.revealMatch()
	}
}

// found reports whether a cell has the text. There are few headings, which are not in order.
func (s *gridSearch) found(cell datagrid.Cell) bool {
	if cell.Row == headingRow {
		return slices.Contains(s.matches, cell)
	}
	_, found := slices.BinarySearchFunc(s.matches, cell, func(a, b datagrid.Cell) int {
		return cmp.Or(a.Row-b.Row, a.Column-b.Column)
	})
	return found
}

// searchLook marks a cell that has the text.
func (view *resultGrid) searchLook(cell datagrid.Cell, look datagrid.Look) datagrid.Look {
	s := &view.search
	switch {
	case len(s.matches) == 0 || !s.found(cell):
	case s.matches[s.current] == cell:
		look.Fill, look.SelectedFill, look.Outline = foundHere, foundHere, foundLine
	default:
		look.Fill = foundFill
	}
	return look
}

// markHeadings does the same for the headings.
func (view *resultGrid) markHeadings() {
	for i := range view.columns {
		column, cell := &view.columns[i], datagrid.Cell{Row: headingRow, Column: i}
		look := view.searchLook(cell, datagrid.Look{})
		if look.Fill.Alpha > 0 && look.Outline.Alpha == 0 {
			look.Outline = faded(foundLine, 0.5)
		}
		column.Fill, column.Outline = look.Fill, look.Outline
	}
}

// replaceFound writes the replacement into cells that have the text.
func (view *resultGrid) replaceFound(cells []datagrid.Cell) {
	s, set := &view.search, &view.set
	pattern, err := find.Compile(s.asked.text, find.Options{CaseSensitive: s.asked.sensitive})
	if err != nil || len(cells) == 0 {
		return
	}
	area := make(datagrid.Area, len(cells))
	for i, cell := range cells {
		area[i] = datagrid.Range{From: cell, To: cell}
	}
	with := s.replacement.Text()
	set.fill(area, func(cell datagrid.Cell) value {
		replaced := set.at(cell)
		edit, _ := pattern.ReplaceAllEdit(replaced.text, with)
		replaced.text, replaced.shown = replaced.text[:edit.Start]+edit.Text+replaced.text[edit.End:], ""
		return replaced
	})
}

func (view *resultGrid) replaceCurrent() {
	if s := &view.search; s.current < len(s.matches) && !s.asked.headings {
		view.replaceFound(s.matches[s.current : s.current+1])
	}
}

// lastWord is what a column name can be suggested for (SEARCH_TOKEN_SUFFIX in
// useDataGridSearch.ts).
var lastWord = regexp.MustCompile(`[^\s,()<>=!&|]+$`)

// suggestions are the names of columns that the last word of a search in the data begins.
func (view *resultGrid) suggestions() []string {
	s, set := &view.search, &view.set
	if s.headings || s.replacing {
		return nil
	}
	word := strings.ToLower(lastWord.FindString(strings.TrimSpace(s.query.Text())))
	if word == "" {
		return nil
	}
	var names []string
	for column := range set.width() {
		name := set.result.Columns[set.column(column)]
		if lower := strings.ToLower(name); len(names) < 8 && lower != word && strings.HasPrefix(lower, word) {
			names = append(names, name)
		}
	}
	return names
}

// accept writes a suggested name in place of the word it was suggested for.
func (s *gridSearch) accept(name string) {
	text := strings.TrimSpace(s.query.Text())
	s.query.SetText(text[:len(text)-len(lastWord.FindString(text))] + name)
	end := utf8.RuneCountInString(s.query.Text())
	s.query.Select(end, end)
}

func (view *resultGrid) declareSuggestions() {
	s := &view.search
	names := view.suggestions()
	if len(names) == 0 {
		return
	}
	ui.Column().Absolute().Right(8).Top(36).Width(180).PadY(1).Radius(6).Border(1, hairline).Background(paper).Shadow(gfx.ShadowMD).Children(func() {
		for i, name := range names {
			ui.KeyInt(i)
			row := ui.ButtonBase(name).FillWidth().Height(28).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start)
			if i == s.suggestion {
				row.Background(accent)
			} else {
				row.Hover(ui.Look{}.Background(muted))
			}
			row.Children(func() {
				ui.Icon(lucide.Search).Size(12, 12).Shrink(0).Color(mutedInk)
				ui.Text(name).FontSize(12).Color(ink).Ellipsis()
			})
			if row.Clicked() {
				s.accept(name)
				s.focus = true
			}
		}
	})
}

func (view *resultGrid) searchKey(event gfx.KeyEvent, replacing bool) gfx.EventResult {
	s := &view.search
	var names []string
	if !replacing {
		names = view.suggestions()
	}
	switch {
	case event.Release:
		return gfx.EventResult{}
	case len(names) > 0 && event.Key == gfx.KeyTab && event.Modifiers == 0:
		s.accept(names[min(s.suggestion, len(names)-1)])
	case len(names) > 0 && event.Key == gfx.KeyDown && event.Modifiers == 0:
		s.suggestion = min(s.suggestion+1, len(names)-1)
	case len(names) > 0 && event.Key == gfx.KeyUp && event.Modifiers == 0:
		s.suggestion = max(s.suggestion-1, 0)
	case event.Key == gfx.KeyEscape:
		view.closeSearch()
	case event.Key == gfx.KeyEnter && event.Modifiers == primary|alt:
		if s.replacing {
			view.replaceFound(s.matches)
		}
	case event.Key == gfx.KeyEnter && event.Modifiers == 0 && replacing:
		view.replaceCurrent()
	case event.Key == gfx.KeyEnter && event.Modifiers&^shift == 0 && !replacing:
		by := 1
		if event.Modifiers == shift {
			by = -1
		}
		view.stepSearch(by)
	case s.headings && event.Key == gfx.KeyDown && event.Modifiers == 0:
		view.stepSearch(1)
	case s.headings && event.Key == gfx.KeyUp && event.Modifiers == 0:
		view.stepSearch(-1)
	default:
		return gfx.EventResult{}
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

// declareSearch is the bar in the corner of the grid.
func (view *resultGrid) declareSearch(e *sqlEditor) {
	s := &view.search
	if !s.open {
		return
	}
	if s.keys == nil {
		s.keys = func(event gfx.KeyEvent) gfx.EventResult { return view.searchKey(event, false) }
		s.replaceKeys = func(event gfx.KeyEvent) gfx.EventResult { return view.searchKey(event, true) }
	}
	tool := func(icon gfx.Icon, label string, on bool) bool {
		return toolButton{icon: &icon, label: label, tip: tr(label), color: mutedInk, hover: muted, disabled: !on}.sized(20, 14)
	}
	ui.Column().Absolute().Right(8).Top(4).PadX(8).PadY(4).Gap(4).Radius(6).Border(1, hairline).Background(paper).Shadow(gfx.ShadowMD).Children(func() {
		ui.Row().Gap(4).Items(ui.Center).Children(func() {
			if view.set.editable {
				icon, label := lucide.ChevronRight, "Expand replace"
				if s.replacing {
					icon, label = lucide.ChevronDown, "Collapse replace"
				}
				if tool(icon, label, true) {
					s.replacing = !s.replacing
					s.headings = s.headings && !s.replacing
				}
			}
			ui.Row().Height(22).Pad(2).Radius(4).Border(1, hairline).Background(faded(muted, 0.4)).Shrink(0).Items(ui.Center).Children(func() {
				for _, target := range []struct {
					label    string
					headings bool
				}{{trIn("grid.searchTargetData", "Data"), false}, {trIn("grid.searchTargetColumns", "Columns"), true}} {
					color := mutedInk
					button := ui.ButtonBase(target.label).Height(16).PadX(6).Radius(3).Center()
					if s.headings == target.headings {
						color, button = ink, button.Background(paper)
					}
					button.Children(func() { ui.Text(target.label).FontSize(11).Color(color) })
					if button.Clicked() {
						s.headings, s.focus = target.headings, true
						s.replacing = s.replacing && !target.headings
					}
				}
			})
			ui.Icon(lucide.Search).Size(14, 14).Shrink(0).Color(mutedInk)
			hint := trIn("grid.search", "Search...")
			if s.headings {
				hint = tr("Find column name...")
			}
			field := ui.TextFieldBase(&s.query, hint, hint).Width(192).Height(20).FontSize(12).OnKey(s.keys)
			if s.focus {
				s.focus = false
				ui.Canvas().RequestFocus(field.N().ID)
			}
			if s.replacing || s.headings {
				letters := toolButton{letter: "Aa", label: "Case sensitive", tip: tr("Case sensitive"), color: mutedInk, hover: muted}
				if s.sensitive {
					letters.background, letters.color = accent, ink
				}
				if letters.sized(20, 14) {
					s.sensitive = !s.sensitive
				}
			}
			if s.asked.text != "" {
				ui.Text(fmt.Sprintf("%d/%d", min(s.current+1, len(s.matches)), len(s.matches))).FontSize(12).Shrink(0).Color(mutedInk)
			}
			if tool(EditorChevronUp, "Previous match", len(s.matches) > 0) {
				view.stepSearch(-1)
				s.focus = true
			}
			if tool(lucide.ChevronDown, "Next match", len(s.matches) > 0) {
				view.stepSearch(1)
				s.focus = true
			}
			if e != nil && switchButton("Find in SQL") {
				text := s.query.Text()
				view.closeSearch()
				view.focus = false
				e.findText(text)
			}
			if tool(lucide.X, "Close find", true) {
				view.closeSearch()
			}
		})
		if s.replacing {
			view.declareReplace()
		}
	})
	view.declareSuggestions()
}

func (view *resultGrid) declareReplace() {
	s := &view.search
	rule()
	ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
		hint := trIn("grid.replaceText", "Replace with")
		ui.TextFieldBase(&s.replacement, hint, hint).Basis(0).Grow(1).MinWidth(120).Height(24).PadX(6).FontSize(12).Radius(4).Border(1, hairline).OnKey(s.replaceKeys)
		if findButton("Replace", len(s.matches) == 0) {
			view.replaceCurrent()
		}
		if findButton("Replace All", len(s.matches) == 0) {
			view.replaceFound(s.matches)
		}
	})
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		before := s.scope
		choice("Replacement scope", "", &s.scope, []replaceScope{replaceLoaded, replaceColumn, replaceSelected}, func(scope replaceScope) string {
			switch scope {
			case replaceColumn:
				return tr("Current column")
			case replaceSelected:
				return tr("Selected cells")
			}
			return tr("Loaded results")
		}).Width(150).Height(24)
		if s.scope == replaceColumn {
			if before != replaceColumn {
				s.column = view.columnAtHand()
			}
			columns := make([]int, view.set.width())
			for i := range columns {
				columns[i] = view.set.column(i)
			}
			choice("Current column", "Choose a column", &s.column, columns, func(column int) string {
				return view.set.result.Columns[column]
			}).Width(150).Height(24)
		}
		ui.Text(trf("%d matching cells", len(s.matches))).FontSize(12).Color(mutedInk)
	})
}

// switchButton is a small button with a text in a bar that finds.
func switchButton(label string) bool {
	button := ui.ButtonBase(tr(label)).Height(22).PadX(6).Shrink(0).Radius(4).Border(1, hairline).Center().Hover(ui.Look{}.Background(muted))
	button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(mutedInk) })
	return button.Clicked()
}
