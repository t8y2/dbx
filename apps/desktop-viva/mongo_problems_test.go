package main

import (
	"testing"
	"time"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
)

func TestPointingAtAShellProblem(t *testing.T) {
	const text = "db.a.find()\ndb.a.nope()"
	w := &workspace{connections: []connection{{ID: "m", DatabaseType: "mongodb"}}}
	w.core = (&recordedCore{}).session(t) // which knows nothing
	defer w.background.pending.Wait()
	tab := w.openQuery("Shell", target{ConnectionID: "m", Database: "shop"}, text)
	e := &tab.editor
	e.problems.text = text // so that the core is not asked
	e.problems.take(e, []shellProblem{{textedit.Span{Start: 12, End: 21}, "There is no nope()", true}})
	driver := openWindow(t, w, &gfx.Canvas{})
	if err := driver.Advance(100 * time.Millisecond); err != nil {
		t.Fatal(err)
	}
	place := func(offset int) (float32, float32) {
		bounds, ok := e.view.Code.OffsetBounds(offset)
		if !ok {
			t.Fatal("the text is not on screen")
		}
		return bounds.X + 2, bounds.Y + bounds.Height/2
	}
	move := func(offset int) {
		if err := driver.Move(place(offset)); err != nil {
			t.Fatal(err)
		}
	}
	if move(14); e.problems.under != 1 {
		t.Fatal("the problem under the pointer is not found")
	}
	time.Sleep(hoverDelay + 100*time.Millisecond)
	if err := driver.Pump(); err != nil {
		t.Fatal(err)
	}
	if !e.problems.shown {
		t.Error("its message does not show")
	}
	if move(2); e.problems.under != 0 || e.problems.shown {
		t.Error("the message stays when the pointer has left")
	}
}
