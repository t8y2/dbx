package main

import (
	"cmp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mongoPath is a field to choose, after the one it is in; see filterFields of the script.
type mongoPath struct {
	Path       string `json:"path"`
	Label      string `json:"label"`
	Shown      string `json:"shown"` // with what it is in
	Kind       string `json:"kind"`
	Selectable bool   `json:"selectable"`
	Depth      int    `json:"depth"`

	Type    string   `json:"type"` // of a field of an index
	Queries []string `json:"queries"`
}

// mongoPaths are the fields of the documents of a page.
type mongoPaths struct {
	all  []mongoPath
	of   *mongoDocuments
	open map[string]bool // whose fields show
}

// names are those to choose from.
func (p *mongoPaths) names() []string {
	var names []string
	for _, path := range p.all {
		if path.Selectable {
			names = append(names, path.Path)
		}
	}
	return names
}

func (p *mongoPaths) shown(name string) string {
	if i := slices.IndexFunc(p.all, func(path mongoPath) bool { return path.Path == name }); i >= 0 {
		if p.all[i].Type != "" {
			return name + " (" + p.all[i].Type + ")"
		}
		return cmp.Or(p.all[i].Shown, name)
	}
	return name
}

// rows are the fields of the tree that show, or those that a search finds.
func (p *mongoPaths) rows(search string) []mongoPath {
	var rows []mongoPath
	closed := -1 // the depth of the field whose fields do not show
	for _, path := range p.all {
		if search != "" {
			if strings.Contains(strings.ToLower(path.Path+"\n"+path.Shown), search) {
				path.Depth, path.Label = 0, path.Shown
				rows = append(rows, path)
			}
			continue
		}
		if closed >= 0 && path.Depth > closed {
			continue
		}
		if closed = -1; !p.open[path.Path] {
			closed = path.Depth
		}
		rows = append(rows, path)
	}
	return rows
}

// parent reports whether the field has others in it.
func (p *mongoPaths) parent(name string) bool {
	i := slices.IndexFunc(p.all, func(path mongoPath) bool { return path.Path == name })
	return i >= 0 && i+1 < len(p.all) && p.all[i+1].Depth > p.all[i].Depth
}

// choice is the button for a field with the tree behind it.
func (p *mongoPaths) choice(l *lists, name, chosen, hint string, width float32, enabled bool, choose func(path string)) ui.Box {
	shown := ""
	if chosen != "" {
		shown = p.shown(chosen)
	}
	return l.choice(name, "Column", shown, hint, width, enabled, ui.PopoverSpec{Width: 288, Align: ui.Start, NoPadding: true}, func() {
		ui.Row().FillWidth().PadX(8).PadY(6).Background(muted.WithAlpha(0.4 * muted.Alpha)).DrawOver(drawLowerEdge).Children(func() {
			ui.Text(tr("Column")).FontSize(12).Weight(gfx.WeightMedium)
		})
		var field ui.Box
		ui.Row().FillWidth().Pad(8).DrawOver(drawLowerEdge).Children(func() {
			field = ui.TextField(&l.query, tr("Search columns..."), tr("Search columns...")).Icon(lucide.Search).FillWidth().Height(28).FontSize(12).AutoFocus()
		})
		search := strings.ToLower(strings.TrimSpace(l.query.Text()))
		rows := p.rows(search)
		ui.Scroll().FillWidth().MaxHeight(288).PadY(4).Children(func() {
			for _, path := range rows {
				ui.Key(path.Path)
				if p.declareRow(path, search == "" && p.parent(path.Path), path.Path == chosen) {
					l.open = ""
					choose(path.Path)
				}
			}
			if len(rows) == 0 {
				ui.Row().FillWidth().PadY(24).Justify(ui.Center).Children(func() { smallText(tr("No matches")) })
			}
		})
		if i := slices.IndexFunc(rows, func(path mongoPath) bool { return path.Selectable }); field.Submitted() && i >= 0 {
			l.open = ""
			choose(rows[i].Path)
		}
	})
}

// declareRow reports that the field was chosen.
func (p *mongoPaths) declareRow(path mongoPath, parent, chosen bool) (picked bool) {
	ui.Row().FillWidth().PadX(6).Gap(4).Items(ui.Center).Children(func() {
		ui.Slot().Width(float32(path.Depth) * 14).Shrink(0)
		if parent {
			icon := lucide.ChevronRight
			if p.open[path.Path] {
				icon = lucide.ChevronDown
			}
			arrow := ui.ButtonBase(trf("Fields of %s", path.Label)).Size(20, 28).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(accent))
			arrow.Children(func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) })
			if arrow.Clicked() {
				if p.open == nil {
					p.open = map[string]bool{}
				}
				p.open[path.Path] = !p.open[path.Path]
				ui.Canvas().RequestFrame()
			}
		} else {
			ui.Slot().Size(20, 28).Shrink(0)
		}
		item := ui.ButtonBase(path.Shown).Basis(0).Grow(1).MinWidth(0).Height(28).PadX(6).Gap(6).Radius(4).Items(ui.Center).Justify(ui.Start).Disabled(!path.Selectable)
		if chosen {
			item.Background(accent)
		} else if path.Selectable {
			item.Hover(ui.Look{}.Background(accent))
		}
		item.Children(func() {
			ui.Text(path.Label).FontSize(12).Mono().Color(faint(ink, path.Selectable)).Ellipsis().Basis(0).Grow(1)
			if path.Type != "" && path.Selectable {
				ui.Text("(" + path.Type + ")").FontSize(10).Color(mutedInk).Shrink(0)
			}
			if path.Kind != "scalar" {
				ui.Row().Height(18).PadX(4).Radius(4).Border(1, hairline).Items(ui.Center).Shrink(0).Children(func() {
					ui.Text(strings.ReplaceAll(path.Kind, "-", " ")).FontSize(10).Color(mutedInk)
				})
			}
		})
		picked = item.Clicked()
	})
	return picked
}

// documentBuilders write the conditions of a page of documents from rules, and take the
// rules from what is typed there.
type documentBuilders struct {
	page    *documentsPage
	paths   mongoPaths
	filter  mongoFilter
	typed   string // the filter that is no rule, which the rules are added to
	written string // what they made of it
	count   int

	sort     bool // the builder of the sort is open
	orders   []*sortRule
	lists    lists
	made     int
	ordering string // the sort the rules are of
	asks     int
}

// learn has the fields of the documents on screen.
func (b *documentBuilders) learn() {
	shown := b.page.shown
	if shown == nil || b.paths.of == shown {
		return
	}
	b.paths.of = shown
	w := b.page.workspace
	method, request := "mongo.filterFields", any(shown.Source)
	if b.page.elastic() || b.page.store() == solrStore {
		method, request = "elastic.fields", map[string]any{"names": shown.Columns, "types": b.page.fieldTypes()}
	}
	w.background.run(func() func() {
		var paths []mongoPath
		err := w.core.call(method, request, &paths)
		return func() {
			if err == nil && len(paths) > 0 && b.paths.of == shown {
				b.paths.all = paths
			}
		}
	})
}

// ask calls the script for a builder that is still open when it replies.
func ask[T any](b *documentBuilders, method string, request any, open *bool, take func(reply T)) {
	b.asks++
	asks, w := b.asks, b.page.workspace
	w.background.run(func() func() {
		var reply T
		err := w.core.call(method, request, &reply)
		return func() {
			if b.asks != asks || !*open {
				return
			}
			w.report(err)
			take(reply)
		}
	})
}

// beginFilter takes the rules from the filter unless it is still what they made.
func (b *documentBuilders) beginFilter() {
	text, f := b.page.find.text(), &b.filter
	if text == b.written && len(f.rules) > 0 {
		return
	}
	f.rules, f.problem = nil, ""
	ask(b, "mongo.filterRules", map[string]string{"filter": text, "kind": b.page.store()}, &f.open, func(rules []mongoRule) {
		b.written, b.typed = text, ""
		if rules == nil {
			b.typed = text
		}
		f.restore(rules, nil)
		if len(f.rules) == 0 {
			f.add(b.first())
		}
	})
}

func (b *documentBuilders) first() string {
	if names := b.paths.names(); len(names) > 0 {
		return names[0]
	}
	return ""
}

func (b *documentBuilders) applyFilter() {
	request := map[string]any{"typed": b.typed, "rules": b.filter.kept(), "source": b.page.shown.Source, "kind": b.page.store()}
	ask(b, "mongo.filterOf", request, &b.filter.open, func(reply struct{ Filter, Problem string }) {
		if b.filter.problem = reply.Problem; reply.Problem != "" {
			return
		}
		b.filter.open, b.written = false, reply.Filter
		b.page.find.set(reply.Filter)
		b.page.filters = true
		b.page.apply()
	})
}

func (b *documentBuilders) declareFilter() {
	b.learn()
	p, f := b.page, &b.filter
	f.plain = p.store() == dynamoStore
	if p.elastic() {
		p.index.rules.declare(p)
		return
	}
	count := 0
	if p.query.Filters && !p.find.blank() && p.find.text() == b.written && b.typed != b.written {
		count = 1
	}
	button := builderButton("Filter", lucide.Funnel, count, false).Disabled(p.shown == nil)
	if button.Clicked() {
		if f.open = !f.open; f.open {
			b.beginFilter()
		}
	}
	f.lists.font = 12
	ui.Popover(button, &f.open, ui.PopoverSpec{Width: 468, Align: ui.Start, Offset: 4, Padding: 12, Instant: true}, func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			f.declareDocuments(b)
		})
	})
}

var mongoValueTypes = words{
	{"auto", "Auto"}, {"string", "String"}, {"number", "Number"}, {"boolean", "Boolean"}, {"object-id", "ObjectId"}, {"date", "Date"},
	{"int32", "Int32"}, {"int64", "Int64"}, {"decimal128", "Decimal128"}, {"json", "JSON"},
}

// declareDocuments is the builder over documents, whose values have types.
func (f *mongoFilter) declareDocuments(b *documentBuilders) {
	builderHeading("Filter", "Clear Filter", func() {
		f.rules, f.open, b.typed, b.written = nil, false, "", ""
		b.page.find.set("{}")
		b.page.apply()
	})
	f.take = b.applyFilter
	f.next = func() {
		f.add(b.first())
		f.lists.query.SetText("")
		f.lists.open = "field" + strconv.Itoa(f.made)
	}
	f.declareList(func(rule *mongoRule) bool { return f.declareDocumentRule(b, rule) }, 20)
	if f.problem != "" {
		ui.Wrap(scriptText(f.problem)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	}
	added, reset, applied := builderFooter("Add rule", "Reset rules", "Apply Filter", true)
	if added {
		f.add(b.first())
	}
	if reset {
		f.rules, f.problem = nil, ""
		f.add(b.first())
	}
	if applied {
		ui.After(b.applyFilter)
	}
}

func (f *mongoFilter) declareDocumentRule(b *documentBuilders, rule *mongoRule) (removed bool) {
	name := func(part string) string { return part + strconv.Itoa(rule.number) }
	ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		b.paths.choice(&f.lists, name("field"), rule.Field, "Column", 106, true, func(path string) {
			if path != rule.Field {
				rule.Type = "auto"
			}
			rule.Field, f.focus = path, rule.number
		}).Height(ruleHeight)
		f.declareMode(rule, name("mode"), 96)
		label := ""
		for _, option := range mongoValueTypes {
			if option.value == rule.Type {
				label = option.text
			}
		}
		if b.page.mongo() {
			f.lists.choice(name("type"), "Value type", tr(label), "", 88, !rule.takesNothing(), ui.PopoverSpec{Width: 150, Align: ui.Start, Padding: 4}, func() {
				for _, option := range mongoValueTypes {
					ui.Key(option.value)
					if f.lists.listItem(tr(option.text), ink, option.value == rule.Type) {
						rule.Type, f.focus = option.value, rule.number
					}
				}
			}).Height(ruleHeight)
		}
		f.declareValues(rule)
		removed = ruleRemover(lucide.X, len(f.rules) > 1).Clicked()
	})
	return removed
}

// beginSort takes the rules from the sort.
func (b *documentBuilders) beginSort() {
	text := b.page.order.text()
	if text == b.ordering && len(b.orders) > 0 {
		return
	}
	b.orders = nil
	ask(b, "mongo.sortRules", map[string]string{"sort": text}, &b.sort, func(rules []struct {
		Column    string `json:"columnName"`
		Direction string `json:"direction"`
	}) {
		b.ordering = text
		for _, rule := range rules {
			b.addOrder(rule.Column, rule.Direction == "desc")
		}
		if len(b.orders) == 0 {
			b.addOrder("", false)
		}
	})
}

func (b *documentBuilders) addOrder(column string, descending bool) {
	b.made++
	b.orders = append(b.orders, &sortRule{column: column, descending: descending, number: b.made})
}

func (b *documentBuilders) applySort() {
	type rule struct {
		Column    string `json:"columnName"`
		Direction string `json:"direction"`
		Disabled  bool   `json:"disabled"`
	}
	rules := []rule{}
	for _, order := range b.orders {
		direction := "asc"
		if order.descending {
			direction = "desc"
		}
		rules = append(rules, rule{order.column, direction, order.off})
	}
	ask(b, "mongo.sortOf", map[string]any{"rules": rules}, &b.sort, func(text *string) {
		if text == nil || *text == "{}" {
			b.page.workspace.toast(tr("Select a field for every enabled sort rule."))
			return
		}
		b.sort, b.ordering = false, *text
		b.page.order.set(*text)
		b.page.apply()
	})
}

func (b *documentBuilders) declareSort() {
	p := b.page
	button := builderButton("Sort", ArrowUpDown, 0, false).Disabled(p.shown == nil)
	if button.Clicked() {
		if b.sort = !b.sort; b.sort {
			b.beginSort()
		}
	}
	b.lists.font = 12
	// The web client's builder is narrower than its popover.
	ui.Popover(button, &b.sort, ui.PopoverSpec{Width: 640, Align: ui.Start, Offset: 4, Padding: 12, Instant: true, Radius: 6}, func() {
		ui.Column().Width(480).Gap(8).Children(func() {
			builderHeading("Sort", "Clear Sort", func() {
				b.orders, b.sort, b.ordering = nil, false, ""
				p.order.set("{}")
				p.apply()
			})
			reset, applied := declareSortRules(&b.lists, &b.orders, func() { b.addOrder("", false) }, func(rule *sortRule, name string) {
				b.paths.choice(&b.lists, name, rule.column, "Select a field", 252, !rule.off, func(path string) { rule.column = path })
			}, b.applySort)
			if reset {
				b.orders = nil
				b.addOrder("", false)
			}
			if applied {
				ui.After(b.applySort)
			}
		})
	})
}
