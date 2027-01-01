package main

import (
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/text/find"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// ddlView shows the statements that create an object. They can be searched, selected
// and copied, and not changed.
type ddlView struct {
	sql   string
	long  bool // long lines are not wrapped
	doc   *textedit.Editor
	view  codeeditor.Editor
	inks  []ddlRun
	lines []int // where each line starts

	searched string
	matches  []textedit.Span
	match    int
}

// ddlRun is a stretch of the text in one color.
type ddlRun struct {
	start, end int
	ink        ddlInk
}

type ddlInk uint8

const (
	ddlKeyword ddlInk = iota
	ddlString
	ddlName     // of what is created
	ddlConstant // a part of a dotted name
	ddlInkCount
)

// The colors are GitHub's, which the web client shows statements in.
var (
	ddlColors [ddlInkCount]gfx.Color
	ddlStyle  components.CodeEditorStyle
)

var _ = themed(func(pick shades) {
	ddlColors = [ddlInkCount]gfx.Color{
		ddlKeyword:  pick(gfx.RGB(215, 58, 73), gfx.RGB(249, 117, 131)),
		ddlString:   pick(gfx.RGB(3, 47, 98), gfx.RGB(158, 203, 255)),
		ddlName:     pick(gfx.RGB(111, 66, 193), gfx.RGB(179, 146, 240)),
		ddlConstant: pick(gfx.RGB(0, 92, 197), gfx.RGB(121, 184, 255)),
	}
	ddlStyle = components.CodeEditorStyle{
		Flush: true, LineHeight: 20, NaturalPitch: true, TextInset: 9.5,
		Foreground: pick(gfx.RGB(36, 41, 46), gfx.RGB(225, 228, 232)), Background: paper,
		Selection: codeStyle.Selection, Match: codeStyle.Match, CurrentMatch: codeStyle.CurrentMatch,
		Bars: codeStyle.Bars, Thumb: codeStyle.Thumb,
	}
})

func (v *ddlView) show(d *dialect, sql string) {
	v.sql, v.searched, v.matches = sql, "", nil
	v.doc = textedit.NewEditor(sql)
	v.doc.SetSelection(textedit.Range{})
	v.view.Document = v.doc
	v.inks = colorDDL(d, sql)
	v.lines = []int{0}
	for at := range len(sql) {
		if sql[at] == '\n' {
			v.lines = append(v.lines, at+1)
		}
	}
	v.view.Key = v.key
	v.view.Snapshot = components.CodeEditorSnapshot{
		Style: &ddlStyle, FontSize: 12, TabWidth: 2, ReadOnly: true, HighlightLine: v.line,
		ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
	}
}

// ddlWords are keywords of its that are none of the dialect's.
var ddlWords = strings.Fields("key type owner comment nulls last first")

// ddlPlain are words the web client's highlighter leaves alone.
var ddlPlain = strings.Fields("uuid json jsonb bytea inet true false btree gin gist hash of each")

// withoutSchema leaves the schema out of the statements that create a table, as the web
// client shows them. A reference to the table keeps it.
func withoutSchema(sql, schema, name string) string {
	quoted := func(name string) string { return `"` + strings.ReplaceAll(name, `"`, `""`) + `"` }
	qualified := quoted(schema) + "." + quoted(name)
	var shown strings.Builder
	for {
		before, after, found := strings.Cut(sql, qualified)
		shown.WriteString(before)
		if !found {
			return shown.String()
		}
		if strings.HasSuffix(before, "REFERENCES ") {
			shown.WriteString(qualified)
		} else {
			shown.WriteString(quoted(name))
		}
		sql = after
	}
}

func colorDDL(d *dialect, sql string) []ddlRun {
	tokens := d.tokenize(sql)
	text := func(i int) string {
		if i < 0 || i >= len(tokens) {
			return ""
		}
		return sql[tokens[i].Start:tokens[i].End]
	}
	var runs []ddlRun
	created := false // the name of what is created comes next
	for i, token := range tokens {
		word := strings.ToUpper(text(i))
		run := ddlRun{start: token.Start, end: token.End, ink: ddlString}
		switch {
		case token.kind == stringToken:
		case token.kind == commentToken || token.kind == numberToken:
			if token.kind == numberToken {
				run.ink = ddlConstant
			} else {
				continue
			}
		case created && (token.kind == quotedToken || token.kind == wordToken) && !slices.Contains([]string{"IF", "NOT", "EXISTS", "ONLY", "CONCURRENTLY"}, word):
			if created = text(i+1) == "."; token.kind == quotedToken {
				run.start, run.end = run.start+1, run.end-1
			}
			run.ink = ddlName
		case token.kind == quotedToken:
		case token.kind == symbolToken:
			if !strings.Contains("=<>!", word) {
				continue
			}
			run.ink = ddlKeyword
		case text(i+1) == "." || text(i-1) == ".":
			run.ink = ddlConstant
		case word == "RENAME" || word == "COLUMN" && !strings.EqualFold(text(i-1), "ON"):
			continue // the web client's highlighter leaves these alone, too
		case d.classify(word) == plainWord && !slices.Contains(ddlWords, strings.ToLower(word)) || slices.Contains(ddlPlain, strings.ToLower(word)):
			continue
		default:
			run.ink = ddlKeyword
			switch word {
			case "TABLE", "INDEX", "TRIGGER", "VIEW", "SEQUENCE", "FUNCTION", "PROCEDURE":
				created = afterCreate(tokens[:i], text)
			}
		}
		runs = append(runs, run)
	}
	return runs
}

// afterCreate reports whether the last tokens begin a CREATE statement.
func afterCreate(tokens []token, text func(int) string) bool {
	for i := len(tokens) - 1; i >= 0 && i >= len(tokens)-4; i-- {
		switch strings.ToUpper(text(i)) {
		case "CREATE":
			return true
		case ";", "(", ",":
			return false
		}
	}
	return false
}

func (v *ddlView) line(_ string, index int, line string, runs []components.CodeEditorRun) []components.CodeEditorRun {
	if index >= len(v.lines) {
		return runs
	}
	start := v.lines[index]
	end := start + len(line)
	first := sort.Search(len(v.inks), func(i int) bool { return v.inks[i].end > start })
	for i := first; i < len(v.inks) && v.inks[i].start < end; i++ {
		runs = append(runs, components.CodeEditorRun{
			Start: max(v.inks[i].start, start) - start, End: min(v.inks[i].end, end) - start, Color: ddlColors[v.inks[i].ink],
		})
	}
	return runs
}

func (v *ddlView) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Modifiers != ui.Primary {
		return gfx.EventResult{}
	}
	switch strings.ToLower(event.Text) {
	case "a":
		v.doc.SetSelection(textedit.Range{End: v.doc.RuneCount()})
	case "c":
		selected := v.doc.Selection()
		if text := v.sql[v.doc.ByteOffset(selected.Start):v.doc.ByteOffset(selected.End)]; text != "" {
			_ = app.SetClipboardText(text)
		}
	default:
		return gfx.EventResult{}
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

func (v *ddlView) declare(search string) {
	if v.doc == nil {
		return
	}
	v.search(search)
	snapshot := &v.view.Snapshot
	snapshot.Wrap = !v.long
	snapshot.Marks, snapshot.CurrentMark = v.matches, textedit.Span{}
	if len(v.matches) > 0 {
		snapshot.CurrentMark = v.matches[v.match]
	}
	ui.Column().FillWidth().Basis(0).Grow(1).PadTop(12).Children(func() {
		codeeditor.View("DDL", &v.view).FillWidth().Basis(0).Grow(1)
	})
}

func (v *ddlView) search(text string) {
	if v.searched == text {
		return
	}
	v.searched, v.match, v.matches = text, 0, nil
	if query, err := find.Compile(text, find.Options{}); err == nil && text != "" {
		v.matches, _ = query.Matches(nil, v.sql, 0)
	}
	v.reveal()
}

func (v *ddlView) reveal() {
	if len(v.matches) > 0 {
		v.view.Code.Reveal(v.matches[v.match].Start)
	}
}

func (v *ddlView) step(by int) {
	if count := len(v.matches); count > 0 {
		v.match = (v.match + by + count) % count
		v.reveal()
	}
}

func (v *ddlView) searchKey(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Key != gfx.KeyEnter {
		return gfx.EventResult{}
	}
	if event.Modifiers&gfx.ModifierShift != 0 {
		v.step(-1)
	} else {
		v.step(1)
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

// declareSteps are the buttons that go from match to match.
func (v *ddlView) declareSteps(search string) {
	count := ""
	if search != "" {
		if count = "0"; len(v.matches) > 0 {
			count = fmt.Sprintf("%d/%d", v.match+1, len(v.matches))
		}
	}
	ui.Row().Width(36).Justify(ui.Center).Children(func() { ui.Text(count).FontSize(11).FontFace(gridFace).Color(mutedInk) })
	none := len(v.matches) == 0
	step := func(label string, icon gfx.Icon, by int) {
		button := ui.ButtonBase(tr(label)).Size(28, 28).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).Disabled(none)
		button.Children(func() { ui.Icon(icon).Size(16, 16).Color(faint(ink, !none)) })
		if button.Clicked() {
			v.step(by)
		}
	}
	step("Previous (Shift+Enter)", lucide.ChevronUp, -1)
	step("Next (Enter)", ChevronDown, 1)
}
