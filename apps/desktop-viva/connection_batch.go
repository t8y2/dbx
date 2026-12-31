package main

import (
	"fmt"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// batchTest tests saved connections one after the other.
type batchTest struct {
	rows     []batchRow
	stopping bool
	running  bool
}

type batchRow struct {
	id, name string
	state    batchState
	failure  string
}

type batchState uint8

const (
	batchWaiting batchState = iota
	batchRunning
	batchPassed
	batchFailed
	batchSkipped
)

// testConnections shows a test of each and starts with the first.
func (w *workspace) testConnections(ids []string) {
	if w.batch != nil {
		return
	}
	batch := &batchTest{running: true}
	for _, id := range ids {
		if c := w.connection(id); c != nil {
			batch.rows = append(batch.rows, batchRow{id: id, name: c.Name})
		}
	}
	w.batch = batch
	w.testNext(0)
}

func (w *workspace) testNext(i int) {
	batch := w.batch
	if i == len(batch.rows) || batch.stopping {
		for ; i < len(batch.rows); i++ {
			batch.rows[i].state = batchSkipped
		}
		batch.running = false
		return
	}
	row := &batch.rows[i]
	row.state = batchRunning
	w.background.run(func() func() {
		err := w.testSaved(row.id)
		return func() {
			row.state = batchPassed
			if err != nil {
				row.state, row.failure = batchFailed, err.Error()
			}
			w.testNext(i + 1)
		}
	})
}

// testSaved tests a connection as it is saved. It runs off the UI thread.
func (w *workspace) testSaved(id string) error {
	saved, err := w.core.connectionDraft(id)
	if err != nil {
		return err
	}
	config, err := decodeConfig(saved.Config)
	if err != nil {
		return err
	}
	// The core takes no null for a list.
	config.Layers = append([]transportLayer{}, config.Layers...)
	config.ProductionDatabases = append([]string{}, config.ProductionDatabases...)
	_, _, err = w.core.testConnection(connectionDraft{Config: config, Follows: saved.Follows, Globals: map[string]int{}})
	return w.core.explained(id, err)
}

func (w *workspace) declareBatchTest() {
	batch := w.batch
	if batch == nil {
		return
	}
	done := 0
	for _, row := range batch.rows {
		if row.state == batchPassed || row.state == batchFailed {
			done++
		}
	}
	ui.Key("test connections")
	stop, finish := false, false
	dismissed, closed := dialog{title: "Test connections", width: 520, asks: batch.running}.declare(func() {
		describe(fmt.Sprintf("Tested %d of %d connections", done, len(batch.rows)))
		ui.Scroll().FillWidth().MaxHeight(429).Radius(6).Border(1, hairline).Children(func() {
			ui.Column().FillWidth().Children(func() {
				for i := range batch.rows {
					ui.KeyInt(i)
					batch.rows[i].declare(i > 0)
				}
			})
		})
	}, func() {
		ui.Spacer()
		if batch.running {
			stop = enabled(textButton("Stop remaining tests", outlineButton, nil), !batch.stopping).Clicked()
		} else {
			finish = textButton("Close", primaryButton, nil).Clicked()
		}
	})
	batch.stopping = batch.stopping || stop
	if !batch.running && (finish || dismissed || closed) {
		w.batch = nil
	}
}

func (r *batchRow) declare(line bool) {
	if line {
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	}
	ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(4).Children(func() {
		ui.Row().FillWidth().Height(24).Gap(12).Items(ui.Center).Children(func() {
			ui.Text(r.name).FontSize(14).Weight(500).Color(ink).Ellipsis().Basis(0).Grow(1)
			ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(func() {
				text, tint := "Waiting", mutedInk
				switch r.state {
				case batchRunning:
					text = "Testing..."
					ui.Spinner().Size(16, 16)
				case batchPassed:
					text, tint = "Connection successful", ink
					ui.Icon(lucide.CircleCheck).Size(16, 16).Color(emerald)
				case batchFailed:
					text, tint = "Test failed", danger
					ui.Icon(lucide.CircleAlert).Size(16, 16).Color(danger)
				case batchSkipped:
					text = "Not tested"
				}
				ui.Text(text).FontSize(12).Color(tint)
			})
		})
		if r.failure != "" {
			ui.Wrap(r.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		}
	})
}
