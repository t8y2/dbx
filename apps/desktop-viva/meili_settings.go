package main

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// meiliSettings are the settings of an index, as MeilisearchSettingsPage.vue.
type meiliSettings struct {
	page *meiliPage

	asked, loading bool
	failure        string
	stored         string
	tree           jsonTree

	editing, busy bool
	text          ui.Field
	problem       string
}

func (s *meiliSettings) load() {
	s.asked, s.loading, s.failure = true, true, ""
	askMeili(s.page.workspace, s.page.at.ConnectionID, "settings", map[string]any{"index": s.page.index}, func(settings json.RawMessage, err error) {
		if s.loading = false; err != nil {
			s.failure = err.Error()
			return
		}
		s.take(string(settings))
	})
}

func (s *meiliSettings) take(settings string) {
	s.stored = indentedJSON(settings)
	s.tree.mono = true
	s.tree.show(settings, 2)
}

func (s *meiliSettings) save() {
	p, text := s.page, strings.TrimSpace(s.text.Text())
	if !strings.HasPrefix(text, "{") || !json.Valid([]byte(text)) {
		s.problem = trIn("meilisearch.invalidJson", "Invalid JSON")
		return
	}
	s.problem = ""
	w := p.workspace
	w.guardMongo(p.at, "Meilisearch", "PATCH /indexes/"+p.index+"/settings\n"+text, func() {
		s.busy = true
		askMeili(w, p.at.ConnectionID, "saveSettings", map[string]any{"index": p.index, "settings": json.RawMessage(text)}, func(_ any, err error) {
			if s.busy = false; err != nil {
				s.problem = err.Error()
				return
			}
			w.toast("Settings saved")
			s.editing = false
			s.take(text)
			p.documents.learn(nil)
		})
	})
}

func (s *meiliSettings) clear() {
	p := s.page
	w := p.workspace
	w.mongo.question.ask(mongoQuestion{title: "Dangerous Operation", message: "This removes every document from the index. This action cannot be undone.", action: "Clear all documents", agreed: func() {
		changeMeili(w, p.at.ConnectionID, "deleteDocuments", map[string]any{"index": p.index}, func(_ any, err error) {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.toast("All documents cleared")
			p.documents.asked = false // they are read again when they are seen
			p.learn(false)
		})
	}})
}

func (s *meiliSettings) drop() {
	p := s.page
	w := p.workspace
	w.mongo.question.ask(mongoQuestion{title: "Delete index", message: "This permanently deletes the index and all its documents.", action: "Delete index", agreed: func() {
		changeMeili(w, p.at.ConnectionID, "deleteIndex", map[string]any{"index": p.index}, func(_ any, err error) {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.toast("Index deleted")
			w.closeTabs([]tabPage{p})
			w.meiliChanged(p.at.ConnectionID)
		})
	}})
}

func (s *meiliSettings) declare() {
	if !s.asked {
		s.load()
	}
	ui.Column().Fill().Pad(12).Gap(12).Children(func() {
		switch {
		case s.loading:
			meiliLoading()
			return
		case s.failure != "":
			meiliFailure(s.failure)
			return
		}
		writes := !s.page.workspace.readOnlyNow(s.page.at.ConnectionID)
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Gap(8).Radius(8).Border(1, hairline).Background(raised).Children(func() {
			s.declareHeading(writes)
			if s.editing {
				ui.TextArea(&s.text, tr("Settings JSON"), "").FillWidth().Basis(0).Grow(1).MinHeight(1).Pad(12).Radius(6).Border(1, hairline).FontSize(12).LineHeight(18).Mono().ReadOnly(s.busy)
			} else {
				ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
					s.tree.declare("Settings JSON").FillWidth().Basis(0).Grow(1)
				})
			}
			if s.problem != "" {
				ui.Wrap(s.problem).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
		})
		ui.Column().FillWidth().Shrink(0).Pad(12).Gap(8).Radius(8).Border(1, danger.WithAlpha(0.4)).Background(danger.WithAlpha(0.05)).Children(func() {
			ui.Text(tr("Danger zone")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(danger)
			ui.Row().Gap(8).Children(func() {
				if enabled(workButton("Clear all documents", dangerButton, nil), writes).Clicked() {
					ui.After(s.clear)
				}
				if enabled(workButton("Delete index", dangerButton, nil), writes).Clicked() {
					ui.After(s.drop)
				}
			})
		})
	})
}

func (s *meiliSettings) declareHeading(writes bool) {
	ui.Row().FillWidth().Height(24).Gap(4).Items(ui.Center).Children(func() {
		ui.Text(tr("Settings JSON")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		if !s.editing {
			if enabled(smallButton("Edit", outlineButton), writes).Clicked() {
				s.editing, s.problem = true, ""
				s.text.SetText(s.stored)
				s.text.Select(0, 0)
			}
			return
		}
		if enabled(smallButton("Cancel", outlineButton), !s.busy).Clicked() {
			s.editing, s.problem = false, ""
		}
		if enabled(smallButton("Save", primaryButton), !s.busy).Clicked() {
			ui.After(s.save)
		}
	})
}

// meiliKeys are the keys of a server, as MeilisearchKeysPage.vue.
type meiliKeys struct {
	workspace    *workspace
	connectionID string

	rows    []meiliKey
	offset  int
	total   int
	asked   bool
	loading bool
	loads   int
	failure string
	list    ui.ListState
	columns bool // the list of them is open

	indexes []string
	form    meiliKeyForm
	detail  *meiliKey
	created *meiliKey
}

type meiliKey struct {
	UID     string   `json:"uid"`
	Key     string   `json:"key"`
	Masked  string   `json:"maskedKey"`
	Name    string   `json:"name"`
	About   string   `json:"description"`
	Actions []string `json:"actions"`
	Indexes []string `json:"indexes"`
	Expires string   `json:"expiresAt"`
}

func (k *meiliKey) until() string { return firstText(k.Expires, tr("Never")) }

const meiliKeyPage = 20

var meiliKeyColumns = []meiliColumn{{"name", "Name", 2.7}, {"key", "Key", 1.5}, {"uid", "UID", 3.2}, {"actions", "Actions", 0.9}, {"indexes", "Indexes", 0.9}, {"expiresAt", "Expires at", 1}}

func (k *meiliKeys) init(w *workspace, connectionID string) {
	k.workspace, k.connectionID, k.list.Passive = w, connectionID, true
}

func (k *meiliKeys) load() {
	k.loads++
	k.asked, k.loading, k.failure = true, true, ""
	load := k.loads
	type page struct {
		Results []meiliKey `json:"results"`
		Total   int        `json:"total"`
	}
	askMeili(k.workspace, k.connectionID, "keys", map[string]any{"offset": k.offset, "limit": meiliKeyPage}, func(page page, err error) {
		if k.loads != load {
			return
		}
		if k.loading = false; err != nil {
			k.failure = err.Error()
			return
		}
		k.rows, k.total = page.Results, page.Total
	})
}

func (k *meiliKeys) refresh() {
	k.load()
	askMeili(k.workspace, k.connectionID, "indexes", nil, func(names []string, err error) {
		if err == nil { // "*" can always be chosen
			k.indexes = names
		}
	})
}

func (k *meiliKeys) show(key *meiliKey) {
	askMeili(k.workspace, k.connectionID, "key", map[string]any{"uid": key.UID}, func(found meiliKey, err error) {
		if err != nil {
			k.workspace.report(err)
			return
		}
		k.detail = &found
	})
}

func (k *meiliKeys) remove(key *meiliKey) {
	w := k.workspace
	w.mongo.question.ask(mongoQuestion{title: trIn("meilisearch.deleteKey", "Delete key"), message: trf("Delete API key %s? This cannot be undone.", key.UID), typed: key.UID, action: trIn("meilisearch.deleteKey", "Delete key"), agreed: func() {
		changeMeili(w, k.connectionID, "deleteKey", map[string]any{"uid": key.UID}, func(_ any, err error) {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.toast("API key deleted")
			if len(k.rows) == 1 {
				k.offset = max(k.offset-meiliKeyPage, 0)
			}
			k.load()
		})
	}})
}

func (k *meiliKeys) declare() {
	if !k.asked {
		k.refresh()
	}
	w := k.workspace
	writes := !w.readOnlyNow(k.connectionID)
	columns := append(slices.Clone(shownColumns(meiliKeyColumns, prefs.MeiliKeyColumns)), meiliColumn{"", "", 112})
	ui.Column().Fill().Pad(16).Children(func() {
		meiliHeading(tr("API Keys"), "Create and manage scoped Meilisearch API keys.", func() {
			if enabled(workButton("Refresh", outlineButton, &lucide.RefreshCcw), !k.loading).Clicked() {
				ui.After(k.refresh)
			}
			create := enabled(saidButton(trIn("meilisearch.createKey", "Create key"), primaryButton, &lucide.Plus), writes)
			if !writes {
				create.Tooltip(tr("This connection is read-only; management actions are disabled."))
			}
			if create.Clicked() {
				k.form.start(nil)
			}
		})
		if k.failure != "" {
			meiliFailure(k.failure)
		}
		ui.Column().FillWidth().Basis(0).Grow(1).Radius(8).Border(1, hairline).Pad(1).Clip().Children(func() {
			if k.loading && len(k.rows) == 0 {
				meiliLoading()
				return
			}
			meiliRow(columns, 33, true, func(i int) {
				if columns[i].id != "" {
					ui.Text(columns[i].name()).FontSize(12).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
					return
				}
				ui.Text(tr("Actions")).FontSize(12).Weight(gfx.WeightSemibold).Color(ink).MarginRight(4)
				chooseColumns(&k.columns, meiliKeyColumns, prefs.MeiliKeyColumns, func(shown string) { w.keepPreferences(func(p *preferences) { p.MeiliKeyColumns = shown }) })
			})
			if len(k.rows) == 0 {
				ui.Column().FillWidth().Pad(40).Center().Children(func() { ui.Text(tr("No API keys found")).FontSize(12).Color(mutedInk) })
				return
			}
			ui.List(&k.list, len(k.rows), func(row ui.ListRow) {
				key := &k.rows[row.Index]
				row.Element.Children(func() {
					meiliRow(columns, 45, false, func(i int) { k.declareCell(key, columns[i].id, writes) })
				})
			}).Label(tr("API Keys")).FillWidth().Basis(0).Grow(1)
		})
		first := min(k.offset+1, k.total)
		meiliPager(trf("%d-%d of %d", first, min(k.offset+len(k.rows), k.total), k.total), k.offset > 0 && !k.loading, k.offset+len(k.rows) < k.total && !k.loading, func(by int) {
			k.offset = max(k.offset+by*meiliKeyPage, 0)
			k.load()
		})
	})
	k.form.declare(k)
	k.declareDetail()
	k.declareCreated()
}

// meiliPager is the line below a table, with the ways to the pages beside this one.
func meiliPager(text string, previous, next bool, turn func(by int)) {
	ui.Row().FillWidth().Shrink(0).MarginTop(12).Gap(8).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(12).Color(mutedInk)
		ui.Spacer()
		if enabled(saidButton(trIn("meilisearch.previous", "Previous"), outlineButton, &lucide.ChevronLeft), previous).Clicked() {
			ui.After(func() { turn(-1) })
		}
		if enabled(saidButton(trIn("meilisearch.next", "Next"), outlineButton, &lucide.ChevronRight), next).Clicked() {
			ui.After(func() { turn(1) })
		}
	})
}

func (k *meiliKeys) declareCell(key *meiliKey, column string, writes bool) {
	text := func(text string) ui.Box {
		return ui.Text(text).FontSize(12).LineHeight(16).Color(ink).Ellipsis().EllipsisTooltip(true)
	}
	switch column {
	case "name":
		ui.Column().MinWidth(0).Children(func() {
			text(firstText(key.Name, "-")).Weight(gfx.WeightMedium)
			if key.About != "" {
				text(key.About).Color(mutedInk)
			}
		})
	case "key":
		text(key.Masked).Mono()
		if meiliIcon("Copy API key", lucide.Copy, 24, ink).Clicked() {
			k.workspace.copyMeili(key.Key)
		}
	case "uid":
		text(key.UID).Mono()
	case "actions":
		text(strings.Join(key.Actions, ", "))
	case "indexes":
		text(strings.Join(key.Indexes, ", "))
	case "expiresAt":
		text(key.until())
	default:
		if meiliIcon("View", lucide.Eye, 24, ink).Clicked() {
			ui.After(func() { k.show(key) })
		}
		if enabled(meiliIcon("Edit", lucide.Pencil, 24, ink), writes).Clicked() {
			k.form.start(key)
		}
		if enabled(meiliIcon("Delete", lucide.Trash2, 24, danger), writes).Clicked() {
			ui.After(func() { k.remove(key) })
		}
	}
}

func (k *meiliKeys) declareDetail() {
	key := k.detail
	if key == nil {
		return
	}
	ended := false
	dismissed, closed := dialog{title: tr("Key details"), width: 672}.declare(func() {
		ui.Column().FillWidth().PadY(12).Gap(8).Children(func() {
			for _, fact := range [][2]string{
				{"UID", key.UID}, {trIn("meilisearch.key", "Key"), key.Masked}, {tr("Name"), firstText(key.Name, "-")}, {tr("Description"), firstText(key.About, "-")},
				{trIn("meilisearch.actions", "Actions"), strings.Join(key.Actions, ", ")}, {trIn("meilisearch.indexes", "Indexes"), strings.Join(key.Indexes, ", ")}, {tr("Expires at"), key.until()},
			} {
				ui.Key(fact[0])
				ui.Row().FillWidth().Gap(4).Children(func() {
					ui.Text(fact[0] + ":").FontSize(12).LineHeight(16).Color(mutedInk).Shrink(0)
					ui.Wrap(fact[1]).FontSize(12).LineHeight(16).Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).Basis(0).Grow(1)
				})
			}
		})
	}, func() {
		ui.Spacer()
		ended = textButton("Close", outlineButton, nil).Clicked()
	})
	if ended || dismissed || closed {
		k.detail = nil
	}
}

func (k *meiliKeys) declareCreated() {
	key := k.created
	if key == nil {
		return
	}
	ended := false
	dismissed, closed := dialog{title: tr("API key created"), width: 576}.declare(func() {
		ui.Column().FillWidth().PadY(12).Gap(12).Children(func() {
			ui.Wrap(tr("Copy this secret now. DBX never persists API key values.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Column().FillWidth().Pad(12).Gap(4).Radius(6).Border(1, hairline).Background(muted).Children(func() {
				ui.Text(key.UID).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
				ui.Wrap(key.Key).FontSize(14).LineHeight(20).Mono().Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
			})
		})
	}, func() {
		ui.Spacer()
		if textButton("Copy", outlineButton, &lucide.Copy).Clicked() {
			k.workspace.copyMeili(key.Key)
		}
		ended = textButton("Close", primaryButton, nil).Clicked()
	})
	if ended || dismissed || closed {
		k.created = nil
	}
}
