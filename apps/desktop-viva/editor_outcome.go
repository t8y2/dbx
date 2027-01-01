package main

import (
	"errors"
	"regexp"
	"slices"
	"strconv"

	"github.com/vivaui/viva/components"
	textedit "github.com/vivaui/viva/text"
)

// locatedError is an error of the server at a place in the SQL that was sent.
type locatedError struct {
	message   string
	character int // counted from zero
}

func (e *locatedError) Error() string { return e.message }

// errorMarker is how dbx-core carries the place at the end of a message
// (sql_error_position.rs), counted from one.
var errorMarker = regexp.MustCompile(`\nDBX_SQL_ERROR_POSITION:(\d+)$`)

// failedStage is the first line of the message of a failed query, which query.rs writes.
var failedStage = regexp.MustCompile(`^Database returned an SQL error \(stage: (\w+)\)\.`)

// ownWords puts what this client says about an error into the language of the user. What the
// server said stays.
func ownWords(message string) string {
	if message == operationCanceled {
		return trf("Database operation was canceled (stage: %s).", "cancel")
	}
	found := failedStage.FindStringSubmatch(message)
	if found == nil {
		return message
	}
	return trf("Database returned an SQL error (stage: %s).", found[1]) + message[len(found[0]):]
}

// locateError takes the place of an error out of its message.
func locateError(err error) error {
	if err == nil {
		return nil
	}
	found := errorMarker.FindStringSubmatchIndex(err.Error())
	if found == nil {
		if message := ownWords(err.Error()); message != err.Error() {
			return errors.New(message)
		}
		return err
	}
	position, _ := strconv.Atoi(err.Error()[found[2]:found[3]])
	return &locatedError{message: ownWords(err.Error()[:found[0]]), character: position - 1}
}

// operationCanceled is what the core says of a run that the user stopped.
const operationCanceled = "Database operation was canceled (stage: cancel)."

var errCanceled = errors.New(operationCanceled)

type result uint8

const (
	unknown result = iota
	succeeded
	failed
)

// outcome is how the last run ended. It is shown while the script is the one that ran.
type outcome struct {
	script string
	sql    string // the part that ran, which starts at start
	start  int
	named  string // the comment over the part, which names its first result
	filled int    // the length of the part when values were filled into it, or 0
	result result
	at     int // the byte of the script the error is at, or -1
	// stopped is one more than where the statement that failed starts, when the message has
	// no place, and 0 when that is not known either.
	stopped int
	marks   components.CodeEditorDecorations
}

// ran takes in how a run of sql ended.
func (e *sqlEditor) ran(sql string, err error) {
	o := &e.outcome
	if o.sql != sql {
		return // it was not started here
	}
	if e.dialect.changesSchema(sql) {
		e.tab.workspace.metadata.forget(e.tab.at.ConnectionID) // also after an error, which can come late in a script
	}
	if isRequest(sql) && takesRequests(e.tab.databaseType()) {
		return // the status of the answer says it
	}
	o.result = succeeded
	if err == nil {
		return
	}
	o.result = failed
	located, ok := err.(*locatedError)
	if !ok || o.filled > 0 {
		return // with values filled in, its places are not the ones of the script
	}
	offset := textedit.ByteOffsetOf(sql, located.character)
	// The statement may have been sent with a clause of its own behind it.
	o.at = o.start + min(offset, len(sql)-1)
	if e.text() == o.script {
		e.selectBytes(o.at, o.at)
		e.view.Code.Reveal(o.at)
	}
}

// stoppedAt tells which statement of a run failed, for a server that does not say where.
func (e *sqlEditor) stoppedAt(sql string, runs []statementRun) {
	o := &e.outcome
	failing := slices.IndexFunc(runs, func(run statementRun) bool { return run.failure != nil })
	if o.sql != sql || o.result != failed || o.at >= 0 || failing < 0 || e.script.text != o.script {
		return
	}
	first, _ := slices.BinarySearchFunc(e.script.statements, o.start, func(s statement, at int) int { return s.Start - at })
	if first+failing < len(e.script.statements) {
		o.stopped = e.script.statements[first+failing].Start + 1
	}
}

// of is what is known of a statement of the script.
func (o *outcome) of(sql string, s statement) result {
	if o.result == unknown || sql != o.script || s.Start < o.start || s.Start >= o.start+o.length() {
		return unknown
	}
	if o.result == failed && o.at >= 0 {
		switch {
		case s.Delimited <= o.at:
			return succeeded // the script stops at the first error
		case s.Start > o.at:
			return unknown
		}
	}
	if o.result == failed && o.stopped > 0 {
		switch {
		case s.Start < o.stopped-1:
			return succeeded
		case s.Start >= o.stopped:
			return unknown
		}
	}
	return o.result
}

// decorations underline the character an error is at.
func (o *outcome) decorations(sql string) components.CodeEditorDecoration {
	if o.result != failed || o.at < 0 || sql != o.script {
		return nil
	}
	if len(o.marks.IndicatorLayers) == 0 {
		end := textedit.NextGraphemeBoundary(sql, o.at)
		o.marks.IndicatorLayers = []components.CodeEditorIndicatorLayer{{
			Spans: []textedit.Span{{Start: o.at, End: end}}, Color: failedFill, Style: components.CodeEditorSquiggle,
		}}
	}
	return &o.marks
}

// length is how much of the script ran.
func (o *outcome) length() int {
	if o.filled > 0 {
		return o.filled
	}
	return len(o.sql)
}
