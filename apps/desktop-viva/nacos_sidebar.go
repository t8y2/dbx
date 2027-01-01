package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// fetchNacos reads what the sidebar shows of a Nacos connection: its namespaces, and its
// users where the account may see them.
func (t *sidebarTree) fetchNacos(at target) ([]*treeNode, error) {
	var found struct {
		Namespaces []nacosNamespace `json:"namespaces"`
		Access     nacosAccessing   `json:"accessControl"`
	}
	if err := t.call("nacos.sidebar", at, &found); err != nil {
		return nil, err
	}
	var nodes []*treeNode
	for _, n := range nacosNamespaces(found.Namespaces) {
		at.Database = n.ID
		nodes = append(nodes, &treeNode{kind: namespaceNode, at: at, label: n.label(), about: n.Description})
	}
	slices.SortStableFunc(nodes, func(a, b *treeNode) int {
		return cmp.Or(strings.Compare(strings.ToLower(a.label), strings.ToLower(b.label)), strings.Compare(a.label, b.label))
	})
	at.Database = ""
	if found.Access.ListUsers.Supported || found.Access.ListRoles.Supported {
		nodes = append(nodes, &treeNode{kind: nacosAccessNode, at: at, label: "Users & Roles"})
	}
	return nodes, nil
}

// showNacos leaves out the namespaces the user chose not to see.
func (t *sidebarTree) showNacos(root *treeNode, nodes []*treeNode) []*treeNode {
	i := slices.IndexFunc(t.known, func(c connection) bool { return c.ID == root.at.ConnectionID })
	if root.kind != connectionNode || i < 0 || t.known[i].Nacos == "" {
		return nodes
	}
	look := t.known[i].nacosLook()
	return slices.DeleteFunc(nodes, func(n *treeNode) bool { return n.kind == namespaceNode && !look.shows(n.at.Database) })
}

func (s *sidebar) isNacos(n *treeNode) bool {
	return n.kind != connectionGroupNode && s.workspace.databaseType(n.at) == "nacos"
}

// openNacosNode shows what a node below a Nacos connection stands for.
func (s *sidebar) openNacosNode(n *treeNode) {
	if n.kind == nacosAccessNode {
		s.workspace.openNacosAccess(n.at.ConnectionID)
		return
	}
	s.workspace.openNacos(n.at, n.label)
}

// declareNacosMenu is the menu of a namespace, or of the users.
func (s *sidebar) declareNacosMenu(row ui.Box, n *treeNode) {
	w := s.workspace
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		if menu.Item(tr("Open Connection")).Icon(lucide.FolderOpen).Clicked() {
			ui.After(func() { s.openNacosNode(n) })
		}
		changes := s.nacosChanges(n)
		if changes && menu.Item(tr("Edit Namespace")).Icon(lucide.Pencil).Clicked() {
			ui.After(func() { w.nacos.namespace.edit(w, n) })
		}
		if menu.Item(tr("Refresh")).Icon(lucide.RefreshCw).Keys(0, "f5").Clicked() {
			ui.After(func() { s.refresh(n) })
		}
		menu.Separator()
		if menu.Item(tr("Copy Name")).Icon(lucide.Copy).Keys(ui.Primary, "c").Clicked() {
			_ = app.SetClipboardText(n.copyName())
		}
		if changes {
			menu.Separator()
			if menu.Item(tr("Delete Namespace")).Icon(lucide.Trash2).Keys(0, "delete").Destructive().Clicked() {
				ui.After(func() { w.deleteNamespace(n) })
			}
		}
	})
}

// nacosChanges reports whether a node is a namespace that can be changed. The default one
// cannot, where the server does not even have an ID for it.
func (s *sidebar) nacosChanges(n *treeNode) bool {
	return n.kind == namespaceNode && n.at.Database != "" && !s.workspace.readOnlyNow(n.at.ConnectionID)
}

// nacosItems are the entries the menu of a Nacos connection has for its server.
func (s *sidebar) nacosItems(n *treeNode, item func(name string, icon gfx.Icon, act func())) {
	w, id := s.workspace, n.at.ConnectionID
	if n.kind != connectionNode || !s.isNacos(n) || !s.connected(n) {
		return
	}
	item("Server Dashboard", lucide.Gauge, func() { w.openNacosDashboard(id) })
	if !w.readOnlyNow(id) {
		item("Create Namespace", lucide.FolderPlus, func() { w.nacos.namespace.begin(id) })
	}
	item("Visible Namespaces", lucide.ListFilter, func() { w.nacos.visible.show(w, id) })
}

// nacosDialogs are the dialogs about Nacos that belong to the window and not to a tab.
type nacosDialogs struct {
	namespace namespaceForm
	visible   visibleNamespaces
	replacing map[string]bool // the connections on which a tab replaces something
}

func (d *nacosDialogs) declare(w *workspace) {
	d.namespace.declare(w)
	d.visible.declare(w)
}

// namespaceForm creates a namespace or changes the name of one.
type namespaceForm struct {
	open    bool
	editing bool
	busy    bool
	at      target // with the ID of the one that is edited
	id      string
	name    string
	about   string
}

func (f *namespaceForm) begin(connectionID string) {
	*f = namespaceForm{open: true, at: target{ConnectionID: connectionID}}
}

func (f *namespaceForm) edit(_ *workspace, n *treeNode) {
	*f = namespaceForm{open: true, editing: true, at: n.at, name: n.label, about: n.about}
}

func (f *namespaceForm) declare(w *workspace) {
	if !f.open {
		return
	}
	title, action := "Create Namespace", "Confirm"
	switch {
	case f.editing:
		title = "Edit Namespace"
		if f.busy {
			action = "Updating..."
		}
	case f.busy:
		action = "Creating..."
	}
	ready := strings.TrimSpace(f.name) != "" && !f.busy
	cancelled, agreed := false, false
	dismissed, closed := dialog{title: tr(title), width: 440, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			field := func(value *string, label, hint string, first bool) {
				ui.Column().FillWidth().Gap(6).Children(func() {
					ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
					box := ui.TextField(value, tr(label), tr(hint)).FillWidth()
					if first {
						box.AutoFocus()
					}
					agreed = box.Submitted() || agreed
				})
			}
			if !f.editing {
				field(&f.id, "Namespace ID", "Leave empty for DBX to generate a UUID", true)
			}
			field(&f.name, "Namespace Name", "Enter a namespace name", f.editing)
			field(&f.about, "Description", "Defaults to namespace name", false)
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton(tr("Cancel"), outlineButton, nil), !f.busy).Clicked()
		agreed = enabled(textButton(tr(action), primaryButton, nil), ready).Clicked() || agreed
	})
	switch {
	case f.busy: // the reply that is on its way ends the dialog
	case agreed && ready:
		ui.After(func() { f.save(w) })
	case cancelled || dismissed || closed:
		f.open = false
	}
}

func (f *namespaceForm) save(w *workspace) {
	id, name := strings.TrimSpace(f.id), strings.TrimSpace(f.name)
	method, about, message := "createNamespace", "Create Namespace", `Namespace "%s" created`
	switch {
	case f.editing:
		id, method, about, message = f.at.Database, "updateNamespace", "Edit Namespace", `Namespace "%s" updated`
	case id == "":
		id = randomID()
	}
	connectionID := f.at.ConnectionID
	w.guardNacos(target{ConnectionID: connectionID, Database: id}, about, func() {
		f.busy = true
		request := map[string]string{"namespaceId": id, "namespaceName": name, "namespaceDesc": firstText(strings.TrimSpace(f.about), name)}
		askNacos(w, method, connectionID, request, func(_ done, err error) {
			f.busy = false
			if err != nil {
				w.reportOperation(err)
				return
			}
			f.open = false
			w.toast(trf(message, name))
			if f.editing {
				w.namespacesChanged(connectionID)
			} else {
				w.scopeNamespace(connectionID, id, true)
			}
		})
	})
}

func (w *workspace) deleteNamespace(n *treeNode) {
	at, name := n.at, n.label
	w.askNacosLoss(at, redisQuestion{
		title: "Delete Namespace", action: "Delete Namespace",
		message: trf("Delete namespace %s (%s)? Its configurations and services may become inaccessible. This cannot be undone.", name, at.Database),
		proceed: func() {
			askNacos(w, "deleteNamespace", at.ConnectionID, at.Database, func(_ done, err error) {
				if err != nil {
					w.reportOperation(err)
					return
				}
				w.toast(trf(`Namespace "%s" deleted`, name))
				w.closeTabsAt(at)
				w.scopeNamespace(at.ConnectionID, at.Database, false)
			})
		},
	})
}

// scopeNamespace has a new namespace shown in a connection that only shows some, or takes
// one that is gone off its list, and lists the namespaces again.
func (w *workspace) scopeNamespace(connectionID, namespace string, shown bool) {
	request := map[string]any{"namespace": namespace, "shown": shown}
	askNacos(w, "scope", connectionID, request, func(saved *connection, err error) {
		w.report(err)
		if saved != nil {
			w.sidebar.contents.accept(*saved)
			w.putConnection(*saved)
		}
		w.namespacesChanged(connectionID)
	})
}

// namespacesChanged lists the namespaces of a connection again wherever they show.
func (w *workspace) namespacesChanged(connectionID string) {
	w.sidebar.schemaChanged(target{ConnectionID: connectionID})
	for _, tab := range w.tabs {
		if page, ok := tab.(*nacosConsole); ok {
			page.transfer.forget(connectionID)
		}
	}
}

// visibleNamespaces chooses the namespaces the sidebar shows.
type visibleNamespaces struct {
	open       bool
	connection string
	loading    bool
	saving     bool
	failure    string
	loads      int
	all        []nacosNamespace
	chosen     map[string]bool // by publicNamespace
	limited    bool            // only some are shown now
	search     string
}

func (v *visibleNamespaces) show(w *workspace, id string) {
	*v = visibleNamespaces{open: true, connection: id, loading: true, loads: v.loads + 1}
	load := v.loads
	var look nacosLook
	if c := w.connection(id); c != nil {
		look = c.nacosLook()
	}
	askNacos(w, "namespaces", id, nil, func(listed []nacosNamespace, err error) {
		if v.loads != load {
			return
		}
		v.loading, v.limited, v.chosen = false, look.Visible != nil, map[string]bool{}
		if err != nil {
			v.failure = err.Error()
			return
		}
		v.all = nacosNamespaces(listed)
		for _, n := range v.all {
			if look.shows(n.ID) {
				v.chosen[publicNamespace(n.ID)] = true
			}
		}
	})
}

// save stores the choice, or with nil that all are shown.
func (v *visibleNamespaces) save(w *workspace, visible []string) {
	v.saving = true
	id := v.connection
	w.background.run(func() func() {
		var saved connection
		err := w.core.call("connections.save", map[string]any{"config": map[string]any{"id": id, "visible_databases": visible}}, &saved)
		return func() {
			if v.saving = false; err != nil {
				w.report(err)
				return
			}
			v.open = false
			w.sidebar.contents.accept(saved)
			w.putConnection(saved)
			w.sidebar.schemaChanged(target{ConnectionID: id})
		}
	})
}

func (v *visibleNamespaces) declare(w *workspace) {
	if !v.open {
		return
	}
	cancelled, saved := false, false
	ready := !v.loading && !v.saving && v.failure == "" && len(v.chosen) > 0
	dismissed, closed := dialog{title: tr("Choose visible namespaces"), width: 460}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(trf("Choose the namespaces to show in the sidebar for %s.", w.connectionName(v.connection))).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			v.declareChoice(v.limited, func() { v.save(w, nil) })
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		saved = enabled(textButton(tr("Save"), primaryButton, nil), ready).Clicked()
	})
	switch {
	case saved:
		visible := v.visible()
		ui.After(func() { v.save(w, visible) })
	case cancelled || dismissed || closed:
		v.open = false
		v.loads++
	}
}

// declareChoice is the list with what narrows it. all shows every namespace, also ones that
// come later, and is offered only when there is a use for that.
func (v *visibleNamespaces) declareChoice(offersAll bool, all func()) {
	ui.TextField(&v.search, tr("Search namespaces..."), tr("Search namespaces...")).Icon(lucide.Search).FillWidth().Disabled(v.loading || v.failure != "")
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.Text(trf("%d/%d selected", len(v.chosen), len(v.all))).FontSize(12).Color(mutedInk)
		ui.Spacer()
		if quietLink("Select all", !v.loading).Clicked() {
			for _, n := range v.all {
				v.chosen[publicNamespace(n.ID)] = true
			}
		}
		if quietLink("Clear", !v.loading).Clicked() {
			clear(v.chosen)
		}
		if quietLink("Show all", !v.loading && offersAll && !v.saving).Clicked() {
			ui.After(all)
		}
	})
	if !v.loading && v.failure == "" && len(v.chosen) == 0 {
		ui.Wrap(tr("Select at least one namespace, or use “Show all” to clear the filter.")).FontSize(12).Color(danger).FillWidth()
	}
	ui.Column().FillWidth().Height(288).Shrink(0).Radius(6).Border(1, hairline).Clip().Children(v.declareList)
}

// visible are the IDs of the chosen namespaces.
func (v *visibleNamespaces) visible() (ids []string) {
	for _, n := range v.all {
		if v.chosen[publicNamespace(n.ID)] {
			ids = append(ids, n.ID)
		}
	}
	return ids
}

func (v *visibleNamespaces) declareList() {
	query := strings.ToLower(strings.TrimSpace(v.search))
	shown := slices.DeleteFunc(slices.Clone(v.all), func(n nacosNamespace) bool {
		return !strings.Contains(strings.ToLower(n.label()+"\n"+n.ID+"\n"+n.Description), query)
	})
	switch {
	case v.loading:
		declareNotice(tr("Loading..."), mutedInk, true)
		return
	case v.failure != "":
		ui.Wrap(trf("Failed to load namespaces: %s", v.failure)).FontSize(14).Color(danger).Margin(12)
		return
	case len(shown) == 0:
		ui.Wrap(tr("No matches")).FontSize(14).Color(mutedInk).Margin(12)
		return
	}
	ui.Scroll().Fill().Children(func() {
		ui.Column().FillWidth().Pad(4).Children(func() {
			for _, n := range shown {
				key := publicNamespace(n.ID)
				ui.Key(key)
				row := ui.ButtonBase(n.label()).FillWidth().Height(36).Shrink(0).PadX(8).Gap(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
				row.Children(func() {
					icon, tint := lucide.Square, mutedInk
					if v.chosen[key] {
						icon, tint = lucide.SquareCheckBig, primaryInk
					}
					ui.Icon(icon).Size(16, 16).Shrink(0).Color(tint)
					ui.Text(n.label()).FontSize(14).Color(ink).Ellipsis().Basis(0).Grow(1)
					if n.ID != "" && n.ID != n.label() {
						ui.Text(n.ID).FontSize(12).Color(mutedInk).Ellipsis().MaxWidth(200)
					}
				})
				if row.Clicked() {
					if v.chosen[key] {
						delete(v.chosen, key)
					} else {
						v.chosen[key] = true
					}
				}
			}
		})
	})
}

// quietLink is a small button that looks like text.
func quietLink(label string, on bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Radius(3).Focus(focusLook())
	tint := mutedInk
	if button.State().Hovered && on {
		tint = ink
	}
	button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(tint) })
	return enabled(button, on)
}
