package main

import (
	"fmt"
	"testing"

	"github.com/vivaui/viva/gfx"
)

// A tab that is out of sight is not painted, so it cannot be what scrolls the strip.
func TestTheTabInFrontIsInSight(t *testing.T) {
	w := testWorkspace()
	w.core = (&recordedCore{}).session(t)
	for i := range 40 {
		w.openQuery(fmt.Sprintf("query %d", i), target{}, "")
	}
	canvas := &gfx.Canvas{}
	driver := openWindow(t, w, canvas)
	inSight := func(label string) {
		t.Helper()
		for range 3 {
			if err := driver.Paint(); err != nil {
				t.Fatal(err)
			}
		}
		for _, hit := range canvas.Hits() {
			if hit.Role == gfx.RoleTab && hit.Label == label && hit.Selected && hit.Bounds.Width > 40 {
				return
			}
		}
		t.Errorf("%s is out of sight", label)
	}
	for _, at := range []int{39, 0, 20} {
		w.activate(w.tabs[at])
		inSight(fullTitle(w.tabs[at]))
	}
	w.activate(w.tabs[0])
	inSight(fullTitle(w.tabs[0]))
	w.openSettings()
	inSight("Settings")
}
