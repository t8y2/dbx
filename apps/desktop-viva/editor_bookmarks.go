package main

import (
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// bookmarks are the marked lines of a script (codemirrorBookmarks.ts). Those of a saved
// query or a file stay when its tab closes (sqlDocumentBookmarks.ts).
type bookmarks struct {
	lines []int  // from zero, in order
	text  string // what they are lines of

	key      string // of the document whose bookmarks were asked for
	loading  bool
	kept     []int  // the lines that were written last
	original string // the saved text then: saving changes what anchors the lines
}

var bookmarkIcon = func() gfx.Icon { icon := lucide.Bookmark; icon.Stroke = 0; return icon }()

// bookmarkRecord is a document's bookmarks as they are kept: each with its text and that
// of its neighbours, to find it again in a file that changed elsewhere.
type bookmarkRecord struct {
	Version   int              `json:"version"`
	UpdatedAt int64            `json:"updatedAt"`
	Bookmarks []bookmarkAnchor `json:"bookmarks"`
}

type bookmarkAnchor struct {
	Line   int    `json:"line"` // from one
	Text   string `json:"text"`
	Before string `json:"before"`
	After  string `json:"after"`
}

// anchorText is what of a line is kept.
func anchorText(lines []string, at int) string {
	if at < 0 || at >= len(lines) {
		return ""
	}
	line := strings.TrimSuffix(lines[at], "\r")
	if len(line) > 256 {
		cut := 256
		for !utf8.RuneStart(line[cut]) {
			cut--
		}
		line = line[:cut]
	}
	return line
}

func anchorsOf(text string, marked []int) []bookmarkAnchor {
	lines := strings.Split(text, "\n")
	anchors := []bookmarkAnchor{}
	for _, at := range marked {
		if at < len(lines) {
			anchors = append(anchors, bookmarkAnchor{at + 1, anchorText(lines, at), anchorText(lines, at-1), anchorText(lines, at+1)})
		}
	}
	return anchors
}

// restoredLines are the lines of text that the anchors are at now: the line with the same
// text, best with the same neighbours, and then the nearest.
func restoredLines(anchors []bookmarkAnchor, text string) []int {
	lines := strings.Split(text, "\n")
	var found []int
	for _, anchor := range anchors {
		best, score := min(max(anchor.Line, 1), len(lines))-1, -1
		for at := range lines {
			if anchorText(lines, at) != anchor.Text {
				continue
			}
			matched := 0
			if anchorText(lines, at-1) == anchor.Before {
				matched++
			}
			if anchorText(lines, at+1) == anchor.After {
				matched++
			}
			if matched > score || matched == score && abs(at+1-anchor.Line) < abs(best+1-anchor.Line) {
				best, score = at, matched
			}
		}
		found = append(found, best)
	}
	slices.Sort(found)
	return slices.Compact(found)
}

func abs(n int) int { return max(n, -n) }

func lineAt(text string, at int) int { return strings.Count(text[:at], "\n") }

// follow moves the marks with an edit: those behind it by the lines it added, and those
// inside it to its end. An edit that keeps the number of lines, such as commenting some of
// them, keeps the marks where they are.
func (b *bookmarks) follow(text string) {
	if b.text == text {
		return
	}
	before := b.text
	b.text = text
	if len(b.lines) == 0 || strings.Count(before, "\n") == strings.Count(text, "\n") {
		return
	}
	prefix, suffix := commonEnds(before, text)
	starts := []int{0}
	for at := range len(before) {
		if before[at] == '\n' {
			starts = append(starts, at+1)
		}
	}
	moved := []int{}
	for _, line := range b.lines {
		if line >= len(starts) {
			continue
		}
		at := starts[line]
		switch {
		case at >= len(before)-suffix:
			at += len(text) - len(before)
		case at >= prefix:
			at = len(text) - suffix
		}
		moved = append(moved, lineAt(text, at))
	}
	b.lines = slices.Compact(moved)
}

func (b *bookmarks) toggle(line int) {
	if at, marked := slices.BinarySearch(b.lines, line); marked {
		b.lines = slices.Concat(b.lines[:at], b.lines[at+1:])
	} else {
		b.lines = slices.Concat(b.lines[:at], []int{line}, b.lines[at:])
	}
}

// next is the mark after or before a line, round at the ends.
func (b *bookmarks) next(line, by int) (int, bool) {
	if len(b.lines) == 0 {
		return 0, false
	}
	at := sort.SearchInts(b.lines, line+1)
	if by < 0 {
		at = sort.SearchInts(b.lines, line) - 1
	}
	return b.lines[(at+len(b.lines))%len(b.lines)], true
}

// saved are the lines as the session of the tabs and the web client have them, from one.
func (b *bookmarks) saved() (lines []int) {
	for _, line := range b.lines {
		lines = append(lines, line+1)
	}
	return lines
}

func (b *bookmarks) restore(saved []int, text string) {
	b.text, b.lines = text, nil
	for _, line := range saved {
		if line >= 1 && line <= strings.Count(text, "\n")+1 {
			b.lines = append(b.lines, line-1)
		}
	}
	slices.Sort(b.lines)
	b.lines = slices.Compact(b.lines)
}

// documentKey is what the bookmarks of a tab are kept under, or "" when only its session
// has them.
func (tab *queryTab) documentKey() string {
	switch {
	case tab.editor.path != "":
		return "file:" + tab.editor.path
	case tab.savedID != "":
		return "saved:" + tab.savedID
	}
	return ""
}

// keep reads the bookmarks of the document once it has its text, and writes them when
// they moved or the document was saved.
func (b *bookmarks) keep(tab *queryTab, sql string) {
	key := tab.documentKey()
	w := tab.workspace
	if key != b.key {
		if key == "" || sql == "" || w.core == nil {
			return
		}
		b.key, b.loading = key, true
		unchanged := slices.Clone(b.lines)
		w.background.run(func() func() {
			var record *bookmarkRecord
			err := w.core.call("bookmarks.load", map[string]string{"key": key}, &record)
			return func() {
				if b.key != key {
					return
				}
				b.loading = false
				// What was marked in the meantime stays as it is.
				if err == nil && record != nil && slices.Equal(b.lines, unchanged) {
					b.lines = restoredLines(record.Bookmarks, tab.editor.text())
				}
				b.kept, b.original = slices.Clone(b.lines), tab.saved
			}
		})
		return
	}
	if key == "" || b.loading || slices.Equal(b.lines, b.kept) && tab.saved == b.original {
		return
	}
	b.kept, b.original = slices.Clone(b.lines), tab.saved
	record := bookmarkRecord{1, time.Now().UnixMilli(), anchorsOf(sql, b.lines)}
	w.background.run(func() func() {
		err := w.core.call("bookmarks.save", map[string]any{"key": key, "bookmarks": record}, new(any))
		return func() { w.report(err) }
	})
}

// toggleBookmark marks the line of the caret, or takes its mark away.
func (e *sqlEditor) toggleBookmark() {
	e.marks.follow(e.text())
	e.marks.toggle(lineAt(e.text(), e.caret()))
}

// pressBookmark toggles the mark of a line whose place in the bookmark lane was pressed.
func (e *sqlEditor) pressBookmark(event gfx.PointerEvent) bool {
	line, ok := e.view.Code.BookmarkLineAt(gfx.Point{X: event.X, Y: event.Y})
	if ok {
		e.marks.follow(e.text())
		e.marks.toggle(line)
		e.focus = true
	}
	return ok
}

func (e *sqlEditor) goToBookmark(by int) {
	e.marks.follow(e.text())
	if line, ok := e.marks.next(lineAt(e.text(), e.caret()), by); ok {
		e.goToLine(line)
	}
}

// goToLine puts the caret at the start of a line, from zero, and shows it.
func (e *sqlEditor) goToLine(line int) {
	sql, at := e.text(), 0
	for range line {
		next := strings.IndexByte(sql[at:], '\n')
		if next < 0 {
			break
		}
		at += next + 1
	}
	e.selectBytes(at, at)
	e.focus = true
}
