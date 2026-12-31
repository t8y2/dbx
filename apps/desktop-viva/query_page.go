package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// pageSize is how many rows a query reads at first, the web client's default.
const pageSize = 100

// queryUpdate is what a background query hands to the page: its result, then the
// table the result came from.
type queryUpdate struct {
	result   *queryResult
	executed string
	source   *resultSource
	err      error
}

type queryPage struct {
	core       *coreSession
	connection string
	database   string
	resultFile string
	invalidate app.Invalidator
	pending    sync.WaitGroup
	updates    chan queryUpdate

	editor   ui.Field
	results  resultGrid
	executed string
	status   string
	busy     bool
	trace    *trace
}

func (page *queryPage) execute(sql string) {
	page.busy = true
	page.status = "Running query…"
	page.pending.Go(func() {
		reply, err := page.core.query(sql, pageSize)
		var result queryResult
		if err == nil {
			err = json.Unmarshal(reply.Query, &result)
		}
		if err == nil && page.resultFile != "" {
			err = os.WriteFile(page.resultFile, reply.Query, 0o600)
		}
		if err != nil {
			page.send(queryUpdate{err: err})
			return
		}
		page.send(queryUpdate{result: &result, executed: reply.ExecutedSQL})
		// The rows show at once. What the table says about them follows, and makes
		// them editable.
		var source resultSource
		if len(result.Columns) > 0 {
			source, err = page.core.describe(sql)
		}
		page.send(queryUpdate{source: &source, err: err})
	})
}

func (page *queryPage) send(update queryUpdate) {
	page.updates <- update
	page.invalidate.Invalidate()
}

func (page *queryPage) acceptUpdates() {
	for {
		select {
		case update := <-page.updates:
			page.accept(update)
		default:
			return
		}
	}
}

func (page *queryPage) accept(update queryUpdate) {
	switch {
	case update.result != nil:
		page.results.show(*update.result)
		page.executed = update.executed
		page.status = fmt.Sprintf("Total %d rows  ·  %d columns  ·  %.0f ms",
			len(update.result.Rows), len(update.result.Columns), update.result.ExecutionMS)
		if len(update.result.Columns) == 0 {
			page.status = fmt.Sprintf("%d rows affected  ·  %.0f ms", update.result.AffectedRows, update.result.ExecutionMS)
		}
		if update.result.Truncated {
			page.status += "  ·  Result truncated"
		}
	case update.err != nil && update.source == nil:
		page.busy = false
		page.status = update.err.Error()
	default:
		page.busy = false
		page.results.describe(*update.source)
		if update.err != nil {
			page.status += "  ·  Read-only: " + update.err.Error()
		}
	}
}

func (page *queryPage) view() {
	page.acceptUpdates()
	ui.Column().Fill().Background(paper).Children(func() {
		ui.Row().FillWidth().Height(40).PadX(14).Items(ui.Center).Background(ui.RGB(250, 250, 250)).Children(func() {
			ui.Text("DBX").FontSize(14).Bold()
		})
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			ui.Column().Width(260).Shrink(0).FillHeight().Pad(12).Gap(10).Background(ui.RGB(250, 250, 250)).Children(func() {
				ui.Text("Connections").FontSize(13).Color(mutedInk)
				ui.Text(page.connection).FontSize(13)
			})
			ui.Column().Basis(0).Grow(1).FillHeight().Children(page.workspace)
		})
	})
	page.trace.record(page)
}

func (page *queryPage) workspace() {
	ui.Row().FillWidth().Height(36).PadX(12).Items(ui.Center).Background(ui.RGB(240, 240, 240)).Children(func() {
		ui.Text("Query").FontSize(13)
	})
	ui.Row().FillWidth().Height(36).PadX(12).Gap(12).Items(ui.Center).Children(func() {
		sql := page.editor.Text()
		run := ui.Button("Run").Small().Disabled(page.busy || strings.TrimSpace(sql) == "")
		if run.Clicked() {
			page.execute(sql)
		}
		ui.Text(page.connection + "  /  " + page.database).FontSize(13)
	})
	ui.TextArea(&page.editor, "", "Enter SQL").FillWidth().Height(188).Radius(0)
	ui.Row().FillWidth().Height(77).PadX(12).Items(ui.Center).Background(ui.RGB(250, 250, 250)).Children(func() {
		ui.Text("Results").FontSize(13)
	})
	if len(page.results.set.result.Columns) > 0 {
		page.results.declare().FillWidth().Basis(0).Grow(1)
	} else {
		ui.Column().FillWidth().Grow(1)
	}
	ui.Row().FillWidth().Height(33).PadX(12).Gap(12).Items(ui.Center).Background(ui.RGB(250, 250, 250)).Children(func() {
		ui.Text(page.status).FontSize(12).Color(mutedInk)
		if rows := page.results.set.pending(); rows > 0 {
			ui.Text(fmt.Sprintf("%d pending", rows)).FontSize(12).Bold()
		}
		if page.executed != "" {
			ui.Text("Current page SQL: " + page.executed).FontSize(12).Color(mutedInk).Ellipsis()
		}
	})
}
