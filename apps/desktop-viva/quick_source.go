package main

import (
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// quickSource is the mode of quick open that looks for a part of the source of procedures,
// which only SQL Server can tell.
type quickSource struct {
	on     bool
	at     target // the database that is searched
	failed string
	typing bool // the field gets the keyboard back from the switch
}

// sourcePlace is the database whose procedures can be searched: that of the tab on screen,
// or the one the chosen connection opens.
func (q *quickOpen) sourcePlace(w *workspace) (at target, ok bool) {
	if tab := w.page(); tab != nil && (q.scope == "" || q.scope == tab.place().ConnectionID) {
		at = target{ConnectionID: tab.place().ConnectionID, Database: tab.place().Database}
	}
	id := q.scope
	if id == "" {
		id = at.ConnectionID
	}
	c := w.connection(id)
	if c == nil || !w.inUse(id) || w.databaseType(target{ConnectionID: id}) != "sqlserver" || strings.Contains(strings.ToLower(c.DriverProfile), "legacy") {
		return target{}, false
	}
	if at.ConnectionID != id || at.Database == "" {
		at = target{ConnectionID: id, Database: c.Database}
	}
	return at, at.Database != ""
}

// setSource starts or ends the mode. What is typed is a part of a source in the one and a
// name in the other.
func (q *quickOpen) setSource(at target, on bool) {
	q.source = quickSource{on: on, at: at, typing: true}
	q.category = allQuick
	if on {
		q.category = quickObjects
	}
	q.field.SetText("")
}

// updateSource brings the results up to what is typed.
func (q *quickOpen) updateSource(w *workspace) {
	if at, ok := q.sourcePlace(w); !ok || at != q.source.at { // what was typed is for that database alone
		q.setSource(target{}, false)
		return
	}
	shown := quickShown{typed: q.field.Text(), scope: q.scope, remote: len(q.remote), source: true}
	if shown == q.shown && q.results != nil {
		return
	}
	if shown.typed != q.shown.typed || !q.shown.source {
		q.at, q.remote, shown.remote = 0, nil, 0
		q.askSource(w)
	}
	q.shown = shown
	q.results = []quickResult{}
	for _, item := range q.remote {
		q.results = append(q.results, quickResult{quickItem: item})
	}
	q.counts = [quickCategories]int{allQuick: len(q.results), quickObjects: len(q.results)}
}

func (q *quickOpen) askSource(w *workspace) {
	q.search++
	q.searching, q.rest, q.source.failed = 0, nil, ""
	term, search, at := strings.TrimSpace(q.field.Text()), q.search, q.source.at
	if term == "" {
		return
	}
	q.searching = 1
	w.background.run(func() func() {
		time.Sleep(quickDelay)
		return func() {
			if q.search != search {
				return
			}
			w.background.run(func() func() {
				found, err := w.core.quickSearch("quick.sources", at, term, quickPerDatabase)
				return func() {
					if q.search != search {
						return
					}
					if q.searching, q.remote = 0, found; err != nil {
						q.source.failed = err.Error()
					}
				}
			})
		}
	})
}

// declareSourceButton is the switch of the mode, where there is a database for it.
func (q *quickOpen) declareSourceButton(w *workspace) {
	at, ok := q.sourcePlace(w)
	if !ok {
		return
	}
	button := ui.ButtonBase(tr("Procedure source")).Height(28).Shrink(0).PadX(8).Radius(6).Items(ui.Center).MarginRight(36).Background(muted)
	tint := mutedInk
	if q.source.on {
		button.Background(ink)
		tint = paper
	}
	button.Children(func() { ui.Text(tr("Procedure source")).FontSize(12).Color(tint) })
	if button.Clicked() {
		ui.After(func() { q.setSource(at, !q.source.on) })
	}
}

func (q *quickOpen) declareSourceHint(w *workspace) {
	place := strings.Join(slices.DeleteFunc([]string{w.connectionName(q.source.at.ConnectionID), q.source.at.Database}, func(part string) bool { return part == "" }), " / ")
	ui.Row().FillWidth().Height(33).Shrink(0).PadX(16).Gap(8).Items(ui.Center).PadBottom(1).Draw(drawLineBelow).Children(func() {
		ui.Text(place).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Shrink(0)
		ui.Text(trf("Enter a SQL fragment to search readable procedure definitions in this database. Up to %d matches.", quickPerDatabase)).FontSize(12).Color(mutedInk).Ellipsis()
	})
}
