package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui/codeeditor"
)

// jsonFoldPart and jsonFoldedPart are the first of the parts of a JSON view that fold a
// line and unfold it.
const (
	jsonFoldPart   = 4 << 20
	jsonFoldedPart = 5 << 20
)

// jsonFolding folds the objects and arrays of a JSON view, as the web client does.
type jsonFolding struct {
	state components.CodeEditorFoldState
	of    *textedit.Editor // what the folds are of
	caret int
}

// present gives a declared view its buttons and what is folded.
func (f *jsonFolding) present(view *codeeditor.Editor, document *textedit.Editor) {
	if f.of != document {
		f.state.Reset()
		f.of, f.caret = document, document.Caret()
	}
	text := document.String()
	f.state.Sync(text, jsonFolds)
	// What the caret went into, as by a search, is shown again.
	if caret := document.Caret(); caret != f.caret {
		f.caret = caret
		f.state.UnfoldContaining(strings.Count(text[:document.ByteOffset(caret)], "\n"))
	}
	parts := view.Parts()
	part := func(first int) func(line int) gfx.ID { return func(line int) gfx.ID { return parts.At(first + line) } }
	view.Snapshot.FoldedLines, view.Snapshot.FoldMarkers = f.state.Snapshot(tr("Toggle fold"), tr("Toggle fold"), part(jsonFoldPart), part(jsonFoldedPart))
}

// press folds or unfolds what a button that was pressed is for.
func (f *jsonFolding) press(view *codeeditor.Editor, event gfx.PointerEvent) gfx.EventResult {
	if event.Kind != gfx.PointerDown || event.Button != gfx.PointerButtonPrimary {
		return gfx.EventResult{}
	}
	parts := view.Parts()
	for _, folded := range f.state.Ranges() {
		if line := folded.Header; event.Target == parts.At(jsonFoldPart+line) || event.Target == parts.At(jsonFoldedPart+line) {
			f.state.Toggle(line)
			f.leaveFolded(folded)
			return gfx.EventResult{Handled: true, Repaint: true}
		}
	}
	return gfx.EventResult{}
}

// leaveFolded moves the caret out of lines that were just hidden, to the end of the one
// that shows, so that nothing is typed where it cannot be seen.
func (f *jsonFolding) leaveFolded(folded components.CodeEditorFoldRange) {
	text := f.of.String()
	line := strings.Count(text[:f.of.ByteOffset(f.of.Caret())], "\n")
	if !f.state.IsCollapsed(folded.Header) || line <= folded.Header || line > folded.LastLine {
		return
	}
	end := 0
	for range folded.Header {
		end += strings.IndexByte(text[end:], '\n') + 1
	}
	end += strings.IndexByte(text[end:], '\n')
	f.of.MoveTo(f.of.RuneIndex(end), false)
	f.caret = f.of.Caret()
}

// jsonFolds are the objects and arrays of a text that go over several lines, also in the
// way the shell writes them. The line that closes one stays.
func jsonFolds(text string) []components.CodeEditorFoldRange {
	var folds []components.CodeEditorFoldRange
	var open []int // the lines of the brackets that are open
	line, quote := 0, byte(0)
	for i := 0; i < len(text); i++ {
		switch c := text[i]; {
		case c == '\n':
			line, quote = line+1, 0
		case quote != 0:
			if c == '\\' {
				i++
			} else if c == quote {
				quote = 0
			}
		case c == '"' || c == '\'':
			quote = c
		case c == '{' || c == '[':
			open = append(open, line)
		case (c == '}' || c == ']') && len(open) > 0:
			header := open[len(open)-1]
			open = open[:len(open)-1]
			if line > header+1 {
				folds = append(folds, components.CodeEditorFoldRange{Header: header, LastLine: line - 1, EndLine: line - 1})
			}
		}
	}
	// Of the blocks that begin on a line, the outermost counts.
	slices.SortFunc(folds, func(a, b components.CodeEditorFoldRange) int {
		if a.Header != b.Header {
			return a.Header - b.Header
		}
		return b.LastLine - a.LastLine
	})
	return slices.CompactFunc(folds, func(a, b components.CodeEditorFoldRange) bool { return a.Header == b.Header })
}
