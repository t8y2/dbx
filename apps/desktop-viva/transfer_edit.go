package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tableEdit is the question for the new name of a table, or for the rows of it that move.
type tableEdit struct {
	table  string // or "" while nothing is asked
	filter bool
	text   string
}

// declareEdits are the buttons beside a ticked table.
func (d *dataTransfer) declareEdits(table string) {
	small := func(label string) bool {
		button := ui.ButtonBase(tr(label)).Height(24).Shrink(0).PadX(6).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		button.Children(func() { ui.Text(tr(label)).FontSize(11).Weight(gfx.WeightMedium).Color(ink) })
		return button.Clicked()
	}
	edits := func(kept map[string]string, prefix, set, change, clear string, filter bool) {
		text := kept[table]
		label := set
		if text != "" {
			label = change
			ui.ButtonBase(prefix + text).Height(18).MaxWidth(160).PadX(4).Radius(4).Background(primaryInk.WithAlpha(0.1)).Items(ui.Center).Tooltip(text).Children(func() {
				ui.Text(prefix + text).FontSize(11).Color(primaryInk).Ellipsis()
			})
		}
		if small(label) {
			d.edit = tableEdit{table: table, filter: filter, text: text}
			if !filter && text == "" {
				d.edit.text = table
			}
		}
		if text != "" && taskButton(clear, lucide.X).Clicked() {
			delete(kept, table)
		}
	}
	edits(d.newNames, "→ ", trIn("transfer.tableRenameSet", "Rename"), "Target name", "Reset name", false)
	if d.abilities.Filters && d.content != structureOnly {
		edits(d.filters, "", "Set filter", trIn("transfer.tableFilterEdit", "Filter"), trIn("transfer.tableFilterClear", "Clear filter"), true)
	}
}

// collision is another table that already goes to a name.
func (d *dataTransfer) collision(table, name string) string {
	for _, other := range d.of(tableKind).chosen() {
		taken := d.newNames[other]
		if taken == "" {
			taken = other
		}
		if other != table && taken == name {
			return other
		}
	}
	return ""
}

func (e *tableEdit) declare(d *dataTransfer) {
	if e.table == "" {
		return
	}
	frame := dialog{title: trf("Target table name for %q", e.table), width: 420, compact: true, foot: workFoot, fills: true}
	hint, kept, clear := "The table is created and loaded under this name on the target. Enter the source name to keep it.", d.newNames, "Reset name"
	if e.filter {
		frame.title, frame.width = trf("Transfer filter for %q", e.table), 560
		hint, kept, clear = "Empty transfers the whole table. Enter a WHERE predicate or a complete SELECT. MySQL / PostgreSQL-family sources only.", d.filters, trIn("transfer.tableFilterClear", "Clear filter")
	}
	text := strings.TrimSpace(e.text)
	taken := ""
	if !e.filter {
		taken = d.collision(e.table, text)
	}
	cancelled, cleared, saved := false, false, false
	dismissed, closed := frame.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Wrap(tr(hint)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if !e.filter {
				field := ui.TextField(&e.text, tr("Target name"), e.table).Mono().FontSize(12).FillWidth().Height(32)
				saved = field.Submitted()
				if taken != "" {
					ui.Wrap(trf("Another selected table already uses this name: %q.", taken)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
				}
				return
			}
			ui.TextArea(&e.text, trIn("transfer.tableFilterEdit", "Filter"), tr("e.g. id <= 90000   or   select * from t_order where id <= 90000")).Mono().FontSize(12).FillWidth().Height(92)
			ui.Wrap(tr("Two forms are supported: a WHERE predicate (id <= 90000) or a complete SELECT (select * from t_order where id <= 90000). Prefer select * and include every transferred column.")).
				FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
	}, func() {
		ui.Spacer()
		cancelled = workButton("Cancel", outlineButton, nil).Clicked()
		cleared = enabled(workButton(clear, outlineButton, nil), kept[e.table] != "").Clicked()
		saved = enabled(workButton("Save", primaryButton, nil), e.filter || text != "" && taken == "").Clicked() || saved && text != "" && taken == ""
	})
	switch {
	case cleared, saved && (text == "" || !e.filter && text == e.table):
		delete(kept, e.table)
	case saved:
		kept[e.table] = text
	case !cancelled && !dismissed && !closed:
		return
	}
	*e = tableEdit{}
}
