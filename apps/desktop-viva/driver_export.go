package main

import (
	"errors"
	"fmt"
	"path/filepath"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// exportableDriver is an installed driver, and why it cannot be in a package.
type exportableDriver struct {
	Key      string `json:"dbType"`
	Label    string `json:"label"`
	Version  string `json:"version"`
	Size     int64  `json:"size"`
	Artifact string `json:"artifactKind"`
	Java     string `json:"requiredJre"`
	Eligible bool   `json:"eligible"`
	Why      string `json:"unavailableReason"`
}

// driverExport is the dialog that puts drivers in a package for a computer without a network.
type driverExport struct {
	open    bool
	loaded  bool
	failure string
	chosen  map[string]bool
	java    bool

	Platform string             `json:"platform"`
	Drivers  []exportableDriver `json:"candidates"`
}

var notExportable = map[string]string{
	"unmanagedInstall":       "This artifact is not tracked as a DBX-managed installation.",
	"localInstall":           "Locally imported Agent builds are not included.",
	"launchConfig":           "Custom launch configurations are machine-specific.",
	"missingArtifact":        "The installed Agent artifact is missing.",
	"invalidArtifact":        "The installed Agent artifact is invalid or corrupt.",
	"unsafeSource":           "The artifact is outside the managed store or uses a symbolic link.",
	"externalDriverRequired": "This Agent requires a user-provided external driver.",
	"missingManagedJre":      "The required DBX-managed JRE is not installed.",
	"invalidManagedJre":      "The required DBX-managed JRE is invalid or unsafe.",
}

func (e *driverExport) choose(all bool) {
	e.chosen = map[string]bool{}
	for _, d := range e.Drivers {
		if all && d.Eligible {
			e.chosen[d.Key] = true
		}
	}
}

func (w *workspace) beginDriverExport() {
	e := &w.drivers.export
	*e = driverExport{open: true, java: true}
	w.background.run(func() func() {
		var read driverExport
		err := w.core.call("drivers.exportable", struct{}{}, &read)
		return func() {
			if e.loaded = true; err != nil {
				e.failure = trf("Unable to prepare the export: %s", err.Error())
				return
			}
			e.Platform, e.Drivers = read.Platform, read.Drivers
			e.choose(true)
		}
	})
}

func (w *workspace) exportDrivers() {
	e := &w.drivers.export
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: "dbx-agents-offline-" + e.Platform + ".zip", DefaultExtension: "zip", Filters: []app.FileFilter{{Name: "ZIP", Pattern: "*.zip"}}})
	if err != nil {
		if !errors.Is(err, app.ErrCanceled) {
			w.report(err)
		}
		return
	}
	var keys []string
	for _, d := range e.Drivers {
		if e.chosen[d.Key] {
			keys = append(keys, d.Key)
		}
	}
	result := new(struct {
		Drivers int   `json:"driverCount"`
		Java    int   `json:"jreCount"`
		Bytes   int64 `json:"bytes"`
	})
	w.doWork(exportingDrivers, "", "drivers.export", map[string]any{"path": path, "drivers": keys, "runtimes": e.java}, result, func(err error) {
		if err != nil {
			w.warn(trf("Offline package export failed: %s", err.Error()))
			return
		}
		e.open = false
		w.say(trf("Exported %s: %d driver(s), %d JRE(s), %s.", filepath.Base(path), result.Drivers, result.Java, storedSize(result.Bytes)))
	})
}

func (w *workspace) declareDriverExport() {
	e := &w.drivers.export
	if !e.open {
		return
	}
	ui.Key("export of drivers")
	busy := w.drivers.work == exportingDrivers
	eligible, java := 0, map[string]bool{}
	for _, d := range e.Drivers {
		if d.Eligible {
			eligible++
		}
		if e.chosen[d.Key] && d.Java != "" {
			java[d.Java] = true
		}
	}
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("Export offline Agent package"), icon: &lucide.FileArchive, calm: true, width: 640}.declare(func() {
		ui.Column().FillWidth().Gap(12).PadY(8).Children(func() {
			paragraph("Select the DBX-managed Agent drivers to include. The package is compatible with the current platform only.")
			switch {
			case !e.loaded:
				ui.Row().FillWidth().Height(256).Gap(8).Center().Children(func() {
					turning(16, mutedInk)
					ui.Text(tr("Preparing export preview...")).FontSize(14).Color(mutedInk)
				})
				return
			case e.failure != "":
				ui.Row().FillWidth().Height(192).PadX(24).Center().Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05)).Children(func() {
					ui.Wrap(e.failure).FontSize(14).Color(danger)
				})
				return
			}
			note := func() ui.Box {
				return ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2))
			}
			note().Children(func() {
				ui.Text(tr("Platform")).FontSize(12).Color(ink)
				ui.Row().Height(20).PadX(8).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() { ui.Text(e.Platform).FontSize(12).Mono().Color(ink) })
				ui.Spacer()
				smallText(trf("%d of %d selected", len(e.chosen), eligible))
			})
			ui.Row().Gap(8).Children(func() {
				if enabled(compactButton("Select all", nil), !busy && eligible > 0).Clicked() {
					e.choose(true)
				}
				if enabled(compactButton("Clear", nil), !busy && len(e.chosen) > 0).Clicked() {
					e.choose(false)
				}
			})
			ui.Scroll().FillWidth().Height(240).Radius(6).Border(1, hairline).Children(func() {
				if len(e.Drivers) == 0 {
					ui.Row().FillWidth().PadY(48).Justify(ui.Center).Children(func() {
						ui.Text(tr("No eligible DBX-managed Agent drivers are installed.")).FontSize(14).Color(mutedInk)
					})
				}
				for i := range e.Drivers {
					ui.Key(e.Drivers[i].Key)
					if i > 0 {
						rule()
					}
					e.declareDriver(&e.Drivers[i], busy)
				}
			})
			note().Children(func() {
				settingLabel("Include JRE runtime")
				help("Package the managed JRE runtime with the drivers. Turn off to skip it for a much smaller package; the target machine installs its own JRE.")
				ui.Spacer()
				settingSwitch("Include JRE runtime", &e.java, 32, 18)
			})
			about := trf("%d managed JRE(s) will be included automatically.", len(java))
			if !e.java {
				about = "The JRE runtime will not be included; install a managed JRE on the target machine before running JAR drivers."
			}
			note().Children(func() { ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).Basis(0).Grow(1) })
			note().Background(installedFill.WithAlpha(0.05)).Border(1, installedFill.WithAlpha(0.2)).Children(func() {
				ui.Icon(lucide.ShieldCheck).Size(16, 16).Shrink(0).Color(installedInk)
				ui.Wrap(tr("Only DBX-managed artifacts and required managed JREs are included. Local paths, settings, and external drivers are excluded.")).FontSize(12).LineHeight(16).Color(mutedInk).Basis(0).Grow(1)
			})
		})
	}, func() {
		ui.Spacer()
		cancel = enabled(textButton("Cancel", outlineButton, nil), !busy).Clicked()
		label := fmt.Sprintf("Export %d driver(s)", len(e.chosen))
		if busy {
			label = "Exporting..."
		}
		confirmed = enabled(textButton(label, primaryButton, nil), !busy && len(e.chosen) > 0).Clicked()
	})
	if confirmed {
		ui.After(w.exportDrivers)
	} else if (cancel || dismissed || closed) && !busy {
		e.open = false
	}
}

func (e *driverExport) declareDriver(d *exportableDriver, busy bool) {
	row := ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(12).Items(ui.Start)
	if d.Eligible {
		row.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
	} else {
		row.Opacity(0.7).Background(muted.WithAlpha(muted.Alpha * 0.2))
	}
	row.Children(func() {
		chosen := e.chosen[d.Key]
		box := ui.Checkbox(&chosen, d.Label).Size(14, 14).Shrink(0).MarginTop(3).Disabled(!d.Eligible || busy)
		if box.Changed() {
			if chosen {
				e.chosen[d.Key] = true
			} else {
				delete(e.chosen, d.Key)
			}
		}
		ui.Row().MarginTop(2).Shrink(0).Children(func() { brandImage((&driver{Key: d.Key}).logoName(), 16) })
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).LabelFor(box.N().ID).Children(func() {
			ui.Row().Gap(6).Items(ui.Center).Children(func() {
				ui.Text(d.Label).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				driverBadge("v"+d.Version, gfx.Color{}, ink)
				if artifact := map[string]string{"jar": "Java JAR", "native": "Native"}[d.Artifact]; artifact != "" {
					driverBadge(tr(artifact), muted, ink)
				}
				if d.Java != "" {
					driverBadge(trf("JRE %s", d.Java), muted, ink)
				}
				if d.Size > 0 {
					ui.Text(storedSize(d.Size)).FontSize(11).Color(mutedInk)
				}
			})
			if !d.Eligible {
				ui.Wrap(tr(notExportable[d.Why])).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			}
		})
	})
}
