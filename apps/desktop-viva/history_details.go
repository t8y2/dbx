package main

import (
	"cmp"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/textview"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// historyDetails shows an entry in full.
type historyDetails struct {
	open     bool
	entry    historyEntry
	facts    [][2]string
	sql      codeBlock
	rollback codeBlock
	request  codeBlock
	response codeBlock
}

func (h *historyDetails) show(w *workspace, entry historyEntry) {
	*h = historyDetails{open: true, entry: entry, facts: entry.facts()}
	databaseType := ""
	if c := w.connection(entry.ConnectionID); c != nil {
		databaseType = c.DatabaseType
	}
	dialect := dialectFor(databaseType)
	h.rollback = newCodeBlock(entry.RollbackSQL, dialect)
	if entry.fromMCP() {
		h.sql = newCodeBlock(requestSQL(entry.Request), dialect)
		h.request = newCodeBlock(indentJSON(cmp.Or(entry.Request, entry.SQL, entry.Details)), nil)
		h.response = newCodeBlock(indentJSON(entry.Response), nil)
	} else {
		h.sql = newCodeBlock(entry.SQL, dialect)
	}
}

// facts are the entry's details in the order of the dialog.
func (e *historyEntry) facts() [][2]string {
	affected, rollback, status := "-", "No rollback SQL", "Failed"
	if e.AffectedRows != nil {
		affected = strconv.FormatInt(*e.AffectedRows, 10)
	}
	if e.RollbackSQL != "" && e.ConnectionID != "" && e.Database != "" {
		rollback = "Available"
	}
	if e.Success {
		status = "Succeeded"
	}
	facts := [][2]string{{"Type", tr(kindNames[e.kind()])}}
	if e.fromMCP() {
		facts = append(facts, [2]string{"MCP tool", cmp.Or(e.Tool, e.Operation, "-")})
		for _, fact := range [][2]string{{"MCP client", e.client()}, {"MCP transport", e.detail("transport")}, {"MCP access", e.detail("accessLevel")}, {"MCP confirmation", e.detail("confirmation")}} {
			if fact[1] != "" {
				facts = append(facts, fact)
			}
		}
	}
	facts = append(facts, [][2]string{
		{"Operation", cmp.Or(e.Operation, "-")},
		{"Connection", cmp.Or(e.ConnectionName, "-")},
		{"Database", cmp.Or(e.Database, "-")},
		{trIn("history.detail.target", "Target"), cmp.Or(e.Target, "-")},
		{"Time", e.time().Format("1/2/2006, 3:04:05 PM")},
		{"Duration", formatDuration(e.Milliseconds)},
		{"Affected rows", affected},
		{"Rollback", tr(rollback)},
		{"Status", tr(status)},
	}...)
	if e.Error != "" {
		facts = append(facts, [2]string{"Error", strings.Join(strings.Fields(e.Error), " ")})
	}
	return facts
}

// requestSQL is the SQL an MCP call asked to run: a string, or a list of them.
func requestSQL(request string) string {
	var one struct{ SQL string }
	if json.Unmarshal([]byte(request), &one) == nil {
		return one.SQL
	}
	var several struct{ SQL []string }
	_ = json.Unmarshal([]byte(request), &several)
	return strings.Join(several.SQL, "\n")
}

// indentJSON lays JSON out for reading, and leaves other text alone.
func indentJSON(text string) string {
	var value json.RawMessage
	if json.Unmarshal([]byte(text), &value) == nil {
		if indented, err := json.MarshalIndent(value, "", "  "); err == nil {
			return string(indented)
		}
	}
	return cmp.Or(text, "-")
}

func (h *historyDetails) declare(w *workspace) {
	if !h.open {
		return
	}
	entry, restore := &h.entry, false
	ui.Key("history details")
	dismissed, closed := dialog{title: entry.title(), width: 672}.declare(func() {
		// The room at the sides is for the ring of what has the keyboard.
		ui.Scroll().MarginX(-4).MaxHeight(468).Children(func() {
			ui.Column().FillWidth().PadX(4).Gap(16).Children(func() {
				ui.Column().FillWidth().Gap(8).Children(func() {
					for _, fact := range h.facts {
						ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
							ui.Text(tr(fact[0])).FontSize(14).LineHeight(20).Color(mutedInk).Width(120).Shrink(0)
							ui.Wrap(fact[1]).FontSize(14).LineHeight(20).Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).Basis(0).Grow(1).MinWidth(0)
						})
					}
				})
				if entry.fromMCP() {
					h.sql.declare(w, "SQL", "Copy SQL", 192)
					h.request.declare(w, "Request parameters", "Copy SQL", 256)
					h.response.declare(w, "Response content", "Copy SQL", 390)
				} else {
					h.sql.declare(w, "SQL", "Copy SQL", 192)
				}
				h.rollback.declare(w, "Rollback SQL", "Copy SQL", 160)
			})
		})
	}, func() {
		ui.Spacer()
		if !entry.fromMCP() {
			restore = textButton(tr("Restore to editor"), outlineButton, nil).Clicked()
		}
	})
	if restore || dismissed || closed {
		h.open = false
	}
	if restore {
		restored := *entry
		ui.After(func() { w.restoreHistory(&restored) })
	}
}

// codeBlock is text to read and copy, colored when it is SQL. Its colors are those of
// Shiki's GitHub themes, which the web client reads code in.
type codeBlock struct {
	text      string
	lines     textview.Strings
	longest   int
	view      *textview.View
	highlight highlighter
	runs      []textview.Span
}

func newCodeBlock(text string, dialect *dialect) codeBlock {
	block := codeBlock{text: text, lines: strings.Split(text, "\n"), view: new(textview.View)}
	for _, line := range block.lines {
		block.longest = max(block.longest, len(line))
	}
	if dialect != nil {
		h := &block.highlight
		h.update(dialect, text)
		for i, token := range h.tokens {
			if h.inks[i] == identifierInk && partOfName(text, token) {
				h.inks[i] = tableInk
			}
		}
	}
	return block
}

var readInk [codeInkCount]gfx.Color

var _ = themed(func(pick shades) {
	plain, name := pick(gfx.RGB(36, 41, 46), gfx.RGB(225, 228, 232)), pick(gfx.RGB(0, 92, 197), gfx.RGB(121, 184, 255))
	keyword := pick(gfx.RGB(215, 58, 73), gfx.RGB(249, 117, 131))
	readInk = [codeInkCount]gfx.Color{
		plainInk: plain, keywordInk: keyword, typeInk: keyword, builtinInk: name, identifierInk: plain, tableInk: name,
		stringInk: pick(gfx.RGB(3, 47, 98), gfx.RGB(158, 203, 255)), numberInk: name,
		noteInk: pick(gfx.RGB(106, 115, 125), gfx.RGB(106, 115, 125)), operatorInk: keyword,
	}
})

const codeSize, codeLine, codePad = 12, 16, 13

func (b *codeBlock) declare(w *workspace, title, copyLabel string, most float32) {
	if b.text == "" {
		return
	}
	ui.Key(title)
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Row().FillWidth().Height(28).Items(ui.Center).Children(func() {
			ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			copies := ui.ButtonBase(tr(copyLabel)).Height(28).PadX(11).Gap(6).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			copies.Children(func() {
				ui.Icon(lucide.Copy).Size(14, 14).Color(ink)
				ui.Text(tr(copyLabel)).FontSize(12.8).Weight(gfx.WeightMedium).Color(ink)
			})
			if copies.Clicked() {
				w.copyText(b.text)
			}
		})
		style := gfx.TextStyle{Size: codeSize, Color: readInk[plainInk]}
		spec := textview.Spec{
			Label: title, Source: b.lines, Font: style, LineHeight: codeLine, PadX: codePad, PadY: codePad, Selection: codeStyle.Selection,
			Scroll: true, ContentWidth: float32(b.longest)*ui.Canvas().MonoAdvance(codeSize, style.MonoFace) + 2*codePad,
		}
		if b.highlight.dialect != nil {
			spec.Spans = b.spans
		}
		height := min(float32(len(b.lines))*codeLine+2*codePad, most)
		b.view.Declare(spec).FillWidth().Height(height).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3))
	})
}

func (b *codeBlock) spans(line int, text string, spans []textview.Span) []textview.Span {
	start := b.highlight.lines[line]
	for i, token := range b.highlight.tokens {
		if token.End > start && token.Start < start+len(text) {
			spans = append(spans, textview.Span{
				From: max(token.Start-start, 0), To: min(token.End-start, len(text)), Color: readInk[b.highlight.inks[i]],
			})
		}
	}
	return spans
}
