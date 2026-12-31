package main

import "testing"

func TestQuestionsBeforeARunComeInTurn(t *testing.T) {
	e := testEditor("DROP TABLE orders|")
	ran := 0
	ask := func(questions runQuestions) *safetyGate {
		e.safety = safetyGate{asking: true, tab: e.tab, at: e.tab.at, questions: questions, proceed: func() { ran++ }}
		e.safety.next()
		return &e.safety
	}
	if g := ask(runQuestions{}); ran != 1 || g.asking {
		t.Fatal("SQL without a question does not run")
	}
	for _, test := range []struct {
		questions runQuestions
		shown     safetyQuestion
	}{
		{runQuestions{Blocked: []string{"DROP"}, ReadOnly: true, Production: true, Dangerous: true}, blockedQuestion},
		{runQuestions{ReadOnly: true, Production: true, Dangerous: true}, unlockQuestion},
		{runQuestions{Production: true, Dangerous: true}, productionQuestion},
		{runQuestions{Dangerous: true}, dangerQuestion},
	} {
		ran = 0
		if g := ask(test.questions); g.shown != test.shown || ran != 0 || !g.asking {
			t.Errorf("%+v shows %d after %d runs, want %d", test.questions, g.shown, ran, test.shown)
		}
	}
	ran = 0
	if ask(runQuestions{Production: true, Dangerous: true}).agree(); ran != 1 || e.safety.asking {
		t.Errorf("agreeing to a write in production ran it %d times", ran)
	}
}
