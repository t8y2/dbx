package main

import (
	"cmp"
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// nacosMatch is a configuration whose content has what is looked for.
type nacosMatch struct {
	Namespace string `json:"namespace"`
	Group     string `json:"group"`
	DataID    string `json:"dataId"`
	Line      int    `json:"lineNumber"`
	Snippet   string `json:"snippet"`
}

func (m *nacosMatch) key() nacosConfigKey { return nacosConfigKey{m.Namespace, m.DataID, m.Group} }

// nacosScanFailure is why a namespace could not be searched.
type nacosScanFailure struct {
	Namespace string `json:"namespace"`
	Error     string `json:"error"`
}

// nacosScan is how far a search is, and at its end what came of it.
type nacosScan struct {
	Namespace  string             `json:"namespace"`
	Scanned    int                `json:"scanned"`
	Total      *int               `json:"total"`
	Matches    []nacosMatch       `json:"matches"`
	Failures   []nacosScanFailure `json:"failures"`
	Truncated  bool               `json:"truncated"`
	Cancelled  bool               `json:"cancelled"`
	Incomplete bool               `json:"incomplete"`
}

// add takes in the news of a search that is under way: only what was found since the last.
func (s *nacosScan) add(news *nacosScan) {
	s.Namespace, s.Scanned, s.Total = news.Namespace, news.Scanned, news.Total
	s.Truncated, s.Cancelled = news.Truncated, news.Cancelled
	s.Matches, s.Failures = append(s.Matches, news.Matches...), append(s.Failures, news.Failures...)
}

func (s *nacosScan) incomplete() bool {
	return s.Incomplete || s.Truncated || s.Cancelled || len(s.Failures) > 0
}

type nacosScanRequest struct {
	Operation string `json:"operationId"`
	Namespace string `json:"namespace,omitempty"`
	Scope     string `json:"scope"`
	Query     string `json:"query"`
	Group     string `json:"group,omitempty"`
	DataID    string `json:"dataId,omitempty"`
	Most      int    `json:"maxResults"`
}

const (
	scanCurrent = "currentNamespace"
	scanAll     = "allNamespaces"
	mostMatches = 10_000
)

// scanNacos looks for a text in the contents of configurations. hear gets what was found so
// far, and then the whole. Both are called on the UI thread.
func (w *workspace) scanNacos(ctx context.Context, connectionID string, request nacosScanRequest, hear func(*nacosScan), then func(*nacosScan, string)) {
	request.Operation = "nacos-search-" + randomID()
	request.Most = mostMatches
	type news struct {
		Progress *nacosScan `json:"progress"`
		Result   *nacosScan `json:"result"`
	}
	params := struct {
		ConnectionID string           `json:"connectionId"`
		Body         nacosScanRequest `json:"body"`
	}{connectionID, request}
	w.background.run(func() func() {
		var result *nacosScan
		take := func(updates []news) {
			for _, update := range updates {
				if update.Result != nil {
					result = update.Result
				} else if update.Progress != nil {
					w.background.post(func() { hear(update.Progress) })
				}
			}
		}
		end := followTask(ctx, w.core.call, "nacos.search", params, take)
		take(end.Updates)
		return func() { then(result, end.Error) }
	})
}

// nacosSearch looks for a text in the contents of all configurations
// (NacosContentSearchDialog.vue). What it found stays until it is cleared.
type nacosSearch struct {
	page    *nacosConsole
	open    bool
	query   string
	scope   string
	looked  string // for what it was searched last
	scan    *nacosScan
	running context.CancelFunc
	runs    int
	failure string
	shown   *nacosConfigKey // the match that was opened last
	list    ui.ListState
}

func (s *nacosSearch) any() bool { return s.scan != nil || s.failure != "" }

func (s *nacosSearch) show() {
	s.open, s.scope = true, cmp.Or(s.scope, scanCurrent)
}

// stop ends a search that is under way. What it found stays.
func (s *nacosSearch) stop() {
	if s.running != nil {
		s.running()
		s.running = nil
		s.runs++
	}
}

func (s *nacosSearch) clear() {
	s.stop()
	s.query, s.scope, s.looked, s.scan, s.failure, s.shown = "", scanCurrent, "", nil, "", nil
}

func (s *nacosSearch) start() {
	p := s.page
	s.stop()
	ctx, stop := context.WithCancel(context.Background())
	s.runs++
	run := s.runs
	s.running, s.looked, s.failure, s.shown, s.scan = stop, s.query, "", nil, &nacosScan{}
	request := nacosScanRequest{Namespace: p.at.Database, Scope: s.scope, Query: s.query, Group: strings.TrimSpace(p.configs.group.Text()), DataID: strings.TrimSpace(p.configs.dataID.Text())}
	p.workspace.scanNacos(ctx, p.at.ConnectionID, request, func(news *nacosScan) {
		if s.runs == run {
			s.scan.add(news)
		}
	}, func(result *nacosScan, failure string) {
		stop()
		if s.runs != run {
			return
		}
		s.running = nil
		if s.failure = failure; result != nil {
			s.scan = result
		}
	})
}

// openMatch shows a match in its configuration, in the tab of its namespace.
func (s *nacosSearch) openMatch(m nacosMatch) {
	p, w := s.page, s.page.workspace
	key := m.key()
	s.shown = &key
	if publicNamespace(m.Namespace) == publicNamespace(p.at.Database) {
		p.editor.leaving(func() {
			s.open = false
			s.stop()
			p.editor.openAt(key, s.looked)
		})
		return
	}
	name := m.Namespace
	if root := w.sidebar.connectionRoot(p.at.ConnectionID); root != nil {
		for _, n := range root.children {
			if n.kind == namespaceNode && publicNamespace(n.at.Database) == publicNamespace(m.Namespace) {
				name = n.label
			}
		}
	}
	other := w.openNacos(target{ConnectionID: p.at.ConnectionID, Database: m.Namespace}, firstText(name, "public"))
	other.side = nacosConfigSide
	other.editor.leaving(func() { other.editor.openAt(key, s.looked) })
}

func (s *nacosSearch) export() {
	w := s.page.workspace
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: "nacos-content-search-results.csv", DefaultExtension: "csv", Filters: []app.FileFilter{{Name: "CSV", Pattern: "*.csv"}}})
	if err != nil {
		w.reportPicker(err)
		return
	}
	w.writeExport(path, matchesCSV(s.scan.Matches), "Search results exported to %s")
}

// startsFormula finds what a spreadsheet would calculate instead of showing it.
var startsFormula = regexp.MustCompile("^[\t\r ]*[=+\\-@]")

func matchesCSV(matches []nacosMatch) string {
	var out strings.Builder
	line := func(cells ...string) {
		for i, cell := range cells {
			if startsFormula.MatchString(cell) {
				cell = "'" + cell
			}
			if i > 0 {
				out.WriteByte(',')
			}
			out.WriteString(`"` + strings.ReplaceAll(cell, `"`, `""`) + `"`)
		}
		out.WriteString("\r\n")
	}
	out.WriteString("\ufeff") // for Excel
	line("namespace", "group", "dataId", "lineNumber", "snippet")
	for _, m := range matches {
		line(publicNamespace(m.Namespace), cmp.Or(m.Group, defaultNacosGroup), m.DataID, strconv.Itoa(m.Line), m.Snippet)
	}
	return out.String()
}

// declareButton opens the search from the head of the console.
func (s *nacosSearch) declareButton() {
	if !s.any() {
		if nacosButton("Full-text search", &lucide.Search).Clicked() {
			ui.After(s.show)
		}
		return
	}
	label := tr("Search results")
	if s.scan != nil && len(s.scan.Matches) > 0 {
		label = trf("Search results (%d)", len(s.scan.Matches))
	}
	ui.Row().Gap(1).Children(func() {
		if nacosButton(label, &lucide.Search).Background(muted).Tooltip(tr("Open a result in the content area. This result set stays available from Search results in the top toolbar.")).Clicked() {
			ui.After(s.show)
		}
		if squareButton("Clear search results", lucide.X).Background(muted).Clicked() {
			ui.After(s.clear)
		}
	})
}

func (s *nacosSearch) declare() {
	if !s.open {
		return
	}
	running := s.running != nil
	submitted, left, cleared := false, false, false
	dismissed, closed := dialog{title: tr("Full-text search across Nacos configs"), width: 896, height: min(ui.PageBounds().Height*0.82, 720), fills: true}.declare(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			ui.Wrap(tr("Run a case-sensitive literal search over current published config content. History versions are not searched.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				submitted = ui.TextField(&s.query, tr("Search"), tr("Database URL, account, or any config fragment")).Basis(0).Grow(1).Height(36).AutoFocus().Submitted()
				scopeChoice(&s.scope, running)
				if enabled(textButton(tr("Search"), primaryButton, &lucide.Search), !running && s.query != "").Clicked() {
					submitted = true
				}
				if running && textButton(tr("Cancel"), outlineButton, &lucide.Square).Clicked() {
					ui.After(s.stop)
				}
			})
			if s.scope == scanAll {
				warningLine(tr("Searching all namespaces may enumerate many configs. It can be slow on Nacos 2.x and r-nacos and adds server load."))
			}
			if s.scan != nil {
				s.declareCounts(running)
			}
			if s.failure != "" {
				ui.Wrap(s.failure).FontSize(12).Color(danger).FillWidth().PadX(12).PadY(8).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05))
			}
			s.declareMatches(running)
		})
	}, func() {
		if s.any() {
			cleared = textButton(tr("Clear search results"), outlineButton, &lucide.CircleX).Clicked()
		}
		ui.Spacer()
		left = textButton(tr("Close"), outlineButton, nil).Clicked()
	})
	switch {
	case cleared:
		ui.After(s.clear)
	case submitted && !running && s.query != "":
		ui.After(s.start)
	case left || dismissed || closed:
		s.open = false
		ui.After(s.stop)
	}
}

// scopeChoice is whether one namespace is searched or all.
func scopeChoice(scope *string, locked bool) {
	names := map[string]string{scanCurrent: "Current namespace", scanAll: "All namespaces in this connection"}
	ui.Select(scope, []string{scanCurrent, scanAll}, func(scope string) string { return tr(names[scope]) }).Label(tr("Scope")).Width(224).Height(36).Shrink(0).Disabled(locked)
}

func (s *nacosSearch) declareCounts(running bool) {
	ui.Flow().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
		nacosBadge(trf("%d scanned", s.scan.Scanned), ink, hairline)
		nacosBadge(trf("%d matches", len(s.scan.Matches)), ink, hairline)
		if running {
			ui.Spinner().Size(12, 12)
			ui.Text(publicNamespace(s.scan.Namespace)).FontSize(12).Mono().Color(mutedInk)
			if s.scan.Total != nil {
				ui.Text(fmt.Sprintf("%d / %d", s.scan.Scanned, *s.scan.Total)).FontSize(12).Color(mutedInk)
			}
		}
		if !running && s.scan.incomplete() {
			nacosBadge(tr("Results may be incomplete"), amberStrong, amber500)
		}
		if len(s.scan.Matches) > 0 && enabled(pageButton("Export results", &lucide.Download, outlineButton), !running).Clicked() {
			ui.After(s.export)
		}
	})
	if len(s.scan.Matches) > 0 {
		ui.Wrap(tr("Open a result in the content area. This result set stays available from Search results in the top toolbar.")).FontSize(12).Color(mutedInk).FillWidth()
	}
	declareScanFailures(s.scan.Failures)
}

// declareScanFailures names the namespaces that could not be read.
func declareScanFailures(failures []nacosScanFailure) {
	if len(failures) == 0 {
		return
	}
	ui.Scroll().FillWidth().MaxHeight(96).Shrink(0).Radius(6).Border(1, amber500.WithAlpha(0.3)).Background(amber500.WithAlpha(0.05)).Children(func() {
		ui.Column().FillWidth().PadX(12).PadY(8).Gap(4).Children(func() {
			for i, failure := range failures {
				ui.KeyInt(i)
				ui.Row().FillWidth().Gap(8).Children(func() {
					ui.Text(publicNamespace(failure.Namespace)).FontSize(12).Mono().Color(ink).Shrink(0)
					ui.Wrap(failure.Error).FontSize(12).Color(mutedInk).Basis(0).Grow(1)
				})
			}
		})
	})
}

func (s *nacosSearch) declareMatches(running bool) {
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() {
		switch {
		case s.scan == nil:
			declareNotice(tr("Enter a keyword to search. Keywords, content, and snippets are not persisted to disk or logs."), mutedInk, false)
			return
		case len(s.scan.Matches) == 0 && !running:
			declareNotice(tr("No config contains this content"), mutedInk, false)
			return
		}
		ui.List(&s.list, len(s.scan.Matches), func(listed ui.ListRow) {
			m := s.scan.Matches[listed.Index]
			shown := s.shown != nil && *s.shown == m.key()
			row := listed.Element.FillWidth().PadX(12).PadY(10).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.6))).DrawOver(func(d *ui.DrawContext) {
				drawLowerEdge(d)
				if shown {
					d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 3, Height: d.Rect.Height}, primaryInk)
				}
			})
			row.Children(func() {
				ui.Column().FillWidth().Gap(4).Children(func() {
					ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
						ui.Text(m.DataID).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
						nacosBadge(cmp.Or(m.Group, defaultNacosGroup), ink, muted).Background(muted)
						nacosBadge(publicNamespace(m.Namespace), ink, hairline)
						if shown {
							nacosBadge(tr("Opened"), ink, hairline)
						}
						ui.Spacer()
						ui.Text(trf("Line %d", m.Line)).FontSize(12).Color(mutedInk).Shrink(0)
					})
					ui.Wrap(m.Snippet).FontSize(12).LineHeight(16).Mono().Color(mutedInk).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere).Highlight(s.looked, foundInk)
				})
			})
			if row.Clicked() {
				ui.After(func() { s.openMatch(m) })
			}
		}).Label(tr("Search results")).FillWidth().Basis(0).Grow(1)
	})
}
