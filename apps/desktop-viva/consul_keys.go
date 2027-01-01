package main

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// consulKeys is what the page of keys has for Consul only (ConsulKeyBrowser.vue).
type consulKeys struct {
	page     *keysPage
	watched  string // the key that is watched
	follower consulFollower
	search   consulSearch
	export   consulExport
	transfer consulTransfer
	removal  consulRemoval
}

func (k *consulKeys) stop() {
	k.follower.end()
	k.search.cancel(k)
}

func (k *consulKeys) id() string { return k.page.at.ConnectionID }

func (k *consulKeys) declareTools() {
	p := k.page
	ui.Slot().Size(1, 24).Shrink(0).Background(hairline)
	if keysButton("Search", &lucide.Search).Clicked() {
		k.search.open, k.search.seeking = true, true
	}
	if enabled(keysButton("Export prefix", &lucide.Download), !k.export.busy).Clicked() {
		k.export.begin(k)
	}
	if enabled(keysButton("Import", &lucide.Upload), !p.readOnly()).Clicked() {
		ui.After(func() { k.transfer.load(k) })
	}
	if keysButton("Migrate", &lucide.ArrowRightLeft).Clicked() {
		k.transfer.begin(k)
	}
}

// branchItems are what a folder has in its menu.
func (k *consulKeys) branchItems(menu *ui.MenuItems, path string) {
	if menu.Item(tr("Export")).Icon(lucide.Download).Clicked() {
		ui.After(func() { k.save(path) })
	}
	if menu.Item(tr("Delete prefix")).Icon(lucide.Trash2).Destructive().Disabled(k.page.readOnly()).Clicked() {
		k.removal.begin(k, path)
	}
}

func (k *consulKeys) declareDialogs() {
	k.search.declare(k)
	k.export.declare(k)
	k.transfer.declare(k)
	k.removal.declare(k)
}

// watch reads the keys again whenever one changes, until it is asked for the same key again.
func (k *consulKeys) watch(key string) {
	p := k.page
	again := k.follower.running() && k.watched == key
	k.follower.end()
	if k.watched = ""; again {
		return
	}
	k.watched = key
	k.follower.follow(p.workspace, k.id(), "watchKeys", map[string]any{"key": key, "prefix": false}, func(json.RawMessage) { p.read(nil) }, func(problem string) {
		k.watched = ""
		p.workspace.toaster.Show(keyProblem(errors.New(problem), false), "", ui.ToastError)
	})
}

func (k *consulKeys) declareWatchButton(key string) {
	label, icon := "Watch", &lucide.Activity
	if k.follower.running() && k.watched == key {
		label, icon = "Stop", &lucide.Square
	}
	if compactButton(label, icon).Clicked() {
		ui.After(func() { k.watch(key) })
	}
}

// consul are the numbers that Consul has about a key.
func (f *keyFacts) consul() []keyFact {
	var rows []keyFact
	for _, row := range []struct {
		name  string
		value *string
	}{{"CreateIndex", f.Created}, {"ModifyIndex", f.Modified}, {"LockIndex", f.Locks}, {"Flags", f.Flags}} {
		if row.value != nil {
			rows = append(rows, keyFact{row.name, *row.value})
		}
	}
	return append(rows, keyFact{tr("Size"), factText(f.Size) + " B"})
}

func declareConsulBadges(facts *keyFacts) {
	pill(trf("ModifyIndex %s", factText(facts.Modified)), ink)
	if given(facts.Session) != "" {
		ui.Part("lock")
		toneBadge(tr("Protected by Session"), amberStrong).Hit(ui.ID(), tr("Protected by Session")).Tooltip(tr("This Key is held by a Consul Session and cannot be edited or deleted."))
	}
	pill(factText(facts.Size)+" B", ink)
}

// locked reports whether a session holds the selected key.
func (p *keysPage) locked() bool {
	return p.reply != nil && p.reply.Facts != nil && given(p.reply.Facts.Session) != ""
}

// declareLock tells which session holds the key.
func (p *keysPage) declareLock() {
	session := given(p.reply.Facts.Session)
	ui.Row().FillWidth().Pad(12).Gap(12).Items(ui.Center).Radius(8).Border(1, amber500.WithAlpha(0.4)).Background(amber500.WithAlpha(0.1)).Children(func() {
		ui.Icon(lucide.LockKeyhole).Size(16, 16).Shrink(0).Color(amberStrong)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(tr("Protected by Session")).FontSize(14).Weight(gfx.WeightMedium).Color(amberStrong).Ellipsis()
			ui.Wrap(tr("Editing and deletion are disabled to protect this distributed lock.")).FontSize(12).Color(amberStrong).FillWidth()
		})
		ui.Column().MaxWidth(352).MinWidth(0).PadX(10).PadY(6).Gap(4).Radius(6).Border(1, amber500.WithAlpha(0.3)).Background(paper.WithAlpha(0.6)).Children(func() {
			ui.Text(tr("Session ID")).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk)
			ui.Row().Gap(6).Items(ui.Center).MinWidth(0).Children(func() {
				ui.Text(session).FontSize(12).Mono().Color(ink).Ellipsis().MinWidth(0)
				if glyphButton("Copy", 24, lucide.Copy, 14).Clicked() {
					p.workspace.copyText(session)
				}
			})
		})
	})
}

// consulPrefix is a field for the beginning of keys, which offers the ones there are.
type consulPrefix struct {
	field redisNameField
	asked string
	names []string
}

func (f *consulPrefix) begin(k *consulKeys, hint, text string) {
	f.asked, f.names = "", nil
	f.field = redisNameField{hint: hint, names: func() []string {
		query := strings.TrimSpace(f.field.text())
		if f.field.focused && query != f.asked {
			f.asked = query
			f.ask(k, query)
		}
		return f.names
	}}
	f.field.field.SetText(text)
}

// ask reads what begins like the text once the user stops typing.
func (f *consulPrefix) ask(k *consulKeys, query string) {
	w, id := k.page.workspace, k.id()
	if f.names = nil; query == "" {
		return
	}
	w.background.run(func() func() {
		time.Sleep(300 * time.Millisecond)
		return func() {
			if f.asked != query {
				return
			}
			w.background.run(func() func() {
				listing, err := w.core.listKeys(id, query, "", "", 8)
				return func() {
					if f.asked == query && err == nil {
						f.names = nil
						for i := range listing.Keys {
							f.names = append(f.names, listing.Keys[i].Key)
						}
					}
				}
			})
		}
	})
}

func (f *consulPrefix) text() string { return strings.TrimSpace(f.field.text()) }

// consulExport asks which keys go into a file.
type consulExport struct {
	open, busy bool
	prefix     consulPrefix
}

func (e *consulExport) begin(k *consulKeys) {
	e.open = true
	e.prefix.begin(k, "Leave empty for all accessible keys", "")
}

func (e *consulExport) declare(k *consulKeys) {
	if !e.open {
		return
	}
	ui.Key("consul export")
	agreed, left := nacosForm("Export prefix", "", "Export", 512, e.busy, "", func() {
		ui.Text(tr("Prefix")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Row().FillWidth().Children(func() { e.prefix.field.declare(k.page.workspace, e.busy) })
		hint(tr("Exports include the current scope and preserve the key metadata needed for safe import."))
	})
	if left {
		e.open = false
	}
	if agreed {
		ui.After(func() { k.save(e.prefix.text()) })
	}
}

// save writes what is below a prefix to a file that Consul of this and the web client read.
func (k *consulKeys) save(prefix string) {
	w, e := k.page.workspace, &k.export
	name := strings.Trim(strings.ReplaceAll(strings.Trim(prefix, "/"), "/", "-"), "-")
	path, ok := k.pickFile("dbx-consul-" + firstText(name, "root") + "-" + time.Now().Format("20060102150405") + ".json")
	if !ok {
		return
	}
	e.busy = true
	w.background.run(func() func() {
		bundle, err := callConsul[json.RawMessage](w.core, "export", k.id(), map[string]any{"path": prefix, "kind": "prefix"})
		if err == nil {
			err = writeJSON(path, bundle)
		}
		return func() {
			if e.busy = false; err != nil {
				w.reportOperation(err)
				return
			}
			e.open = false
			w.toaster.Show(trf("Exported %d keys", len(consulEntries(bundle))), "", ui.ToastSuccess)
		}
	})
}

func (k *consulKeys) pickFile(name string) (path string, ok bool) {
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: name, DefaultExtension: "json"})
	_, ok = k.page.workspace.picked([]string{path}, err)
	return path, ok && path != ""
}

// writeJSON writes a file that only the user can read: it has values of the keys.
func writeJSON(path string, value any) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

func consulEntries(bundle json.RawMessage) []struct{} {
	var read struct {
		Entries []struct{} `json:"entries"`
	}
	_ = json.Unmarshal(bundle, &read)
	return read.Entries
}
