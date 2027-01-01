package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// usersPage shows the users of a server and what they may use, and changes both. Those of
// PostgreSQL are roles and those of MySQL accounts. It follows DatabaseUserAdmin.vue.
type usersPage struct {
	serverPage

	roles     []role
	loading   bool
	failure   string
	loads     int // tells the reply of the last load from one it replaced
	search    ui.Field
	searching bool   // the search takes the keyboard in the next paint
	query     string // what shown was made for
	shown     []role
	stale     bool
	list      ui.ListState
	selected  roleID
	abilities roleAbilities
	lock      lockFilter // as shown was made with
	locks     lockFilter
	narrow    bool // there is no room for the names of the commands
	slim      bool // and none for the full columns

	grants        sqlPreview
	granting      bool // the grants are being read
	grantsFailure string
	grantLoads    int

	scope      privilegeScope
	on, table  string
	privileges map[string]bool
	grantable  bool

	access   accessEditor // of an account, in place of the scope
	limiting bool         // the limits of the account are being read
}

// lockFilter narrows the list to the accounts that are locked, or are not.
type lockFilter string

const (
	anyLock  lockFilter = ""
	unlocked lockFilter = "unlocked"
	locked   lockFilter = "locked"
)

var lockNames = map[lockFilter]string{anyLock: "All statuses", unlocked: "Unlocked", locked: "Locked"}

func (f lockFilter) shows(r *role) bool {
	return f == anyLock || r.Locked != nil && *r.Locked == (f == locked)
}

// openUsers shows the roles of the server of a connection.
func (w *workspace) openUsers(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *usersPage { return newUsersPage(w, at) })
}

func newUsersPage(w *workspace, at target) *usersPage {
	page := &usersPage{serverPage: w.serverPage(at)}
	page.list.Label = func(i int) string { return page.shown[i].label() }
	page.chooseScope(databaseScope)
	return page
}

func (p *usersPage) icon() (gfx.Icon, gfx.Color) { return lucide.Users, ink }

func (p *usersPage) load() { p.read(roleID{}) }

// read lists the roles and selects one, when named, or the one that was.
func (p *usersPage) read(chosen roleID) {
	p.asked = true
	p.loads++
	p.loading, p.failure = true, ""
	load, w, first := p.loads, p.workspace, p.abilities.Privileges == nil
	w.background.run(func() func() {
		var abilities roleAbilities
		var err error
		if first {
			err = w.core.call("roles.abilities", p.at, &abilities)
		}
		var roles []role
		if err == nil {
			roles, err = w.core.roles(p.at.ConnectionID)
		}
		return func() {
			if p.loads != load {
				return
			}
			p.loading = false
			if err != nil {
				p.failure = err.Error()
				return
			}
			if first {
				if p.abilities = abilities; abilities.Accounts {
					p.access.start(p, true)
				}
			}
			p.roles, p.stale = roles, true
			if chosen != (roleID{}) {
				p.selected = chosen
			}
			if p.role() == nil && len(roles) > 0 {
				p.selected = roles[0].roleID
			}
			p.loadGrants()
		}
	})
}

func (p *usersPage) role() *role {
	if i := slices.IndexFunc(p.roles, func(r role) bool { return r.roleID == p.selected }); i >= 0 {
		return &p.roles[i]
	}
	return nil
}

func (p *usersPage) selectRole(chosen roleID) {
	if p.selected != chosen {
		p.selected, p.grantable = chosen, false
		p.loadGrants()
	}
}

func (p *usersPage) loadGrants() {
	p.grantLoads++
	load, w, chosen := p.grantLoads, p.workspace, p.selected
	p.granting, p.grantsFailure = true, ""
	w.background.run(func() func() {
		var lines []string
		err := w.core.call("roles.grants", roleRequest{p.at, chosen}, &lines)
		return func() {
			if p.grantLoads != load {
				return
			}
			p.granting = false
			if err != nil {
				p.grantsFailure = err.Error()
				return
			}
			if len(lines) == 0 {
				lines = []string{tr("No grants found")}
			}
			if p.abilities.Accounts { // they are statements
				for i := range lines {
					lines[i] = strings.TrimSuffix(lines[i], ";") + ";"
				}
			}
			p.grants.show(dialectFor(w.databaseType(p.at)), strings.Join(lines, "\n"))
		}
	})
}

func (p *usersPage) follow() {
	query := p.search.Text()
	if !p.stale && query == p.query && p.locks == p.lock {
		return
	}
	p.stale, p.query, p.lock = false, query, p.locks
	query = strings.ToLower(strings.TrimSpace(query))
	p.shown = slices.DeleteFunc(slices.Clone(p.roles), func(r role) bool { return !strings.Contains(strings.ToLower(r.label()), query) || !p.lock.shows(&r) })
}

func (p *usersPage) declare() {
	if !p.asked {
		p.load()
	}
	p.follow()
	ui.Key("users")
	ui.Column().Fill().Background(paper).Children(func() {
		if ui.Shortcut(0, "f5") {
			p.load()
		}
		p.declareBar()
		list := float32(280)
		if p.slim {
			list = 160
		}
		room := 1060 + wider("Change Password", "Disable Login", "Enable Login", "Drop User")
		if p.abilities.Limits {
			room = 1180 + wider("Resource limits", "Change Host", "Change Password", "Lock", "Unlock", "Drop User")
		}
		ui.Row().FillWidth().Basis(0).Grow(1).Draw(func(d *ui.DrawContext) {
			if narrow, slim := d.Rect.Width < room, d.Rect.Width < 1000; narrow != p.narrow || slim != p.slim {
				p.narrow, p.slim = narrow, slim
				d.Canvas.RequestFrame()
			}
		}).Children(func() {
			side := ui.Column().Width(list).Shrink(0).FillHeight().Background(muted.WithAlpha(muted.Alpha * 0.1))
			side.DrawOver(drawRightEdge)
			side.Children(p.declareList)
			ui.Column().Basis(0).Grow(1).FillHeight().Children(func() {
				if role := p.role(); role != nil {
					p.declareRole(role)
				} else if !p.loading {
					declareNotice(tr("No users found, or the current account cannot read the user list."), mutedInk, false)
				}
			})
		})
	})
}

func drawRightEdge(d *ui.DrawContext) {
	d.Canvas.Fill(gfx.Rect{X: d.Rect.X + d.Rect.Width - 1, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
}

// pageBar is the band with the title of a page about a server.
func pageBar(body func()) {
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(12).PadBottom(1).Gap(8).Items(ui.Center).
		Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(body)
}

func (w *workspace) connectionBadge(at target) {
	if connection := w.connection(at.ConnectionID); connection != nil {
		ui.Row().Height(20).PadX(7).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() {
			ui.Text(connection.Name).FontSize(11).Weight(gfx.WeightMedium).Color(ink)
		})
	}
}

// pageButton is a button of such a band.
func pageButton(label string, icon *gfx.Icon, kind buttonKind) ui.Box {
	return foldingButton(label, icon, kind, false)
}

// foldingButton is a pageButton that can go without its name.
func foldingButton(label string, icon *gfx.Icon, kind buttonKind, bare bool) ui.Box {
	tint, look := ink, ui.Look{}.Background(muted)
	button := ui.ButtonBase(tr(label)).Height(28).Shrink(0).PadX(9).Gap(6).Radius(6).Items(ui.Center).Focus(focusLook())
	switch kind {
	case primaryButton:
		tint, look = onPrimary, ui.Look{}
		button.Background(primaryInk)
	case dangerButton:
		tint, look = danger, ui.Look{}.Background(danger.WithAlpha(0.2))
		button.Background(danger.WithAlpha(0.1))
	default:
		button.Background(raised).Border(1, hairline)
	}
	if bare {
		button.PadX(7).Tooltip(tr(label))
	}
	return button.Hover(look).Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(tint)
		}
		if bare {
			return
		}
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
	})
}

func (p *usersPage) declareBar() {
	pageBar(func() {
		ui.Icon(lucide.ShieldCheck).Size(16, 16).Color(ink)
		ui.Text(tr("Users & Privileges")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		p.workspace.connectionBadge(p.at)
		ui.Spacer()
		if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton), !p.loading).Clicked() {
			ui.After(p.load)
		}
		if pageButton("New User", &lucide.Plus, primaryButton).Clicked() {
			ui.After(func() { p.workspace.admin.role.show(p) })
		}
	})
}

func (p *usersPage) declareList() {
	filtered := slices.ContainsFunc(p.roles, func(r role) bool { return r.Locked != nil })
	stacked := filtered && p.slim
	bar := ui.Row()
	if stacked {
		bar = ui.Column()
	}
	bar.FillWidth().MinHeight(48).Shrink(0).PadX(8).PadY(8).PadBottom(9).Gap(6).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		search := ui.TextFieldBase(&p.search, tr("Search user or host"), tr("Search user or host")).Icon(lucide.Search).FillWidth().Height(32).FontSize(12).
			Radius(6).Border(1, hairline).Background(raised).PlaceholderColor(mutedInk)
		if p.searching {
			p.searching = false
			search.RequestFocus()
		}
		if filtered {
			choice := ui.Select(&p.locks, []lockFilter{anyLock, unlocked, locked}, func(f lockFilter) string { return tr(lockNames[f]) }).
				Label(tr("Lock status")).Height(32).FontSize(12)
			if stacked {
				choice.FillWidth()
			} else {
				choice.Width(116)
				search.Basis(0).Grow(1).MinWidth(0)
			}
		}
	})
	switch {
	case p.failure != "":
		ui.Wrap(p.failure).FontSize(12).Color(danger).MarginX(12).MarginY(16)
		return
	case p.loading && len(p.roles) == 0:
		declareNotice(tr("Loading users..."), mutedInk, true)
		return
	case len(p.shown) == 0:
		declareNotice(tr("No matching rows"), mutedInk, false)
		return
	}
	ui.List(&p.list, len(p.shown), func(listed ui.ListRow) {
		role := &p.shown[listed.Index]
		row := listed.Element.FillWidth().Height(53).PadX(12).PadBottom(1).Gap(8).Items(ui.Center).
			Hover(ui.Look{}.Background(accent)).DrawOver(drawLowerEdge)
		if role.roleID == p.selected {
			row.Background(primaryInk.WithAlpha(0.1))
		}
		row.Children(func() {
			ui.Row().Width(24).Shrink(0).Children(func() { ui.Icon(lucide.UserRound).Size(16, 16).Color(ink) })
			ui.Column().Basis(0).Grow(1).Gap(4).Items(ui.Start).Children(func() {
				ui.Text(role.label()).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis().EllipsisTooltip(true).FillWidth()
				ui.Row().FillWidth().Gap(4).Children(func() {
					if role.Detail != "" {
						roleBadge(role.Detail, 16)
					}
					if role.Locked != nil && *role.Locked {
						ui.Row().Height(16).Shrink(0).PadX(6).Gap(4).Radius(8).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.1)).Items(ui.Center).Children(func() {
							ui.Icon(lucide.Lock).Size(10, 10).Color(danger)
							ui.Text(tr("Locked")).FontSize(10).Color(danger)
						})
					}
				})
			})
		})
		if listed.Element.Clicked() {
			chosen := role.roleID
			ui.After(func() { p.selectRole(chosen) })
		}
	}).Label(tr("Users & Privileges")).FillWidth().Basis(0).Grow(1)
	if p.list.Changed() {
		if i := p.list.Selected(); i >= 0 && i < len(p.shown) {
			p.selectRole(p.shown[i].roleID)
		}
	}
}

func roleBadge(detail string, height float32) {
	ui.Row().MaxWidth(180).Shrink(1).MinWidth(0).Height(height).PadX(7).Radius(height/2).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Items(ui.Center).Children(func() {
		ui.Text(detail).FontSize(10).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
	})
}

func (p *usersPage) declareRole(role *role) {
	w := p.workspace
	ui.Row().FillWidth().Height(48).Shrink(0).PadX(16).PadBottom(1).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Size(32, 32).Shrink(0).Radius(6).Center().Background(primaryInk.WithAlpha(0.1)).Children(func() { ui.Icon(lucide.UserRound).Size(16, 16).Color(ink) })
		ui.Row().Gap(8).Shrink(1).Items(ui.Center).Children(func() {
			ui.Text(role.label()).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis().EllipsisTooltip(true)
			if role.Detail != "" {
				roleBadge(role.Detail, 20)
			}
		})
		ui.Spacer()
		ui.Row().Gap(6).Shrink(0).Children(func() {
			disable, enable := "Disable Login", "Enable Login"
			if p.abilities.Accounts {
				disable, enable = "Lock", "Unlock"
			}
			if p.abilities.Limits {
				if enabled(foldingButton("Resource limits", &lucide.Gauge, outlineButton, p.narrow), !p.limiting).Clicked() {
					ui.After(func() { w.admin.limits.show(p) })
				}
				if foldingButton("Change Host", &lucide.Earth, outlineButton, p.narrow).Clicked() {
					ui.After(p.changeHost)
				}
			}
			if foldingButton("Change Password", &lucide.KeyRound, outlineButton, p.narrow).Clicked() {
				w.admin.password = passwordForm{open: true, page: p, role: role.roleID}
			}
			if foldingButton(disable, &lucide.Lock, outlineButton, p.narrow).Clicked() {
				p.change(roleChange{Change: "login"}, true)
			}
			if foldingButton(enable, &lucide.LockOpen, outlineButton, p.narrow).Clicked() {
				p.change(roleChange{Change: "login", Allowed: true}, true)
			}
			if foldingButton("Drop User", &lucide.Trash2, dangerButton, p.narrow).Clicked() {
				p.change(roleChange{Change: "drop"}, true)
			}
		})
	})
	if p.abilities.Status {
		declareStatus(role)
	}
	editor := float32(320)
	if p.slim {
		editor = 290
	}
	ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
		grants := ui.Column().Basis(0).Grow(1).FillHeight()
		grants.DrawOver(drawRightEdge)
		grants.Children(p.declareGrants)
		ui.Column().Width(editor).Shrink(0).FillHeight().Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(p.declareEditor)
	})
}

// declareStatus says what the server tells of an account besides its name.
func declareStatus(role *role) {
	ui.Flow().FillWidth().Shrink(0).PadX(16).PadY(8).PadBottom(9).Gap(20).DrawOver(drawLowerEdge).Children(func() {
		fact := func(name, value string) {
			ui.Key(name)
			ui.Row().Gap(6).Children(func() {
				ui.Text(tr(name)).FontSize(12).LineHeight(16).Color(mutedInk)
				ui.Text(value).FontSize(12).LineHeight(16).Color(ink)
			})
		}
		switch {
		case role.Locked == nil:
			fact("Lock status", tr("Unknown"))
		case *role.Locked:
			fact("Lock status", tr("Locked"))
		default:
			fact("Lock status", tr("Unlocked"))
		}
		if role.Expired != nil {
			flag := "Not marked expired"
			if *role.Expired {
				flag = "Marked expired"
			}
			fact("Password expiration flag", tr(flag))
		}
		if role.Changed != "" {
			fact("Password last changed", role.Changed)
		}
	})
}

func (p *usersPage) declareGrants() {
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).PadBottom(1).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
		ui.Icon(lucide.ShieldCheck).Size(14, 14).Color(ink)
		ui.Text(tr("Grants")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
	switch {
	case p.grantsFailure != "":
		ui.Wrap(p.grantsFailure).FontSize(12).Color(danger).Margin(12)
	case p.grants.view == nil:
		declareNotice(tr("Loading grants..."), mutedInk, true)
	default:
		background := muted.WithAlpha(muted.Alpha * 0.3).Over(paper)
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Children(func() {
			ui.Column().FillWidth().Basis(0).Grow(1).Radius(6).Background(background).Children(func() { p.grants.fill(background, 20) })
		})
	}
}

var scopeNames = map[privilegeScope]string{databaseScope: "Database", schemaScope: "Schema", tableScope: "Table", roleScope: "Role membership"}

// chooseScope starts the editor over with what is usual for a scope.
func (p *usersPage) chooseScope(scope privilegeScope) {
	p.scope, p.table, p.privileges = scope, "*", map[string]bool{}
	switch scope {
	case databaseScope:
		p.on = "postgres"
		if connection := p.workspace.connection(p.at.ConnectionID); connection != nil && connection.Database != "" {
			p.on = connection.Database
		}
		p.privileges["CONNECT"] = true
	case schemaScope:
		p.on = "public"
		p.privileges["USAGE"] = true
	case tableScope:
		p.on = "public"
		p.privileges["SELECT"] = true
	default:
		p.on = ""
	}
}

func (p *usersPage) declareEditor() {
	about := "Choose privileges, database, and table, then preview SQL before applying. * means global or all tables."
	if p.abilities.Accounts {
		about = "Choose databases and specify table scope, then configure privileges per database. Grants are additive and never revoke existing privileges."
	}
	ui.Column().FillWidth().Shrink(0).Pad(12).PadBottom(13).Gap(4).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("Privilege Editor")).FontSize(12).LineHeight(16).Weight(gfx.WeightSemibold).Color(ink)
		ui.Wrap(tr(about)).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
	})
	if p.abilities.Accounts {
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Children(p.access.declare)
	} else {
		p.declareScope()
	}
	option, hint := "Allow further grants (WITH GRANT OPTION)", "Applies to GRANT statements only; REVOKE ignores it."
	if p.scope == roleScope {
		option, hint = "Allow membership management (WITH ADMIN OPTION)", ""
	}
	ui.Column().FillWidth().Shrink(0).PadX(12).PadTop(9).PadBottom(8).Gap(2).DrawOver(drawUpperEdge).Children(func() {
		ui.Checkbox(&p.grantable, tr(option)).FontSize(12).Weight(gfx.WeightRegular).Gap(8)
		if hint != "" {
			ui.Wrap(tr(hint)).FontSize(10).LineHeight(16).Color(mutedInk).FillWidth().PadLeft(22)
		}
	})
	ui.Row().FillWidth().Height(53).Shrink(0).PadX(12).PadTop(1).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		ready := p.scope != roleScope || strings.TrimSpace(p.on) != ""
		if p.abilities.Accounts {
			ready = len(p.access.chosen) > 0 && p.access.ready()
		}
		ui.Spacer()
		if enabled(pageButton("Revoke", nil, outlineButton), ready).Clicked() {
			ui.After(func() { p.edit(false) })
		}
		if enabled(pageButton("Grant", nil, primaryButton), ready).Clicked() {
			ui.After(func() { p.edit(true) })
		}
	})
}

// declareScope chooses what of PostgreSQL privileges are for.
func (p *usersPage) declareScope() {
	label := func(text string) {
		ui.Text(tr(text)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).MarginBottom(8)
	}
	field := func(name string, value *string, hint string) {
		label(name)
		ui.TextField(value, tr(name), tr(hint)).FillWidth().Height(32).FontSize(14).MarginBottom(12)
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(12).Children(func() {
			label("Grant scope")
			scope := p.scope
			chosen := ui.Select(&scope, []privilegeScope{databaseScope, schemaScope, tableScope, roleScope}, func(s privilegeScope) string { return tr(scopeNames[s]) }).
				Label(tr("Grant scope")).FillWidth().Height(32).FontSize(12).MarginBottom(12)
			if chosen.Changed() || scope != p.scope {
				p.chooseScope(scope)
			}
			switch p.scope {
			case roleScope:
				field("Member role", &p.on, "Member role")
			case databaseScope:
				field("Database", &p.on, "public")
			default:
				field("Schema", &p.on, "public")
			}
			if p.scope == tableScope {
				field("Table", &p.table, "*")
			}
			if p.scope != roleScope {
				label("Privileges")
				privilegeChips(scopePrivileges[p.scope], 2, func(name string) bool { return p.privileges[name] }, func(name string, on bool) { p.privileges[name] = on })
			}
		})
	})
}

func drawUpperEdge(d *ui.DrawContext) {
	d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
}

// edit grants what is chosen in the editor, or takes it back.
func (p *usersPage) edit(grant bool) {
	change := map[bool]string{true: "grant", false: "revoke"}[grant]
	if !p.abilities.Accounts {
		p.change(p.edited(change), !grant)
		return
	}
	w, chosen := p.workspace, p.selected
	request := struct {
		roleRequest
		Access    []databaseAccess `json:"access"`
		Revoke    bool             `json:"revoke"`
		Grantable bool             `json:"grantable"`
	}{roleRequest{p.at, chosen}, p.access.access(), !grant, p.grantable}
	w.background.run(func() func() {
		var plan statementPlan
		err := w.core.call("roles.planAccess", request, &plan)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Could not prepare database authorization: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.admin.plan.show(w, planDialog{
				at: p.at, source: fromAdmin, title: "SQL Preview", action: "Apply SQL", danger: !grant, subject: chosen.label(), plan: plan,
				done: func(results []stepResult) {
					if _, failed := planOutcome(results); !failed {
						w.toast(tr("User privileges updated"))
					}
					p.load()
				},
			})
		}
	})
}

// changeHost asks from where an account logs in from now on.
func (p *usersPage) changeHost() {
	form, chosen := &p.workspace.admin.name, p.selected
	*form = nameForm{open: true, title: "Change Host", hint: "New Host", action: "Preview SQL", width: 384, before: chosen.Host, value: chosen.Host, submit: func(host string) {
		if p.selected != chosen {
			return
		}
		moved := roleID{chosen.Name, host}
		p.changeTo(roleChange{Change: "move", To: host}, true, moved)
	}}
}

// edited is what the editor grants or revokes.
func (p *usersPage) edited(change string) roleChange {
	privileges := []string{}
	for _, name := range scopePrivileges[p.scope] {
		if p.privileges[name] {
			privileges = append(privileges, name)
		}
	}
	return roleChange{Change: change, Scope: p.scope, On: strings.TrimSpace(p.on), Table: p.table, Privileges: privileges, Grantable: p.grantable}
}

// change shows the statement that changes the selected role before it runs.
func (p *usersPage) change(change roleChange, danger bool) { p.changeTo(change, danger, roleID{}) }

// changeTo also tells how the user is called after it.
func (p *usersPage) changeTo(change roleChange, danger bool, moved roleID) {
	w := p.workspace
	change.roleID = p.selected
	w.reviewRole(change, planDialog{at: p.at, title: "SQL Preview", action: "Apply SQL", danger: danger, done: func(results []stepResult) {
		if results[0].state != stepDone {
			w.toaster.Show(trf("Execution failed: %s", results[0].message), "", ui.ToastError)
			return
		}
		w.toast(tr("User privileges updated"))
		w.admin.password.open, w.admin.limits.open = false, false
		if moved != (roleID{}) {
			w.admin.name.open = false
		}
		p.read(moved)
	}})
}

// reviewRole shows the statement of a change in a dialog that can run it.
func (w *workspace) reviewRole(change roleChange, dialog planDialog) {
	if change.Privileges == nil {
		change.Privileges = []string{}
	}
	change.ConnectionID = dialog.at.ConnectionID
	dialog.source, dialog.quiet, dialog.secret, dialog.subject = fromAdmin, true, change.Password, change.label()
	w.background.run(func() func() {
		var sql string
		err := w.core.call("roles.change", change, &sql)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			dialog.plan = statementPlan{Steps: []planStep{{Database: dialog.at.Database, SQL: sql}}, SQL: sql}
			w.admin.plan.show(w, dialog)
		}
	})
}

// roleForm asks what a new role is like.
type roleForm struct {
	open     bool
	page     *usersPage
	name     string
	password string
	reveal   bool
	login    bool
	admin    bool

	host    string // of an account
	limits  limitFields
	limited bool // the limits are shown
	access  accessEditor
}

func (f *roleForm) show(page *usersPage) {
	access := f.access
	*f = roleForm{open: true, page: page, name: "app_user", host: "%", login: true, limits: accountLimits{}.fields()}
	f.access = access // it tells old replies from new ones
	f.access.start(page, false)
}

func (f *roleForm) declare(w *workspace) {
	if !f.open {
		return
	}
	ui.Key("role form")
	cancel, agreed := false, false
	name := strings.TrimSpace(f.name)
	_, limited := f.limits.limits()
	ready := name != "" && f.password != "" && limited && (f.admin || f.access.ready())
	dismissed, closed := dialog{title: tr("New User"), width: 672, fills: true}.declare(func() {
		ui.Scroll().FillWidth().MaxHeight(w.height * 0.7).Children(func() {
			ui.Column().FillWidth().Gap(16).Children(func() {
				ui.Row().FillWidth().Gap(8).Children(func() {
					f.declareKind(false, "Standard user", "Grant only the databases and privileges selected below.")
					f.declareKind(true, "Administrative user", "Create an instance-level, high-privilege account.")
				})
				if f.page.abilities.Accounts {
					formHeading("Username")
					ui.TextField(&f.name, tr("Username"), "").FillWidth().Height(32).AutoFocus()
					formHeading("Host")
					ui.TextField(&f.host, tr("Host"), "").FillWidth().Height(32)
				} else {
					formHeading("Role name")
					ui.TextField(&f.name, tr("Role name"), "").FillWidth().Height(32).AutoFocus()
					ui.Checkbox(&f.login, tr("Allow login")).FontSize(12).Weight(gfx.WeightRegular).Gap(8)
				}
				formHeading("Password")
				ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
					passwordField(&f.password, &f.reveal, "Password", "").Basis(0).Grow(1)
					if textButton(tr("Generate password"), outlineButton, nil).Clicked() {
						f.password = generatePassword()
					}
				})
				if f.page.abilities.Limits {
					f.declareLimits()
				}
				if f.admin {
					ui.Row().FillWidth().Pad(12).Radius(6).Border(1, danger.WithAlpha(0.4)).Background(danger.WithAlpha(0.05)).Children(func() {
						ui.Wrap(tr("This account can manage databases and other users. Review the complete SQL carefully before applying it.")).FontSize(12).LineHeight(16).Color(danger).FillWidth()
					})
				} else {
					f.access.declare()
				}
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Preview SQL"), primaryButton, nil), ready).Clicked()
	})
	switch {
	case agreed:
		ui.After(func() { f.preview(w, name) })
	case cancel || dismissed || closed:
		f.leave()
	}
}

func (f *roleForm) leave() {
	loads := f.access.loads + 1 // what still loads is not for the next one
	*f = roleForm{}
	f.access.loads = loads
}

func (f *roleForm) declareLimits() {
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
		ui.DisclosureBase(&f.limited, tr("Resource limits")).FillWidth().Height(44).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).Radius(6).Focus(focusLook()).Children(func() {
			disclosureMark(f.limited)
			ui.Text(tr("Resource limits")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		})
		if f.limited {
			ui.Column().FillWidth().PadX(12).PadBottom(12).Children(f.limits.declare)
		}
	})
}

func formHeading(text string) { ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightMedium).Color(ink) }

func (f *roleForm) declareKind(admin bool, title, hint string) {
	choice := ui.ButtonBase(tr(title)).Basis(0).Grow(1).Height(82).Pad(12).Radius(6).Border(1, hairline).Justify(ui.Start).Items(ui.Center).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
	if f.admin == admin {
		edge := primaryInk
		if admin {
			edge = danger
		}
		choice.Border(1, edge).Background(edge.WithAlpha(0.05))
	}
	choice.Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			ui.Text(tr(title)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
			ui.Wrap(tr(hint)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
	})
	if choice.Clicked() {
		f.admin = admin
	}
}

func passwordField(value *string, reveal *bool, label, hint string) ui.Box {
	field := ui.TextField(value, tr(label), tr(hint)).Height(32)
	if *reveal {
		field.Action(lucide.EyeOff, "Hide password")
	} else {
		field.Secure().Action(lucide.Eye, "Show password")
	}
	if field.ActionClicked() {
		*reveal = !*reveal
	}
	return field
}

func (f *roleForm) preview(w *workspace, name string) {
	page, secret, admin := f.page, f.password, f.admin
	request := struct {
		roleRequest
		Password string           `json:"password"`
		Login    bool             `json:"login"`
		Admin    bool             `json:"admin"`
		Access   []databaseAccess `json:"access"`
		Limits   *accountLimits   `json:"limits,omitempty"`
	}{roleRequest: roleRequest{page.at, roleID{Name: name}}, Password: secret, Login: f.login, Admin: admin, Access: []databaseAccess{}}
	if !admin {
		request.Access = f.access.access()
	}
	if page.abilities.Accounts {
		if request.Host = strings.TrimSpace(f.host); request.Host == "" {
			request.Host = "%"
		}
	}
	if limits, ok := f.limits.limits(); ok && page.abilities.Limits {
		request.Limits = &limits
	}
	w.background.run(func() func() {
		var plan statementPlan
		err := w.core.call("roles.plan", request, &plan)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Could not prepare database authorization: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.admin.plan.show(w, planDialog{
				at: page.at, source: fromAdmin, title: "SQL Preview", action: "Apply SQL", danger: admin, secret: secret, subject: request.label(), plan: plan,
				done: func(results []stepResult) {
					switch created, failed := planOutcome(results); {
					case !created:
						w.toaster.Show(tr("The operation failed"), "", ui.ToastError)
						return
					case failed:
						w.toaster.Show(tr("The user was created, but some grants failed"), "", ui.ToastWarning)
					default:
						w.toast(tr("User privileges updated"))
					}
					f.leave()
					page.read(request.roleID)
				},
			})
		}
	})
}

// passwordForm asks for the new password of a role.
type passwordForm struct {
	open   bool
	page   *usersPage
	role   roleID
	value  string
	reveal bool
}

func (f *passwordForm) declare(*workspace) {
	if !f.open {
		return
	}
	ui.Key("password form")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Change Password"), width: 384, fills: true}.declare(func() {
		field := passwordField(&f.value, &f.reveal, "New password", "New password").FillWidth().AutoFocus()
		agreed = field.Submitted()
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Preview SQL"), primaryButton, nil), f.value != "").Clicked() || agreed
	})
	switch {
	case agreed && f.value != "" && f.page.selected == f.role:
		ui.After(func() { f.page.change(roleChange{Change: "password", Password: f.value}, true) })
	case cancel || dismissed || closed:
		*f = passwordForm{}
	}
}
