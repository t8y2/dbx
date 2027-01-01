package main

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf16"

	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
)

// formatRequest is SQL to lay out. The places are counted in UTF-16 units, as the web
// client's formatter counts them.
type formatRequest struct {
	target
	DatabaseType string         `json:"databaseType,omitempty"` // without a connection
	SQL          string         `json:"sql"`
	Anchor       int            `json:"anchor"`
	Head         int            `json:"head"`
	Task         uint64         `json:"task"`
	Settings     scriptSettings `json:"settings"`
	shell        bool           // it is of the MongoDB shell
	elastic      bool           // it may be requests to Elasticsearch, or to what Kind names
	Kind         string         `json:"kind"`
}

type formatReply struct {
	Text        string         `json:"text"`
	Anchor      int            `json:"anchor"`
	Head        int            `json:"head"`
	Fallback    bool           `json:"fallback"`    // the user's own rules could not be followed
	Unsupported bool           `json:"unsupported"` // it is no SQL
	Failure     *formatFailure `json:"failure"`
}

// formatFailure is why SQL could not be formatted; see sqlFormatError.ts.
type formatFailure struct {
	Kind   string `json:"kind"`
	Line   int    `json:"line"` // from one, or zero when it is not known
	Column int    `json:"column"`
	Token  string `json:"token"`
	Detail string `json:"detail"`
}

func (core *coreSession) format(request formatRequest) (formatReply, error) {
	var reply formatReply
	method := "editor.format"
	if request.elastic {
		laid := &reply
		if err := core.call("elastic.layout", request, &laid); err != nil || laid != nil {
			return reply, err
		}
	}
	if request.shell {
		method = "mongo.formatShell"
	}
	err := core.call(method, request, &reply)
	return reply, err
}

// message is what the web client says about a failure in SQL that starts at a line and a
// column of the script, both from zero.
func (f *formatFailure) message(line, column int) string {
	reason := f.reason()
	if reason == "" {
		return tr("Failed to format SQL")
	}
	if f.Line == 0 {
		return trf("Failed to format SQL: %s", reason)
	}
	if f.Line > 1 {
		column = 0
	}
	return trf("Failed to format SQL (line %d, col %d): %s", f.Line+line, f.Column+column, reason)
}

func (f *formatFailure) reason() string {
	reason := "invalid SQL syntax"
	switch token := []rune(f.Token); {
	case f.Kind == "unexpected-character" && len(token) == 1 && token[0] > unicode.MaxASCII && fullWidth(token[0]):
		reason = fmt.Sprintf("unexpected full-width character \"%s\"", f.Token)
	case f.Kind == "unexpected-character" && f.Token != "":
		reason = fmt.Sprintf("unexpected \"%s\"", f.Token)
	case f.Kind == "unexpected-token" && f.Token != "":
		reason = fmt.Sprintf("unexpected token \"%s\"", f.Token)
	case f.Kind == "unexpected-eof":
		reason = "incomplete SQL or unexpected end of statement"
	case f.Kind == "too-large":
		reason = "SQL is too large to format safely"
	case f.Kind == "generic":
		reason = f.Detail
	}
	return reason
}

func fullWidth(r rune) bool {
	return r >= 0xFF01 && r <= 0xFF5E || r >= 0x3001 && r <= 0x303F || r >= 0x2018 && r <= 0x201F
}

const rulesNotApplied = "Custom rules were not applied to this input; the base layout was used."

// format lays out the selection or the script. The caret stays at the word it is at.
func (e *sqlEditor) format() {
	if e.formatting.running() {
		return
	}
	span := e.selection()
	anchor, head := 0, 0
	if span.Start == span.End {
		caret := span.Start
		span.Start, span.End = 0, len(e.text())
		anchor = utf16Len(e.text()[:caret])
		head = anchor
	} else {
		head = utf16Len(e.text()[span.Start:span.End])
	}
	script := e.text()
	sql := script[span.Start:span.End]
	if strings.TrimSpace(sql) == "" || e.tab.speaksRedis() {
		return
	}
	e.focus = true
	w := e.tab.workspace
	e.formatted, e.formattedAt = script, e.selection()
	request := formatRequest{target: e.tab.at, SQL: sql, Anchor: anchor, Head: head, Task: e.formatting.start(), Settings: prefs.script(), shell: e.shell(), elastic: takesRequests(e.tab.databaseType()), Kind: e.tab.databaseType()}
	w.background.run(func() func() {
		reply, err := w.core.format(request)
		return func() {
			if !e.formatting.finish(request.Task) || e.wentOn() {
				return
			}
			switch {
			case err != nil:
				w.report(err)
			case reply.Unsupported:
				w.toaster.Show(tr("Cannot recognize or format the selected content"), "", ui.ToastDefault)
			case reply.Failure != nil:
				before := script[:span.Start]
				line := strings.Count(before, "\n")
				column := utf16Len(before[strings.LastIndexByte(before, '\n')+1:])
				w.toaster.Show(tr(reply.Failure.message(line, column)), "", ui.ToastDefault)
			case reply.Text != sql:
				if reply.Fallback {
					w.toaster.Show(tr(rulesNotApplied), "", ui.ToastDefault)
				}
				e.closeCompletion() // its word moves
				e.replace(span, reply.Text)
				at := func(units int) int {
					return span.Start + textedit.ByteOffsetOf(reply.Text, textedit.RuneIndexAtUTF16(reply.Text, units))
				}
				e.selectBytes(at(min(reply.Anchor, reply.Head)), at(max(reply.Anchor, reply.Head)))
				e.view.Code.Reveal(e.caret())
			}
		}
	})
}

// wentOn reports whether the text or the selection is no longer what is being formatted.
func (e *sqlEditor) wentOn() bool { return e.text() != e.formatted || e.selection() != e.formattedAt }

func utf16Len(value string) int {
	units := 0
	for _, r := range value {
		units += utf16.RuneLen(r)
	}
	return units
}

// deleteEmptyLines takes out the blank lines of the selection or the script.
func (e *sqlEditor) deleteEmptyLines() {
	sql, span := e.text(), e.selection()
	if span.Start == span.End {
		span.Start, span.End = 0, len(sql)
	} else {
		span.Start = strings.LastIndexByte(sql[:span.Start], '\n') + 1
		span.End = lineEnd(sql, max(span.Start, span.End-1))
	}
	var kept []string
	for line := range strings.SplitSeq(sql[span.Start:span.End], "\n") {
		if strings.TrimSpace(line) != "" {
			kept = append(kept, line)
		}
	}
	// The line break beside a block of blank lines goes with it.
	if len(kept) == 0 {
		if span.End < len(sql) {
			span.End++
		} else if span.Start > 0 {
			span.Start--
		}
	}
	e.rewrite(span, strings.Join(kept, "\n"))
}
