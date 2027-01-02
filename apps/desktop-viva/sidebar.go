package main

import (
	"cmp"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sidebar lists the connections and what is in them. What it shows and how it behaves
// follows AppSidebar.vue, ConnectionTree.vue and TreeItem.vue.
type sidebar struct {
	workspace *workspace
	contents  *sidebarTree
	tree      ui.TreeState
	rows      []treeRow
	stale     bool // the rows have to be made again before the next paint of them
	selected  *treeNode
	used      bool      // rather than a tab, by the user's last step
	seeking   bool      // the field is to have the keyboard
	focused   gfx.ID    // the row the keyboard was on in the last paint
	shown     *treeNode // to scroll to in the next paint
	flash     flash

	field       ui.Field
	search      sidebarSearch
	invalid     bool               // the regular expression is not one
	folded      map[*treeNode]bool // the branches closed while searching
	order       connectionOrder
	activeOnly  bool
	optionsOpen bool
	opened      []openedObject
	rowState    connectionRows
	groups      connectionGroups
	picks       pickedConnections
	objects     pickedObjects
	copied      []writtenTable // in the tree, to be pasted there
	arrangement treeArrangement
	offered     map[connection]menuEntries
	filter      filterForm
	visible     visiblePicker
	slow        map[ui.ToastID]string     // the connections that took too long, by what was said of them
	indices     map[string]*indicesFilter // of the Elasticsearch connections, by their ID
	customizer  menuCustomizer
	ddl         ddlDialog
	ddlRead     ddlCache
	source      sourceDialog
	// viewTransfers is by the type of database whether its views can be pasted elsewhere.
	viewTransfers map[string]bool
}

type connectionOrder uint8

const (
	savedOrder connectionOrder = iota
	ascendingOrder
	descendingOrder
)

// flash marks a row for a moment after it was located.
type flash struct {
	node  *treeNode
	until time.Duration
}

const flashTime = 2200 * time.Millisecond

func (f *flash) shows(canvas *gfx.Canvas, node *treeNode) bool {
	if f.node != node {
		return false
	}
	if f.until == 0 {
		f.until = canvas.Now() + flashTime
	}
	if canvas.Now() >= f.until {
		*f = flash{}
		return false
	}
	canvas.RequestFrameIn(f.until - canvas.Now())
	return true
}

func (s *sidebar) init(w *workspace) {
	s.workspace = w
	s.contents = newSidebarTree(w.core.callTree, w.background.run, func() { s.stale = true }, func() {
		w.noteOpenConnections()
		for _, root := range s.contents.roots {
			if root.loaded {
				s.entries(root.at.ConnectionID) // so the first menu is complete
			}
		}
	})
	s.contents.below, s.contents.filter = s.below, s.filterOf
	s.contents.failed = func(n *treeNode, err error) {
		if strings.TrimSpace(s.field.Text()) == "" { // a search opens what the user did not ask for
			w.reportConnection(n.at.ConnectionID, err)
			if n.kind == connectionNode {
				w.offerDriver(n.at.ConnectionID, err.Error())
			}
		}
	}
	s.folded, s.stale = map[*treeNode]bool{}, true
	s.tree.Node = func(i int) ui.TreeNode {
		row := s.rows[i]
		return ui.TreeNode{
			Depth: row.depth, Branch: row.node.branch(), Expanded: row.expanded,
			Selected: row.node == s.selected || s.picks.ids[row.node.at.ConnectionID] && row.node.kind == connectionNode || s.objects.nodes[row.node], Loading: row.node.loading,
		}
	}
	s.tree.Key = func(i int) int { return s.rows[i].node.id }
	s.tree.Highlight = s.paintRow
	s.tree.RowHeight, s.tree.Indent, s.tree.Inset = treeRowHeight, treeIndent, 4
	s.tree.CanDrop = s.canDrop
	s.tree.Disclosure = &components.TreeDisclosure{Size: 14}
}

func (s *sidebar) declare(w *workspace) {
	w.plugins.menus.follow()
	if s.contents == nil {
		s.init(w)
	}
	if s.contents.follow(w.connections) {
		s.stale = true
		if s.selected != nil && !s.holds(s.selected) {
			s.selected = nil
		}
	}
	ui.Column().FillWidth().FillHeight().Background(chrome).Children(func() {
		s.declareBar()
		s.declareSearch()
		s.declareTree()
		s.declareEndpoint()
		w.declareShortcutList()
	})
	s.declareNewGroupQuestion()
	s.declareGroupDeletion()
	s.declareDatabaseGroupForm()
	s.declareFilter()
	s.visible.declare(s)
}

// declareBar is the bar at the top.
func (s *sidebar) declareBar() {
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(2).Items(ui.Center).Children(func() {
		if picked := s.picked(); len(picked) > 0 {
			s.declarePickBar(picked)
			return
		}
		s.workspace.declareTransferMenu()
		ui.Spacer()
		if sidebarButton(trIn("sidebar.collapseAll", "Collapse all"), 20, lucide.ChevronsDownUp) {
			ui.After(s.collapseAll)
		}
		if sidebarButton("New Group", 20, lucide.FolderPlus) {
			ui.After(func() { s.createGroup("") })
		}
		if sidebarButton("Refresh", 20, lucide.RefreshCw) {
			ui.After(s.refreshAll)
		}
		if sidebarButton("Collapse sidebar", 24, lucide.ChevronsLeft) {
			ui.After(func() { s.workspace.showSidebar(false) })
		}
	})
	ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
}

func sidebarButton(name string, size float32, icon gfx.Icon) bool {
	button := ui.ButtonBase(tr(name)).Size(size, size).Shrink(0).Radius(6).Color(mutedInk).
		Hover(ui.Look{}.Background(accent).Color(ink)).Tooltip(tr(name))
	button.Children(func() { ui.Icon(icon).Size(16, 16).StateFrom(button).Color(mutedInk).Hover(ui.Look{}.Color(ink)) })
	return button.Clicked()
}

// declareSearch is the row with the search field and what narrows the tree.
func (s *sidebar) declareSearch() {
	ui.Row().FillWidth().Height(32).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Children(func() {
		s.declareField()
		if searchButton("Locate in sidebar", false, func() { ui.Icon(lucide.LocateFixed).Size(14, 14).Color(mutedInk) }).Clicked() {
			ui.After(s.locateTab)
		}
		custom := s.search.mode != fuzzyMatch || s.search.expanded || s.order != savedOrder
		options := searchButton("Sort and filter · Search settings", custom, func() {
			ui.Icon(lucide.SlidersHorizontal).Size(14, 14).Color(pressedInk(custom))
		})
		if options.Clicked() {
			s.optionsOpen = !s.optionsOpen
		}
		ui.Menu(options, &s.optionsOpen, s.declareOptions)
		active := slices.ContainsFunc(s.contents.roots, s.connected)
		filter := searchButton("Show active connections only", s.activeOnly, func() {
			if active {
				ui.Row().Size(6, 6).Radius(3).Background(connectedInk)
			} else {
				ui.Row().Size(12, 12).Radius(6).Border(1.5, pressedInk(s.activeOnly))
			}
		})
		if filter.Clicked() {
			ui.After(func() { s.activeOnly, s.stale = !s.activeOnly, true })
		}
	})
}

func pressedInk(pressed bool) gfx.Color {
	if pressed {
		return primaryInk
	}
	return mutedInk
}

// searchButton is a square button beside the search field, filled while what it
// controls is on.
func searchButton(name string, pressed bool, content func()) ui.Box {
	fill, edge := gfx.Color{}, hairline
	if pressed {
		fill, edge = pressedFill, pressedEdge
	}
	button := ui.ButtonBase(tr(name)).Size(24, 24).Shrink(0).Radius(6).Border(1, edge).Background(fill).
		Hover(ui.Look{}.Background(accent)).Tooltip(tr(name))
	button.Children(content)
	return button
}

func (s *sidebar) focusSearch() {
	if s.workspace.panes.layout.SidebarHidden {
		s.workspace.showSidebar(true)
	}
	s.seeking = true
	ui.Canvas().RequestFrame()
}

func (s *sidebar) declareField() {
	edge := hairline
	if s.invalid {
		edge = danger
	}
	box := ui.Row().Basis(0).Grow(1).HitWith(ui.ID(), "", gfx.HitOptions{Presentational: true}).Height(24).Radius(6).Border(1, edge).Background(paper).PadLeft(5).PadRight(1).Items(ui.Center).
		Focused(ui.Look{}.Ring(1, ring))
	box.StateFrom(box).Children(func() {
		if s.search.query != "" && s.contents.loads > 0 {
			ui.Spinner().Size(12, 12).Shrink(0)
		} else {
			ui.Icon(lucide.Search).Size(12, 12).Shrink(0).Color(mutedInk)
		}
		field := ui.TextFieldBase(&s.field, tr("Search..."), tr("Search...")).Basis(0).Grow(1).FillHeight().FontSize(12).MarginLeft(7).PlaceholderColor(mutedInk).
			OnKey(func(event gfx.KeyEvent) gfx.EventResult {
				if event.Release || event.Key != gfx.KeyEscape && event.Key != gfx.KeyEnter {
					return gfx.EventResult{}
				}
				if event.Key == gfx.KeyEscape {
					s.field.SetText("")
				} else {
					s.openFirst()
				}
				return gfx.EventResult{Handled: true, Repaint: true}
			})
		if s.seeking {
			s.seeking = false
			ui.Canvas().RequestFocus(field.N().ID)
		}
		if s.field.Text() != "" {
			clearButton := ui.ButtonBase(tr("Clear")).Size(20, 20).Shrink(0).Radius(4).Hover(ui.Look{}.Background(accent))
			clearButton.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
			if clearButton.Clicked() {
				s.field.SetText("")
			}
		}
		fill := gfx.Color{}
		color := pressedInk(s.search.regex)
		if s.search.regex {
			fill = pressedFill
		}
		regex := ui.ButtonBase(tr("Regex search")).Size(20, 20).Shrink(0).Radius(4).Background(fill).Hover(ui.Look{}.Background(accent)).
			Tooltip(tr("Match sidebar names and comments with regular expressions."))
		regex.Children(func() { ui.Text(".*").FontSize(10).Mono().Color(color) })
		if regex.Clicked() {
			s.search.regex = !s.search.regex
			s.searchChanged()
		}
	})
	if query := strings.TrimSpace(s.field.Text()); query != s.search.query {
		s.search.query = query
		s.folded = map[*treeNode]bool{}
		s.searchChanged()
	}
}

// searchChanged applies what the search row now asks for. The rows are made again
// before the tree below is declared.
func (s *sidebar) searchChanged() {
	s.invalid = !s.search.compile()
	s.stale = true
	if s.search.query != "" && !s.search.expanded {
		s.contents.discover()
	}
	ui.Canvas().RequestFrame()
}

func (s *sidebar) declareOptions(menu *ui.MenuItems) {
	menu.RowHeight(28)
	menu.Align(ui.End)
	menu.Label(tr("Search settings"))
	if menu.Item(tr("Search expanded branches only")).Checked(s.search.expanded).Toggled() {
		s.search.expanded = !s.search.expanded
		s.searchChanged()
	}
	menu.Separator()
	menu.Label(tr("Search matching"))
	for mode, name := range []string{"Smart matching", "Contains text", "Exact name"} {
		if menu.Item(tr(name)).Chosen(s.search.mode == matchMode(mode)).Disabled(s.search.regex).Toggled() {
			s.search.mode = matchMode(mode)
			s.searchChanged()
		}
	}
	menu.Separator()
	menu.Label(tr("Sort connections"))
	for order, name := range []string{"Manual order", "Name: A–Z", "Name: Z–A"} {
		if menu.Item(tr(name)).Chosen(s.order == connectionOrder(order)).Toggled() {
			s.order = connectionOrder(order)
			s.stale = true
			ui.Canvas().RequestFrame()
		}
	}
}

func (s *sidebar) declareTree() {
	if s.stale {
		s.rows, s.stale = s.contents.rows(s.arrange(), &s.search, s.folded), false
	}
	if len(s.contents.roots) == 0 && len(s.groups.layout.Groups) == 0 {
		emptyNote("No connections yet", 32)
		return
	}
	if len(s.rows) == 0 && s.search.query != "" && s.contents.loads == 0 && !s.invalid {
		emptyNote("No matches", 20)
	}
	if s.shown != nil {
		if i := s.rowOf(s.shown); i >= 0 {
			s.tree.ScrollIntoView(i)
			s.shown = nil
		}
	}
	var area ui.Box
	ui.Column().FillWidth().Basis(0).Grow(1).Clip().EllipsisTooltip(true).EllipsisTooltipOn(ui.TooltipRight).Children(func() {
		area = ui.Tree(&s.tree, len(s.rows), s.name, s.declareRow).Fill()
		s.declareSticky()
	}).DrawOver(s.drawDragged)
	s.followDrag()
	canvas := ui.Canvas()
	if i, ok := s.tree.Toggled(); ok {
		canvas.RequestFocus(s.tree.RowID(i))
		row := s.rows[i]
		s.selected, s.used = row.node, true
		ui.After(func() { s.toggle(row) })
	}
	if i, ok := s.tree.Chosen(); ok {
		click, _ := canvas.ClickInfo()
		row := s.rows[i]
		several := s.pickWith(click.Modifiers, row.node) || s.pickObject(click.Modifiers, row.node)
		s.selected, s.used = row.node, true
		ui.After(func() {
			if several {
				return
			}
			s.picks.clear()
			s.objects.clear()
			if click.Modifiers&gfx.ModifierAlt != 0 && row.node.kind == objectNode && row.node.of.opensData() {
				s.openData(row.node, true)
			} else {
				s.activate(row, click.Clicks > 1)
			}
		})
	}
	s.followFocus(canvas)
	s.shortcuts(area)
}

// emptyNote says why there are no rows.
func emptyNote(text string, top float32) {
	ui.Row().FillWidth().Shrink(0).Justify(ui.Center).PadTop(top).Children(func() {
		ui.Text(tr(text)).FontSize(12).Color(mutedInk)
	})
}

func (s *sidebar) name(i int) string { return rowLabel(s.rows[i].node) }

func (s *sidebar) rowOf(node *treeNode) int {
	return slices.IndexFunc(s.rows, func(row treeRow) bool { return row.node == node })
}

// followFocus selects the row the arrow keys went to.
func (s *sidebar) followFocus(canvas *gfx.Canvas) {
	if canvas.Focused() == s.focused {
		return
	}
	s.focused = canvas.Focused()
	first, last := s.tree.Visible()
	for i := max(first, 0); i <= last && i < len(s.rows); i++ {
		if s.tree.RowID(i) == s.focused && s.selected != s.rows[i].node {
			if canvas.Pressed() == s.focused {
				s.picks.pressed, s.picks.before = s.rows[i].node, s.selected
			}
			s.selected, s.used = s.rows[i].node, true
			s.uncover(i)
			canvas.RequestFrame()
		}
	}
}

func (s *sidebar) shortcuts(area ui.Box) {
	n := s.selected
	if n == nil || n.kind == indexFilterNode {
		return
	}
	if pressedIn(area, "focusSearch") {
		s.focusSearch()
	}
	connected := n.kind == connectionNode && s.connected(n)
	if pressedIn(area, "editSidebarConnection") && n.kind == connectionNode {
		s.workspace.editConnection(n.at.ConnectionID)
	}
	if pressedIn(area, "disconnectSidebarConnection") && connected {
		s.contents.disconnect(n)
		s.stale = true
	}
	if pressedIn(area, "viewTableDdl") && n.kind == objectNode && n.of.opensData() && n.of != collectionKind {
		s.viewDDL(n)
	}
	if pressedIn(area, "copySidebarSelection") {
		s.copyNames(n)
	}
	if pressedIn(area, "executeSql") && s.offers(n, "defaultQuery") {
		ui.After(func() { s.workspace.openDefaultQuery(s.queriedAt(n)) })
	}
	if pressedIn(area, "refreshData") {
		ui.After(func() { s.refresh(n) })
	}
	if pressedIn(area, "editSidebarTableStructure") && n.kind == objectNode && n.of == tableKind && s.workspace.changesTables(n.at) {
		s.workspace.openStructure(n.request())
	}
	if pressedIn(area, "createSidebarTable") && s.holdsTables(n) && s.workspace.changesTables(n.at) {
		s.workspace.createTable(n.at)
	}
	if pressedIn(area, "createSidebarDatabase") && (n.kind != connectionNode || s.connected(n)) && s.offers(n, "createDatabase") {
		s.workspace.createDatabase(n.at.ConnectionID)
	}
	if len(s.picks.ids)+len(s.objects.nodes) > 0 && area.Shortcut(0, "escape") {
		s.picks.clear()
		s.objects.clear()
		ui.Canvas().RequestFrame()
	}
	// A key is for the first who asks for it, so each is asked for once.
	if area.Shortcut(0, "f2") {
		switch {
		case n.object.ordinary() && n.kind == objectNode && n.of == collectionKind:
			s.workspace.renameCollection(n.request())
		case s.renames(n):
			s.workspace.renameObject(n.request())
		case n.kind == databaseNode && s.offers(n, "rename"):
			s.workspace.renameDatabase(n.at)
		case n.kind == schemaNode && s.offers(n, "rename"):
			s.workspace.renameSchema(n.at)
		case n.kind == connectionGroupNode:
			s.renameGroup(n)
		case n.kind == databaseGroupNode:
			s.renameDatabaseGroup(n)
		}
	}
	if area.Shortcut(0, "delete") {
		if n.kind == databaseGroupNode {
			s.arrangement.deleting = n
		} else if n.kind == connectionGroupNode {
			s.askDeleteGroup(n)
		} else if n.kind == connectionNode {
			s.workspace.deleteConnections(s.actsOn(n.at.ConnectionID))
		} else if n.kind == queryNode {
			s.workspace.library.panel.ask(s.workspace, n.savedID)
		} else if s.nacosChanges(n) {
			ui.After(func() { s.workspace.deleteNamespace(n) })
		} else if s.droppable(n) {
			ui.After(func() { s.drop(n) })
		}
	}
}

// toggle opens or closes the branch of a row. A branch a search opened is closed for
// that search only.
func (s *sidebar) toggle(row treeRow) {
	s.stale = true
	if row.node.kind == keysNode {
		s.workspace.openKeysNode(row.node)
		return
	}
	if row.node.kind == redisNode { // nothing is in it, but the web client has the arrow too
		s.workspace.openRedis(row.node.at)
		return
	}
	if row.node.isMqtt(s.workspace) {
		s.workspace.openMqtt(row.node.at)
		return
	}
	if row.found {
		s.folded[row.node] = !s.folded[row.node]
		return
	}
	if row.node.kind == connectionGroupNode {
		s.toggleGroup(row.node)
		return
	}
	if row.node.kind == databaseGroupNode {
		s.toggleDatabaseGroup(row.node)
		return
	}
	s.contents.toggle(row.node)
}

// activate is a click on a row. The second click of a double click only counts on
// groups, which open and close with each.
func (s *sidebar) activate(row treeRow, again bool) {
	n := row.node
	group := n.countsChildren() || n.kind == connectionGroupNode || n.kind == databaseGroupNode || n.kind == extensionsNode || n.kind == eventTriggersNode
	if again && n.kind == connectionNode && s.hasDatabases(n) {
		s.workspace.openDatabases(n.at.ConnectionID)
		return
	}
	if again && !group {
		return
	}
	if n.isMqtt(s.workspace) {
		s.workspace.openMqtt(n.at)
		return
	}
	if n.kind == connectionNode && s.workspace.databaseType(n.at) == pluginDatabase {
		if connection := s.workspace.connection(n.at.ConnectionID); connection != nil {
			s.workspace.openPluginConnection(connection)
		}
	}
	switch {
	case n.kind == moreNode:
		s.contents.loadMore(n)
		s.stale = true
	case n.kind == queryNode:
		s.openQuery(n)
	case n.kind == mqNode:
		s.workspace.openMqNode(n)
	case n.kind == overviewNode:
		s.workspace.openConsulOverview(n.at.ConnectionID)
	case n.kind == keysNode:
		s.workspace.openKeysNode(n)
	case n.kind == redisNode:
		s.workspace.openRedis(n.at)
	case n.kind == namespaceNode || n.kind == nacosAccessNode:
		s.openNacosNode(n)
	case n.kind == objectNode && n.of.opensData():
		s.openData(n, false)
	case n.kind == objectNode && n.of == eventKind:
		s.workspace.openEvent(n.at, n.object.Name, false)
	case n.kind == objectNode && (n.of == packageKind || n.of == typeObjectKind) && n.branch():
		s.toggle(row)
	case n.kind == objectNode && s.readsSource(n):
		s.openSource(n)
	case n.kind == memberNode && n.object.ParentName != "":
		s.workspace.openPackageMember(n)
	case n.kind == detailNode && n.of == triggerKind:
		trigger, _ := n.trigger()
		s.workspace.openSource(trigger, n.label)
	case n.kind == gridFSNode:
		s.workspace.openBuckets(n.at)
	case n.kind == systemNode:
		s.workspace.openMeiliServer(n.at.ConnectionID)
	case n.kind == usersNode:
		s.workspace.openUsers(n.at.ConnectionID)
	case n.kind == linkNode:
		s.workspace.openLinks(n.at, n.label, n.object.Schema)
	case n.kind == extensionNode || n.kind == eventTriggerNode:
		s.workspace.openDetails(n)
	case n.branch():
		s.toggle(row)
	}
}

// openFirst opens the first table a search found, for Enter in its field.
func (s *sidebar) openFirst() {
	if s.search.query == "" {
		return
	}
	i := slices.IndexFunc(s.rows, func(row treeRow) bool { return row.node.kind == objectNode && row.node.of.opensData() })
	if i >= 0 {
		s.selected = s.rows[i].node
		s.openData(s.selected, false)
	}
}

func (s *sidebar) refresh(n *treeNode) {
	if n.kind == connectionGroupNode {
		for _, child := range n.children {
			s.refresh(child)
		}
		return
	}
	if n.kind == detailNode || n.kind == memberNode || n.kind == linkNode || n.kind == objectNode && !n.branch() || n.kind == extensionNode || n.kind == eventTriggerNode || n.kind == redisNode || n.kind == mqNode || n.kind == keysNode || n.kind == overviewNode || n.kind == systemNode || n.kind == namespaceNode || n.kind == nacosAccessNode {
		n = n.parent
	}
	s.workspace.metadata.forget(n.at.ConnectionID) // completion reads the names again too
	s.contents.refresh(n)
	s.stale = true
}

func (s *sidebar) retry(n *treeNode) {
	if n.kind == moreNode {
		s.contents.loadMore(n)
	} else {
		s.contents.open(n, nil)
	}
	s.stale = true
}

func (s *sidebar) refreshAll() {
	for _, root := range s.contents.roots {
		if root.expanded {
			s.contents.refresh(root)
		}
	}
	s.stale = true
}

// declareEndpoint tells where the connection of the active tab is.
func (s *sidebar) declareEndpoint() {
	tab := s.workspace.page()
	if tab == nil {
		return
	}
	connection := s.workspace.connection(tab.place().ConnectionID)
	if connection == nil || connection.endpoint() == "" {
		return
	}
	ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline.WithAlpha(hairline.Alpha * 0.6))
	ui.Row().FillWidth().Height(24).Shrink(0).PadX(10).Gap(6).Items(ui.Center).Children(func() {
		ui.Icon(lucide.Server).Size(12, 12).Shrink(0).Color(mutedInk)
		ui.Text(connection.endpoint()).FontSize(11).Mono().Color(mutedInk).Ellipsis()
	})
}

// endpoint is where a connection goes to, as connectionEndpointLabel.
func (c *connection) endpoint() string {
	kind := kindOf(c.DatabaseType, c.DriverProfile)
	switch {
	case kind != nil && kind.isFile() || c.DatabaseType == "duckdb" || c.DatabaseType == "access":
		return cmp.Or(c.Host, c.Database, "local")
	case c.Host == "":
		return c.Database
	case c.Port == 0 || strings.Contains(c.Host, ","): // several hosts have their ports
		return c.Host
	}
	return net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
}

// connected reports whether a connection is open, by the tree or by a tab.
func (s *sidebar) connected(root *treeNode) bool {
	return root.loaded && !root.ended || slices.Contains(s.workspace.open, root.at.ConnectionID)
}

// lost reports whether a connection has ended by itself and was not opened again.
func (s *sidebar) lost(id string) bool {
	root := s.connectionRoot(id)
	return root != nil && !s.connected(root)
}

// tracedRow is a row of the tree for a test that drives the window from outside.
type tracedRow struct {
	Label, Comment             string
	Depth                      int
	Branch, Expanded, Selected bool
	Loading                    bool
	Count                      *int   `json:",omitempty"`
	Failure                    string `json:",omitempty"`
}

func (s *sidebar) traced() []tracedRow {
	rows := make([]tracedRow, len(s.rows))
	for i, row := range s.rows {
		n := row.node
		rows[i] = tracedRow{
			Label: n.label, Comment: n.comment, Depth: row.depth, Branch: n.branch(), Expanded: row.expanded,
			Selected: n == s.selected, Loading: n.loading, Failure: n.failure,
		}
		if n.counted && n.loaded && n.countsChildren() {
			count := n.count()
			rows[i].Count = &count
		}
	}
	return rows
}
