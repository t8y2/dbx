package main

import (
	"encoding/json"
	"math/rand/v2"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	consulFoundMost = 1000
	consulScansMost = 10_000
)

type consulFound struct {
	Key      string `json:"key"`
	Modified string `json:"modifyIndex"`
	InKey    bool   `json:"matchesKey"`
	InValue  bool   `json:"matchesValue"`
}

// consulSearch looks for a text in the keys and their values.
type consulSearch struct {
	open, seeking bool
	query, prefix string
	part          string
	cased         bool

	id       string // of the search that runs, or ""
	scope    consulScope
	scanned  int
	matched  int
	limited  bool
	filtered bool
	found    []consulFound
	raw      json.RawMessage // what was found, for a file
	failure  string
	saving   bool
}

var consulParts = words{{inAllParts, "Keys and values"}, {inKeys, "Keys only"}, {inValues, "Values only"}}

func (s *consulSearch) run(k *consulKeys) {
	query := strings.TrimSpace(s.query)
	if query == "" || s.id != "" {
		return
	}
	w, settings := k.page.workspace, k.page.workspace.consulSettings(k.id())
	id := strconv.FormatUint(rand.Uint64(), 36)
	s.id, s.scope, s.failure = id, settings.scope(), ""
	s.scanned, s.matched, s.limited, s.filtered, s.found, s.raw = 0, 0, false, false, nil, nil
	type reply struct {
		Matches  json.RawMessage `json:"matches"`
		Scanned  int             `json:"scanned"`
		Matched  int             `json:"matched"`
		Limited  bool            `json:"limited"`
		Filtered bool            `json:"filteredByAcls"`
	}
	askConsul(w, "search", k.id(), map[string]any{
		"requestId": id, "prefix": s.prefix, "query": query, "searchKeys": s.part != inValues, "searchValues": s.part != inKeys,
		"caseSensitive": s.cased, "limit": consulFoundMost, "maxScan": consulScansMost,
	}, func(found reply, err error) {
		if s.id != id {
			return
		}
		if s.id = ""; err != nil {
			if !strings.Contains(err.Error(), "CONSUL_SEARCH_CANCELLED") {
				s.failure = err.Error()
			}
			return
		}
		s.scanned, s.matched, s.limited, s.filtered, s.raw = found.Scanned, found.Matched, found.Limited, found.Filtered, found.Matches
		_ = json.Unmarshal(found.Matches, &s.found)
	})
	s.follow(k, id)
}

// follow shows how far the search has come.
func (s *consulSearch) follow(k *consulKeys, id string) {
	w, at := k.page.workspace, k.id()
	scope := s.scope
	w.background.run(func() func() {
		time.Sleep(250 * time.Millisecond)
		progress, err := callConsul[struct {
			Running bool `json:"running"`
			Scanned int  `json:"scanned"`
		}](w.core, "searchProgress", at, []any{scope, 0, id})
		return func() {
			if s.id != id {
				return
			}
			if err == nil && progress.Running {
				s.scanned = progress.Scanned
			}
			s.follow(k, id)
		}
	})
}

func (s *consulSearch) cancel(k *consulKeys) {
	if s.id != "" {
		askConsul(k.page.workspace, "cancelSearch", k.id(), []any{s.scope, 0, s.id}, func(bool, error) {})
	}
}

func (s *consulSearch) declare(k *consulKeys) {
	if !s.open {
		return
	}
	ui.Key("consul search")
	if s.part == "" {
		s.part = inAllParts
	}
	running := s.id != ""
	dismissed, closed := dialog{title: tr("Search Consul KV"), width: 896, height: 640}.declare(func() {
		ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
			query := ui.TextField(&s.query, tr("Text to find"), tr("Text to find")).Basis(0).Grow(1).MinWidth(0)
			if s.seeking {
				s.seeking = false
				query.RequestFocus()
			}
			prefix := ui.TextField(&s.prefix, tr("Prefix (optional)"), tr("Prefix (optional)")).Basis(0).Grow(1).MinWidth(0)
			var box ui.Box
			s.part, box = choose("Scope", s.part, consulParts.options())
			box.Width(160).Shrink(0)
			pressed := enabled(textButton("Search", primaryButton, nil), !running && strings.TrimSpace(s.query) != "").Clicked()
			if query.Submitted() || prefix.Submitted() || pressed {
				ui.After(func() { s.run(k) })
			}
		})
		ui.Row().Shrink(0).MarginY(12).Children(func() {
			ui.Checkbox(&s.cased, tr("Case-sensitive")).FontSize(12).Gap(8)
		})
		if running {
			ui.Row().FillWidth().Height(36).Shrink(0).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
				ui.Spinner().Size(14, 14)
				ui.Text(trf("Scanned %d keys", s.scanned)).FontSize(12).Color(mutedInk)
				ui.Spacer()
				if keysButton("Cancel", &lucide.X).Clicked() {
					s.cancel(k)
				}
			})
		}
		if s.failure != "" {
			ui.Wrap(s.failure).FontSize(14).Color(danger).FillWidth().Pad(12).Radius(4).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05))
		}
		if s.filtered {
			caution("Some Consul KV keys are hidden by ACL policies.")
		}
		if s.limited {
			ui.Text(tr("Results are limited to protect the connection.")).FontSize(12).Color(amberStrong)
		}
		ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).MarginTop(8).Border(1, hairline).Children(func() {
			for i := range s.found {
				one := &s.found[i]
				ui.KeyInt(i)
				row := ui.ButtonBase(one.Key).FillWidth().Height(36).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				row.Children(func() {
					name := ui.Text(one.Key).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
					if one.InKey {
						name.Highlight(strings.TrimSpace(s.query), matchedInk)
						pill(tr("Key"), ink)
					}
					if one.InValue {
						pill(tr("Value"), ink)
					}
				})
				if row.Clicked() {
					ui.After(func() {
						s.open = false
						k.page.showKey(one.Key)
					})
				}
			}
			if !running && len(s.found) == 0 {
				ui.Row().FillWidth().Height(96).Center().Children(func() { ui.Text(tr("No matching keys")).FontSize(14).Color(mutedInk) })
			}
		})
	}, func() {
		ui.Text(trf("%d matches from %d scanned keys", s.matched, s.scanned)).FontSize(12).Color(mutedInk)
		ui.Spacer()
		if len(s.found) > 0 && enabled(compactButton("Export results", &lucide.Download), !s.saving).Clicked() {
			ui.After(func() { s.save(k) })
		}
	})
	if dismissed || closed {
		s.cancel(k)
		s.open = false
	}
}

func (s *consulSearch) save(k *consulKeys) {
	now := time.Now()
	path, ok := k.pickFile("dbx-consul-search-" + now.Format("20060102150405") + ".json")
	if !ok {
		return
	}
	w, count := k.page.workspace, len(s.found)
	report := map[string]any{
		"format": "dbx-consul-kv-search-results", "version": 1, "exportedAtUnixMs": now.UnixMilli(), "source": s.scope,
		"search": map[string]any{
			"query": strings.TrimSpace(s.query), "prefix": strings.TrimSpace(s.prefix), "scope": s.part, "caseSensitive": s.cased,
			"scanned": s.scanned, "matched": s.matched, "limited": s.limited, "filteredByAcls": s.filtered,
		},
		"results": s.raw,
	}
	s.saving = true
	w.background.run(func() func() {
		err := writeJSON(path, report)
		return func() {
			if s.saving = false; err != nil {
				w.reportOperation(err)
				return
			}
			w.toaster.Show(trf("Exported %d search results", count), "", ui.ToastSuccess)
		}
	})
}

// showKey selects a key and opens what it is in.
func (p *keysPage) showKey(name string) {
	server := p.server()
	p.typed, p.prefix = "", ""
	for path := server.parent(name); !server.isTop(path); path = server.parent(path) {
		p.open[path] = true
	}
	p.choose(nil)
	p.read(func() { p.choose(&keySummary{Key: name}) })
}
