package main

import (
	"testing"
	"time"
)

func TestTheTimesOfAnEventStayAsTheServerWroteThem(t *testing.T) {
	e := eventEditor{open: true}
	for i := range e.at {
		e.at[i] = newMqMoment()
	}
	e.take(mysqlEvent{Name: "nightly", Starts: "2027-01-02 03:00:00"})
	e.takeMoments()
	if e.changed() || e.draft.Starts != "2027-01-02 03:00:00" {
		t.Errorf("reading it changed it to %+v", e.draft)
	}
	e.at[2].set(time.Date(2027, 2, 1, 4, 5, 6, 0, time.Local))
	e.at[1].clear()
	e.takeMoments()
	if e.draft.Ends != "2027-02-01 04:05:06" || e.draft.Starts != "" || !e.changed() {
		t.Errorf("the pickers made it %+v", e.draft)
	}
	e.readOnly = true
	if e.changed() {
		t.Error("an event that is only looked at has changes")
	}
}
