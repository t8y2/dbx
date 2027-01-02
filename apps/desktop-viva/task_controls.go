package main

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The controls of the dialogs that move data. They are smaller than those of the other
// dialogs, as in the web client.

// fieldLabel is the name of the field below it.
func fieldLabel(label string) ui.Box {
	return ui.Text(label).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
}

// titled is a field with its name above it.
func titled(label string, field func()) ui.Box {
	return ui.Column().Gap(6).Children(func() {
		fieldLabel(tr(label))
		field()
	})
}

// noteText is an explanation in small print.
func noteText(text string) ui.Box {
	return ui.Wrap(tr(text)).FontSize(11).LineHeight(17.875).Color(mutedInk).FillWidth()
}

// tickLine is an option with a box to tick before it, over the whole line.
func tickLine(label string, on *bool, usable bool) ui.Box {
	icon, tint, tone := lucide.Square, mutedInk.WithAlpha(0.4), ink
	if *on && usable {
		icon, tint = lucide.SquareCheckBig, primaryInk
	}
	if !usable {
		tone = mutedInk.WithAlpha(0.5)
	}
	line := ui.ToggleBase(on, label).Height(16).Shrink(0).Row().Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook()).Disabled(!usable)
	return line.Children(func() {
		ui.Icon(icon).Size(14, 14).Shrink(0).Color(tint)
		ui.Text(tr(label)).FontSize(12).LineHeight(16).Color(tone)
	})
}

// The colors of a browser's own radio buttons and checkboxes, which the web client uses.
var nativeFill, nativeLine, nativePaper, nativeMark gfx.Color

var _ = themed(func(pick shades) {
	nativeFill = pick(gfx.RGB(0, 117, 255), gfx.RGB(153, 200, 255))
	nativeLine = pick(gfx.RGB(118, 118, 118), gfx.RGB(133, 133, 133))
	nativePaper = pick(gfx.RGB(255, 255, 255), gfx.RGB(59, 59, 59))
	nativeMark = pick(gfx.RGB(255, 255, 255), gfx.RGB(59, 59, 59))
})

// radioLine is one of several choices, with a round button of size before it.
func radioLine[T comparable](value *T, option T, label string, size float32, text func() ui.Box) ui.Box {
	line := ui.RadioBase(value, option, label).Row().Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
	return line.Children(func() {
		radioDisc(*value == option, size)
		text()
	})
}

func radioDisc(on bool, size float32) ui.Box {
	return ui.Slot().Size(size, size).Shrink(0).Draw(func(d *ui.DrawContext) {
		r := d.Rect
		ring := func(by float32, color gfx.Color) {
			d.Canvas.Rounded(gfx.Rect{X: r.X + by, Y: r.Y + by, Width: size - 2*by, Height: size - 2*by}, size/2-by, color)
		}
		if !on {
			ring(0, nativeLine)
			ring(1, nativePaper)
			return
		}
		ring(0, nativeFill)
		ring(size/14*1.5, nativePaper)
		ring(size/14*3, nativeFill)
	})
}

// The triangle before what can be opened, as a browser draws it.
var (
	closedMark = gfx.NewPath(10, 10, gfx.MoveTo(0, 0.5), gfx.LineTo(8, 5), gfx.LineTo(0, 9.5), gfx.ClosePath())
	openMark   = gfx.NewPath(10, 10, gfx.MoveTo(0, 1), gfx.LineTo(9, 1), gfx.LineTo(4.5, 9), gfx.ClosePath())
)

func disclosureMark(open bool) {
	mark := closedMark
	if open {
		mark = openMark
	}
	ui.Slot().Size(10, 10).Shrink(0).Draw(func(d *ui.DrawContext) { d.Canvas.DrawPath(mark, d.Rect, gfx.PathStyle{Fill: ink}) })
}

// helpMark explains something when the pointer is on it.
func helpMark(about string) {
	ui.ButtonBase(tr(about)).Size(14, 14).Shrink(0).Radius(7).Tooltip(tr(about)).Focus(focusLook()).Children(func() {
		ui.Icon(lucide.CircleQuestionMark).Size(14, 14).Color(mutedInk)
	})
}

// checkLine is an option with a checkbox of the browser's kind.
func checkLine(value *bool, label string) ui.Box {
	line := ui.ToggleBase(value, label).Row().Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
	return line.Children(func() {
		nativeBox(*value)
		ui.Text(tr(label)).FontSize(14).LineHeight(20).Color(ink)
	})
}

// nativeBox is a checkbox of the browser's kind, without what ticks it.
func nativeBox(on bool) {
	box := ui.Row().Size(16, 16).Shrink(0).Radius(3).Center().Border(1, nativeLine).Background(nativePaper)
	if on {
		box.Border(1, nativeFill).Background(nativeFill)
	}
	box.Children(func() {
		if on {
			ui.Icon(lucide.Check).Size(13, 13).Color(nativeMark)
		}
	})
}

// choice is a field that opens a list. The placeholder stands in it while nothing of the
// list is chosen.
func choice[T comparable](label, placeholder string, value *T, choices []T, name func(T) string) ui.Box {
	field := ui.Select(value, choices, name).Label(tr(label)).Placeholder(tr(placeholder)).FontSize(12).Height(32)
	return field.FillWidth()
}

// connectionChoice is a field that chooses a connection.
func (w *workspace) connectionChoice(label string, id *string, usable func(*connection) bool) {
	var ids []string
	for i := range w.connections {
		if usable(&w.connections[i]) {
			ids = append(ids, w.connections[i].ID)
		}
	}
	field := choice(label, "Select connection", id, ids, func(id string) string {
		if c := w.connection(id); c != nil {
			return c.Name
		}
		return ""
	})
	c := w.connection(*id)
	if c == nil {
		return
	}
	field.Children(func() {
		// The padding of a Select is not for what is in it.
		ui.Row().PadSides(0, 26, 0, 10).Gap(8).Items(ui.Center).Children(func() {
			brandImage(c.brand(), 14)
			ui.Text(c.Name).FontSize(12).Color(ink).Ellipsis()
		})
	})
}

// notSQL are the types of connections that have no tables to move.
var notSQL = []string{
	"redis", "mongodb", "dynamodb", "elasticsearch", "easysearch", "meilisearch", "solr", "couchdb", "qdrant", "milvus", "weaviate",
	"chromadb", "etcd", "zookeeper", "consul", "mq", "nacos", "plugin", "salesforce", "neo4j", "nebula", "hbase",
}

// transfers reports whether the data of a connection can go to another.
func (c *connection) transfers() bool { return c.hasTables() || c.DatabaseType == "mongodb" }

// notQueried are the types of connections that nothing can be asked in an editor.
var notQueried = []string{"nacos", "consul", "hbase", "etcd", "zookeeper", "plugin", "mq", "mqtt", "meilisearch", "salesforce"}

func (c *connection) takesQueries() bool { return !slices.Contains(notQueried, c.DatabaseType) }

func (c *connection) hasTables() bool { return !slices.Contains(notSQL, c.DatabaseType) }

// workFoot is the height of a dialog's band with compact buttons.
const workFoot = 62

// workButton is textButton at the web client's size "sm".
func workButton(label string, kind buttonKind, icon *gfx.Icon) ui.Box {
	return saidButton(tr(label), kind, icon)
}

// saidButton is workButton for a text that is translated already.
func saidButton(text string, kind buttonKind, icon *gfx.Icon) ui.Box {
	look, tint := ui.Look{}.Background(muted), ink
	button := ui.ButtonBase(text).Height(28).Shrink(0).PadX(10).Gap(10).Items(ui.Center).Radius(6).Focus(focusLook())
	switch kind {
	case primaryButton:
		tint, look = onPrimary, ui.Look{}
		button.Background(primaryInk).Border(1, primaryInk)
	case dangerButton:
		tint, look = danger, ui.Look{}.Background(danger.WithAlpha(0.2))
		button.Background(danger.WithAlpha(0.1)).Border(1, gfx.Color{})
	case quietButton:
		button.Border(1, gfx.Color{})
	default:
		button.Background(raised).Border(1, hairline)
	}
	return button.Hover(look).Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(tint)
		}
		ui.Text(text).FontSize(12.8).Weight(gfx.WeightMedium).Color(tint)
	})
}

// pickList is a list of names to tick, with a filter over it.
type pickList struct {
	names  []string
	picked []bool
	filter string
}

func (p *pickList) set(names []string, picked func(string) bool) {
	p.names, p.picked = names, make([]bool, len(names))
	for i, name := range names {
		p.picked[i] = picked(name)
	}
}

// chosen are the ticked names in the order of the list.
func (p *pickList) chosen() []string {
	var chosen []string
	for i, name := range p.names {
		if p.picked[i] {
			chosen = append(chosen, name)
		}
	}
	return chosen
}

func (p *pickList) declare(hint string, height float32, icon *gfx.Icon, tint gfx.Color) {
	ui.Column().FillWidth().Pad(8).Gap(8).Radius(4).Border(1, hairline.WithAlpha(hairline.Alpha*0.6)).Children(func() {
		var shown func(name string) bool
		ui.Row().FillWidth().Gap(8).Children(func() {
			ui.TextField(&p.filter, tr(hint), tr(hint)).Icon(lucide.Search).Basis(0).Grow(1).Height(28)
			shown = nameFilter(p.filter)
			tick := func(label string, on bool) {
				if !workButton(label, outlineButton, nil).Clicked() {
					return
				}
				for i, name := range p.names {
					if shown(name) {
						p.picked[i] = on
					}
				}
			}
			tick("Select all", true)
			tick("Clear", false)
		})
		ui.Scroll().FillWidth().MaxHeight(height).Gap(4).Lazy().Children(func() {
			for i, name := range p.names {
				if !shown(name) {
					continue
				}
				ui.Key(name)
				row := ui.ToggleBase(&p.picked[i], name).Row().FillWidth().Height(24).Shrink(0).PadX(6).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).
					Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				row.Children(func() {
					box, color := lucide.Square, mutedInk.WithAlpha(0.4)
					if p.picked[i] {
						box, color = lucide.SquareCheckBig, primaryInk
					}
					ui.Icon(box).Size(14, 14).Shrink(0).Color(color)
					if icon != nil {
						ui.Icon(*icon).Size(14, 14).Shrink(0).Color(tint)
					}
					ui.Text(name).FontSize(12).Color(ink).Ellipsis()
				})
			}
		})
	})
}
