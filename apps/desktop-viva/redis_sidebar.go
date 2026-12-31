package main

import (
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var redisDatabaseInk = gfx.RGB(255, 100, 103) // red-400

// redisLabel is a database as the tree and its tab name it.
func redisLabel(database string, aliases map[string]string) string {
	label := "db" + database
	if alias := strings.TrimSpace(aliases[database]); alias != "" {
		label += " · " + alias
	}
	return label
}

// redisNodes are the databases of a connection, which labelRedis gives their aliases.
func redisNodes(at target, databases []redisDatabase) []*treeNode {
	nodes := make([]*treeNode, len(databases))
	for i, database := range databases {
		at.Database = strconv.Itoa(database.DB)
		nodes[i] = &treeNode{kind: redisNode, at: at, keys: database.Keys}
		nodes[i].relabel(nil)
	}
	return nodes
}

// relabel names the node of a Redis database, with how many keys it has.
func (n *treeNode) relabel(aliases map[string]string) {
	n.label = redisLabel(n.at.Database, aliases)
	if n.keys != nil {
		n.label += fmt.Sprintf(" (%d)", *n.keys)
	}
}

// labelRedis puts the aliases of its databases on what was loaded into a connection.
func (t *sidebarTree) labelRedis(root *treeNode) {
	i := slices.IndexFunc(t.known, func(c connection) bool { return c.ID == root.at.ConnectionID })
	if root.kind != connectionNode || i < 0 || t.known[i].Redis == "" {
		return
	}
	aliases := t.known[i].redisLook().Aliases
	for _, n := range root.children {
		n.relabel(aliases)
	}
}

// redisCount shows a new number of keys of a database in the tree. change is added to the
// number that is there when total is nil.
func (s *sidebar) redisCount(at redisPlace, total *uint64, change int) {
	root := s.connectionRoot(at.ConnectionID)
	connection := s.workspace.connection(at.ConnectionID)
	if root == nil || connection == nil {
		return
	}
	n := root.find(redisNode, strconv.Itoa(at.DB))
	if n == nil {
		return
	}
	switch {
	case total != nil:
		n.keys = total
	case n.keys != nil:
		keys := uint64(max(int(*n.keys)+change, 0))
		n.keys = &keys
	}
	n.relabel(connection.redisLook().Aliases)
	s.stale = true
}

// refreshRedisCounts reads the numbers of keys of a connection again. That they could not
// be read is not worth a word.
func (w *workspace) refreshRedisCounts(connectionID string) {
	w.background.run(func() func() {
		databases, err := w.core.redisDatabases(connectionID)
		return func() {
			if err != nil {
				return
			}
			for _, database := range databases {
				w.sidebar.redisCount(redisPlace{connectionID, database.DB}, database.Keys, 0)
			}
		}
	})
}

// declareRedisMenu is the menu of a Redis database.
func (s *sidebar) declareRedisMenu(row ui.Box, n *treeNode) {
	w := s.workspace
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		if menu.Item(tr("Browse Keys")).Icon(lucide.KeyRound).Clicked() {
			ui.After(func() { w.openRedis(n.at) })
		}
		if menu.Item(tr("Refresh")).Icon(lucide.RefreshCw).Keys(0, "f5").Clicked() {
			ui.After(func() { s.refresh(n) })
		}
		if menu.Item(tr("New Query")).Icon(lucide.FilePlus2).Clicked() {
			ui.After(func() { s.newQuery(n) })
		}
		if connection := w.connection(n.at.ConnectionID); connection != nil {
			label, database := "Set as Default Database", n.at.Database
			if connection.Database == database {
				label, database = "Clear Default Database", ""
			}
			if menu.Item(tr(label)).Icon(lucide.Database).Clicked() {
				ui.After(func() {
					w.saveRedisLook(n.at.ConnectionID, map[string]any{"database": database}, func(err error) { w.report(err) })
				})
			}
		}
		menu.Separator()
		if menu.Item(tr("Set Database Alias")).Icon(lucide.Pencil).Clicked() {
			ui.After(func() { w.redis.alias.begin(w, n.at) })
		}
		menu.Separator()
		if menu.Item(tr("Clear current DB")).Icon(lucide.Eraser).Destructive().Clicked() {
			ui.After(func() { w.askFlushRedis(n.at) })
		}
	})
}

func (w *workspace) askFlushRedis(at target) {
	commands := "SELECT " + at.Database + "\nFLUSHDB"
	if connection := w.connection(at.ConnectionID); connection != nil && connection.redisLook().Mode == clusterRedis {
		commands = "FLUSHDB" // a cluster has no SELECT
	}
	w.askRedis(at, fromSidebar, redisQuestion{
		title: "Clear current DB", message: "This will delete every key in the current Redis database and cannot be undone. Continue?",
		details: trf("Target: Redis db%s\nScope: all keys in the current DB", at.Database), commands: commands, action: "Clear DB",
		proceed: func() {
			place := redisPlaceOf(at)
			w.background.run(func() func() {
				err := w.core.flushRedis(place)
				return func() {
					if err != nil {
						w.reportOperation(err)
						return
					}
					w.sidebar.redisCount(place, new(uint64), 0)
					w.redisFlushed(at)
					w.toast(trf("Redis db%d cleared", place.DB))
				}
			})
		},
	})
}

// aliasDialog gives a database a name, which only this client shows.
type aliasDialog struct {
	open   bool
	saving bool
	at     target
	name   string
}

func (d *aliasDialog) begin(w *workspace, at target) {
	if connection := w.connection(at.ConnectionID); connection != nil {
		*d = aliasDialog{open: true, at: at, name: connection.redisLook().Aliases[at.Database]}
	}
}

func (d *aliasDialog) save(w *workspace, name string) {
	connection := w.connection(d.at.ConnectionID)
	if connection == nil || d.saving {
		return
	}
	aliases := maps.Clone(connection.redisLook().Aliases)
	if aliases == nil {
		aliases = map[string]string{}
	}
	at, name := d.at, strings.TrimSpace(name)
	message := trf("Alias for db%s set to %s", at.Database, name)
	if aliases[at.Database] = name; name == "" {
		delete(aliases, at.Database)
		message = trf("Alias for db%s cleared", at.Database)
	}
	d.saving = true
	w.saveRedisLook(at.ConnectionID, map[string]any{"redis_database_aliases": aliases}, func(err error) {
		d.saving = false
		if err != nil {
			w.reportOperation(err)
			return
		}
		d.open = false
		w.sidebar.redisCount(redisPlaceOf(at), nil, 0)
		numberTabs(w.tabs)
		w.toast(message)
	})
}

func (d *aliasDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	cancelled, cleared, saved := false, false, false
	dismissed, closed := dialog{title: trf("Alias for db%s", d.at.Database), width: 420, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			field := ui.TextField(&d.name, tr("Alias"), tr("e.g. orders, cache, development")).FillWidth().AutoFocus()
			saved = field.Submitted()
			hint(tr("The alias is for display and search only. Redis commands continue to use the numeric database index."))
		})
	}, func() {
		ui.Spacer()
		cleared = enabled(textButton("Clear Alias", outlineButton, nil), !d.saving).Clicked()
		cancelled = enabled(textButton("Cancel", outlineButton, nil), !d.saving).Clicked()
		saved = enabled(textButton("Save", primaryButton, nil), !d.saving && strings.TrimSpace(d.name) != "").Clicked() || saved
	})
	switch {
	case cleared:
		ui.After(func() { d.save(w, "") })
	case saved && strings.TrimSpace(d.name) != "":
		ui.After(func() { d.save(w, d.name) })
	case cancelled || dismissed || closed:
		d.open = false
	}
}
