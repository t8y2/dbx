package main

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// driverUsage is what the drivers take on the disk, in bytes.
type driverUsage struct {
	Total       int64 `json:"total_bytes"`
	Java        int64 `json:"jre_bytes"`
	Agents      int64 `json:"agent_driver_bytes"`
	Cache       int64 `json:"download_cache_bytes"`
	JDBCPlugin  int64 `json:"jdbc_plugin_bytes"`
	JDBCDrivers int64 `json:"jdbc_driver_bytes"`
	Runtimes    []struct {
		ID    string `json:"id"`
		Bytes int64  `json:"bytes"`
	} `json:"jres"`
}

func (u *driverUsage) java(key string) int64 {
	if u != nil {
		for _, runtime := range u.Runtimes {
			if runtime.ID == key {
				return runtime.Bytes
			}
		}
	}
	return 0
}

// driverRuntime is a process that runs drivers.
type driverRuntime struct {
	ID       string   `json:"id"`
	Label    string   `json:"label"`
	Kind     string   `json:"kind"`   // plugin or agent
	Source   string   `json:"source"` // connection or daemon
	Status   string   `json:"status"`
	PID      *int     `json:"pid"`
	Memory   int64    `json:"memory_bytes"`
	CPU      *float64 `json:"cpu_percent"`
	Uptime   int64    `json:"uptime_seconds"`
	Version  string   `json:"version"`
	Error    string   `json:"last_error"`
	Stops    bool     `json:"can_stop"`
	Restarts bool     `json:"can_restart"`
	Why      string   `json:"control_unavailable_reason"`
	Protocol string   `json:"protocol_mode"`
	Sessions int      `json:"active_sessions"`
}

type driverRuntimes struct {
	Running int             `json:"running_count"`
	Memory  int64           `json:"total_memory_bytes"`
	Error   string          `json:"last_error"`
	Health  string          `json:"health"`
	All     []driverRuntime `json:"runtimes"`

	loaded  bool
	loading bool
	asked   bool // the user did
	failure string
	next    time.Time
	busy    string // the one that is stopped or started
}

const runtimeEvery = 5 * time.Second

func (w *workspace) readDriverUsage() {
	w.background.run(func() func() {
		usage := new(driverUsage)
		err := w.core.call("drivers.usage", struct{}{}, usage)
		return func() {
			if w.drivers.usage = usage; err != nil {
				w.drivers.usage = nil
			}
		}
	})
}

func (w *workspace) readRuntimes(asked bool) {
	r := &w.drivers.runtimes
	if r.loading {
		return
	}
	r.loading, r.asked = true, asked
	w.background.run(func() func() {
		var read driverRuntimes
		err := w.core.call("drivers.runtimes", struct{}{}, &read)
		return func() {
			read.loaded, read.busy, read.next = true, r.busy, time.Now().Add(runtimeEvery)
			if err != nil {
				read = *r
				read.failure, read.loading, read.asked, read.next = err.Error(), false, false, time.Now().Add(runtimeEvery)
			}
			*r = read
		}
	})
}

func (w *workspace) clearDriverCache() {
	s := &w.drivers
	s.clearing = true
	w.background.run(func() func() {
		err := w.core.call("drivers.clearCache", struct{}{}, new(any))
		return func() {
			if s.clearing = false; err != nil {
				w.warn(trf("Failed to clear download cache: %s", err.Error()))
			} else {
				w.say(tr("Download cache cleared"))
			}
			w.readDriverUsage()
		}
	})
}

// controlRuntime stops a runtime or starts it again.
func (w *workspace) controlRuntime(runtime driverRuntime, restart bool) {
	r := &w.drivers.runtimes
	method, done, failed := "drivers.stopRuntime", "%s runtime stopped", "Failed to stop %s: %s"
	if restart {
		method, done, failed = "drivers.restartRuntime", "%s runtime restarted", "Failed to restart %s: %s"
	}
	r.busy = runtime.ID
	w.background.run(func() func() {
		err := w.core.call(method, map[string]string{"driver": runtime.ID}, new(any))
		return func() {
			if r.busy = ""; err != nil {
				w.warn(fmt.Sprintf(failed, runtime.Label, err.Error()))
			} else {
				w.say(fmt.Sprintf(done, runtime.Label))
			}
			w.readRuntimes(false)
		}
	})
}

func driverCard() ui.Box {
	return ui.Column().FillWidth().Shrink(0).Pad(16).Gap(12).Radius(10).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2))
}

func (w *workspace) declareDriverStorage(narrow bool) {
	s := &w.drivers
	if r := &s.runtimes; !r.loading {
		if wait := time.Until(r.next); wait <= 0 {
			w.readRuntimes(!r.loaded)
		} else {
			ui.Canvas().RequestFrameIn(wait)
		}
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).MarginTop(28).Children(func() {
		ui.Column().FillWidth().Gap(20).Children(func() {
			driverCard().Children(func() { w.declareUsage(narrow) })
			driverCard().Children(func() {
				ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
					ui.Wrap(tr("For air-gapped environments, download offline driver packages on an internet-connected machine, then import them here.")).FontSize(12).LineHeight(16).Color(mutedInk).Basis(0).Grow(1)
					if driverButton("Offline driver downloads", outlineButton, &lucide.ExternalLink, 28).Clicked() {
						w.openURL("https://dbxio.com/cn/drivers")
					}
				})
			})
			w.declareRuntimes(narrow)
		})
	})
}

func (w *workspace) declareUsage(narrow bool) {
	s := &w.drivers
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.Text(tr("Storage usage")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		if s.usage == nil {
			smallText(tr("Calculating..."))
		} else {
			smallText(trf("Total %s", storedSize(s.usage.Total)))
		}
		label, icon := "Clear cache", &lucide.Trash2
		if s.clearing {
			label, icon = "Loading...", nil
		}
		if enabled(driverButton(label, outlineButton, icon, 28), !s.clearing && s.work == noDriverWork && s.usage != nil && s.usage.Cache > 0).Clicked() {
			w.clearDriverCache()
		}
	})
	if s.usage == nil {
		return
	}
	parts := []struct {
		label string
		bytes int64
	}{{"Total", s.usage.Total}, {"Managed JRE", s.usage.Java}, {"Built-in driver agents", s.usage.Agents}, {"Download cache", s.usage.Cache}, {"JDBC plugin", s.usage.JDBCPlugin}, {"JDBC driver JARs", s.usage.JDBCDrivers}}
	columns := 6
	if narrow {
		columns = 3
	}
	for start := 0; start < len(parts); start += columns {
		ui.KeyInt(start)
		ui.Row().FillWidth().Gap(8).Children(func() {
			for _, part := range parts[start:min(start+columns, len(parts))] {
				ui.Column().Basis(0).Grow(1).MinWidth(0).PadX(10).PadY(8).Items(ui.Center).Radius(10).Border(1, hairline).Background(paper.WithAlpha(0.5)).Children(func() {
					ui.Text(tr(part.label)).FontSize(11).LineHeight(15.7).Color(mutedInk).Ellipsis()
					ui.Text(storedSize(part.bytes)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).MarginTop(2)
				})
			}
		})
	}
}

var runtimeColumns = []struct {
	title string
	width float32
}{{"Runtime", 0}, {"Health", 72}, {"PID", 56}, {"Memory", 76}, {"CPU", 58}, {"Uptime", 76}, {"Actions", 72}}

func (w *workspace) declareRuntimes(narrow bool) {
	r := &w.drivers.runtimes
	ui.Column().FillWidth().Shrink(0).Radius(10).Border(1, hairline).Background(paper).Children(func() {
		ui.Row().FillWidth().PadX(16).PadY(12).Gap(10).Items(ui.Center).Children(func() {
			ui.Row().Size(32, 32).Shrink(0).Radius(6).Background(muted).Center().Children(func() { ui.Icon(lucide.Activity).Size(16, 16).Color(mutedInk) })
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
				ui.Text(tr("Driver runtime")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
				ui.Row().Gap(8).Children(func() {
					health, tint := "Healthy", installedInk
					switch r.Health {
					case "error":
						health, tint = "Error", danger
					case "warning":
						health, tint = "Warning", outdatedInk
					}
					fact := func(label, value string, tint gfx.Color) {
						ui.Row().Gap(6).Children(func() {
							smallText(tr(label))
							ui.Text(value).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(tint)
						})
					}
					fact("Running", strconv.Itoa(r.Running), ink)
					fact("Memory", runtimeMemory(r.Memory), ink)
					fact("Health", tr(health), tint)
				})
			})
			if r.loading && r.asked {
				ui.Row().Size(32, 32).Center().Children(func() { turning(16, mutedInk) })
			} else if quietGlyph("Refresh", 32, lucide.RefreshCw, 16).Clicked() {
				w.readRuntimes(true)
			}
		})
		rule()
		if r.Error != "" {
			ui.Column().FillWidth().PadX(16).PadY(10).Gap(4).Background(outdatedFill.WithAlpha(0.1)).Children(func() {
				ui.Text(tr("Last error")).FontSize(12).Weight(gfx.WeightMedium).Color(outdatedInk)
				ui.Scroll().FillWidth().MaxHeight(80).Children(func() { ui.Wrap(r.Error).FontSize(11).Mono().Color(mutedInk).FillWidth() })
			})
			rule()
		}
		message, tint := "", mutedInk
		switch {
		case r.failure != "":
			message, tint = r.failure, danger
		case !r.loaded:
			message = tr("Loading...")
		case len(r.All) == 0:
			message = tr("No driver runtimes yet. Open an agent-driven connection to start one.")
		}
		if message != "" {
			ui.Row().FillWidth().Pad(24).Justify(ui.Center).Children(func() { ui.Wrap(message).FontSize(14).LineHeight(20).Color(tint) })
			return
		}
		if !narrow {
			ui.Row().FillWidth().Height(32).PadX(16).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				for i, column := range runtimeColumns {
					cell := ui.Text(tr(column.title)).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk)
					if i == 0 {
						cell.Basis(0).Grow(1)
					} else {
						cell.Width(column.width).Shrink(0)
					}
				}
			})
			rule()
		}
		for i := range r.All {
			ui.Key(r.All[i].ID)
			if i > 0 {
				rule()
			}
			w.declareRuntime(&r.All[i], narrow)
		}
	})
}

func (w *workspace) declareRuntime(runtime *driverRuntime, narrow bool) {
	status, tint := "Stopped", mutedInk
	switch runtime.Status {
	case "running":
		status, tint = "Running", installedInk
	case "error":
		status, tint = "Error", danger
	case "unknown":
		status, tint = "Unknown", outdatedInk
	}
	row := ui.Row()
	if narrow {
		row = ui.Column()
	}
	row.FillWidth().PadX(16).PadY(12).Gap(8).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.25)))
	if !narrow {
		row.Items(ui.Center)
	}
	row.Children(func() {
		name := ui.Column().MinWidth(0).Gap(4)
		if narrow {
			name.FillWidth()
		} else {
			name.Basis(0).Grow(1)
		}
		name.Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Slot().Size(8, 8).Shrink(0).Radius(4).Background(tint)
				ui.Text(runtime.Label).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				if runtime.Version != "" {
					ui.Row().PadX(6).Height(19).Shrink(0).Items(ui.Center).Radius(4).Background(muted).Children(func() { ui.Text("v" + runtime.Version).FontSize(10).Color(mutedInk) })
				}
			})
			kind, source := "Agent", "Daemon"
			if runtime.Kind == "plugin" {
				kind = "Plugin"
			}
			if runtime.Source == "connection" {
				source = "Connection"
			}
			about := []string{tr(kind), tr(source)}
			switch runtime.Protocol {
			case "multi_session":
				about = append(about, trf("Multi-session · %d sessions", runtime.Sessions))
			case "legacy":
				about = append(about, tr("Legacy"))
			}
			ui.Text(strings.Join(about, " / ")).FontSize(11).Color(mutedInk).Ellipsis()
		})
		if narrow {
			ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() { w.declareRuntimeFacts(runtime, status, tint, true) })
			return
		}
		w.declareRuntimeFacts(runtime, status, tint, false)
	})
	if runtime.Error != "" {
		ui.Column().FillWidth().PadSides(0, 16, 12, 16).Children(func() {
			ui.Scroll().FillWidth().MaxHeight(64).Pad(8).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.6)).Children(func() { ui.Wrap(runtime.Error).FontSize(11).Mono().Color(mutedInk).FillWidth() })
		})
	}
}

func (w *workspace) declareRuntimeFacts(runtime *driverRuntime, status string, tint gfx.Color, narrow bool) {
	pid, cpu := "-", "-"
	if runtime.PID != nil {
		pid = strconv.Itoa(*runtime.PID)
	}
	if runtime.CPU != nil {
		cpu = fmt.Sprintf("%.1f%%", max(*runtime.CPU, 0))
	}
	ui.Row().Width(72).Shrink(0).Children(func() { driverBadge(tr(status), tint.WithAlpha(0.1), tint) })
	for i, value := range []string{pid, runtimeMemory(runtime.Memory), cpu, runtimeUptime(runtime.Uptime)} {
		ui.KeyInt(i)
		if narrow {
			value = tr(runtimeColumns[i+2].title) + ": " + value
			smallText(value)
		} else {
			smallText(value).Width(runtimeColumns[i+2].width).Shrink(0)
		}
	}
	ui.Row().Width(72).Shrink(0).Gap(6).Justify(ui.End).Items(ui.Center).Children(func() {
		busy := w.drivers.runtimes.busy == runtime.ID
		chosen := *runtime
		if runtime.Stops && enabled(quietGlyph("Stop", 28, lucide.Square, 14), !busy).Clicked() {
			w.controlRuntime(chosen, false)
		}
		if runtime.Restarts && enabled(quietGlyph("Restart", 28, lucide.RotateCcw, 14), !busy).Clicked() {
			w.controlRuntime(chosen, true)
		}
		if !runtime.Stops && !runtime.Restarts {
			why := firstText(runtime.Why, "-")
			if why == "connection-owned" {
				why = "Close the associated connection to stop this runtime."
			}
			ui.Row().Hit(ui.ID(), why).MinWidth(0).Tooltip(why).Children(func() { ui.Text(why).FontSize(11).Color(mutedInk).Ellipsis() })
		}
	})
}

func runtimeMemory(bytes int64) string {
	switch {
	case bytes <= 0:
		return "-"
	case math.Round(float64(bytes)/1024) < 1024:
		return trf("%.0f KB", float64(bytes)/1024)
	}
	return trf("%.1f MB", float64(bytes)/1024/1024)
}

func runtimeUptime(seconds int64) string {
	switch {
	case seconds <= 0:
		return "-"
	case seconds < 60:
		return fmt.Sprintf("%ds", seconds)
	case seconds < 3600:
		return fmt.Sprintf("%dm", seconds/60)
	case seconds/60%60 == 0:
		return fmt.Sprintf("%dh", seconds/3600)
	}
	return fmt.Sprintf("%dh %dm", seconds/3600, seconds/60%60)
}
