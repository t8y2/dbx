package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// usersPage shows the roles of a server and what they may use, and changes both. It follows
// DatabaseUserAdmin.vue for PostgreSQL.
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
	selected  string
	narrow    bool // there is no room for the names of the commands and the full columns

	grants        sqlPreview
	granting      bool // the grants are being read
	grantsFailure string
	grantLoads    int

	scope      privilegeScope
	on, table  string
	privileges map[string]bool
	grantable  bool
}

// openUsers shows the roles of the server of a connection.
func (w *workspace) openUsers(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *usersPage { return newUsersPage(w, at) })
}

func newUsersPage(w *workspace, at target) *usersPage {
	page := &usersPage{serverPage: w.serverPage(at)}
	page.list.Label = func(i int) string { return page.shown[i].Name }
	page.chooseScope(databaseScope)
	return page
}

func (p *usersPage) icon() (gfx.Icon, gfx.Color) { return lucide.Users, ink }

func (p *usersPage) load() { p.read("") }

// read lists the roles and selects one, when named, or the one that was.
func (p *usersPage) read(name string) {
	p.asked = true
	p.loads++
	p.loading, p.failure = true, ""
	load, w := p.loads, p.workspace
	w.background.run(func() func() {
		roles, err := w.core.roles(p.at.ConnectionID)
		return func() {
			if p.loads != load {
				return
			}
			p.loading = false
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.roles, p.stale = roles, true
			if name != "" {
				p.selected = name
			}
			if p.role() == nil && len(roles) > 0 {
				p.selected = roles[0].Name
			}
			p.loadGrants()
		}
	})
}

func (p *usersPage) role() *role {
	if i := slices.IndexFunc(p.roles, func(r role) bool { return r.Name == p.selected }); i >= 0 {
		return &p.roles[i]
	}
	return nil
}

func (p *usersPage) selectRole(name string) {
	if p.selected != name {
		p.selected, p.grantable = name, false
		p.loadGrants()
	}
}

func (p *usersPage) loadGrants() {
	p.grantLoads++
	load, w, name := p.grantLoads, p.workspace, p.selected
	p.granting, p.grantsFailure = true, ""
	w.background.run(func() func() {
		var lines []string
		err := w.core.call("roles.grants", struct {
			target
			Name string `json:"name"`
		}{p.at, name}, &lines)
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
				lines = []string{"No grants found"}
			}
			p.grants.show(dialectFor(w.databaseType(p.at)), strings.Join(lines, "\n"))
		}
	})
}

func (p *usersPage) follow() {
	query := p.search.Text()
	if !p.stale && query == p.query {
		return
	}
	p.stale, p.query = false, query
	query = strings.ToLower(strings.TrimSpace(query))
	p.shown = slices.DeleteFunc(slices.Clone(p.roles), func(r role) bool { return !strings.Contains(strings.ToLower(r.Name), query) })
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
		if p.narrow {
			list = 160
		}
		room := 1060 + wider("Change Password", "Disable Login", "Enable Login", "Drop User")
		ui.Row().FillWidth().Basis(0).Grow(1).Draw(func(d *ui.DrawContext) {
			if narrow := d.Rect.Width < room; narrow != p.narrow {
				p.narrow = narrow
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
	ui.Row().FillWidth().Height(48).Shrink(0).PadX(8).PadBottom(1).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		search := ui.TextFieldBase(&p.search, tr("Search user or host"), tr("Search user or host")).Icon(lucide.Search).FillWidth().Height(32).FontSize(12).
			Radius(6).Border(1, hairline).Background(raised).PlaceholderColor(mutedInk)
		if p.searching {
			p.searching = false
			search.RequestFocus()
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
		if role.Name == p.selected {
			row.Background(primaryInk.WithAlpha(0.1))
		}
		row.Children(func() {
			ui.Row().Width(24).Shrink(0).Children(func() { ui.Icon(lucide.UserRound).Size(16, 16).Color(ink) })
			ui.Column().Basis(0).Grow(1).Gap(4).Items(ui.Start).Children(func() {
				ui.Text(role.Name).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis().FillWidth()
				roleBadge(role.Detail, 16)
			})
		})
		if listed.Element.Clicked() {
			name := role.Name
			ui.After(func() { p.selectRole(name) })
		}
	}).Label(tr("Users & Privileges")).FillWidth().Basis(0).Grow(1)
	if p.list.Changed() {
		if i := p.list.Selected(); i >= 0 && i < len(p.shown) {
			p.selectRole(p.shown[i].Name)
		}
	}
}

func roleBadge(detail string, height float32) {
	ui.Row().MaxWidth(180).Height(height).PadX(7).Radius(height/2).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Items(ui.Center).Children(func() {
		ui.Text(detail).FontSize(10).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
	})
}

func (p *usersPage) declareRole(role *role) {
	w := p.workspace
	ui.Row().FillWidth().Height(48).Shrink(0).PadX(16).PadBottom(1).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Size(32, 32).Shrink(0).Radius(6).Center().Background(primaryInk.WithAlpha(0.1)).Children(func() { ui.Icon(lucide.UserRound).Size(16, 16).Color(ink) })
		ui.Row().Gap(8).Shrink(1).Items(ui.Center).Children(func() {
			ui.Text(role.Name).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			roleBadge(role.Detail, 20)
		})
		ui.Spacer()
		ui.Row().Gap(6).Shrink(0).Children(func() {
			if foldingButton("Change Password", &lucide.KeyRound, outlineButton, p.narrow).Clicked() {
				w.admin.password = passwordForm{open: true, page: p, role: role.Name}
			}
			if foldingButton("Disable Login", &lucide.Lock, outlineButton, p.narrow).Clicked() {
				p.change(roleChange{Change: "login"}, true)
			}
			if foldingButton("Enable Login", &lucide.LockOpen, outlineButton, p.narrow).Clicked() {
				p.change(roleChange{Change: "login", Allowed: true}, true)
			}
			if foldingButton("Drop User", &lucide.Trash2, dangerButton, p.narrow).Clicked() {
				p.change(roleChange{Change: "drop"}, true)
			}
		})
	})
	editor := float32(320)
	if p.narrow {
		editor = 290
	}
	ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
		grants := ui.Column().Basis(0).Grow(1).FillHeight()
		grants.DrawOver(drawRightEdge)
		grants.Children(p.declareGrants)
		ui.Column().Width(editor).Shrink(0).FillHeight().Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(p.declareEditor)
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
	ui.Column().FillWidth().Shrink(0).Pad(12).PadBottom(13).Gap(4).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("Privilege Editor")).FontSize(12).LineHeight(16).Weight(gfx.WeightSemibold).Color(ink)
		ui.Wrap(tr("Choose privileges, database, and table, then preview SQL before applying. * means global or all tables.")).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
	})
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
				p.declarePrivileges()
			}
		})
	})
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
		ui.Spacer()
		if enabled(pageButton("Revoke", nil, outlineButton), ready).Clicked() {
			p.change(p.edited("revoke"), true)
		}
		if enabled(pageButton("Grant", nil, primaryButton), ready).Clicked() {
			p.change(p.edited("grant"), false)
		}
	})
}

func drawUpperEdge(d *ui.DrawContext) {
	d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
}

func (p *usersPage) declarePrivileges() {
	names := scopePrivileges[p.scope]
	ui.Column().FillWidth().Gap(6).Children(func() {
		for i := 0; i < len(names); i += 2 {
			ui.KeyInt(i)
			ui.Row().FillWidth().Gap(6).Children(func() {
				for _, name := range names[i:min(i+2, len(names))] {
					ui.Key(name)
					on := p.privileges[name]
					chip := ui.ButtonBase(name).Basis(0).Grow(1).Height(28).PadX(8).Gap(6).Radius(6).Border(1, hairline).Background(paper).
						Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
					if on {
						chip.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.1))
					}
					chip.Children(func() {
						checkMark(on)
						ui.Text(name).FontSize(11).Color(ink)
					})
					if chip.Clicked() {
						p.privileges[name] = !on
					}
				}
				if i+1 == len(names) {
					ui.Column().Basis(0).Grow(1)
				}
			})
		}
	})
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
func (p *usersPage) change(change roleChange, danger bool) {
	w := p.workspace
	change.Name = p.selected
	w.reviewRole(change, planDialog{at: p.at, title: "SQL Preview", action: "Apply SQL", danger: danger, done: func(results []stepResult) {
		if results[0].state != stepDone {
			w.toaster.Show(trf("Execution failed: %s", results[0].message), "", ui.ToastError)
			return
		}
		w.toast(tr("User privileges updated"))
		w.admin.password.open = false
		p.load()
	}})
}

// reviewRole shows the statement of a change in a dialog that can run it.
func (w *workspace) reviewRole(change roleChange, dialog planDialog) {
	if change.Privileges == nil {
		change.Privileges = []string{}
	}
	dialog.source, dialog.quiet, dialog.secret, dialog.subject = fromAdmin, true, change.Password, change.Name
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

	databases []string
	loading   bool
	loads     int
	search    string
	access    map[string]*accessLevel // of the databases that were chosen
}

type accessLevel string

const (
	readWriteLevel accessLevel = "readWrite"
	readOnlyLevel  accessLevel = "readOnly"
	ddlLevel       accessLevel = "ddl"
	dmlLevel       accessLevel = "dml"
)

var levelNames = map[accessLevel]string{readWriteLevel: "Read/Write", readOnlyLevel: "Read Only", ddlLevel: "DDL Only", dmlLevel: "DML Only"}

func (f *roleForm) show(page *usersPage) {
	*f = roleForm{open: true, page: page, name: "app_user", login: true, loading: true, loads: f.loads + 1, access: map[string]*accessLevel{}}
	load, w := f.loads, page.workspace
	w.background.run(func() func() {
		databases, err := w.core.browserDatabases(page.at.ConnectionID, false)
		return func() {
			if f.loads != load {
				return
			}
			f.loading = false
			if err != nil {
				w.toaster.Show(trf("Could not load databases: %s", err.Error()), "", ui.ToastError)
			}
			for _, database := range databases {
				f.databases = append(f.databases, database.Name)
			}
		}
	})
}

func (f *roleForm) declare(w *workspace) {
	if !f.open {
		return
	}
	ui.Key("role form")
	cancel, agreed := false, false
	name := strings.TrimSpace(f.name)
	dismissed, closed := dialog{title: tr("New User"), width: 672, fills: true}.declare(func() {
		ui.Scroll().FillWidth().MaxHeight(w.height * 0.7).Children(func() {
			ui.Column().FillWidth().Gap(16).Children(func() {
				ui.Row().FillWidth().Gap(8).Children(func() {
					f.declareKind(false, "Standard user", "Grant only the databases and privileges selected below.")
					f.declareKind(true, "Administrative user", "Create an instance-level, high-privilege account.")
				})
				formHeading("Role name")
				ui.TextField(&f.name, tr("Role name"), "").FillWidth().Height(32).AutoFocus()
				ui.Checkbox(&f.login, tr("Allow login")).FontSize(12).Weight(gfx.WeightRegular).Gap(8)
				formHeading("Password")
				ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
					passwordField(&f.password, &f.reveal, "Password", "").Basis(0).Grow(1)
					if textButton(tr("Generate password"), outlineButton, nil).Clicked() {
						f.password = generatePassword()
					}
				})
				if f.admin {
					ui.Row().FillWidth().Pad(12).Radius(6).Border(1, danger.WithAlpha(0.4)).Background(danger.WithAlpha(0.05)).Children(func() {
						ui.Wrap(tr("This account can manage databases and other users. Review the complete SQL carefully before applying it.")).FontSize(12).LineHeight(16).Color(danger).FillWidth()
					})
				} else {
					f.declareAccess()
				}
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Preview SQL"), primaryButton, nil), name != "" && f.password != "").Clicked()
	})
	switch {
	case agreed:
		ui.After(func() { f.preview(w, name) })
	case cancel || dismissed || closed:
		*f = roleForm{loads: f.loads + 1}
	}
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

func (f *roleForm) declareAccess() {
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
				formHeading("Database access")
				ui.Text(tr("Select databases and configure a separate permission level for each one.")).FontSize(11).Color(mutedInk)
			})
			outlineBadge(trf("%d databases", len(f.access)))
		})
		ui.TextField(&f.search, tr("Search databases"), tr("Search databases")).Icon(lucide.Search).FillWidth().Height(32).FontSize(12)
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
			if f.loading {
				ui.Text(tr("Loading databases...")).FontSize(12).Color(mutedInk).Margin(12)
				return
			}
			search := strings.ToLower(strings.TrimSpace(f.search))
			shown := slices.DeleteFunc(slices.Clone(f.databases), func(name string) bool { return !strings.Contains(strings.ToLower(name), search) })
			if len(shown) == 0 {
				ui.Text(tr("No databases found")).FontSize(12).Color(mutedInk).Margin(12)
			}
			for i, name := range shown {
				f.declareDatabase(name, i < len(shown)-1)
			}
		})
	})
}

func (f *roleForm) declareDatabase(name string, more bool) {
	ui.Key(name)
	level := f.access[name]
	row := ui.Row().FillWidth().MinHeight(33).PadX(12).PadY(4).Gap(8).Items(ui.Center)
	if more {
		row.DrawOver(drawLowerEdge)
	}
	row.Children(func() {
		on := level != nil
		if ui.Checkbox(&on, name).FontSize(12).Weight(gfx.WeightMedium).Gap(8).Changed() {
			if on {
				usual := readOnlyLevel
				f.access[name] = &usual
			} else {
				delete(f.access, name)
			}
		}
		ui.Spacer()
		if level != nil {
			ui.Select(level, []accessLevel{readWriteLevel, readOnlyLevel, ddlLevel, dmlLevel}, func(l accessLevel) string { return tr(levelNames[l]) }).
				Label(trf("Privileges on %s", name)).Width(128).Height(32).FontSize(12)
		}
	})
	if level != nil && *level == ddlLevel {
		ui.Wrap(tr("PostgreSQL grants CREATE on the database/schema. Altering or dropping objects still requires ownership.")).FontSize(11).LineHeight(16).Color(mutedInk).MarginX(12).MarginBottom(8)
	}
}

func (f *roleForm) preview(w *workspace, name string) {
	type access struct {
		Database string      `json:"database"`
		Level    accessLevel `json:"level"`
	}
	page, secret, admin := f.page, f.password, f.admin
	request := struct {
		target
		Name     string   `json:"name"`
		Password string   `json:"password"`
		Login    bool     `json:"login"`
		Admin    bool     `json:"admin"`
		Access   []access `json:"access"`
	}{page.at, name, secret, f.login, admin, []access{}}
	for _, database := range f.databases {
		if level := f.access[database]; level != nil && !admin {
			request.Access = append(request.Access, access{database, *level})
		}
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
				at: page.at, source: fromAdmin, title: "SQL Preview", action: "Apply SQL", danger: admin, secret: secret, subject: name, plan: plan,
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
					*f = roleForm{loads: f.loads + 1}
					page.read(name)
				},
			})
		}
	})
}

// passwordForm asks for the new password of a role.
type passwordForm struct {
	open   bool
	page   *usersPage
	role   string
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
