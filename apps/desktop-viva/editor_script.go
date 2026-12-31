package main

import (
	"time"

	"github.com/vivaui/viva/ui"
)

// scriptSettings are the settings that the web client's code in the core follows; see
// script.rs.
type scriptSettings struct {
	Formatter    rawSetting `json:"sqlFormatter"`
	Variables    rawSetting `json:"sqlVariableSyntaxOverrides"`
	Substitution bool       `json:"sqlVariableSubstitutionEnabled"`
}

func (p preferences) script() scriptSettings {
	return scriptSettings{p.Formatter, p.Variables, p.Substitution}
}

// scriptCall is a call of that code, which can take long and can be cancelled. It is zero
// when none is running. It belongs to the UI thread.
type scriptCall struct {
	task    uint64
	started time.Time
}

var scriptTasks uint64

// start gives a call its number.
func (c *scriptCall) start() uint64 {
	scriptTasks++
	*c = scriptCall{scriptTasks, time.Now()}
	return c.task
}

// finish reports whether anyone still waits for what the call with a number found.
func (c *scriptCall) finish(task uint64) bool {
	if c.task != task {
		return false
	}
	*c = scriptCall{}
	return true
}

func (c *scriptCall) running() bool { return c.task != 0 }

// slow reports whether the call has been running for so long that it has to show.
func (c *scriptCall) slow() bool {
	if !c.running() {
		return false
	}
	wait := 300*time.Millisecond - time.Since(c.started)
	if wait > 0 {
		ui.Canvas().RequestFrameIn(wait)
	}
	return wait <= 0
}

// cancel stops the call and reports whether there was one.
func (c *scriptCall) cancel(w *workspace) bool {
	if !c.running() {
		return false
	}
	task := c.task
	*c = scriptCall{}
	w.background.run(func() func() {
		err := w.core.call("editor.cancelScript", map[string]uint64{"task": task}, new(any))
		return func() { w.report(err) }
	})
	return true
}

// cancelScripts stops what the web client's code does for the editor, and reports whether
// it did anything.
func (e *sqlEditor) cancelScripts() bool {
	if e.tab == nil {
		return false // it was never on screen
	}
	formatting := e.formatting.cancel(e.tab.workspace)
	return e.parameters.cancel() || formatting
}
