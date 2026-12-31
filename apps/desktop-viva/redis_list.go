package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const keyRowHeight = 30

var expiryInk, expiryFill, expiryEdge, soonInk, soonFill, soonEdge gfx.Color

var _ = themed(func(pick shades) {
	expiryInk = pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 210, 48))
	expiryFill = pick(gfx.RGB(255, 251, 235), gfx.RGBA(254, 154, 0, 0.1))
	expiryEdge = pick(gfx.RGB(255, 210, 48), gfx.RGBA(254, 154, 0, 0.4))
	soonInk = pick(gfx.RGB(231, 0, 11), gfx.RGB(255, 162, 162))
	soonFill = pick(gfx.RGB(254, 242, 242), gfx.RGBA(251, 44, 54, 0.1))
	soonEdge = pick(gfx.RGB(255, 162, 162), gfx.RGBA(251, 44, 54, 0.4))
})

// declare is the left part of the page: the search over the keys.
func (l *keyList) declare() {
	pane := ui.Column().FillWidth().FillHeight()
	if pane.Shortcut(ui.Primary, "a") && !l.busy() {
		if len(l.chosen) > 0 && len(l.chosen) == len(l.shown) && !l.more {
			l.clearChosen()
		} else {
			ui.After(l.chooseEvery)
		}
	}
	pane.Children(func() {
		l.declareTools()
		l.declareFilters()
		if l.mode == searchNames && l.submitted != everyKey {
			l.declareNarrow()
		}
		l.declareChoice()
		l.declareKeys()
		l.declareFooter()
	})
}

func (l *keyList) declareKeys() {
	if l.stale {
		l.rows, l.stale = l.tree.rows(l.expanded, l.compact && !l.more), false
	}
	switch {
	case l.treeTooLarge():
		l.declareTooLarge()
	case l.failure != "":
		declareSmallNotice(l.failure)
	case l.job != nil && len(l.all) == 0 && l.job.kind != sweepJob:
		ui.Row().FillWidth().Basis(0).Grow(1).Gap(8).Center().Children(func() {
			ui.Spinner().Size(14, 14)
			ui.Text(l.loadingText()).FontSize(12).Color(mutedInk)
		})
	case len(l.all) == 0:
		l.declareNoKeys()
	case len(l.rows) == 0:
		l.declareNoMatches()
	default:
		if l.tree.groups != nil {
			ui.Row().FillWidth().Shrink(0).PadX(8).PadY(4).Children(func() {
				ui.Wrap(tr("Groups show loaded matches only; expand does not scan Redis.")).FontSize(12).Color(mutedInk).FillWidth()
			})
		}
		l.declareRows()
	}
}

func (l *keyList) declareNoKeys() {
	if !l.more {
		declareSmallNotice(tr("No keys found"))
		return
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Gap(12).Center().Children(func() {
		ui.Text(tr("No keys found in current scan range")).FontSize(12).Color(mutedInk)
		if enabled(xsButton("Fetch more keys", nil), !l.busy()).Clicked() {
			ui.After(l.loadMore)
		}
	})
}

func (l *keyList) declareNoMatches() {
	text := "No matching keys in the loaded results"
	switch {
	case l.narrows():
	case l.kind != "":
		text = "No keys of this type in loaded results"
	case l.persistent:
		text = "No keys without expiry in loaded results"
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(16).Gap(12).Center().Children(func() {
		ui.Wrap(tr(text)).FontSize(12).Color(mutedInk).TextCenter()
		if l.narrows() && l.more && enabled(xsButton("Fetch more keys", nil), !l.busy()).Clicked() {
			ui.After(l.loadMore)
		}
	})
}

// xsButton is the web client's outline Button at h-7 text-xs.
func xsButton(label string, icon *gfx.Icon) ui.Box { return namedButton(label, label, icon) }

// namedButton is one whose text does not say what it does.
func namedButton(name, label string, icon *gfx.Icon) ui.Box {
	button := ui.ButtonBase(tr(name)).Height(28).Shrink(0).PadX(10).Gap(6).Center().Radius(6).Border(1, hairline).Background(raised).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(ink)
		}
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
}

// plainButton is its ghost Button at h-6 text-xs.
func plainButton(label string, tint gfx.Color) ui.Box {
	button := ui.ButtonBase(label).Height(24).Shrink(0).PadX(6).Gap(4).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() { ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
}

func (l *keyList) declareRows() {
	l.missing = l.missing[:0]
	now, ticking := time.Now(), false
	under := l.under
	l.under = nil
	ui.List(&l.list, len(l.rows), func(listed ui.ListRow) {
		if l.declareRow(listed, now, under) {
			ticking = true
		}
	}).Label(tr("Keys")).FillWidth().Basis(0).Grow(1).Draw(func(d *ui.DrawContext) { l.area = d.Rect })
	if ticking {
		ui.Canvas().RequestFrameIn(time.Second)
	}
	if l.under != under {
		ui.Canvas().RequestFrame() // its buttons show now
	}
	if len(l.missing) > 0 {
		l.askMissing()
	}
	l.followDrag()
}

// declareRow is a key or a folder, with its buttons when it is the one under the pointer.
// It reports whether what it shows changes by itself.
func (l *keyList) declareRow(listed ui.ListRow, now time.Time, under *keyNode) (ticking bool) {
	row := l.rows[listed.Index]
	n := row.node
	element := listed.Element.FillWidth().Height(keyRowHeight).PadX(6).Gap(8).Items(ui.Center)
	current := n.key != nil && n.key.Raw == l.selected
	switch {
	case current:
		element.Background(accent)
	case n.chosen > 0:
		element.Background(primaryInk.WithAlpha(0.1))
	default:
		element.StateFrom(element).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.4)))
	}
	hovered := n == under
	element.DrawOver(func(d *ui.DrawContext) {
		drawLowerEdge(d)
		if listed.Focused() {
			d.Canvas.Border(d.Rect, 1, ring, gfx.Color{})
		}
		l.firstRow, l.firstTop = listed.Index, d.Rect.Y
	})
	checked := false
	element.Children(func() {
		ui.Row().Basis(0).Grow(1).MinWidth(0).PadLeft(4 + float32(row.depth)*10).Gap(4).Items(ui.Center).Children(func() {
			switch {
			case n.key != nil:
				checked = l.declareLeaf(row, hovered)
			case l.tree.groups != nil:
				l.declareGroup(n)
			default:
				checked = l.declareFolder(row)
			}
		})
		ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(func() {
			if n.key == nil && l.tree.groups != nil {
				return
			}
			if n.key == nil {
				l.declareFolderTools(n, hovered)
				return
			}
			ticking = declareKeyFacts(n.key, now)
			if n.key.incomplete() && !l.gone[n.key.Raw] && !l.resolved[n.key.Raw] {
				l.missing = append(l.missing, n.key.Raw)
			}
			if rowTool("Delete key", lucide.Trash2, danger, hovered, !l.busy() && !l.page.readOnly()).Clicked() {
				ui.After(func() { l.askDelete(n.key.Display, []string{n.key.Raw}, false) })
			}
		})
	})
	if state := element.StateWithin(); state.Hovered || state.FocusVisible {
		l.under = n
	}
	if n.key != nil || l.tree.groups == nil {
		l.declareMenu(element, n)
	}
	l.pressRow(element, listed.Index)
	switch {
	case checked:
		l.check(listed.Index, ui.Canvas())
	case element.Clicked():
		l.click(listed.Index, element.ClickModifiers())
	}
	return ticking
}

func (l *keyList) declareFolder(row keyRow) (checked bool) {
	n := row.node
	open := l.expanded[n.id]
	all := n.chosen == n.count
	box := checkSquare(trf("Select %d loaded keys in this folder", n.count), all, n.chosen > 0)
	checked = enabled(box, !l.busy()).Clicked()
	chevron, folder := lucide.ChevronRight, lucide.FolderClosed
	if open {
		chevron, folder = lucide.ChevronDown, lucide.FolderOpen
	}
	ui.Icon(chevron).Size(12, 12).Shrink(0).Color(mutedInk)
	ui.Icon(folder).Size(14, 14).Shrink(0).Color(amber500)
	ui.Text(firstText(row.label, " ")).FontSize(13).Mono().Color(ink).Ellipsis().EllipsisTooltip(true).Shrink(1).MinWidth(0)
	count := fmt.Sprintf("(%d)", n.count)
	if l.more && !l.limited() { // there may be others
		count = fmt.Sprintf("(%d+)", n.count)
	}
	ui.Text(count).FontSize(13).Color(mutedInk).Shrink(0).MarginLeft(4)
	return checked
}

func (l *keyList) declareLeaf(row keyRow, hovered bool) (checked bool) {
	n := row.node
	ui.Row().Size(16, 16).Shrink(0).Center().Children(func() {
		if on := n.chosen > 0; on || hovered {
			checked = enabled(checkSquare(trf("Select %s", n.key.Display), on, on), !l.busy()).Clicked()
		} else {
			ui.Icon(lucide.KeyRound).Size(14, 14).Color(mutedInk.WithAlpha(0.7))
		}
	})
	ui.Text(firstText(row.label, tr("(empty key)"))).FontSize(13).Mono().Color(ink).Ellipsis().EllipsisTooltip(true).Shrink(1).MinWidth(0)
	return checked
}

// checkSquare is a check box the size of the text beside it: on, off or in between.
func checkSquare(label string, all, some bool) ui.Box {
	return ui.ButtonBase(tr(label)).Size(14, 14).Shrink(0).Draw(func(d *ui.DrawContext) {
		r := d.Rect
		if !some {
			d.Canvas.RoundedBorder(r, 3, 1, mutedInk, raised)
			return
		}
		icon := lucide.Minus
		if all {
			icon = lucide.Check
		}
		d.Canvas.Rounded(r, 3, primaryInk)
		d.Canvas.DrawIcon(icon, gfx.Rect{X: r.X + 1, Y: r.Y + 1, Width: 12, Height: 12}, onPrimary)
	})
}

// rowTool is a button at the end of a row, which shows while the pointer is on the row.
func rowTool(label string, icon gfx.Icon, tint gfx.Color, shown, on bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	if enabled(button, on); !shown && !button.State().Focused {
		button.Opacity(0)
	}
	return button.Children(func() { ui.Icon(icon).Size(14, 14).Color(tint) })
}

func (l *keyList) declareFolderTools(n *keyNode, hovered bool) {
	if l.job != nil && l.job.kind == folderJob && l.job.folder.id == n.id {
		ui.Spinner().Size(14, 14).Shrink(0).MarginSides(0, 3, 0, 3)
	} else if rowTool("Refresh", lucide.RefreshCw, mutedInk, hovered, !l.busy()).Clicked() {
		ui.After(func() { l.refreshFolder(n) })
	}
	if l.wholeFolders() && rowTool("Delete group", lucide.Trash2, danger, hovered, !l.busy() && !l.page.readOnly()).Clicked() {
		ui.After(func() { l.askDeleteFolder(n) })
	}
}

// wholeFolders reports whether a folder stands for all keys whose names start as it does,
// so that it can be deleted as a whole.
func (l *keyList) wholeFolders() bool {
	return l.tree.groups == nil && !l.limited() && l.kind == "" && !l.persistent && !l.narrows()
}

// declareKeyFacts shows the type of a key and how long it lives. It reports whether that
// runs out.
func declareKeyFacts(key *redisKey, now time.Time) (ticking bool) {
	if key.Type != "" {
		ui.Row().Height(20).PadX(7).Radius(10).Border(1, hairline).Items(ui.Center).Shrink(0).Children(func() {
			ui.Text(key.Type).FontSize(12).Weight(gfx.WeightMedium).Color(redisInk(key.Type))
		})
	}
	if key.TTL == unknownTTL {
		return false
	}
	text := tr("no expiry")
	color, fill, edge := expiryInk, expiryFill, expiryEdge
	if key.TTL != noExpiry {
		left := key.left(now)
		text = firstText(ttlText(left), "expired")
		color, fill, edge = mutedInk, muted.WithAlpha(muted.Alpha*0.6), hairline
		if left <= 3600 {
			color, fill, edge = soonInk, soonFill, soonEdge
		}
		ticking = left > 0
	}
	ui.Row().Height(18).PadX(7).Radius(4).Border(1, edge).Background(fill).Items(ui.Center).Shrink(0).Children(func() {
		ui.Text(text).FontSize(11).Color(color)
	})
	return ticking
}

// click follows a click on a row: it opens a folder or shows a key. With Shift or Control
// it chooses too.
func (l *keyList) click(i int, modifiers gfx.Modifiers) {
	if i >= len(l.rows) || l.drag != nil && l.drag.active {
		return
	}
	n := l.rows[i].node
	if modifiers&(gfx.ModifierShift|ui.Primary) != 0 && !l.busy() {
		if l.tree.groups != nil && n.key == nil { // it is only opened
			ui.After(func() { l.toggle(n) })
			return
		}
		l.checkWith(i, modifiers&gfx.ModifierShift != 0)
		if n.key == nil {
			return
		}
	} else if n.key == nil {
		ui.After(func() { l.toggle(n) })
		return
	}
	l.selected = n.key.Raw
	l.page.details.followed = "" // it shows again, also when it was the choice before
	ui.Canvas().RequestFrame()
}

func (l *keyList) check(i int, canvas *gfx.Canvas) {
	info, _ := canvas.ClickInfo()
	l.checkWith(i, info.Modifiers&gfx.ModifierShift != 0)
}

// checkWith chooses a row or takes it back, or with span all rows from the last one.
func (l *keyList) checkWith(i int, span bool) {
	n := l.rows[i].node
	ui.Canvas().RequestFrame()
	if !span || l.tree.groups != nil { // a span would take groups that are closed
		l.choose(n, n.chosen < n.count)
		l.anchor = n
		return
	}
	from := i
	for j, row := range l.rows {
		if row.node == l.anchor {
			from = j
		}
	}
	for j := min(from, i); j <= max(from, i); j++ {
		l.choose(l.rows[j].node, true)
	}
	if l.anchor == nil {
		l.anchor = n
	}
}

// keyDrag chooses the keys the pointer is pulled over.
type keyDrag struct {
	from   int
	before map[string]bool // what was chosen
	y      float32
	to     int
	active bool
	id     gfx.ID
}

const dragSlack = 4 // pixels before a press becomes a drag

func (l *keyList) pressRow(element ui.Box, i int) {
	id := element.N().ID
	event, ok := ui.Canvas().PointerOn(id)
	if !ok || event.Kind != gfx.PointerDown || event.Button != gfx.PointerButtonPrimary || l.rows[i].node.key == nil || l.busy() || event.Modifiers != 0 {
		return
	}
	before := map[string]bool{}
	for raw := range l.chosen {
		before[raw] = true
	}
	l.drag = &keyDrag{from: i, to: i, before: before, y: event.Y, id: id}
}

func (l *keyList) followDrag() {
	d := l.drag
	if d == nil {
		return
	}
	event, ok := ui.Canvas().PointerOn(d.id)
	switch {
	case !ok:
	case event.Kind == gfx.PointerUp || !event.Captured:
		if event.Kind != gfx.PointerDown {
			ui.After(func() { l.drag = nil }) // a click that comes with it is no click
		}
	case d.active || event.Y > d.y+dragSlack || event.Y < d.y-dragSlack:
		d.active = true
		to := l.firstRow + int((event.Y-l.firstTop+keyRowHeight)/keyRowHeight) - 1
		to = min(max(to, 0), len(l.rows)-1)
		if to != d.to {
			d.to = to
			l.chooseDragged()
		}
	}
}

// chooseDragged turns the keys of a drag over, from what they were before it.
func (l *keyList) chooseDragged() {
	d := l.drag
	l.clearChosen()
	for raw := range d.before {
		l.chosen[raw] = true
		l.tree.choose(raw, true)
	}
	for i := min(d.from, d.to); i <= max(d.from, d.to); i++ {
		if n := l.rows[i].node; n.key != nil {
			l.choose(n, !d.before[n.key.Raw])
		}
	}
	ui.Canvas().RequestFrame()
}

func (l *keyList) declareMenu(element ui.Box, n *keyNode) {
	w := l.page.workspace
	ui.ContextMenu(element, func(menu *ui.MenuItems) {
		menu.RowHeight(24)
		menu.FontSize(13)
		idle := !l.busy()
		item := func(name string, icon gfx.Icon, on bool, act func()) {
			if menu.Item(tr(name)).Icon(icon).Disabled(!on).Clicked() {
				ui.After(act)
			}
		}
		if n.key != nil {
			if l.selected != n.key.Raw {
				l.selected = n.key.Raw
				ui.Canvas().RequestFrame()
			}
			if key := n.key; menu.Item(tr("View in a new tab")).Icon(lucide.SquareArrowOutUpRight).Clicked() {
				ui.After(func() { l.page.openDetail(key) })
			}
			if menu.Item(tr("Copy key name")).Icon(lucide.Copy).Clicked() {
				w.copyText(n.key.Display)
			}
			raw := n.key.Raw
			l.transferItems(menu, func() []string { return []string{raw} }, false)
			return
		}
		path := strings.Join(n.path, l.tree.separator)
		item("Search this key prefix", lucide.Search, true, func() {
			l.mode, l.fuzzy = searchNames, false
			l.field.SetText(subtreePattern(n.path, l.tree.separator))
			l.page.seeking = true
			l.submit()
		})
		item("Refresh", lucide.RefreshCw, idle, func() { l.refreshFolder(n) })
		item("Create key", lucide.Plus, !l.page.readOnly(), func() { l.page.create.begin(l.page, path+l.tree.separator) })
		if menu.Item(tr("Copy key path")).Icon(lucide.Copy).Clicked() {
			w.copyText(path)
		}
		if l.wholeFolders() {
			// The web client calls this "Delete loaded keys", but it deletes the others too.
			if menu.Item(tr("Delete group")).Icon(lucide.Trash2).Destructive().Disabled(!idle || l.page.readOnly()).Clicked() {
				ui.After(func() { l.askDeleteFolder(n) })
			}
		}
	})
}
