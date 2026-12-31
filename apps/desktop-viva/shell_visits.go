package main

import "slices"

const maxVisits = 100

// tabVisits are the tabs in the order they were shown, to go back and forward through as
// a browser does.
type tabVisits struct {
	tabs []tabPage
	at   int // the one that is shown
}

func (v *tabVisits) record(tab tabPage) {
	if v.at < len(v.tabs) && v.tabs[v.at] == tab {
		return
	}
	v.tabs = append(v.tabs[:min(v.at+1, len(v.tabs))], tab)
	v.tabs = v.tabs[max(len(v.tabs)-maxVisits, 0):]
	v.at = len(v.tabs) - 1
}

// goBack shows the tab that was shown before the one on screen, or with a step of 1 the
// one after it, and passes over the ones that were closed.
func (w *workspace) goBack(step int) {
	v := &w.visits
	for at := v.at + step; at >= 0 && at < len(v.tabs); at += step {
		if slices.Contains(w.tabs, v.tabs[at]) && v.tabs[at] != w.page() {
			v.at = at
			w.activate(v.tabs[at])
			return
		}
	}
}
