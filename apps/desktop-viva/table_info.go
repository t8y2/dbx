package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// infoTab is a part of what the drawer beside the rows tells of the table.
type infoTab uint8

const (
	overviewTab infoTab = iota
	ddlTab
	columnsTab
	indexesTab
	foreignKeysTab
	constraintsTab
	triggersTab
	infoTabCount
)

var infoTabs = [infoTabCount]struct {
	label string
	icon  *gfx.Icon
	// group is the kind of the tree's group with the same content, which the databases
	// that have no such thing do not show.
	group objectKind
}{
	overviewTab:    {"Overview", &lucide.Info, ""},
	ddlTab:         {"DDL", &lucide.CodeXml, ""},
	columnsTab:     {"Columns", &lucide.ListTree, columnDetail},
	indexesTab:     {"Indexes", &KeyRound, objectIndexKind},
	foreignKeysTab: {"Foreign Keys", &lucide.Link2, foreignKeyDetail},
	constraintsTab: {"Constraints", &lucide.ShieldCheck, constraintDetail},
	triggersTab:    {"Triggers", &lucide.RotateCcw, triggerKind},
}

const (
	infoWidth    = 320 // the web client's default
	infoWidthMin = 240
	infoWidthMax = 900
)

// tableDrawer shows the structure of the table beside its rows. Each part is read when
// it is first shown.
type tableDrawer struct {
	open   bool
	tab    infoTab
	parts  [infoTabCount]infoPart
	search ui.Field

	overview    tableOverview
	indexes     []tableIndexInfo
	foreignKeys []treeForeignKey
	constraints []tableConstraint
	triggers    []treeTrigger
	ddl         ddlView
	choices     *ddlChoices // what the DDL is written with, or nil where there is one way

	columnSort   infoColumn
	columnOrder  sortOrder
	columnScroll *ui.ScrollState
	text         ui.TextSelectionState

	split    ui.SplitterState
	resizing bool
	area     gfx.Rect // what the rows and the drawer share
}

// infoPart is how far one part of the drawer has been read.
type infoPart struct {
	loaded, loading bool
	failure         string
	reads           int // tells the reply of the last read from one it replaced
}

type tableIndexInfo struct {
	tableIndex
	Name       string   `json:"name"`
	Type       string   `json:"index_type"`
	Directions []string `json:"key_directions"`
}

type tableConstraint struct {
	Name       string   `json:"name"`
	Type       string   `json:"constraint_type"`
	Definition string   `json:"definition"`
	Columns    []string `json:"columns"`
	RefSchema  string   `json:"ref_schema"`
	RefTable   string   `json:"ref_table"`
	RefColumns []string `json:"ref_columns"`
	Enabled    *bool    `json:"enabled"`
	Valid      *bool    `json:"valid"`
}

type tableOverview struct {
	Owner      string `json:"owner"`
	Comment    string `json:"comment"`
	Statistics struct {
		Rows          *int64 `json:"estimated_rows"`
		TotalBytes    *int64 `json:"total_bytes"`
		DataLength    *int64 `json:"data_length"`
		Engine        string `json:"engine"`
		CreatedAt     string `json:"created_at"`
		UpdatedAt     string `json:"updated_at"`
		Collation     string `json:"collation"`
		RowFormat     string `json:"row_format"`
		RowLength     *int64 `json:"avg_row_length"`
		MaxDataLength *int64 `json:"max_data_length"`
		CheckTime     string `json:"check_time"`
		IndexLength   *int64 `json:"index_length"`
		AutoIncrement string `json:"auto_increment"`
		DataFree      *int64 `json:"data_free"`
	} `json:"statistics"`
}

// forget has every part read again when it is next shown.
func (d *tableDrawer) forget() {
	for i := range d.parts {
		d.parts[i].loaded = false
	}
}

// load reads what the open part shows, unless it is here.
func (d *tableDrawer) load(t *tablePage) {
	d.read(t, overviewTab) // the owner is shown over every part
	d.read(t, d.tab)
}

func (d *tableDrawer) read(t *tablePage, tab infoTab) {
	part := &d.parts[tab]
	if part.loaded || part.loading || tab == columnsTab {
		return
	}
	part.loading, part.failure = true, ""
	part.reads++
	var choices *ddlChoices
	if tab == ddlTab && hasStorageAttributes(t.tab.databaseType()) {
		if d.choices == nil {
			initial := t.tab.workspace.ddlChoices()
			d.choices = &initial
		}
		copied := *d.choices
		choices = &copied
	}
	settings := t.tab.workspace.editorSettings()
	read, core, object := part.reads, t.tab.workspace.core, t.object
	t.tab.workspace.background.run(func() func() {
		var found tableDrawer
		var err error
		switch tab {
		case overviewTab:
			err = core.call("table.overview", object, &found.overview)
		case ddlTab:
			if choices == nil {
				err = core.call("table.ddl", object, &found.ddl.sql)
			} else {
				found.ddl.sql, err = paneDDL(core, object, settings, *choices)
			}
		case indexesTab:
			err = core.call("tree.indexes", object, &found.indexes)
		case foreignKeysTab:
			err = core.call("tree.foreignKeys", object, &found.foreignKeys)
		case constraintsTab:
			err = core.call("tree.constraints", object, &found.constraints)
		case triggersTab:
			err = core.call("tree.triggers", object, &found.triggers)
		}
		return func() {
			if part.reads != read {
				return
			}
			part.loading, part.loaded = false, true
			if err != nil {
				part.failure = err.Error()
				return
			}
			switch tab {
			case overviewTab:
				d.overview = found.overview
			case ddlTab:
				d.ddl.show(dialectFor(t.tab.databaseType()), withoutSchema(found.ddl.sql, t.object.Schema, t.object.Name))
			case indexesTab:
				d.indexes = found.indexes
			case foreignKeysTab:
				d.foreignKeys = found.foreignKeys
			case constraintsTab:
				d.constraints = found.constraints
			case triggersTab:
				d.triggers = found.triggers
			}
		}
	})
}

// declareBeside shows the rows, and the drawer beside them when it is open.
func (t *tablePage) declareBeside(rows func()) {
	d := &t.drawer
	body := func() {
		ui.Row().FillWidth().Height(1).Shrink(0).Background(gridStyle.Header)
		ui.Column().FillWidth().Basis(0).Grow(1).Children(rows)
	}
	row := ui.Row().FillWidth().Basis(0).Grow(1).DrawOver(func(draw *ui.DrawContext) { d.area = draw.Rect })
	// A width that is clamped to room which is not yet measured would be kept.
	if !d.open || t.info == nil || d.area.Width == 0 {
		row.Children(func() { ui.Column().Basis(0).Grow(1).FillHeight().Children(body) })
		if d.open {
			ui.Canvas().RequestFrame()
		}
		return
	}
	d.load(t)
	width := &t.tab.workspace.panes.layout.TableInfoWidth
	if *width == 0 {
		*width = infoWidth
	}
	if d.resizing && !d.split.Dragging() {
		t.tab.workspace.keepLayout(func(*layout) {})
	}
	if d.resizing = d.split.Dragging(); d.resizing {
		*width = min(max(d.area.Width-d.split.Pos, infoWidthMin), infoWidthMax)
	}
	*width = min(*width, max(d.area.Width-200, infoWidthMin))
	d.split.Pos = d.area.Width - *width
	row.Children(func() {
		ui.Column().Width(d.split.Pos).Shrink(0).FillHeight().Children(body)
		ui.SplitterBase(&d.split).Mins(200, infoWidthMin).Label(tr("Resize table info")).SplitterThickness(1).Draw(func(draw *ui.DrawContext) {
			line := hairline
			if draw.State.Hovered || draw.State.Pressed {
				line = ring
			}
			draw.Canvas.Fill(draw.Rect, line)
		})
		ui.Column().Basis(0).Grow(1).FillHeight().Background(paper).Children(func() { d.declare(t) })
	})
}

func (d *tableDrawer) declare(t *tablePage) {
	d.declareHeading(t)
	if d.overview.Owner != "" || d.parts[overviewTab].loading && t.tab.databaseType() == "postgres" {
		ui.Row().FillWidth().Height(27).Shrink(0).PadX(12).Gap(6).Items(ui.Center).Children(func() {
			ui.Icon(lucide.UserRound).Size(12, 12).Color(mutedInk)
			ui.Text(tr("Owner")).FontSize(11).Color(mutedInk)
			ui.Text(d.overview.Owner).FontSize(11).Mono().Color(ink).Ellipsis()
		})
		rule()
	}
	d.declareTabs(t)
	d.declareSearch(t)
	d.declareLoaded(t)
}

// declareLoaded shows the open part, or that it is not here.
func (d *tableDrawer) declareLoaded(t *tablePage) {
	part := &d.parts[d.tab]
	ui.KeyInt(int(d.tab))
	switch {
	case part.loading && !part.loaded:
		ui.Column().Fill().Center().Children(func() { ui.Spinner().Size(16, 16).Color(mutedInk) })
	case part.failure != "":
		ui.Wrap(part.failure).FontSize(12).Color(danger).Pad(12)
	default:
		d.declarePart(t)
	}
}

func (d *tableDrawer) declareHeading(t *tablePage) {
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(barFill).Children(func() {
		ui.Icon(lucide.TableProperties).Size(14, 14).Color(mutedInk)
		ui.Text(t.object.Name).FontSize(12).Weight(gfx.WeightMedium).Ellipsis().Basis(0).Grow(1)
		if d.tab == ddlTab {
			page := ui.CurrentPage()
			if drawerButton("Copy DDL", lucide.Copy, false).Disabled(d.ddl.sql == "").Clicked() {
				_ = page.WriteClipboardText(d.ddl.sql)
				t.tab.results.say(tr("Copied"))
			}
			if drawerButton("Word wrap", lucide.WrapText, !d.ddl.long).Clicked() {
				d.ddl.long = !d.ddl.long
			}
		}
		t.grantsButton()
		if t.changesStructure() && drawerButton("Edit Structure", lucide.PencilRuler, false).Clicked() {
			t.openStructure()
		}
		if drawerButton("Close", lucide.X, false).Clicked() {
			d.open = false
		}
	})
	rule()
}

// drawerButton is a button of the drawer with an icon alone.
func drawerButton(label string, icon gfx.Icon, on bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr(label))
	if on {
		button.Background(accent)
	}
	return button.Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
}

var infoTabFill, infoTabHover gfx.Color

var _ = themed(func(pick shades) {
	infoTabFill, infoTabHover = pick(gfx.RGBA(209, 213, 220, 0.8), gfx.RGBA(54, 65, 83, 0.8)), pick(gfx.RGB(229, 231, 235), gfx.RGBA(30, 41, 57, 0.5))
})

func (d *tableDrawer) declareTabs(t *tablePage) {
	groups := t.tab.workspace.sidebar.contents.tableGroups(t.object.ConnectionID)
	ui.Row().FillWidth().Height(36).Shrink(0).Children(func() {
		for i, tab := range infoTabs {
			if tab.group != "" && !slices.Contains(groups, tab.group) {
				continue
			}
			ui.KeyInt(i)
			color, label := mutedInk, tr(tab.label)
			if infoTab(i) == overviewTab {
				label = trIn("grid.tableInfoOverview", "Overview")
			}
			button := ui.ButtonBase(label).Basis(0).Grow(1).FillHeight().PadX(6).Tooltip(label)
			chosen := d.tab == infoTab(i)
			if chosen {
				color = ink
				button.Background(infoTabFill).DrawOver(func(draw *ui.DrawContext) {
					draw.Canvas.Fill(gfx.Rect{X: draw.Rect.X, Y: draw.Rect.Y + draw.Rect.Height - 2, Width: draw.Rect.Width, Height: 2}, primaryInk)
				})
			} else {
				button.Hover(ui.Look{}.Background(infoTabHover))
			}
			button.Children(func() {
				ui.Column().Basis(0).Grow(1).FillHeight().PadTop(2).Items(ui.Center).Children(func() {
					ui.Icon(*tab.icon).Size(14, 14).Color(color)
					ui.Row().FillWidth().Height(16).Justify(ui.Center).Items(ui.Center).Children(func() {
						ui.Text(label).FontSize(11).Color(color).Ellipsis()
					})
				})
			})
			if button.Clicked() {
				d.tab = infoTab(i)
			}
		}
	})
	rule()
}

func (d *tableDrawer) declareSearch(t *tablePage) {
	ui.Row().FillWidth().Height(40).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Children(func() {
		ui.Row().Basis(0).Grow(1).Height(28).PadX(8).Gap(6).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.5)).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Search).Size(14, 14).Color(mutedInk)
			field := ui.TextFieldBase(&d.search, tr("Search"), tr("Search...")).Basis(0).Grow(1).FontSize(12)
			if d.tab == ddlTab {
				field.OnKey(d.ddl.searchKey)
			}
			if d.search.Text() != "" && smallIcon(tr("Clear search"), lucide.X) {
				d.search.SetText("")
			}
		})
		loading := d.parts[d.tab].loading
		refresh := ui.ButtonBase(tr("Refresh Structure")).Size(28, 28).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr("Refresh Structure")).Disabled(loading)
		refresh.Children(func() { ui.Icon(lucide.RefreshCw).Size(16, 16).Color(faint(ink, !loading)) })
		if refresh.Clicked() {
			if d.tab == columnsTab && t.tab.table == t { // beside a result the columns are the result's
				t.refresh()
			}
			d.parts[d.tab].loaded = false
		}
		if d.tab == ddlTab {
			d.ddl.declareSteps(d.search.Text())
		}
	})
	rule()
}

func (d *tableDrawer) declarePart(t *tablePage) {
	search := strings.ToLower(strings.TrimSpace(d.search.Text()))
	finds := func(texts ...string) bool {
		return slices.ContainsFunc(texts, func(text string) bool { return strings.Contains(strings.ToLower(text), search) })
	}
	switch d.tab {
	case ddlTab:
		d.declareDDLSwitches()
		d.ddl.declare(d.search.Text())
	case columnsTab:
		d.declareColumns(t, finds)
	case overviewTab:
		d.declareOverview(t, finds)
	case indexesTab:
		declareInfoList(d, search, d.indexes, func(i tableIndexInfo) bool { return finds(append(i.Columns, i.Name)...) }, declareIndex)
	case foreignKeysTab:
		declareInfoList(d, search, d.foreignKeys, func(k treeForeignKey) bool { return finds(k.Name, k.Column, k.RefTable, k.RefColumn) }, func(k treeForeignKey) {
			infoTitle(k.Name)
			infoDetail(k.Column + " -> " + k.RefTable + "." + k.RefColumn).MarginTop(4)
		})
	case constraintsTab:
		declareInfoList(d, search, d.constraints, func(c tableConstraint) bool { return finds(append(c.Columns, c.Name, c.Type, c.Definition)...) }, declareConstraint)
	case triggersTab:
		declareInfoList(d, search, d.triggers, func(trigger treeTrigger) bool { return finds(trigger.Name) }, func(trigger treeTrigger) {
			infoTitle(trigger.Name)
			ui.Wrap(trigger.Timing + " " + trigger.Event).FontSize(11).Color(mutedInk).MarginTop(4)
		})
	}
}

// declareInfoList lists the items that match the search, each over a hairline.
func declareInfoList[T any](d *tableDrawer, search string, items []T, matches func(T) bool, declare func(T)) {
	if search != "" {
		items = slices.DeleteFunc(slices.Clone(items), func(item T) bool { return !matches(item) })
	}
	if len(items) == 0 {
		declareNoInfo(search)
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.TextSelectionArea(&d.text).FillWidth().Children(func() {
			for i, item := range items {
				if i > 0 {
					rule()
				}
				ui.KeyInt(i)
				ui.Column().FillWidth().Pad(12).Children(func() { declare(item) })
			}
		})
	})
}

func declareNoInfo(search string) {
	message := "No metadata"
	if search != "" {
		message = trIn("grid.tableInfoNoResults", "No results")
	}
	ui.Row().FillWidth().Pad(24).Justify(ui.Center).Children(func() { ui.Text(tr(message)).FontSize(12).Color(mutedInk) })
}

func infoTitle(text string) ui.Box {
	return ui.Text(text).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Ellipsis()
}

func infoDetail(text string) ui.Box {
	return ui.Wrap(text).FillWidth().FontSize(11).LineHeight(14.66).Mono().Color(mutedInk)
}

var primaryBadge, uniqueBadge gfx.Color

var _ = themed(func(pick shades) {
	primaryBadge, uniqueBadge = gfx.RGB(225, 113, 0), gfx.RGB(0, 153, 102)
})

func declareIndex(index tableIndexInfo) {
	infoTitle(index.Name)
	ui.Row().Gap(4).MarginTop(4).Children(func() {
		badge := func(text string, color, fill gfx.Color) {
			ui.Row().Height(20).PadX(6).Radius(6).Background(fill).Items(ui.Center).Children(func() { ui.Text(text).FontSize(12).Color(color) })
		}
		if index.Primary {
			badge("PK", primaryBadge, warning.WithAlpha(0.1))
		}
		if index.Unique {
			badge("UNIQUE", uniqueBadge, uniqueBadge.WithAlpha(0.1))
		}
		if index.Type != "" {
			badge(index.Type, mutedInk, muted)
		}
	})
	keys := slices.Clone(index.Columns)
	for i := range keys {
		if i < len(index.Directions) && strings.EqualFold(index.Directions[i], "DESC") {
			keys[i] += " DESC"
		}
	}
	infoDetail(strings.Join(keys, ", ")).MarginTop(8)
}

func declareConstraint(c tableConstraint) {
	state := func(value *bool, yes, no, unknown string) string {
		switch {
		case value == nil:
			return unknown
		case *value:
			return yes
		}
		return no
	}
	ui.Flow().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		infoTitle(c.Name)
		for _, badge := range []string{
			c.Type, tr(state(c.Enabled, "Enabled", "Disabled", "Enabled: Unknown")), tr(state(c.Valid, "Validated", "Not validated", "Validation: Unknown")),
		} {
			ui.Row().Height(17.33).PadX(4).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() { ui.Text(badge).FontSize(10).Color(mutedInk) })
		}
	})
	if len(c.Columns) > 0 {
		infoDetail(strings.Join(c.Columns, ", ")).MarginTop(4)
	}
	if c.RefTable != "" {
		reference := "-> " + c.RefTable
		if c.RefSchema != "" {
			reference = "-> " + c.RefSchema + "." + c.RefTable
		}
		if len(c.RefColumns) > 0 {
			reference += "(" + strings.Join(c.RefColumns, ", ") + ")"
		}
		infoDetail(reference).MarginTop(4)
	}
	if c.Definition != "" {
		infoDetail(c.Definition).MarginTop(4)
	}
}

func (d *tableDrawer) declareOverview(t *tablePage, finds func(...string) bool) {
	statistics := &d.overview.Statistics
	rows := []struct {
		label, value string
		mono         bool
	}{
		{"Table", t.object.Name, false},
		{"Schema", t.object.shownSchema(), false},
		{"Database", t.object.Database, false},
		{"Owner", d.overview.Owner, true},
		{"Comment", d.overview.Comment, false},
		{"Estimated rows", formatCount(statistics.Rows), true},
		{"Total size", formatBytes(statistics.TotalBytes), true},
		{"Data length", formatBytes(statistics.DataLength), true},
		{"Engine", statistics.Engine, true},
		{"Created at", statistics.CreatedAt, true},
		{"Updated at", statistics.UpdatedAt, true},
		{"Collation", statistics.Collation, true},
		{"Row format", statistics.RowFormat, true},
		{"Average row length", formatBytes(statistics.RowLength), true},
		{"Maximum data length", formatBytes(statistics.MaxDataLength), true},
		{"Check time", statistics.CheckTime, true},
		{"Index length", formatBytes(statistics.IndexLength), true},
		{"Auto increment", statistics.AutoIncrement, true},
		{"Data free", formatBytes(statistics.DataFree), true},
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.TextSelectionArea(&d.text).FillWidth().Children(func() {
			shown := 0
			for i, row := range rows {
				if row.value == "" || !finds(row.label, row.value) {
					continue
				}
				if shown++; shown > 1 {
					rule()
				}
				ui.KeyInt(i)
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(12).Children(func() {
					ui.Wrap(tr(row.label)).Width(80).Shrink(0).FontSize(12).LineHeight(16).Color(mutedInk)
					value := ui.Wrap(row.value).Basis(0).Grow(1).FontSize(12).LineHeight(16)
					if row.mono {
						value.FontSize(11).Mono()
					}
				})
			}
			if shown == 0 {
				declareNoInfo("a search")
			}
		})
	})
}

// formatCount groups the digits of a number, as in 12,345.
func formatCount(count *int64) string {
	if count == nil {
		return ""
	}
	digits, sign := strconv.FormatInt(*count, 10), ""
	if digits[0] == '-' {
		digits, sign = digits[1:], "-"
	}
	for at := len(digits) - 3; at > 0; at -= 3 {
		digits = digits[:at] + "," + digits[at:]
	}
	return sign + digits
}

func formatBytes(bytes *int64) string {
	if bytes == nil {
		return ""
	}
	size, unit := float64(max(*bytes, 0)), 0
	units := []string{"B", "KB", "MB", "GB", "TB", "PB"}
	for size >= 1024 && unit < len(units)-1 {
		size /= 1024
		unit++
	}
	digits := 2
	if unit == 0 || size >= 100 {
		digits = 0
	} else if size >= 10 {
		digits = 1
	}
	return trf("%.*f %s", digits, size, tr(units[unit]))
}
