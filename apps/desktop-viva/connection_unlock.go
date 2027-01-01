package main

import (
	"fmt"
	"time"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// writeUnlocks are the read-only connections that can be written to for a while. The
// core decides; this is what the sidebar shows of it.
type writeUnlocks struct {
	until     map[string]time.Time
	asked     *connection
	duration  int // in seconds
	unlocking bool
	source    string // what the writes are for, in words
	then      func(allowed bool)
}

func (u *writeUnlocks) left(id string) time.Duration { return max(time.Until(u.until[id]), 0) }

func (u *writeUnlocks) note(id string, left time.Duration) {
	if u.until == nil {
		u.until = map[string]time.Time{}
	}
	u.until[id] = time.Now().Add(left)
}

// toggleWrites locks a connection that is unlocked, and asks before it unlocks one.
func (w *workspace) toggleWrites(id string) {
	u := &w.unlocks
	if u.left(id) > 0 {
		w.background.run(func() func() {
			err := w.core.call("connections.lockWrites", connectionRef{id}, new(any))
			return func() {
				if err != nil {
					w.report(err)
					return
				}
				u.note(id, 0)
			}
		})
		return
	}
	if c := w.connection(id); c != nil {
		if c.Decoded {
			return // it is read-only for good
		}
		w.askToUnlock(id, "Read-only control", nil)
	}
}

// askToUnlock asks to allow writes to a read-only connection for a while, and tells then
// what the user answered.
func (w *workspace) askToUnlock(id, source string, then func(allowed bool)) {
	if c := w.connection(id); c != nil {
		asked := *c
		w.unlocks.asked, w.unlocks.duration, w.unlocks.source, w.unlocks.then = &asked, 60, source, then
	}
}

// readOnlyNow reports whether writes to a connection have to be unlocked first.
func (w *workspace) readOnlyNow(id string) bool {
	c := w.connection(id)
	return c != nil && c.ReadOnly && !c.Decoded && w.unlocks.left(id) == 0
}

func (w *workspace) declareUnlockQuestion() {
	u := &w.unlocks
	if u.asked == nil {
		return
	}
	ui.Key("unlock writes")
	ui.Part("agree")
	agreeID := ui.ID()
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Unlock writes"), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: agreeID}.declare(func() {
		ui.Column().FillWidth().PadY(16).Gap(12).Children(func() {
			paragraph("This connection is read-only. Writes stay blocked unless you unlock them for a short window. The saved read-only setting will not be turned off.")
			ui.Wrap(trf("Connection: %s\nSource: %s\nWrites will be allowed for the selected duration, then read-only resumes automatically.", u.asked.Name, tr(u.source))).
				FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			declareUnlockDuration(&u.duration)
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton(trIn("readOnlyUnlock.confirmAction", "Unlock writes"), dangerButton, nil).Hit(agreeID, trIn("readOnlyUnlock.confirmAction", "Unlock writes")), !u.unlocking).Clicked()
	})
	switch {
	case agreed:
		id, seconds := u.asked.ID, u.duration
		u.unlocking = true
		w.background.run(func() func() {
			err := w.core.unlockWrites(id, seconds)
			return func() {
				if u.unlocking = false; err != nil {
					w.report(err)
					return
				}
				then := u.then
				u.asked, u.then = nil, nil
				u.note(id, time.Duration(seconds)*time.Second)
				if then != nil {
					then(true)
				}
			}
		})
	case (cancel || dismissed || closed) && !u.unlocking:
		if u.asked = nil; u.then != nil {
			u.then(false)
			u.then = nil
		}
	}
}

// declareLock tells that a connection is read-only, or for how long it is not.
func (w *workspace) declareLock(id string) {
	ui.Part("read-only")
	left, clock := w.unlocks.left(id), ""
	action, about, icon, tint := "Unlock writes…", tr("Read-only"), lucide.Lock, mutedInk
	if c := w.connection(id); c != nil && c.Decoded {
		action, about = dataCharsetReadOnly, tr(dataCharsetReadOnly)
	}
	if left > 0 {
		seconds := int((left + time.Second - 1) / time.Second)
		clock = fmt.Sprintf("%d:%02d", seconds/60, seconds%60)
		action, about, icon, tint = "Lock writes now", trf("Writes unlocked · %s left", clock), lucide.LockOpen, amber500
		defer ui.Canvas().RequestFrameIn(left%time.Second + time.Millisecond)
	}
	button := ui.ButtonBase(tr(action)).Height(16).PadX(2).Gap(2).Shrink(0).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(mutedInk.WithAlpha(0.15))).Tooltip(about)
	button.Children(func() {
		ui.Icon(icon).Size(12, 12).Color(tint)
		if clock != "" {
			ui.Text(clock).FontSize(10).Color(mutedInk)
		}
	})
	if button.Clicked() {
		ui.After(func() { w.toggleWrites(id) })
	}
}
