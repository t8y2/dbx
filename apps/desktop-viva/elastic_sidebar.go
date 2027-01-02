package main

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The indices of an Elasticsearch server are below its connection: there are no databases.

// elasticPlace is the database the web client says they are in.
const elasticPlace = "default"

func (o *treeObject) isSearchIndex() bool { return o.TableType == "SEARCH_INDEX" }

// indicesFilter narrows the indices of a connection by their names.
type indicesFilter struct {
	node  *treeNode
	field ui.Field
	query string
}

func (s *sidebar) indicesFilter(root *treeNode) *indicesFilter {
	id := root.at.ConnectionID
	filter := s.indices[id]
	if filter == nil {
		if s.indices == nil {
			s.indices = map[string]*indicesFilter{}
		}
		filter = &indicesFilter{node: &treeNode{kind: indexFilterNode, label: "Search indexes in this connection...", at: root.at, loaded: true}}
		s.contents.number([]*treeNode{filter.node})
		s.indices[id] = filter
	}
	return filter
}

// indicesBelow are the rows in a connection: the field, and the indices it finds.
func (s *sidebar) indicesBelow(root *treeNode) []*treeNode {
	filter := s.indicesFilter(root)
	rows := slices.DeleteFunc(slices.Clone(s.pinnedFirst(root)), func(n *treeNode) bool {
		found := func(name string) bool { return strings.Contains(strings.ToLower(name), filter.query) }
		return n.object.isSearchIndex() && !found(n.label) && !slices.ContainsFunc(n.object.Aliases, found)
	})
	if !root.loaded {
		return rows
	}
	return slices.Insert(rows, 0, filter.node)
}

func (s *sidebar) declareIndexFilter(n *treeNode) {
	filter := s.indices[n.at.ConnectionID]
	box := ui.Row().Basis(0).Grow(1).MinWidth(0).Height(24).Radius(4).Border(1, fieldLine).Background(paper).PadX(8).Gap(8).Items(ui.Center)
	box.Children(func() {
		ui.Icon(lucide.Search).Size(12, 12).Shrink(0).Color(mutedInk)
		input := ui.TextFieldBase(&filter.field, tr(n.label), tr(n.label), ui.SelectAllOnFocus()).Basis(0).Grow(1).MinWidth(0).FillHeight().FontSize(12).PlaceholderColor(mutedInk)
		if input.State().Focused {
			box.Border(1, ring).Ring(1, ring.WithAlpha(0.5))
		}
		if filter.field.Text() != "" {
			clearing := ui.ButtonBase(tr("Clear index search")).Size(16, 16).Shrink(0).MarginRight(-3).Radius(4).Center().Hover(ui.Look{}.Background(muted))
			clearing.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
			if clearing.Clicked() {
				filter.field.SetText("")
				input.RequestFocus()
			}
		}
	})
	if query := strings.ToLower(strings.TrimSpace(filter.field.Text())); query != filter.query {
		filter.query, s.stale = query, true
		ui.Canvas().RequestFrame()
	}
}

var requestName = regexp.MustCompile(`^[\p{L}\p{N}][\p{L}\p{N}._-]*$`)

// namesOneIndex reports whether a request can be written for an index by its name: no
// pattern, no hidden index and nothing a URL has its own meaning for.
func namesOneIndex(name string) bool {
	return requestName.MatchString(name) && name == strings.ToLower(name) && len(name) <= 255
}

// isIndexPattern reports whether a row stands for all indices a pattern finds, which no name
// of an index looks like.
func isIndexPattern(name string) bool { return strings.ContainsAny(name, "*?") }

// indexMatches reports whether a pattern, or a name, is for an index.
func indexMatches(pattern, index string) bool {
	quoted := strings.NewReplacer(`\*`, `.*`, `\?`, `.`).Replace(regexp.QuoteMeta(pattern))
	matches, err := regexp.MatchString(`(?s)^`+quoted+`$`, index)
	return err == nil && matches
}

// declareElasticMenu is the menu of an index, as SidebarTreeRuntimeHost.vue has it. It
// reports whether the node is one.
func (s *sidebar) declareElasticMenu(row ui.Box, n *treeNode) bool {
	if n.kind == indexFilterNode {
		return true
	}
	if n.kind != objectNode || !n.object.isSearchIndex() {
		return false
	}
	w := s.workspace
	writes := !w.readOnlyNow(n.at.ConnectionID)
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(name string, icon gfx.Icon, act func()) ui.MenuItem {
			item := menu.Item(tr(name)).Icon(icon)
			if item.Clicked() {
				ui.After(act)
			}
			return item
		}
		s.pinItem(menu, n)
		item("Copy Name", lucide.Copy, func() { _ = app.SetClipboardText(n.copyName()) }).Keys(ui.Primary, "c")
		if w.databaseType(n.at) == meiliStore {
			return
		}
		menu.Separator()
		item("View Data", lucide.TableProperties, func() { s.openData(n, false) })
		if len(n.object.Aliases) > 0 {
			menu.Sub(tr("View Data by Alias"), func(aliases *ui.MenuItems) {
				aliases.RowHeight(24)
				aliases.FontSize(13)
				for _, alias := range n.object.Aliases {
					if aliases.Item(alias).Icon(lucide.TableProperties).Clicked() {
						ui.After(func() { w.openAlias(n.at, alias) })
					}
				}
			}).Icon(lucide.TableProperties)
		}
		showKeys(item("New Query", lucide.FilePlus2, func() { s.newQuery(n) }), "newQuery")
		if !speaksElastic(w.databaseType(n.at)) {
			return
		}
		menu.Separator()
		item("View Mapping", lucide.Braces, func() { w.elastic.facts.ask(w, n.request(), indexMapping) })
		item("View Index Settings", lucide.Settings2, func() { w.elastic.facts.ask(w, n.request(), indexSettings) })
		item("View Index Stats", lucide.ChartColumn, func() { w.elastic.facts.ask(w, n.request(), indexStats) })
		menu.Separator()
		if writes {
			item("Clear Index Data", lucide.Eraser, func() { w.clearIndex(n.request()) }).Destructive()
			if w.databaseType(n.at) == "elasticsearch" && namesOneIndex(n.label) {
				item("Generate delete index request", lucide.Trash2, func() {
					request := fmt.Sprintf("DELETE /%s", n.label)
					w.openQuery(request, n.at, request)
				}).Destructive()
			}
		}
	})
	return true
}

// openAlias reads what an alias stands for, with the filter and the routing it has.
func (w *workspace) openAlias(at target, alias string) {
	sql := fmt.Sprintf(`SELECT * FROM "%s"`, strings.ReplaceAll(alias, `"`, `""`))
	w.openQuery(alias, at, sql).execute(sql)
}

// clearedIndex is how far a request to delete all documents came.
type clearedIndex struct {
	Total     int      `json:"total"`
	Deleted   int      `json:"deleted"`
	Conflicts int      `json:"versionConflicts"`
	TimedOut  bool     `json:"timedOut"`
	Failures  []string `json:"failures"`
}

// partly reports whether documents are left, which the server does not call an error.
func (c *clearedIndex) partly() bool {
	return c.TimedOut || len(c.Failures) > 0 || c.Conflicts > 0 || c.Deleted < c.Total
}

func (w *workspace) clearIndex(index objectRequest) {
	question := mongoQuestion{
		title: "Clear Index Data", action: "Clear Data", language: "elasticsearch",
		message: trf("This deletes every document in index %s. The mapping, settings, and aliases are kept. Continue?", index.Name),
		detail:  "Documents are removed with _delete_by_query; the index itself is not dropped.",
		shell:   "POST /" + index.Name + "/_delete_by_query?conflicts=proceed&refresh=true\n" + `{ "query": { "match_all": {} } }`,
	}
	if isIndexPattern(index.Name) {
		question.typed = index.Name
		question.message = trf("%s is a grouped pattern, not one index. This deletes every document in every index it matches. Mappings, settings, and aliases are kept. Continue?", index.Name)
	}
	question.agreed = func() {
		w.guardMongo(index.target, fromSidebar, question.shell, func() {
			w.background.run(func() func() {
				var cleared clearedIndex
				err := w.core.call("elastic.clear", index, &cleared)
				return func() {
					switch {
					case err != nil:
						w.reportOperation(err)
						return
					case cleared.partly():
						w.toaster.Show(trf("Cleared %s partially: %d of %d documents deleted. Check conflicts or shard failures and run it again.", index.Name, cleared.Deleted, cleared.Total), "", ui.ToastError)
					default:
						w.toast(trf("Cleared %s: %d documents deleted", index.Name, cleared.Deleted))
					}
					for _, tab := range w.tabs {
						if page, ok := tab.(*documentsPage); ok && page.object.ConnectionID == index.ConnectionID && indexMatches(index.Name, page.object.Name) {
							page.refresh()
						}
					}
				}
			})
		})
	}
	w.mongo.question.ask(question)
}
