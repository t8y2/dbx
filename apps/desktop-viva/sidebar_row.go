package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The metrics of a row of TreeItem.vue.
const (
	treeRowHeight = 29
	treeIndent    = 16
	treeFontSize  = 14
	commentSize   = 11.9
)

// The colours of --sidebar-foreground and what is mixed from it.
var (
	sidebarInk, selectedLabel  gfx.Color
	connectionHover            gfx.Color
	rowSelected, rowFocused    gfx.Color
	rowLocated, rowLocatedEdge gfx.Color
	foundInk, foundSelected    gfx.Color
	commentInk, closedDatabase gfx.Color
	pressedFill, pressedEdge   gfx.Color
	nullableFill, notNullInk   gfx.Color
)

var _ = themed(func(pick shades) {
	sidebarInk = pick(ink, gfx.RGB(208, 208, 213))
	selectedLabel = pick(gfx.RGB(23, 23, 23), gfx.RGB(221, 221, 226))
	connectionHover = pick(gfx.RGB(245, 245, 245), gfx.RGB(44, 44, 48))
	rowSelected = pick(gfx.RGB(214, 214, 214), gfx.RGB(67, 67, 71))
	rowFocused = pick(gfx.RGB(211, 227, 245), gfx.RGB(33, 60, 89))
	rowLocatedEdge = pick(gfx.RGB(217, 139, 9), gfx.RGB(240, 187, 59))
	rowLocated = pick(rowLocatedEdge.WithAlpha(0.3), rowLocatedEdge.WithAlpha(0.32))
	foundInk = pick(gfx.RGBA(250, 204, 21, 0.42), gfx.RGBA(245, 158, 11, 0.36))
	foundSelected = pick(gfx.RGBA(250, 204, 21, 0.52), gfx.RGBA(245, 158, 11, 0.44))
	commentInk, closedDatabase = mutedInk.WithAlpha(0.6), mutedInk.WithAlpha(0.65)
	pressedFill, pressedEdge = primaryInk.WithAlpha(0.1), primaryInk.WithAlpha(0.3)
	nullableFill = muted.WithAlpha(0.5)
	notNullInk = pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 210, 48))
})

var (
	connectedInk    = gfx.RGB(0, 201, 80)
	notNullFill     = gfx.RGBA(254, 154, 0, 0.1)
	uniqueIndexInk  = gfx.RGB(251, 44, 54)
	primaryIndexInk = gfx.RGB(255, 105, 0)

	amber400  = gfx.RGB(255, 185, 0)
	amber500  = gfx.RGB(254, 154, 0)
	blue300   = gfx.RGB(142, 197, 255)
	blue400   = gfx.RGB(81, 162, 255)
	blue500   = gfx.RGB(43, 127, 255)
	cyan400   = gfx.RGB(0, 211, 242)
	cyan500   = gfx.RGB(0, 184, 219)
	emerald   = gfx.RGB(0, 188, 125)
	green400  = gfx.RGB(5, 223, 114)
	green500  = gfx.RGB(0, 201, 80)
	indigo    = gfx.RGB(97, 95, 255)
	orange300 = gfx.RGB(255, 184, 106)
	orange400 = gfx.RGB(255, 137, 4)
	purple    = gfx.RGB(173, 70, 255)
	sky       = gfx.RGB(0, 166, 244)
	sky400    = gfx.RGB(0, 188, 255)
	violet400 = gfx.RGB(166, 132, 255)
	violet500 = gfx.RGB(142, 81, 255)
	yellow    = gfx.RGB(240, 177, 0)
)

type nodeIcon struct {
	icon  *gfx.Icon
	color gfx.Color
}

var objectIcons = map[objectKind]nodeIcon{
	tableKind: {&lucide.Table, green500}, viewKind: {&lucide.Eye, purple}, materializedViewKind: {&lucide.Eye, indigo},
	procedureKind: {&lucide.ScrollText, blue500}, functionKind: {&lucide.Braces, amber500}, triggerKind: {&lucide.Zap, orange300},
	eventKind: {&lucide.Clock, orange400}, sequenceKind: {&lucide.ListTree, emerald}, objectIndexKind: {&lucide.Key, amber400},
	synonymKind: {&lucide.Link2, sky}, packageKind: {&lucide.Package, cyan500}, packageBodyKind: {&lucide.FileCode, cyan400},
	typeObjectKind: {&lucide.Braces, violet500}, collectionKind: {&lucide.Table, green400},
}

var detailGroupIcons = map[objectKind]nodeIcon{
	columnDetail: {&lucide.ListTree, green400}, objectIndexKind: {&lucide.Key, amber500}, foreignKeyDetail: {&lucide.Link, blue400},
	constraintDetail: {&lucide.Key, amber500}, triggerKind: {&lucide.Zap, orange400},
}

var detailIcons = map[objectKind]nodeIcon{
	objectIndexKind: {&lucide.Key, amber400}, foreignKeyDetail: {&lucide.Link, blue300},
	triggerKind: {&lucide.Zap, orange300}, partitionDetail: {&lucide.TableProperties, green400}, subpartitionDetail: {&lucide.TableProperties, green400},
}

func iconOf(n *treeNode, expanded bool) nodeIcon {
	folder := func(color gfx.Color) nodeIcon {
		if expanded {
			return nodeIcon{&lucide.FolderOpen, color}
		}
		return nodeIcon{&lucide.FolderClosed, color}
	}
	switch n.kind {
	case connectionGroupNode:
		return folder(amber500)
	case databaseGroupNode:
		return folder(emerald)
	case databaseNode:
		if n.vectors {
			return nodeIcon{&lucide.Database, cyan500}
		}
		if n.loaded {
			return nodeIcon{&lucide.Database, yellow}
		}
		return nodeIcon{&lucide.Database, closedDatabase}
	case mqNode:
		return nodeIcon{&lucide.FolderOpen, sky}
	case overviewNode:
		return nodeIcon{&lucide.Gauge, sky}
	case keysNode:
		switch n.of {
		case etcdUsersNote:
			return nodeIcon{&lucide.ShieldCheck, sky}
		case etcdDashboardNote:
			return nodeIcon{&lucide.Gauge, sky}
		}
		return nodeIcon{&lucide.KeyRound, yellow}
	case redisNode:
		return nodeIcon{&lucide.Database, redisDatabaseInk}
	case linkedNode:
		switch {
		case n.at.isLinked():
			return folder(sky400)
		case n.linked.Catalog != "":
			return nodeIcon{&lucide.Database, yellow}
		case n.linked.Server != "":
			return nodeIcon{&lucide.Server, blue400}
		}
		return nodeIcon{&lucide.Network, blue500}
	case schemaNode:
		return folder(amber500)
	case partitionsNode:
		return folder(green400)
	case groupNode, objectNode:
		if n.object.isItems() {
			return itemsIcon
		}
		if n.object.holdsVectors() {
			return vectorIcon
		}
		return objectIcons[n.of]
	case detailGroupNode:
		if n.of == partitionDetail || n.of == subpartitionDetail {
			return folder(green400)
		}
		return detailGroupIcons[n.of]
	case detailNode:
		if n.of == constraintDetail {
			return nodeIcon{&lucide.Database, mutedInk}
		}
		if n.of != columnDetail {
			return detailIcons[n.of]
		}
		switch n.index {
		case primaryIndex:
			return nodeIcon{&lucide.Key, primaryIndexInk}
		case uniqueIndex:
			return nodeIcon{&lucide.Hash, uniqueIndexInk}
		case plainIndex:
			return nodeIcon{&lucide.Hash, green500}
		}
		return nodeIcon{&lucide.Columns3, mutedInk}
	case memberNode:
		if icon, ok := objectIcons[n.of]; ok { // a procedure or function of a package
			return icon
		}
		return nodeIcon{&lucide.Columns3, mutedInk}
	case queriesNode:
		return folder(blue500)
	case queryNode:
		return nodeIcon{&lucide.FileCode, blue400}
	case extensionsNode, eventTriggersNode:
		return nodeIcon{&lucide.Package, violet500}
	case namespaceNode:
		return nodeIcon{&lucide.FolderOpen, sky}
	case nacosAccessNode:
		return nodeIcon{&lucide.ShieldCheck, sky}
	case gridFSNode:
		return nodeIcon{&lucide.Archive, cyan500}
	case systemNode:
		return nodeIcon{&lucide.Gauge, emerald}
	case usersNode:
		return nodeIcon{&lucide.Users, ink}
	case linksNode, linkNode:
		return nodeIcon{&lucide.Link2, sky}
	case extensionNode, eventTriggerNode:
		return nodeIcon{&lucide.Package, violet400}
	}
	return nodeIcon{&lucide.Plus, primaryInk}
}

// paintRow is what is under a row: a band with a bar at the edge when it is selected,
// blue while the tree has the keyboard.
func (s *sidebar) paintRow(canvas *gfx.Canvas, row gfx.Rect, i int, look ui.TreeHighlight) {
	if s.flash.shows(canvas, s.rows[i].node) {
		canvas.Fill(row, rowLocated)
		canvas.Border(row, 2, rowLocatedEdge, gfx.Color{})
		return
	}
	focused := s.tree.HasFocus()
	tint, tinted := s.tint(s.rows[i].node, look, focused)
	switch {
	case tinted:
		canvas.Fill(row, tint)
	case look.Selected && focused:
		canvas.Fill(row, rowFocused)
	case look.Selected:
		canvas.Fill(row, rowSelected)
	case look.Hovered && s.rows[i].node.kind == connectionNode:
		canvas.Fill(row, connectionHover)
	case look.Hovered:
		canvas.Fill(row, accent)
	}
	if look.Hovered {
		s.paintPick(canvas, row, s.rows[i].node)
	}
	if look.Selected {
		canvas.Fill(gfx.Rect{X: row.X, Y: row.Y, Width: 3, Height: row.Height}, primaryInk)
	}
}

// tint is the colour of a row of a connection that was given one. It is stronger for
// the connection of the active tab.
func (s *sidebar) tint(n *treeNode, look ui.TreeHighlight, focused bool) (gfx.Color, bool) {
	id := n.at.ConnectionID
	chosen := s.groups.colors[id]
	if connection := s.workspace.connection(id); connection != nil {
		chosen = firstText(connection.Color, chosen)
	} else if group := s.groups.layout.group(n.group); group != nil {
		chosen = group.Color
	}
	color, ok := parseHexColor(chosen)
	tab := s.workspace.tab()
	active := tab != nil && tab.at.ConnectionID == id
	switch {
	case look.Selected && focused:
		color.Alpha = 0.22
	case look.Selected:
		color.Alpha = 0.18
	case look.Hovered && active:
		color.Alpha = 0.2
	case look.Hovered:
		color.Alpha = 0.16
	case active:
		color.Alpha = 0.14
	default:
		color.Alpha = 0.08
	}
	return color, ok
}

// parseHexColor reads the #rrggbb of a connection's settings.
func parseHexColor(text string) (gfx.Color, bool) {
	digits, ok := strings.CutPrefix(text, "#")
	value, err := strconv.ParseUint(digits, 16, 32)
	if !ok || err != nil || len(digits) != 6 {
		return gfx.Color{}, false
	}
	return gfx.RGB(uint8(value>>16), uint8(value>>8), uint8(value)), true
}

// declareRow is what is in a row after its chevron.
func (s *sidebar) declareRow(i int) {
	row := s.rows[i]
	n := row.node
	content := ui.Row().Basis(0).Grow(1).FillHeight().Gap(8).Items(ui.Center).LabelFor(s.tree.RowID(i))
	if !n.branch() {
		content.PadLeft(26) // the place of the chevron, which a leaf leaves empty
	}
	if source, _, ok := s.tree.DragSource(); ok && source == i {
		content.Opacity(0.5)
	}
	if n.kind == indexFilterNode {
		content.PadSides(0, 8, 0, 0).Children(func() { s.declareIndexFilter(n) })
		return
	}
	content.Children(func() { s.declareContent(row) })
	if hint := n.hint(); hint != "" {
		content.Tooltip(hint).TooltipOn(ui.TooltipRight)
	}
	s.declareMenu(content, n)
}

func (s *sidebar) declareContent(row treeRow) {
	n := row.node
	content := ui.Row().Basis(0).Grow(1).FillHeight().Gap(8).Items(ui.Center)
	if n.comment != "" {
		content.PadRight(4)
	}
	content.Children(func() {
		if n.kind == connectionNode {
			s.declareLogo(n)
		} else {
			icon, size := iconOf(n, row.expanded), float32(14)
			if n.kind == connectionGroupNode {
				icon, size = iconOf(n, n.expanded), 16
			}
			ui.Icon(*icon.icon).Size(size, size).Shrink(0).Color(icon.color)
		}
		s.declareLabel(n)
		s.declareState(n)
		if n.kind == linksNode {
			s.declareManageLinks(n)
		}
	})
}

func (s *sidebar) declareLabel(n *treeNode) {
	if n.kind == connectionGroupNode {
		s.declareGroupLabel(n)
		return
	}
	comment := n.comment
	if n.kind == extensionNode || n.kind == eventTriggerNode {
		comment = ""
	}
	if comment == "" {
		s.declareName(n)
		return
	}
	// The name and what belongs to it keep their width, and the comment gets what is left.
	found := foundInk
	if n == s.selected {
		found = foundSelected
	}
	ui.Row().Basis(0).Grow(1).MinWidth(0).Items(ui.Center).Children(func() {
		ui.Row().Shrink(0).MaxWidthPercent(100).Gap(8).Items(ui.Center).Children(func() { s.declareName(n) })
		ui.Text(comment).FontSize(commentSize).Color(commentInk).Ellipsis().MarginLeft(16).Basis(0).Grow(1).MinWidth(0).
			Highlight(s.search.mark(comment), found)
	})
}

func (s *sidebar) declareName(n *treeNode) {
	weight, color, found := gfx.WeightRegular, sidebarInk, foundInk
	switch {
	case n == s.selected:
		weight, color, found = gfx.WeightSemibold, selectedLabel, foundSelected
	case n.kind == connectionNode:
		weight = gfx.WeightMedium
	}
	// The padding puts the letters where the browser has them, which centers the line
	// box of the interface font.
	label := ui.Text(n.shown()).FontSize(treeFontSize).Color(color).Weight(weight).Ellipsis().Shrink(1).MinWidth(0).PadBottom(2)
	if n.kind == connectionNode {
		label.Basis(0).Grow(1)
	}
	if n.kind != groupNode && n.kind != detailGroupNode {
		label.Highlight(s.search.mark(n.shown()), found)
	}
	s.declarePin(n)
	if n.object.Invalid && n.kind == objectNode {
		ui.Text(tr("INVALID")).FontSize(10).Color(danger).Shrink(0)
	}
	if n.kind == detailNode && n.of == columnDetail {
		if n.nullable {
			badge("Nullable", 4, nullableFill, mutedInk, gfx.WeightRegular)
		} else {
			badge("Not null", 4, notNullFill, notNullInk, gfx.WeightRegular)
		}
	}
	if len(n.object.Aliases) > 0 {
		ui.Row().Gap(4).Shrink(1).MinWidth(0).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Link2).Size(12, 12).Shrink(0).Color(sky400)
			ui.Text(strings.Join(n.object.Aliases, ", ")).FontSize(12).Color(mutedInk).Ellipsis().MinWidth(0).Highlight(s.search.mark(strings.Join(n.object.Aliases, ", ")), found)
		})
	}
	if alias := s.alias(n); alias != "" {
		ui.Text(alias).FontSize(12).Color(mutedInk).Ellipsis().Shrink(1).MinWidth(0).Highlight(s.search.mark(alias), found)
	}
	if n.note != "" {
		ui.Text(n.note).FontSize(12).Color(mutedInk).Ellipsis().Shrink(1).MinWidth(0)
	}
	if n.counted && n.loaded && n.countsChildren() {
		count := strconv.Itoa(n.count())
		if s.filterOf(n) != nil {
			count += " · " + trIn("tree.tableNameFilterActive", "filtered")
		}
		ui.Text(count).FontSize(10).Color(mutedInk).Shrink(0)
	}
	if (n.kind == databaseNode || n.kind == schemaNode || n.kind == namespaceNode) && s.marksProduction(n) {
		productionBadge()
	}
	if n.standard {
		badge(trIn("editor.defaultDatabase", "Default"), 7, muted, selectedLabel, gfx.WeightMedium)
	}
}

func badge(text string, pad float32, fill, color gfx.Color, weight float32) {
	ui.Row().Height(16).PadX(pad).Radius(6).Shrink(0).Items(ui.Center).Background(fill).Children(func() {
		ui.Text(tr(text)).FontSize(10).Color(color).Weight(weight)
	})
}

func (n *treeNode) countsChildren() bool {
	return n.kind == groupNode || n.kind == detailGroupNode || n.kind == partitionsNode
}

func (n *treeNode) count() int {
	count := len(n.children)
	if count > 0 && n.children[count-1].kind == moreNode {
		count--
	}
	return count
}

// declareState is the end of a row: whether the connection or database is open, and
// why the last load failed.
func (s *sidebar) declareState(n *treeNode) {
	if n.kind == connectionNode && s.connected(n) || n.kind == databaseNode && n.loaded && !s.lost(n.at.ConnectionID) {
		ui.Row().Size(6, 6).Shrink(0).Radius(3).Background(connectedInk)
	}
	s.declareMarks(n)
	if n.failure != "" && n.kind == connectionNode {
		s.declareConnectionFailure(n)
	} else if n.failure != "" {
		ui.KeyInt(n.id)
		retry := ui.ButtonBase(trf("Retry: %s", n.failure)).Size(16, 16).Shrink(0).Radius(4).Tooltip(n.failure).TooltipOn(ui.TooltipRight)
		retry.Children(func() { ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(amber500) })
		if retry.Clicked() {
			ui.After(func() { s.retry(n) })
		}
	}
	if n.kind == connectionNode {
		s.declarePick(n)
	}
}

// hint is what resting on a row tells beyond its label.
func (n *treeNode) hint() string {
	if n.comment == "" || n.kind == extensionNode || n.kind == eventTriggerNode {
		return ""
	}
	return n.label + "\n" + n.comment
}

func rowLabel(n *treeNode) string {
	if n.failure != "" {
		return fmt.Sprintf("%s, failed: %s", n.label, n.failure)
	}
	return n.label
}
