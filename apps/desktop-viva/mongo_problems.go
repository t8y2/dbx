package main

import (
	"slices"
	"time"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
)

// problemsDelay is how long the text has to rest before it is looked at.
const problemsDelay = 500 * time.Millisecond

// shellProblem is what is wrong with a command of the MongoDB shell or a request, or what it may do
// that is not meant.
type shellProblem struct {
	span    textedit.Span
	message string
	error   bool
}

// shellProblems underlines them and tells about the one under the pointer.
type shellProblems struct {
	text  string
	asks  int // tells the reply for a text from one for the text before it
	found []shellProblem
	marks components.CodeEditorDecorations

	under int // 1 + the one under the pointer, or 0
	visit int
	shown bool
	line  gfx.Rect

	labels labelCheck
}

// follow looks for problems once the text was left alone for a moment.
func (p *shellProblems) follow(e *sqlEditor, text string) {
	if !e.shell() && !e.tab.requests() {
		p.followLabels(e, text)
		return
	}
	if text == p.text {
		return
	}
	p.asks++
	p.text = text
	p.take(e, nil)
	if text == "" {
		return
	}
	asks, w := p.asks, e.tab.workspace
	w.background.run(func() func() {
		time.Sleep(problemsDelay)
		return func() {
			if p.asks == asks {
				p.ask(e)
			}
		}
	})
}

// followLabels looks at SQL for column names a result would have twice.
func (p *shellProblems) followLabels(e *sqlEditor, text string) {
	if prefs.Diagnostics == diagnosticsOff || e.tab.speaksRedis() || e.dialect.language != nil {
		text = ""
	} else if e.script.text != text {
		return // a long script is still being split
	}
	if text == p.text {
		return
	}
	p.asks++
	p.text = text
	var found []shellProblem
	if text != "" {
		found = p.labels.problems(e.tab.databaseType(), text, e.script.statements)
	}
	p.take(e, found)
}

func (p *shellProblems) ask(e *sqlEditor) {
	asks, w, text, method := p.asks, e.tab.workspace, p.text, "mongo.problems"
	if !e.shell() {
		method = "elastic.problems"
	}
	request := map[string]any{"text": text, "kind": e.tab.databaseType(), "cursor": utf16Len(text[:min(e.caret(), len(text))])}
	w.background.run(func() func() {
		var reply []struct {
			From, To int
			Message  string
			Error    bool
		}
		err := w.core.call(method, request, &reply)
		return func() {
			if p.asks != asks || err != nil {
				return
			}
			place := func(units int) int { return textedit.ByteOffsetOf(text, textedit.RuneIndexAtUTF16(text, units)) }
			var found []shellProblem
			for _, problem := range reply {
				found = append(found, shellProblem{textedit.Span{Start: place(problem.From), End: place(problem.To)}, problem.Message, problem.Error})
			}
			p.take(e, found)
		}
	})
}

func (p *shellProblems) take(e *sqlEditor, found []shellProblem) {
	p.found, p.under, p.shown = found, 0, false
	p.marks = components.CodeEditorDecorations{}
	var wrong, risky []textedit.Span
	for _, problem := range found {
		if problem.error {
			wrong = append(wrong, problem.span)
		} else {
			risky = append(risky, problem.span)
		}
	}
	e.highlight.wrong = wrong
	for _, layer := range []components.CodeEditorIndicatorLayer{{Spans: wrong, Color: failedFill}, {Spans: risky, Color: amberStrong}} {
		if len(layer.Spans) > 0 {
			layer.Style = components.CodeEditorSquiggle
			p.marks.IndicatorLayers = append(p.marks.IndicatorLayers, layer)
		}
	}
}

func (p *shellProblems) decorations() components.CodeEditorDecoration {
	if len(p.marks.IndicatorLayers) == 0 {
		return nil
	}
	return &p.marks
}

// pointAt follows the pointer over the text to show what is wrong where it rests, and
// reports whether that changed.
func (p *shellProblems) pointAt(e *sqlEditor, event gfx.PointerEvent) bool {
	under := 0
	if event.Kind == gfx.PointerMove && !event.Captured && len(p.found) > 0 {
		offset, past, ok := e.view.Code.OffsetWithVirtualAt(gfx.Point{X: event.X, Y: event.Y})
		if ok && past == 0 {
			under = 1 + slices.IndexFunc(p.found, func(problem shellProblem) bool { return problem.span.Start <= offset && offset < problem.span.End })
		}
	}
	if under == p.under {
		return false
	}
	p.visit++
	p.under, p.shown = under, false
	if under == 0 {
		return true
	}
	p.line, _ = e.view.Code.OffsetBounds(p.found[under-1].span.Start)
	visit := p.visit
	e.tab.workspace.background.run(func() func() {
		time.Sleep(hoverDelay)
		return func() {
			if p.visit == visit {
				p.shown = true
			}
		}
	})
	return true
}

func (p *shellProblems) declare(e *sqlEditor) {
	if !p.shown || p.under == 0 {
		return
	}
	message := p.found[p.under-1].message
	text := ui.Canvas().TextWidth(message, 12)
	width := min(text+22, 420)
	lines := 1 + int(text/(width-22)*1.05)
	if text+22 <= 420 {
		lines = 1
	}
	bounds := gfx.Rect{Width: width, Height: float32(lines)*16 + 14}
	ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: bounds}).Below(p.line, 2, ui.Start).Children(func() {
		ui.Column().Fill().PadX(8).PadY(6).Radius(6).Background(raised).Border(1, popupBorder).Shadow(gfx.ShadowMD).Children(func() {
			ui.Wrap(message).FontSize(12).LineHeight(16).FillWidth()
		})
	})
}
