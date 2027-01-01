package main

import (
	"context"
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// driverPrompt is the dialog that installs the driver a connection needs, while the user
// waits to test or save it.
type driverPrompt struct {
	open     bool
	label    string
	progress *driverProgress
	failure  string
	stopping bool
	stop     context.CancelFunc
}

// withDriver calls then once the driver that a connection needs is there. It installs one
// that is missing, and calls failed when that did not work or the user stopped it, with "".
func (w *workspace) withDriver(connection any, then func(), failed func(message string)) {
	w.background.run(func() func() {
		var missing *struct {
			Driver string `json:"driver"`
			Label  string `json:"label"`
		}
		err := w.core.call("drivers.missing", connection, &missing)
		return func() {
			switch {
			case err != nil:
				failed(err.Error())
			case missing == nil:
				then()
			default:
				w.installMissing(missing.Driver, missing.Label, then, failed)
			}
		}
	})
}

func (w *workspace) installMissing(key, label string, then func(), failed func(string)) {
	p := &w.drivers.prompt
	ctx, stop := context.WithCancel(context.Background())
	*p = driverPrompt{open: true, label: label, stop: stop}
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, "drivers.install", map[string]string{"driver": key}, func(updates []driverProgress) {
			w.background.post(func() {
				for _, update := range updates {
					if p.progress = &update; update.Step == "done" {
						p.progress = nil
					}
				}
			})
		})
		stop()
		return func() {
			w.readDrivers(false)
			w.dialog.needs = neededDriver{} // asked for again
			switch {
			case news.State == taskDone:
				p.open = false
				then()
			case news.State == taskCancelled || strings.Contains(news.Error, cancelledDownload):
				p.open = false
				failed("")
			default:
				p.failure = news.Error
				failed(news.Error)
			}
		}
	})
}

func (p *driverPrompt) text() string {
	switch {
	case p.failure != "":
		return tr("Installation failed")
	case p.progress == nil:
		return tr("Preparing driver installation...")
	case p.progress.Step == "jre-extract":
		return tr("Extracting JRE...")
	}
	label := tr(map[string]string{"jre": "Downloading JRE", "driver": "Downloading driver"}[p.progress.Step])
	if label == "" {
		label = firstText(p.progress.Step, tr("Installing driver"))
	}
	if p.progress.Total <= 0 {
		return label + "..."
	}
	return fmt.Sprintf("%s %s / %s (%d%%)", label, downloadSize(p.progress.Downloaded), downloadSize(p.progress.Total), p.progress.percent())
}

func (w *workspace) declareDriverPrompt() {
	p := &w.drivers.prompt
	if !p.open {
		return
	}
	ui.Key("missing driver")
	title := "Installing driver"
	if p.failure != "" {
		title = "Driver installation failed"
	}
	done := false
	dialog{name: "missing driver", title: tr(title), width: 520, asks: true}.declare(func() {
		ui.Column().FillWidth().Pad(16).Gap(16).Radius(10).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
					ui.Text(p.label).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					smallText(p.text())
				})
				if p.failure == "" {
					turning(16, mutedInk)
				}
			})
			if p.failure == "" {
				share := float32(-1)
				if percent := p.progress.percent(); percent >= 0 {
					share = float32(percent) / 100
				}
				progressBar(share, primaryInk, 8)
			}
		})
		if p.failure != "" {
			ui.Text(tr("Full error")).FontSize(14).Weight(gfx.WeightMedium).Color(danger).MarginTop(16)
			ui.Scroll().FillWidth().MaxHeight(224).MarginTop(8).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				ui.Wrap(p.failure).FontSize(12).LineHeight(20).Mono().Color(danger).FillWidth()
			})
		}
	}, func() {
		ui.Spacer()
		if p.failure == "" {
			if enabled(textButton("Cancel", outlineButton, nil), !p.stopping).Clicked() {
				p.stopping = true
				p.stop()
			}
			enabled(textButton("Installing...", primaryButton, nil), false)
			return
		}
		if textButton("Copy error", outlineButton, nil).Clicked() {
			w.copyText(p.failure)
		}
		done = textButton("Close", primaryButton, nil).Clicked()
	})
	if done {
		p.open = false
	}
}

// driverForFailure is where the driver manager has what a failed connection lacks.
func driverForFailure(message string, c *connectionConfig) (tab driverTab, driver string, ok bool) {
	lacks := strings.Contains(message, "is not installed") || strings.Contains(message, "reinstall it from the Driver Manager")
	switch {
	case strings.Contains(message, "JRE") && strings.Contains(message, "not installed"):
		return agentTab, "", true
	case strings.Contains(message, "JDBC plugin") && lacks, c.DatabaseType == "jdbc" && c.DriverProfile != "phoenix" && (lacks || strings.Contains(message, "NoClassDefFoundError")):
		return jdbcTab, "", true
	}
	return agentTab, driverKey(c), lacks
}

// offerDriver shows the driver manager when that has what a connection of the sidebar lacks.
func (w *workspace) offerDriver(connectionID, message string) {
	c := w.connection(connectionID)
	if c == nil {
		return
	}
	if tab, driver, ok := driverForFailure(message, &connectionConfig{DatabaseType: c.DatabaseType, DriverProfile: c.DriverProfile}); ok {
		w.openDrivers(tab, driver)
	}
}

// driverKey is the name of the driver of a connection in the driver manager, as
// agentDriverInstallKey has it.
func driverKey(c *connectionConfig) string {
	switch c.DatabaseType {
	case "sqlite":
		return "sqlite-worker"
	case "kyuubi", "impala":
		return "hive"
	case "gbase":
		return "gbase8a"
	case "oracle":
		if c.DriverProfile == "oci" {
			return "oracle-oci"
		}
	case "duckdb", "sqlserver", "jdbc":
		return c.DriverProfile
	}
	return c.DatabaseType
}
