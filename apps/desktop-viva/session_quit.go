package main

import "slices"

// quitting is the window waiting to close, for answers about what would be lost with it.
type quitting struct {
	allow   func()    // closes the window; nil while nobody asked to
	dropped []tabPage // not to be saved; they keep their changes until the window closes
}

// requestQuit closes the window once nothing is lost by it. The session keeps what is
// typed, so that is only asked about when the session cannot be written.
func (w *workspace) requestQuit(allow func()) {
	if w.sessionFile != nil {
		w.sessionFile.failed = w.endSession() != nil
	}
	w.closing = nil
	w.quit.allow = allow
	w.continueQuitting()
	w.background.invalidate.Invalidate()
}

// lostByQuitting are the tabs with something that the next run would not have.
func (w *workspace) lostByQuitting() []tabPage {
	kept := w.sessionFile != nil && !w.sessionFile.failed
	return slices.DeleteFunc(slices.Clone(w.tabs), func(tab tabPage) bool {
		return !tab.drafted() && (kept || !tab.changed()) || slices.Contains(w.quit.dropped, tab)
	})
}

func (w *workspace) continueQuitting() {
	if lost := w.lostByQuitting(); len(lost) > 0 {
		w.activate(lost[0])
		return
	}
	quit := w.quit
	w.quit = quitting{}
	for _, tab := range quit.dropped {
		tab.discardDrafts()
	}
	quit.allow()
}

// saveQuitting saves what quitting would lose of tab and goes on. A save that fails, or
// that the user takes back, keeps the window open.
func (w *workspace) saveQuitting(tab tabPage) {
	quit := w.quit
	w.quit = quitting{}
	save := tab.saveDrafts
	if !tab.drafted() {
		save = tab.save // the session cannot keep the SQL
	}
	save(func(saved bool) {
		if saved {
			w.quit.dropped = quit.dropped
			w.requestQuit(quit.allow)
		}
	})
}
