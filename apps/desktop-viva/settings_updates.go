package main

import (
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// latestRelease is the newest DBX. The client only tells of it: it is a preview beside the
// released DBX, and has nothing to put in its place.
type latestRelease struct {
	Current   string `json:"current_version"` // the DBX this client is made from
	Latest    string `json:"latest_version"`
	Available bool   `json:"update_available"`
	URL       string `json:"release_url"`
}

type releaseNotes struct {
	Tag      string `json:"tag"`
	Date     string `json:"date"`
	Sections []struct {
		Type  string `json:"type"`
		Title string `json:"title"`
		Items []struct {
			Title string `json:"title"`
			Desc  string `json:"desc"`
		} `json:"items"`
	} `json:"sections"`

	open, loading bool
	read          bool
	failure       string
}

// updatePage is what the settings say about new versions.
type updatePage struct {
	latest   *latestRelease
	checking bool
	failure  string

	releases []*releaseNotes // from the newest on
	shown    int
	loading  bool
	lost     bool // the list could not be read
	language string
}

const releasesShown = 5

// openUpdates looks once, when the page is first shown in a language.
func (w *workspace) openUpdates() {
	p := &w.settings.updates
	if p.language == language.Code() {
		return
	}
	p.language = language.Code()
	w.checkUpdates()
	w.loadReleases()
}

func (w *workspace) checkUpdates() {
	p := &w.settings.updates
	if p.checking {
		return
	}
	p.checking, p.failure = true, ""
	request := map[string]string{"locale": language.Code(), "channel": w.settings.draft.UpdateChannel}
	w.background.run(func() func() {
		var latest latestRelease
		err := w.core.call("updates.latest", request, &latest)
		return func() {
			if p.checking = false; err != nil {
				p.failure = said(err.Error())
				return
			}
			p.latest = &latest
		}
	})
	if !w.drivers.loaded {
		w.readDrivers(true)
		w.readJDBC(true)
	}
}

func (w *workspace) loadReleases() {
	p := &w.settings.updates
	p.loading, p.lost = true, false
	in := language.Code()
	w.background.run(func() func() {
		var index struct {
			Releases []*releaseNotes `json:"releases"`
		}
		err := w.core.call("updates.releases", map[string]string{"locale": in}, &index)
		return func() {
			if in != p.language {
				return
			}
			p.loading, p.lost, p.shown = false, err != nil, releasesShown
			p.releases = index.Releases
		}
	})
}

func (w *workspace) loadNotes(notes *releaseNotes) {
	notes.loading, notes.failure = true, ""
	in := w.settings.updates.language
	w.background.run(func() func() {
		var read releaseNotes
		err := w.core.call("updates.changes", map[string]string{"locale": in, "tag": notes.Tag}, &read)
		return func() {
			if notes.loading = false; err != nil {
				notes.failure = err.Error()
				return
			}
			notes.Sections, notes.read = read.Sections, true
		}
	})
}

// status is what the line of DBX itself says.
func (p *updatePage) status() (text string, news bool) {
	switch {
	case p.checking:
		return tr("Checking for updates…"), false
	case p.failure != "":
		return p.failure, false
	case p.latest == nil:
		return "", false
	case p.latest.Available:
		return trf("DBX %s is available. You are using %s.", p.latest.Latest, p.latest.Current), true
	}
	return trf("DBX is up to date (%s).", p.latest.Current), false
}

func (w *workspace) declareUpdateSettings() {
	s := &w.settings
	p := &s.updates
	w.openUpdates()
	updateCard(func() {
		updateHeading("Update status", "This preview does not update itself. New versions are on the release page.", func() {
			if spinning(textButton(tr("Check now"), outlineButton, nil), p.checking).Clicked() {
				w.checkUpdates()
			}
		})
		ui.Grid(240).FillWidth().Gap(8).Children(func() {
			text, news := p.status()
			if updateLine("DBX", text, news, p.latest != nil && p.latest.Available) {
				w.openURL(p.latest.URL)
			}
			drivers, count := tr("Up to date"), w.drivers.outdated()
			if w.drivers.refreshing {
				drivers = tr("Checking for updates…")
			} else if count > 0 {
				drivers = trf("%d available", count)
			}
			if updateLine(tr("Database drivers"), drivers, count > 0, true) {
				ui.After(func() { w.openDrivers(agentTab, "") })
			}
			jdbc := tr("Up to date")
			if w.drivers.jdbc.outdated() {
				jdbc = tr("Update available")
			}
			if updateLine("JDBC", jdbc, w.drivers.jdbc.outdated(), true) {
				ui.After(func() { w.openDrivers(jdbcTab, "") })
			}
		})
	})
	switchCard("Driver update reminders", "Show badges for available driver and JDBC updates. You can still check and install updates manually.", &s.draft.DriverNews)
	settingCard("Update channel", tr("Stable is recommended. Beta receives newer builds earlier and may be less stable."), func() {
		settingSelect("Update channel", 180, &s.draft.UpdateChannel, []string{"stable", "beta"}, map[string]string{"stable": tr("Stable (recommended)"), "beta": tr("Dev Beta")})
	})
	settingCard("Update download source", tr("Choose where app updates, database agents, drivers, and managed JREs are downloaded from. The official source is recommended; CNB can be faster on mainland China networks."), func() {
		settingSelect("Update download source", 180, &s.draft.DownloadSource, []string{"official", "cnb"}, map[string]string{"official": tr("Official source (recommended)"), "cnb": tr("CNB")})
	})
	w.declareChangelog()
}

func updateCard(content func()) {
	ui.Column().FillWidth().Pad(16).Gap(12).Radius(8).Border(1, hairline).Children(content)
}

func updateHeading(title, about string, buttons func()) {
	ui.Flow().FillWidth().Gap(12).Items(ui.Center).Justify(ui.Between).Children(func() {
		// A text that is too long for its line breaks, and the buttons go below it.
		ui.Column().Basis(320).Grow(1).Gap(4).MinWidth(0).Children(func() {
			settingLabel(title)
			ui.Wrap(tr(about)).FontSize(14).LineHeight(20).Color(mutedInk)
		})
		ui.Row().Gap(8).Shrink(0).Children(buttons)
	})
}

// spinning shows that the work of a button goes on.
func spinning(button ui.Box, on bool) ui.Box {
	if on {
		button.Children(func() { turning(14, mutedInk) })
	}
	return enabled(button, !on)
}

func updateLine(name, status string, news, leads bool) bool {
	line := ui.ButtonBase(name).FillWidth().MinHeight(56).PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(paper).Items(ui.Start).Justify(ui.Center).Column().Gap(2).Focus(focusLook()).Disabled(!leads)
	if leads {
		line.Hover(ui.Look{}.Background(muted))
	}
	line.Children(func() {
		ui.Text(name).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		tint := mutedInk
		if news {
			tint = skyInk
		}
		ui.Wrap(status).FontSize(13).LineHeight(18).Color(tint).FillWidth()
	})
	return line.Clicked()
}

// websiteLanguage is the part of dbxio.com for the language in use.
func websiteLanguage() string {
	if strings.HasPrefix(language.Code(), "zh") {
		return "cn"
	}
	return "en"
}

func (w *workspace) declareChangelog() {
	p := &w.settings.updates
	website := func() {
		if textButton(tr("View on website"), outlineButton, &lucide.ExternalLink).Clicked() {
			w.openURL("https://dbxio.com/" + websiteLanguage() + "/changelog")
		}
	}
	updateCard(func() {
		updateHeading("Changelog", "Browse what's new in each release.", func() {
			website()
			if enabled(textButton(tr("Retry"), outlineButton, &lucide.RefreshCw), !p.loading).Clicked() {
				w.loadReleases()
			}
		})
		switch {
		case p.loading && len(p.releases) == 0:
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				turning(16, mutedInk)
				ui.Text(tr("Loading changelog...")).FontSize(14).Color(mutedInk)
			})
		case p.lost:
			ui.Text(tr("Failed to load changelog.")).FontSize(14).Color(danger)
		case len(p.releases) == 0:
			ui.Text(tr("No changelog entries yet.")).FontSize(14).Color(mutedInk)
		}
		for i, notes := range p.releases[:min(p.shown, len(p.releases))] {
			ui.Key(notes.Tag)
			w.declareNotes(notes, i == 0)
		}
		if p.shown < len(p.releases) && textButton(tr("Load more"), outlineButton, nil).FillWidth().Justify(ui.Center).Clicked() {
			p.shown += releasesShown
		}
	})
}

func (w *workspace) declareNotes(notes *releaseNotes, newest bool) {
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Background(barFill).Children(func() {
		name := strings.TrimPrefix(notes.Tag, "v")
		head := ui.ButtonBase(name).FillWidth().Height(40).PadX(12).Gap(12).Items(ui.Center).Justify(ui.Start).Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		head.Children(func() {
			outlineBadge(name)
			if newest {
				ui.Row().Height(18).PadX(6).Radius(4).Items(ui.Center).Background(primaryInk).Children(func() {
					ui.Text(tr("NEW")).FontSize(10).Weight(gfx.WeightSemibold).Color(onPrimary)
				})
			}
			ui.Text(trf("Published on %s", updateDate(notes.Date))).FontSize(12).Color(mutedInk)
			ui.Spacer()
			if notes.open {
				ui.Icon(lucide.ChevronUp).Size(16, 16).Color(mutedInk)
			} else {
				ui.Icon(ChevronDown).Size(16, 16).Color(mutedInk)
			}
		})
		if head.Clicked() {
			if notes.open = !notes.open; notes.open && !notes.read && !notes.loading {
				w.loadNotes(notes)
			}
		}
		if !notes.open {
			return
		}
		ui.Column().FillWidth().PadX(12).PadY(12).Gap(12).Children(func() {
			switch {
			case notes.loading:
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					turning(14, mutedInk)
					smallText(tr("Loading changelog..."))
				})
			case notes.failure != "":
				ui.Text(tr("Failed to load changelog.")).FontSize(12).Color(danger)
			case len(notes.Sections) == 0:
				smallText(tr("See GitHub Release for details."))
			}
			for _, section := range notes.Sections {
				ui.Column().FillWidth().Gap(6).Children(func() {
					ui.Text(changeTitle(section.Type, section.Title)).FontSize(12).Weight(gfx.WeightSemibold).Color(ink)
					for _, item := range section.Items {
						text := plainText(item.Title)
						if item.Desc != "" {
							text += " — " + plainText(item.Desc)
						}
						ui.Row().FillWidth().Gap(8).Children(func() {
							ui.Slot().Size(4, 4).Radius(2).MarginTop(8).Shrink(0).Background(mutedInk.WithAlpha(0.6))
							ui.Wrap(text).FontSize(12).LineHeight(20).Color(mutedInk).Basis(0).Grow(1)
						})
					}
				})
			}
			ui.Row().Children(func() {
				if textButton(tr("GitHub Release"), quietButton, &lucide.ExternalLink).Height(28).Clicked() {
					w.openURL("https://github.com/t8y2/dbx/releases/tag/" + url.PathEscape(notes.Tag))
				}
			})
		})
	})
}

func changeTitle(kind, title string) string {
	switch kind {
	case "added":
		return tr("New Features")
	case "improved":
		return tr("Improvements")
	case "fixed":
		return tr("Bug Fixes")
	case "changed":
		return trIn("settings.changelogSectionChanged", "Changes")
	case "removed":
		return trIn("settings.changelogSectionRemoved", "Removed")
	}
	return title
}

var markdownMarks = regexp.MustCompile("\\*\\*|`|\\[([^\\]]*)\\]\\([^)]*\\)")

// plainText is a line of Markdown without its marks.
func plainText(line string) string { return markdownMarks.ReplaceAllString(line, "$1") }

func updateDate(date string) string {
	at, err := time.Parse(time.RFC3339, date)
	if err != nil {
		if at, err = time.Parse(time.DateOnly, date); err != nil {
			return date
		}
	}
	if language.Code() == "en" {
		return at.Format("Jan 2, 2006")
	}
	return at.Format(time.DateOnly)
}
