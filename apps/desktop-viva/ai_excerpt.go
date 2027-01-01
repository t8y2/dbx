package main

import (
	"strings"
	"unicode/utf16"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiExcerpt is text the user hands to the assistant as data, next to what they ask:
// AiSelectionContext of ai.ts.
type aiExcerpt struct {
	Source    string `json:"source"`
	Label     string `json:"label,omitempty"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated,omitempty"`
}

const (
	editorExcerpt = "editor"
	failedExcerpt = "query-error" // the SQL that failed

	// The limits of aiAttachments.ts, in UTF-16 units.
	excerptLength  = 12_000
	excerptsLength = 32_000
	excerptCount   = 8
)

func newExcerpt(source, label, content string) aiExcerpt {
	units := 0
	for at, r := range content {
		if units += utf16.RuneLen(r); units > excerptLength {
			return aiExcerpt{Source: source, Label: strings.TrimSpace(label), Content: content[:at], Truncated: true}
		}
	}
	return aiExcerpt{Source: source, Label: strings.TrimSpace(label), Content: content}
}

// utf16Length is the length of text as JavaScript counts it.
func utf16Length(text string) int {
	units := 0
	for _, r := range text {
		units += utf16.RuneLen(r)
	}
	return units
}

// add takes an excerpt for the next question, or says why it does not fit.
func (c *aiChat) add(excerpt aiExcerpt) (problem string) {
	total := 0
	for _, other := range c.excerpts {
		total += utf16Length(other.Content)
	}
	switch {
	case len(c.excerpts) >= excerptCount:
		return "You can attach up to 8 selections at once."
	case total >= excerptsLength:
		return "Attached selections cannot exceed 32,000 characters in total."
	}
	c.excerpts = append(c.excerpts, excerpt)
	return ""
}

func (x *aiExcerpt) name() string {
	if x.Label == "" {
		return tr("Editor selection")
	}
	return x.Label
}

// declare shows an excerpt as a small label and reports that the user took it away.
func (x *aiExcerpt) declare(color gfx.Color, removable bool) (removed bool) {
	name := x.name()
	about := trf("%s · %d chars", name, utf16Length(x.Content))
	if x.Truncated {
		about += " · " + tr("Truncated")
	}
	ui.Row().Height(20).PadX(6).Gap(4).Radius(5).Items(ui.Center).MinWidth(0).Border(1, color.WithAlpha(0.3)).Hit(ui.ID(), about).Tooltip(about).Children(func() {
		ui.Icon(lucide.FileCode).Size(12, 12).Shrink(0).Color(color)
		ui.Text(name).FontSize(11).Color(color).Ellipsis().MinWidth(0)
		if removable {
			removed = replyButton("Remove", lucide.X)
		}
	})
	return removed
}

// openChatOn shows the assistant with a chat on a database: the one on screen when it is on
// it or has not begun, and else another.
func (w *workspace) openChatOn(at target) {
	if w.dock.open != aiDock {
		w.openDock(aiDock)
	}
	c := w.chat()
	if c.at != at {
		if len(c.messages) > 0 {
			w.newChat()
		}
		c.excerpts = nil // they are of the other one
	}
	c.at, c.chosen = at, true
	w.ai.panel.focus = true
}

// sendToChat puts the selected SQL next to the next question.
func (e *sqlEditor) sendToChat() {
	selection := e.selection()
	sql := e.text()[selection.Start:selection.End]
	if strings.TrimSpace(sql) == "" {
		return
	}
	w := e.tab.workspace
	w.openChatOn(e.tab.at)
	if problem := w.chat().add(newExcerpt(editorExcerpt, fullTitle(e.tab), sql)); problem != "" {
		w.toast(problem)
	}
}

// fixWithAI asks the assistant what is wrong with a statement that failed.
func (p *resultPane) fixWithAI(message string) {
	w, at, sql := p.tab.workspace, p.ranAt, p.script
	if current := p.current(); current != nil {
		at, sql = current.at, current.SQL
	}
	if at.ConnectionID == "" {
		at = p.tab.at
	}
	w.openChatOn(at)
	c := w.chat()
	c.mode, c.action, c.picked = askMode, "fix", aiPick{askMode, "fix"}
	c.excerpts = nil
	if strings.TrimSpace(sql) != "" {
		c.excerpts = []aiExcerpt{newExcerpt(failedExcerpt, fullTitle(p.tab), sql)}
	}
	// It stays there when it cannot be sent now.
	c.prompt.SetText(message)
	w.ask()
}
