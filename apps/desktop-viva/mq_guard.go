package main

import "strings"

// guardMq calls proceed when a change of a message queue can go ahead: after the user has
// unlocked a read-only connection, and on a production connection has agreed to what is
// done. The web client asks in useMqMutationGuard.ts.
func (w *workspace) guardMq(at target, operation string, proceed func()) {
	const source = "Message queue"
	if w.readOnlyNow(at.ConnectionID) {
		w.askToUnlock(at.ConnectionID, source, func(allowed bool) {
			if allowed {
				w.guardMq(at, operation, proceed)
			}
		})
		return
	}
	if !w.mqProduction(at) {
		proceed()
		return
	}
	gate := &w.changes.gate
	tab := &queryTab{tabHead: tabHead{workspace: w}, at: at}
	*gate = safetyGate{
		asking: true, tab: tab, at: at, sql: operation, source: source, confirmed: true,
		questions: runQuestions{Production: true}, proceed: proceed,
	}
	gate.preview.show(dialectFor(""), operation)
	gate.next()
}

func (w *workspace) mqProduction(at target) bool {
	connection := w.connection(at.ConnectionID)
	if connection == nil {
		return false
	}
	production, _ := connection.production("")
	return production
}

// mqOperation is what the question about a production connection says is done: the action,
// and what it is done with, one on a line.
func mqOperation(action string, facts ...string) string {
	lines := []string{action}
	for i := 0; i+1 < len(facts); i += 2 {
		if facts[i+1] != "" {
			lines = append(lines, facts[i]+": "+facts[i+1])
		}
	}
	return strings.Join(lines, "\n")
}
