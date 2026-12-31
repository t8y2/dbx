package main

import (
	"fmt"

	"github.com/vivaui/viva/ui"
)

// resultPane is everything under the editor: the bars around the grid and the grid.
type resultPane struct {
	grid     resultGrid
	executed string
	status   string
}

func (p *resultPane) init(tab *queryTab) {
	w := tab.workspace
	if connection := w.connection(tab.at.ConnectionID); connection != nil {
		p.grid.databaseType = connection.DatabaseType
	}
	p.grid.extract = w.core.extract
	p.grid.failed = p.fail
}

func (p *resultPane) running() { p.status = "Running query…" }

func (p *resultPane) fail(err error) { p.status = err.Error() }

func (p *resultPane) show(result queryResult, executed string) {
	p.grid.show(result)
	p.executed = executed
	p.status = fmt.Sprintf("Total %d rows  ·  %d columns  ·  %.0f ms", len(result.Rows), len(result.Columns), result.ExecutionMS)
	if len(result.Columns) == 0 {
		p.status = fmt.Sprintf("%d rows affected  ·  %.0f ms", result.AffectedRows, result.ExecutionMS)
	}
	if result.Truncated {
		p.status += "  ·  Result truncated"
	}
}

func (p *resultPane) describe(source resultSource, err error) {
	p.grid.describe(source)
	if err != nil {
		p.status += "  ·  Read-only: " + err.Error()
	}
}

func (p *resultPane) declare(*queryTab) {
	ui.Row().FillWidth().Height(77).Shrink(0).PadX(12).Items(ui.Center).Background(chrome).Children(func() {
		ui.Text("Results").FontSize(13)
	})
	if len(p.grid.set.result.Columns) > 0 {
		p.grid.declare().FillWidth().Basis(0).Grow(1)
	} else {
		ui.Column().FillWidth().Grow(1)
	}
	ui.Row().FillWidth().Height(33).Shrink(0).PadX(12).Gap(12).Items(ui.Center).Background(chrome).Children(func() {
		ui.Text(p.status).FontSize(12).Color(mutedInk)
		if rows := p.grid.set.pending(); rows > 0 {
			ui.Text(fmt.Sprintf("%d pending", rows)).FontSize(12).Bold()
		}
		if p.executed != "" {
			ui.Text("Current page SQL: " + p.executed).FontSize(12).Color(mutedInk).Ellipsis()
		}
	})
}
