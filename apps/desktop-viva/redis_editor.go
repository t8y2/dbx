package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/window"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// speaksRedis reports whether the tab is on a Redis server, where each line is a command.
func (tab *queryTab) speaksRedis() bool { return tab.databaseType() == "redis" }

// redisRan shows elsewhere what commands of an editor changed.
func (w *workspace) redisRan(at target, runs []statementRun) {
	if !slices.ContainsFunc(runs, func(run statementRun) bool { return run.Writes }) {
		return
	}
	w.refreshRedisCounts(at.ConnectionID)
}

// afterRedisEdit opens, narrows or closes the list of commands for what was typed.
func (e *sqlEditor) afterRedisEdit(before editMark, event window.TextEvent) {
	deleted := event.Kind == window.TextCommandEvent && event.Command == window.TextDeleteBackward
	switch {
	case e.text() == before.text && event.Kind == window.TextSetMarked:
	case e.text() == before.text || event.Kind != window.TextInsert && !deleted || strings.HasSuffix(event.Text, "\n"):
		e.closeCompletion()
	default:
		e.suggestRedis(false)
	}
}

// suggestRedis lists the commands and arguments that can follow in the line of the caret.
// asked is set when the user wants to know.
func (e *sqlEditor) suggestRedis(asked bool) {
	docs := e.tab.workspace.redis.docsOf(e.tab.workspace, e.tab.at)
	text, caret := e.text(), e.caret()
	from := strings.LastIndexByte(text[:caret], '\n') + 1
	line := text[from:caret]
	if docs == nil || strings.TrimSpace(line) == "" && !asked || strings.HasPrefix(strings.TrimSpace(line), "#") || strings.HasPrefix(strings.TrimSpace(line), "--") {
		e.closeCompletion()
		return
	}
	at, hints := docs.complete(line, func(string) []string { return nil })
	// What is there in full already needs no list.
	if len(hints) == 0 || len(hints) == 1 && !asked && strings.EqualFold(hints[0].insert, line[at.from:]) {
		e.closeCompletion()
		return
	}
	list := &e.completion
	start := from + at.from
	bounds, _ := e.view.Code.OffsetBounds(start)
	list.asks++
	*list = completionList{
		active: true, asks: list.asks, start: start, version: list.version, handlers: list.handlers, draw: list.draw, painted: list.painted,
		origin: gfx.Point{X: bounds.X, Y: bounds.Y + prefs.codeTextBottom()}, prefix: at.prefix,
	}
	for _, hint := range hints[:min(len(hints), completionsMost)] {
		apply := hint.insert
		if hint.spaced && !hint.example {
			apply += " "
		}
		list.items = append(list.items, completion{kind: keywordCompletion, label: hint.label, detail: hint.detail, apply: apply})
	}
}

// docsOf are the commands of a server, or nil until they were read.
func (d *redisDialogs) docsOf(w *workspace, at target) *commandDocs {
	docs, asked := d.docs[at.ConnectionID]
	if asked {
		return docs
	}
	if d.docs == nil {
		d.docs = map[string]*commandDocs{}
	}
	d.docs[at.ConnectionID] = nil
	place := redisPlaceOf(at)
	w.background.run(func() func() {
		docs, err := w.core.redisCommands(place)
		return func() {
			if err != nil {
				delete(d.docs, at.ConnectionID) // to be asked again
				return
			}
			d.docs[at.ConnectionID] = docs
		}
	})
	return nil
}

// redisCommands asks a server which commands it has. An old one has no words about them.
func (core *coreSession) redisCommands(at redisPlace) (*commandDocs, error) {
	all := map[string]*commandDoc{}
	if value, err := core.runRedis(at, "COMMAND DOCS", false, false); err == nil {
		readDocs(value, all)
	}
	value, err := core.runRedis(at, "COMMAND", false, false)
	if err == nil {
		readCatalog(value, all)
	}
	if len(all) > 0 {
		err = nil
	}
	return newCommandDocs(all), err
}

// declareRedisGuard is what lets commands run that can do much harm.
func (w *workspace) declareRedisGuard() (changed bool) {
	const label = "Block dangerous Redis commands"
	guard := ui.ButtonBase(tr(label)).Size(24, 24).Shrink(0).Radius(6).Center().Focus(focusLook()).Tooltip(tr(label))
	tint := mutedInk.WithAlpha(mutedInk.Alpha * 0.5)
	if prefs.BlockRedis {
		guard.Background(consolePrompt.WithAlpha(0.15))
		tint = consolePrompt
	} else {
		guard.Hover(ui.Look{}.Background(muted))
	}
	guard.Children(func() { ui.Icon(lucide.Shield).Size(14, 14).Color(tint) })
	if guard.Clicked() {
		on := !prefs.BlockRedis
		w.keepPreferences(func(p *preferences) { p.BlockRedis = on })
		return true
	}
	return false
}
