package main

import (
	"cmp"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aboutPage tells what the client is and runs on. What it copies for a report names no
// connection, no server and no file of the user.
type aboutPage struct {
	asked  bool
	dbx    string // the version of DBX it is made from
	system string
	crash  string // the last one, without what could be somebody's data
	copied string
}

func (w *workspace) openAbout() {
	p := &w.settings.about
	if p.asked {
		return
	}
	p.asked = true
	path := w.stateFile(crashFile)
	w.background.run(func() func() {
		var dbx string
		err := w.core.call("updates.current", struct{}{}, &dbx)
		system := systemName()
		crash, _ := os.ReadFile(path) // there is none in most cases
		home, _ := os.UserHomeDir()
		return func() {
			p.dbx, p.system, p.crash = dbx, system, reportable(string(crash), home)
			w.report(err)
		}
	})
	if !w.drivers.loaded {
		w.readDrivers(false)
	}
	w.loadAI()
}

var quotedText = regexp.MustCompile("\"[^\"\n]*\"|`[^`\n]*`")

// reportable is a crash log without what is not for others: the name of the user in the
// paths, and what the message quotes, such as the name of a table.
func reportable(log, home string) string {
	if home != "" && home != "/" {
		log = strings.ReplaceAll(log, home, "~")
	}
	return strings.TrimSpace(quotedText.ReplaceAllString(log, `"…"`))
}

// facts are the lines of the support information.
func (w *workspace) supportFacts() [][2]string {
	p := &w.settings.about
	var databases, drivers, providers []string
	for _, c := range w.connections {
		name := c.DatabaseType
		if c.DriverProfile != "" && c.DriverProfile != name {
			name += "/" + c.DriverProfile
		}
		databases = append(databases, name)
	}
	for _, driver := range w.drivers.Drivers {
		if driver.Installed {
			drivers = append(drivers, strings.TrimSpace(driver.Key+" "+driver.Current))
		}
	}
	for _, config := range w.ai.settings.Configs {
		providers = append(providers, aiProviderOf(config.Provider).name())
	}
	list := func(names []string) string {
		slices.Sort(names)
		return strings.Join(slices.Compact(names), ", ")
	}
	return [][2]string{
		{"DBX Viva", strings.TrimPrefix(version(), "DBX Viva ")},
		{tr("DBX Version"), cmp.Or(p.dbx, "…")},
		{tr("Operating System"), cmp.Or(p.system, "…")},
		{tr("Architecture"), runtime.GOARCH},
		{tr("Desktop Environment"), os.Getenv("XDG_CURRENT_DESKTOP")},
		{tr("Database Types"), list(databases)},
		{tr("Local Driver Versions"), list(drivers)},
		{tr("AI Providers"), list(providers)},
	}
}

func (w *workspace) copyReport(what, text string) {
	err := app.SetClipboardText(text)
	w.report(err)
	if err == nil {
		w.settings.about.copied = what
	}
}

func (w *workspace) declareAbout() {
	p := &w.settings.about
	w.openAbout()
	facts := slices.DeleteFunc(w.supportFacts(), func(fact [2]string) bool { return fact[1] == "" })
	var lines []string
	for _, fact := range facts {
		lines = append(lines, fact[0]+": "+fact[1])
	}
	support := strings.Join(lines, "\n")
	button := func(what, label string, text string) {
		icon := &lucide.Copy
		if p.copied == what {
			icon, label = &lucide.Check, tr("Copied")
		}
		if textButton(label, outlineButton, icon).Clicked() {
			w.copyReport(what, text)
		}
	}
	updateCard(func() {
		updateHeading("Support information", "Copy these environment details when filing issues or asking for help.", func() {
			button("support", tr("Copy support info"), support)
		})
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
			for i, fact := range facts {
				row := ui.Row().FillWidth().PadX(12).PadY(8).Gap(12)
				if i > 0 {
					row.DrawOver(drawUpperEdge)
				}
				row.Children(func() {
					ui.Text(fact[0]).FontSize(13).LineHeight(18).Color(mutedInk).Width(140).Shrink(0)
					ui.Wrap(fact[1]).FontSize(13).LineHeight(18).Color(ink).Basis(0).Grow(1)
				})
			}
		})
	})
	updateCard(func() {
		updateHeading("Last crash", "What stopped the client the last time, as it is copied for a report. It has places in the program and nothing from your databases.", func() {
			if p.crash != "" {
				button("crash", tr("Copy debug information"), support+"\n\n"+p.crash)
				if textButton(tr("Open Folder"), outlineButton, &lucide.FolderOpen).Clicked() {
					w.reveal(w.stateFile(crashFile))
				}
			}
		})
		if p.crash == "" {
			ui.Text(tr("The client has not crashed.")).FontSize(13).Color(mutedInk)
			return
		}
		ui.Scroll().FillWidth().Height(200).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
			ui.Wrap(p.crash).FontSize(11).LineHeight(16).Mono().Color(ink).FillWidth().Pad(10)
		})
	})
	ui.Flow().FillWidth().Gap(8).Children(func() {
		for _, link := range []struct{ label, url string }{
			{"GitHub", "https://github.com/t8y2/dbx"},
			{tr("Report an issue"), "https://github.com/t8y2/dbx/issues/new/choose"},
			{tr("Website"), "https://dbxio.com/" + websiteLanguage()},
		} {
			if textButton(link.label, outlineButton, &lucide.ExternalLink).Weight(gfx.WeightRegular).Clicked() {
				w.openURL(link.url)
			}
		}
	})
}
