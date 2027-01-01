package main

import (
	"cmp"
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var nacosPageSizes = []int{20, 50, 100, 200, 500}

// nacosConfigs is the list of the configurations of a namespace.
type nacosConfigs struct {
	console     *nacosConsole
	dataID      ui.Field
	group       ui.Field
	application ui.Field
	seeking     bool // the search takes the keyboard in the next paint

	page, size int
	total      int
	items      []nacosConfig
	narrowed   bool // the list is that of a search
	loading    bool
	failure    string
	loads      int
	formats    map[nacosConfigKey]string // of the configurations the list has none for
	picked     map[nacosConfigKey]bool   // for work with many, by identity

	table   browserTable
	columns columnChoice
	open    bool // the list of the columns
}

// The columns of the list. The first is the Data ID, under the name of a browser's first.
const (
	nacosGroupColumn       objectColumn = "group"
	nacosApplicationColumn objectColumn = "application"
	nacosFormatColumn      objectColumn = "format"
)

func (c *nacosConfigs) init(p *nacosConsole) {
	c.console, c.page, c.size = p, 1, nacosPageSizes[0]
	if size := p.workspace.panes.layout.NacosPageSize; slices.Contains(nacosPageSizes, size) {
		c.size = size
	}
	c.group.SetText(p.look().Group)
	c.formats, c.picked = map[nacosConfigKey]string{}, map[nacosConfigKey]bool{}
	c.columns = p.workspace.columnChoice("nacos")
	c.table.checks = true
	c.table.widths = map[objectColumn]float32{objectNameColumn: 140}
}

// query is what the list is asked for.
func (c *nacosConfigs) query() nacosConfigQuery {
	text := func(field *ui.Field) string { return strings.TrimSpace(field.Text()) }
	return nacosConfigQuery{Namespace: c.console.at.Database, Group: text(&c.group), DataID: text(&c.dataID), AppName: text(&c.application), Contains: true}
}

func (c *nacosConfigs) load(page int) { c.loadThen(page, nil) }

// loadThen reads a page of the list and then calls then, if it is not nil.
func (c *nacosConfigs) loadThen(page int, then func()) {
	p, usual := c.console, c.console.look().Group
	query := c.query()
	// The group the connection is for is meant as a whole, one that is typed as a part.
	query.Contains, query.Page, query.Size = usual == "" || query.Group != usual, page, c.size
	c.loads++
	load := c.loads
	c.loading, c.failure, c.page = true, "", page
	askNacos(p.workspace, "configs", p.at.ConnectionID, query, func(found nacosPage[nacosConfig], err error) {
		if c.loads != load {
			return
		}
		if c.loading = false; err != nil {
			p.failed(err, func(message string) { c.failure = message }, func() { c.loadThen(page, then) })
			return
		}
		if last := pagesOf(found.Total, c.size); page > last {
			c.loadThen(last, then)
			return
		}
		c.items, c.total = found.Items, found.Total
		c.narrowed = query.DataID != "" || query.AppName != "" || query.Group != "" && query.Group != usual
		for i := range c.items {
			c.knowFormat(&c.items[i])
		}
		c.table.list.ScrollTo(0, ui.ListStart)
		if then != nil {
			then()
		}
	})
}

// knowFormat remembers the format of a configuration, or fills in the one that is known:
// some servers only tell it with the content.
func (c *nacosConfigs) knowFormat(item *nacosConfig) {
	key := item.identity()
	if format := item.format(); format != "" {
		c.formats[key], item.Format = format, format
	} else {
		item.Format = c.formats[key]
	}
}

// put shows a configuration as it is now, first in the list when it was not there.
func (c *nacosConfigs) put(item nacosConfig) {
	c.knowFormat(&item)
	i := slices.IndexFunc(c.items, func(known nacosConfig) bool { return known.identity() == item.identity() })
	if i >= 0 {
		c.items[i] = item
		return
	}
	c.items = slices.Insert(c.items, 0, item)
	c.total = max(c.total, len(c.items))
}

// format is the format of a configuration as it is called here, from its name when the
// server tells none.
func (n *nacosConfig) format() string { return cmp.Or(normalFormat(n.Format), formatOfName(n.DataID)) }

func normalFormat(format string) string {
	switch format = strings.ToLower(strings.TrimSpace(format)); format {
	case "txt":
		return "text"
	case "yml":
		return "yaml"
	case "props":
		return "properties"
	}
	return format
}

func formatOfName(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	ending := normalFormat(name[strings.LastIndexByte(name, '.')+1:])
	if slices.Contains(nacosFormats, ending) {
		return ending
	}
	return ""
}

var nacosFormats = []string{"text", "json", "xml", "yaml", "html", "properties", "toml"}

func formatLabel(format string) string {
	switch format {
	case "":
		return "-"
	case "properties":
		return tr("Properties")
	}
	return strings.ToUpper(format)
}

// pins are the configurations the user keeps at the top of the list of a namespace.
func (c *nacosConfigs) pins() []nacosConfigKey {
	return c.console.workspace.panes.layout.NacosPins[c.pinsKey()]
}

func (c *nacosConfigs) pinsKey() string {
	return c.console.at.ConnectionID + "/" + publicNamespace(c.console.at.Database)
}

func (c *nacosConfigs) pin(key nacosConfigKey, pinned bool) {
	pins := slices.DeleteFunc(slices.Clone(c.pins()), func(other nacosConfigKey) bool { return other == key })
	if pinned {
		pins = append(pins, key)
	}
	c.console.workspace.keepLayout(func(l *layout) {
		all := maps.Clone(l.NacosPins) // the one before can be on its way to the file
		if all == nil {
			all = map[string][]nacosConfigKey{}
		}
		if all[c.pinsKey()] = pins; len(pins) == 0 {
			delete(all, c.pinsKey())
		}
		l.NacosPins = all
	})
}

// ordered are the configurations of the page with the pinned ones first, and the pinned
// ones that are on another page.
func (c *nacosConfigs) ordered() (items []*nacosConfig, elsewhere []nacosConfigKey) {
	pins := c.pins()
	for _, pinned := range []bool{true, false} {
		for i := range c.items {
			if slices.Contains(pins, c.items[i].identity()) == pinned {
				items = append(items, &c.items[i])
			}
		}
	}
	if c.narrowed {
		return items, nil
	}
	for _, key := range pins {
		if !slices.ContainsFunc(c.items, func(item nacosConfig) bool { return item.identity() == key }) {
			elsewhere = append(elsewhere, key)
		}
	}
	return items, elsewhere
}

// pickedKeys are the configurations that were picked, as the server names them.
func (c *nacosConfigs) pickedKeys() []nacosConfigKey {
	keys := slices.Collect(maps.Keys(c.picked))
	slices.SortFunc(keys, func(a, b nacosConfigKey) int {
		return cmp.Or(cmp.Compare(a.Group, b.Group), cmp.Compare(a.DataID, b.DataID))
	})
	for i := range keys {
		keys[i].Namespace = c.console.at.Database
	}
	return keys
}

// deletePicked asks before it deletes the configurations that were picked, one by one: the
// servers do not agree on a request for many.
func (c *nacosConfigs) deletePicked() {
	p := c.console
	keys := c.pickedKeys()
	var lines []string
	for _, key := range keys {
		lines = append(lines, key.lines())
	}
	p.workspace.askNacosLoss(p.at, redisQuestion{
		title: "Delete selected Nacos configs", message: trf("Delete %d selected configs? This action cannot be undone.", len(keys)),
		details: strings.Join(lines, "\n\n"), action: "Batch delete",
		proceed: func() {
			p.editor.deleting = true
			w := p.workspace
			w.background.run(func() func() {
				var gone []nacosConfigKey
				var first error
				for _, key := range keys {
					if _, err := callNacos[done](w.core, "delete", p.at.ConnectionID, key); err == nil {
						gone = append(gone, key.identity())
					} else if first == nil {
						first = err
					}
				}
				return func() { c.deleted(gone, len(keys)-len(gone), first) }
			})
		},
	})
}

func (c *nacosConfigs) deleted(gone []nacosConfigKey, failed int, err error) {
	p := c.console
	p.editor.deleting = false
	for _, key := range gone {
		delete(c.picked, key)
		p.editor.gone(key)
	}
	failure := ""
	if err != nil {
		message := trf("Deleted %d configs; %d failed.", len(gone), failed)
		p.workspace.toast(message)
		failure = message + " " + err.Error()
	} else {
		p.workspace.toast(trf("Deleted %d configs", len(gone)))
	}
	if len(gone) == 0 {
		c.failure = failure
		return
	}
	c.loadThen(c.page, func() { c.failure = failure })
}

func (c *nacosConfigs) declare() {
	c.declareSearch()
	if c.failure != "" {
		ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).DrawOver(drawLowerEdge).Children(func() {
			ui.Wrap(c.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		})
	}
	items, elsewhere := c.ordered()
	c.declarePins(elsewhere)
	c.declareTable(items)
	c.declarePager()
}

func (c *nacosConfigs) declareSearch() {
	p := c.console
	ui.Row().FillWidth().Height(49).Shrink(0).PadX(8).PadBottom(1).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		for i, search := range []struct {
			field *ui.Field
			name  string
		}{{&c.dataID, "Data ID"}, {&c.group, "Group"}, {&c.application, "Application"}} {
			box := ui.TextField(search.field, tr(search.name), tr(search.name)).Basis(0).Grow(1).MinWidth(0).Height(32)
			if search.field.Text() != "" {
				box.Action(lucide.X, tr("Clear"))
				if box.ActionClicked() {
					search.field.SetText("")
					ui.After(func() { c.load(1) })
				}
			}
			if i == 0 && c.seeking {
				c.seeking = false
				box.RequestFocus()
			}
			if box.Submitted() {
				ui.After(func() { c.load(1) })
			}
		}
		if enabled(squareButton("Load", lucide.RefreshCw).Width(36), !c.loading).Clicked() {
			ui.After(func() { c.load(1) })
		}
		add := ui.ButtonBase(tr("New config")).Size(36, 32).Shrink(0).Radius(6).Background(primaryInk).Focus(focusLook()).Tooltip(tr("New config")).
			Children(func() { ui.Icon(lucide.Plus).Size(14, 14).Color(onPrimary) })
		if enabled(add, !p.readOnly()).Clicked() {
			ui.After(func() { p.editor.leaving(p.editor.begin) })
		}
	})
}

// declarePins are the pinned configurations that the page of the list does not have.
func (c *nacosConfigs) declarePins(keys []nacosConfigKey) {
	if len(keys) == 0 {
		return
	}
	p := c.console
	ui.Scroll().FillWidth().MaxHeight(144).Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.25)).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().FillWidth().PadX(8).PadY(6).Children(func() {
			ui.Text(tr("Pin")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).PadX(8).Height(20)
			for _, key := range keys {
				ui.Key(key.Group + "/" + key.DataID)
				line := ui.Row().FillWidth().Height(32).Shrink(0).Gap(4).Items(ui.Center).Radius(4)
				if p.editor.shows(key) {
					line.Background(accent)
				}
				line.Children(func() {
					row := ui.ButtonBase(key.DataID).Basis(0).Grow(1).MinWidth(0).FillHeight().PadX(8).Gap(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
					row.Children(func() {
						ui.Icon(lucide.Pin).Size(14, 14).Shrink(0).Color(primaryInk)
						ui.Text(key.DataID).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
						ui.Text(key.Group).FontSize(12).Color(mutedInk).Ellipsis()
					})
					if row.Clicked() {
						ui.After(func() { p.editor.leaving(func() { p.editor.open(key) }) })
					}
					if glyphButton("Unpin", 28, lucide.PinOff, 14).Clicked() {
						ui.After(func() { c.pin(key, false) })
					}
				})
			}
		})
	})
}

func (c *nacosConfigs) headings() []browserHeading {
	return []browserHeading{{objectNameColumn, "Data ID", ""}, {nacosGroupColumn, "Group", ""}, {nacosApplicationColumn, "Application", ""}, {nacosFormatColumn, "Format", ""}}
}

func (c *nacosConfigs) declareTable(items []*nacosConfig) {
	p := c.console
	c.table.columns = slices.DeleteFunc(c.headings(), func(heading browserHeading) bool { return !c.columns.shows(heading.column) })
	all := len(items) > 0 && !slices.ContainsFunc(items, func(item *nacosConfig) bool { return !c.picked[item.identity()] })
	ui.Row().FillWidth().Shrink(0).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			c.table.declareHeader("", false, func() {
				if ui.Checkbox(&all, "").Label(tr("Select current page")).Size(14, 14).Changed() {
					for _, item := range items {
						if all {
							c.picked[item.identity()] = true
						} else {
							delete(c.picked, item.identity())
						}
					}
				}
			})
		})
		ui.Row().Size(28, browserHeaderHeight).Shrink(0).Center().Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
			button := glyphButton("Visible columns", 24, lucide.Columns3, 14)
			if button.Clicked() {
				c.open = !c.open
			}
			c.columns.declare(p.workspace, button, &c.open, c.headings())
		})
	})
	if len(items) == 0 {
		if c.loading {
			declareNotice(tr("Loading..."), mutedInk, true)
		} else {
			declareNotice(tr("No configs"), mutedInk, false)
		}
		return
	}
	pins := c.pins()
	c.table.list.Label = func(i int) string { return items[i].DataID }
	ui.List(&c.table.list, len(items), func(listed ui.ListRow) {
		item := items[listed.Index]
		key := item.identity()
		pinned := slices.Contains(pins, key)
		row := listed.Element.FillWidth().Height(browserRowHeight + 3).PadX(browserPad).Gap(browserPad).Items(ui.Center).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5)))
		row.DrawOver(func(d *ui.DrawContext) {
			drawLowerEdge(d)
			if p.editor.shows(key) {
				d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 2, Height: d.Rect.Height}, primaryInk)
			}
		})
		row.Children(func() {
			ui.Row().Width(checkboxColumn).Shrink(0).Children(func() {
				on := c.picked[key]
				if ui.Checkbox(&on, "").Label(trf("Select config %s", item.DataID)).Size(14, 14).Changed() {
					if on {
						c.picked[key] = true
					} else {
						delete(c.picked, key)
					}
				}
			})
			c.table.declareCells(func() {
				icon, tint := lucide.FileText, mutedInk
				if pinned {
					icon, tint = lucide.Pin, primaryInk
				}
				ui.Icon(icon).Size(14, 14).Shrink(0).Color(tint).MarginRight(8)
				ui.Text(item.DataID).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			}, func(column objectColumn) string {
				switch column {
				case nacosGroupColumn:
					return cmp.Or(item.Group, defaultNacosGroup)
				case nacosApplicationColumn:
					return cmp.Or(item.Application, "-")
				}
				return formatLabel(item.format())
			})
		})
		if listed.Element.Clicked() {
			key := item.nacosConfigKey
			ui.After(func() { p.editor.leaving(func() { p.editor.open(key) }) })
		}
		ui.ContextMenu(row, func(menu *ui.MenuItems) {
			menu.RowHeight(24)
			menu.FontSize(13)
			label, icon := "Pin", lucide.Pin
			if pinned {
				label, icon = "Unpin", lucide.PinOff
			}
			if menu.Item(tr(label)).Icon(icon).Clicked() {
				ui.After(func() { c.pin(key, !pinned) })
			}
		})
	}).Label(tr("Configs")).FillWidth().Basis(0).Grow(1)
}

func (c *nacosConfigs) declarePager() {
	w := c.console.workspace
	pages := pagesOf(c.total, c.size)
	ui.Row().FillWidth().Height(45).Shrink(0).PadX(12).PadTop(1).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		ui.Text(trf("%d total", c.total)).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
		ui.Text(tr("Per page")).FontSize(12).Color(mutedInk).Shrink(0)
		size := c.size
		ui.Select(&size, nacosPageSizes, func(size int) string { return trf("%d", size) }).Label(tr("Per page")).Width(72).Height(28).FontSize(12).Shrink(0).Disabled(c.loading)
		if size != c.size {
			c.size = size
			ui.After(func() {
				w.keepLayout(func(l *layout) { l.NacosPageSize = size })
				c.load(1)
			})
		}
		declarePages(c.page, pages, c.loading, c.load)
	})
}

// declarePages are the buttons that go from page to page of a list.
func declarePages(page, pages int, busy bool, load func(page int)) {
	if enabled(squareButton("Prev", lucide.ChevronLeft).Size(28, 28), page > 1 && !busy).Clicked() {
		ui.After(func() { load(page - 1) })
	}
	ui.Textf("%d / %d", page, pages).FontSize(12).Color(mutedInk).Shrink(0)
	if enabled(squareButton("Next", lucide.ChevronRight).Size(28, 28), page < pages && !busy).Clicked() {
		ui.After(func() { load(page + 1) })
	}
}
