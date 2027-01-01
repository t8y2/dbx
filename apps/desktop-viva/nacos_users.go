package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const nacosUserPage = 20

const nacosAdmin = "ROLE_ADMIN"

// nacosPrivilege are the namespaces a user of r-nacos may use.
type nacosPrivilege struct {
	Enabled  bool     `json:"enabled"`
	AllowAll bool     `json:"whitelistIsAll"`
	Allowed  []string `json:"whitelist"`
	DenyAll  bool     `json:"blacklistIsAll"`
	Denied   []string `json:"blacklist"`
}

type nacosUser struct {
	Name      string          `json:"username"`
	Nickname  string          `json:"nickname,omitempty"`
	Enabled   *bool           `json:"enabled,omitempty"`
	Roles     []string        `json:"roles"`
	Privilege *nacosPrivilege `json:"namespacePrivilege,omitempty"`
}

type nacosBinding struct {
	User string `json:"username"`
	Role string `json:"role"`
}

// nacosUsers lists the users of a server and who has which role (NacosAccessControl.vue).
type nacosUsers struct {
	page    *nacosAccess
	seeking bool

	search  ui.Field
	at      int
	total   int
	items   []nacosUser
	loading bool
	failure string
	loads   int
	table   readTable
	notice  string // what became of a password
	bad     bool

	user, role ui.Field
	bindingsAt int
	bound      int
	bindings   []nacosBinding
	binding    readTable

	form       *nacosUserForm
	assign     *nacosBinding // that is being typed
	assigning  bool
	wrong      string // about that
	leaving    *nacosUser
	typed      string
	deleting   bool
	namespaces []nacosNamespace
}

// nacosUserForm creates a user, or changes one.
type nacosUserForm struct {
	editing   bool
	name      string
	password  string
	nickname  string
	enabled   bool
	roles     map[string]bool
	privilege nacosPrivilege
	allowed   map[string]bool
	denied    map[string]bool
	busy      bool
	failure   string
}

func (u *nacosUsers) init(p *nacosAccess) {
	u.page, u.at, u.bindingsAt = p, 1, 1
	u.table = readTable{least: 680, columns: []readColumn{{title: "Username"}, {title: "Nickname"}, {title: "Roles"}, {title: "State", width: 110}, {title: "Actions", width: 110, right: true}}}
	u.binding = readTable{least: 520, height: 41, columns: []readColumn{{title: "Username"}, {title: "Role"}, {title: "Actions", width: 110, right: true}}}
}

// embedded reports whether the roles are those of r-nacos, which come with the users.
func (u *nacosUsers) embedded() bool { return u.page.can().Mode == "embeddedRoles" }

// ask runs a method, and runs it again when the console of r-nacos wanted a code first.
func askUsers[T any](u *nacosUsers, method string, body any, show func(string), then func(T)) {
	p := u.page
	askNacos(p.workspace, method, p.at.ConnectionID, body, func(reply T, err error) {
		if err == nil {
			then(reply)
			return
		}
		p.captcha.failed(err, show, func() { askUsers(u, method, body, show, then) })
	})
}

type nacosUserQuery struct {
	User string `json:"username,omitempty"`
	Role string `json:"role,omitempty"`
	Page int    `json:"pageNo"`
	Size int    `json:"pageSize"`
}

func (u *nacosUsers) load(page int) {
	u.loads++
	load := u.loads
	u.loading, u.failure, u.at = true, "", page
	query := nacosUserQuery{User: strings.TrimSpace(u.search.Text()), Page: page, Size: nacosUserPage}
	askUsers(u, "users", query, func(message string) {
		if u.loads == load {
			u.loading, u.failure = false, message
		}
	}, func(found nacosPage[nacosUser]) {
		if u.loads == load {
			u.loading, u.items, u.total = false, found.Items, found.Total
		}
	})
}

func (u *nacosUsers) loadBindings(page int) {
	u.loads++
	load := u.loads
	u.loading, u.failure, u.bindingsAt = true, "", page
	query := nacosUserQuery{strings.TrimSpace(u.user.Text()), strings.TrimSpace(u.role.Text()), page, nacosUserPage}
	askUsers(u, "roles", query, func(message string) {
		if u.loads == load {
			u.loading, u.failure = false, message
		}
	}, func(found nacosPage[nacosBinding]) {
		if u.loads == load {
			u.loading, u.bindings, u.bound = false, found.Items, found.Total
		}
	})
}

func (u *nacosUsers) begin() {
	u.edit(nacosUser{Privilege: &nacosPrivilege{AllowAll: true}})
	u.form.editing = false
}

func (u *nacosUsers) edit(user nacosUser) {
	u.notice = ""
	form := &nacosUserForm{editing: true, name: user.Name, nickname: user.Nickname, enabled: !isFalse(user.Enabled), roles: setOf(user.Roles), privilege: nacosPrivilege{AllowAll: true}}
	if user.Privilege != nil {
		form.privilege = *user.Privilege
	}
	form.allowed, form.denied = setOf(form.privilege.Allowed), setOf(form.privilege.Denied)
	u.form = form
	if u.embedded() {
		u.readNamespaces()
	}
}

func setOf(names []string) map[string]bool {
	set := map[string]bool{}
	for _, name := range names {
		set[name] = true
	}
	return set
}

func namesOf(set map[string]bool) []string {
	names := []string{}
	for name, in := range set {
		if in {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

func (u *nacosUsers) readNamespaces() {
	form := u.form
	askNacos(u.page.workspace, "namespaces", u.page.at.ConnectionID, nil, func(listed []nacosNamespace, err error) {
		if err != nil {
			if u.form == form {
				form.failure = err.Error()
			}
			return
		}
		u.namespaces = nacosNamespaces(listed)
	})
}

func (u *nacosUsers) save() {
	form, p := u.form, u.page
	name := strings.TrimSpace(form.name)
	method, about := "createUser", tr("Create user")
	if form.editing {
		method, about = "updateUser", tr("Save")
	}
	resets := form.editing && !u.embedded()
	if name == "" || form.password == "" && (!form.editing || resets) {
		form.failure = tr("Username and password are required.")
		return
	}
	request := struct {
		nacosUser
		Password string   `json:"password"`
		Roles    []string `json:"roles,omitempty"`
	}{nacosUser{Name: name}, form.password, nil}
	if !form.editing {
		request.Roles = []string{}
	}
	if u.embedded() {
		privilege := form.privilege
		// The server makes this out of the rest and does not take it from here.
		privilege.Enabled, privilege.Allowed, privilege.Denied = true, namesOf(form.allowed), namesOf(form.denied)
		request.Nickname, request.Enabled, request.Privilege, request.Roles = strings.TrimSpace(form.nickname), &form.enabled, &privilege, namesOf(form.roles)
	}
	p.guard(about+": "+name, func() {
		form.busy, form.failure = true, ""
		askUsers(u, method, request, func(message string) {
			if form.busy, form.failure = false, message; resets {
				u.notice, u.bad = trf("Failed to reset password: %s", message), true
			}
		}, func(done) {
			u.form = nil
			u.load(1)
			if resets {
				p.ownPassword(name, form.password, func(note string) {
					u.notice, u.bad = strings.TrimSpace(trf("Reset password for %s", name)+" "+note), false
				})
			}
		})
	})
}

func (u *nacosUsers) delete() {
	p, user := u.page, u.leaving
	p.guard(tr("Delete user")+": "+user.Name, func() {
		u.deleting = true
		askUsers(u, "deleteUser", user.Name, func(message string) { u.deleting, u.leaving, u.failure = false, nil, message }, func(done) {
			u.deleting, u.leaving = false, nil
			u.load(min(u.at, pagesOf(u.total-1, nacosUserPage)))
		})
	})
}

func (u *nacosUsers) saveBinding() {
	p := u.page
	binding := nacosBinding{strings.TrimSpace(u.assign.User), strings.TrimSpace(u.assign.Role)}
	if binding.User == "" || binding.Role == "" {
		u.wrong = tr("Username and role are required.")
		return
	}
	p.guard(tr("Assign role")+": "+binding.User+" · "+binding.Role, func() {
		u.assigning, u.wrong = true, ""
		askUsers(u, "assignRole", binding, func(message string) { u.assigning, u.wrong = false, message }, func(done) {
			u.assigning, u.assign = false, nil
			u.loadBindings(1)
		})
	})
}

func (u *nacosUsers) remove(binding nacosBinding) {
	p := u.page
	about := trf("Remove role %s from user %s?", binding.Role, binding.User)
	p.workspace.gate.askOr(p.workspace, p.at, "Database administration", about, func() {
		p.workspace.redis.question.ask(redisQuestion{title: "Remove Nacos role", message: about, action: "Remove role", proceed: func() { u.unbind(binding) }})
	}, func() { u.unbind(binding) })
}

func (u *nacosUsers) unbind(binding nacosBinding) {
	askUsers(u, "removeRole", binding, func(message string) { u.failure = message }, func(done) { u.loadBindings(min(u.bindingsAt, pagesOf(u.bound-1, nacosUserPage))) })
}

// declareSearch is the bar above a list.
func (u *nacosUsers) declareSearch(fields func() bool, load func(int), action string, icon *gfx.Icon, capability nacosCapability, act func()) {
	ui.Row().FillWidth().Height(53).Shrink(0).PadX(16).PadBottom(1).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
		looked := fields()
		ui.Spacer()
		if enabled(squareButton("Refresh", lucide.RefreshCw), !u.loading).Clicked() || looked {
			ui.After(func() { load(1) })
		}
		if u.page.writes(pageButton(action, icon, primaryButton).Height(32), capability).Clicked() {
			ui.After(act)
		}
	})
	if u.failure != "" {
		nacosFailure(u.failure)
	}
}

func (u *nacosUsers) empty(text string) func() {
	return func() {
		if u.loading {
			declareNotice(tr("Loading..."), mutedInk, true)
		} else {
			declareNotice(tr(text), mutedInk, false)
		}
	}
}

func (u *nacosUsers) declareFoot(total, page int, load func(int)) {
	ui.Row().FillWidth().Height(45).Shrink(0).PadX(16).PadTop(1).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		ui.Text(trf("%d total", total)).FontSize(12).Color(mutedInk)
		ui.Spacer()
		declarePages(page, pagesOf(total, nacosUserPage), u.loading, load)
	})
}

// roleName is what a role is called: r-nacos only has three, which have numbers.
func (u *nacosUsers) roleName(role string) string {
	if u.embedded() {
		switch role {
		case "0":
			return tr("Manager")
		case "1":
			return tr("Developer")
		case "2":
			return tr("Visitor")
		}
	}
	return role
}

func (u *nacosUsers) declare() {
	can := u.page.can()
	u.declareSearch(func() bool {
		var looked bool
		ui.Row().Basis(0).Grow(1).MaxWidth(576).Children(func() { looked = clearableField(&u.search, "Search users", &u.seeking) })
		return looked
	}, u.load, "Create user", &lucide.Plus, can.CreateUser, u.begin)
	if u.notice != "" {
		tint := successInk
		if u.bad {
			tint = danger
		}
		ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Background(tint.WithAlpha(0.1)).DrawOver(drawLowerEdge).Children(func() {
			ui.Wrap(u.notice).FontSize(12).Color(tint).FillWidth()
		})
	}
	u.table.declare("Users", len(u.items), func(row, column int) {
		user := u.items[row]
		switch column {
		case 0:
			ui.Text(user.Name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		case 1:
			readCell(firstText(user.Nickname, "-"))
		case 2:
			if len(user.Roles) == 0 {
				readCell("-")
			}
			ui.Flow().Gap(4).Children(func() {
				for _, role := range user.Roles {
					nacosBadge(u.roleName(role), ink, hairline)
				}
			})
		case 3:
			switch {
			case !u.embedded():
				readCell("-")
			case isFalse(user.Enabled):
				nacosBadge(tr("Disabled"), mutedInk, hairline)
			default:
				nacosBadge(tr("Enabled"), successInk, muted).Background(muted)
			}
		case 4:
			label, icon := "Reset password", lucide.KeyRound
			if u.embedded() {
				label, icon = "Edit user", lucide.Pencil
			}
			if u.page.writes(glyphButton(label, 28, icon, 14), can.UpdateUser).Clicked() {
				ui.After(func() { u.edit(user) })
			}
			if u.page.writes(glyphButton("Delete user", 28, lucide.Trash2, 14), can.DeleteUser).Clicked() {
				ui.After(func() { u.leaving, u.typed, u.notice = &user, "", "" })
			}
		}
	}, u.empty("No users found"))
	u.declareFoot(u.total, u.at, u.load)
}

func (u *nacosUsers) declareBindings() {
	can := u.page.can()
	u.declareSearch(func() bool {
		byUser := clearableField(&u.user, "Filter username", &u.seeking)
		return clearableField(&u.role, "Filter role", nil) || byUser
	}, u.loadBindings, "Assign role", &lucide.ShieldPlus, can.AssignRole, func() {
		u.assign, u.wrong = &nacosBinding{User: strings.TrimSpace(u.user.Text())}, ""
	})
	u.binding.declare("Roles", len(u.bindings), func(row, column int) {
		binding := u.bindings[row]
		switch column {
		case 0:
			ui.Text(binding.User).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		case 1:
			nacosBadge(binding.Role, ink, hairline)
		case 2:
			button := glyphButton("Remove role", 28, lucide.Trash2, 14)
			if binding.Role == nacosAdmin {
				enabled(button.Tooltip(tr("The built-in administrator role cannot be removed from DBX.")), false)
			} else if u.page.writes(button, can.RemoveRole).Clicked() {
				ui.After(func() { u.remove(binding) })
			}
		}
	}, u.empty("No role bindings found"))
	u.declareFoot(u.bound, u.bindingsAt, u.loadBindings)
}

func (u *nacosUsers) declareDialogs() {
	u.declareUserForm()
	u.declareBindingForm()
	u.declareDeletion()
}

func (u *nacosUsers) declareUserForm() {
	form := u.form
	if form == nil {
		return
	}
	title, about := "Create Nacos user", "Create a user for this Nacos service."
	switch {
	case form.editing && u.embedded():
		title, about = "Edit r-nacos user", "Update the user profile, roles, and namespace privileges."
	case form.editing:
		title, about = "Reset Nacos user password", "Set a new password for this user."
	}
	agreed, left := nacosForm(title, tr(about), "Save", 576, form.busy, form.failure, func() {
		name := formField(&form.name, "Username", "", !form.editing)
		hint := ""
		if form.editing && u.embedded() {
			hint = "Leave empty to keep the current password"
		}
		password := formField(&form.password, "Password", hint, true).Secure()
		if form.editing {
			password.AutoFocus()
		} else {
			name.AutoFocus()
		}
		if u.embedded() {
			u.declareProfile(form)
		}
	})
	if agreed {
		ui.After(u.save)
	} else if left {
		u.form = nil
	}
}

// declareProfile is what r-nacos knows of a user beside the name.
func (u *nacosUsers) declareProfile(form *nacosUserForm) {
	formField(&form.nickname, "Nickname", "", true)
	box := func() ui.Box { return ui.Column().FillWidth().Pad(12).Gap(10).Radius(6).Border(1, hairline) }
	box().Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).Children(func() {
				ui.Text(tr("Enabled")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				ui.Text(tr("Disabled users cannot sign in to r-nacos.")).FontSize(12).Color(mutedInk)
			})
			settingSwitch("Enabled", &form.enabled, 32, 18)
		})
	})
	box().Children(func() {
		ui.Text(tr("Roles")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		for _, role := range [][2]string{{"0", "Full console management access"}, {"1", "Configuration and service development access"}, {"2", "Read-only console access"}} {
			ui.Key(role[0])
			on := form.roles[role[0]]
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				if ui.Checkbox(&on, u.roleName(role[0])).FontSize(14).Gap(8).Changed() {
					form.roles[role[0]] = on
				}
				ui.Text(tr(role[1])).FontSize(12).Color(mutedInk)
			})
		}
	})
	box().Children(func() {
		ui.Text(tr("Namespace privileges")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		u.declareNamespaces("Namespace whitelist", &form.privilege.AllowAll, form.allowed)
		u.declareNamespaces("Namespace blacklist", &form.privilege.DenyAll, form.denied)
	})
}

func (u *nacosUsers) declareNamespaces(label string, all *bool, chosen map[string]bool) {
	ui.Key(label)
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr(label)).FontSize(14).Color(ink)
			ui.Spacer()
			settingSwitch("All namespaces in this connection", all, 28, 16)
			ui.Text(tr("All namespaces in this connection")).FontSize(12).Color(mutedInk)
		})
		if *all {
			return
		}
		ui.Scroll().FillWidth().MaxHeight(144).Radius(6).Border(1, hairline).Children(func() {
			ui.Column().FillWidth().Pad(8).Gap(6).Children(func() {
				if len(u.namespaces) == 0 {
					ui.Text(tr("No namespaces available")).FontSize(12).Color(mutedInk)
				}
				for _, n := range u.namespaces {
					ui.Key(n.ID)
					on := chosen[n.ID]
					text := n.label()
					if n.ID != "" && n.ID != text {
						text += " (" + n.ID + ")"
					}
					if ui.Checkbox(&on, text).FontSize(13).Gap(8).Changed() {
						chosen[n.ID] = on
					}
				}
			})
		})
	})
}

func (u *nacosUsers) declareBindingForm() {
	if u.assign == nil {
		return
	}
	agreed, left := nacosForm("Assign Nacos role", tr("Bind a role to one Nacos user."), "Assign role", 448, u.assigning, u.wrong, func() {
		formField(&u.assign.User, "Username", "", true).AutoFocus()
		formField(&u.assign.Role, "Role", "ROLE_USER", true)
	})
	if agreed {
		ui.After(u.saveBinding)
	} else if left {
		u.assign = nil
	}
}

func (u *nacosUsers) declareDeletion() {
	user := u.leaving
	if user == nil {
		return
	}
	if agreed, left := deletionForm("Delete Nacos user", trf("Delete user %s? This cannot be undone.", user.Name), user.Name, &u.typed, u.deleting, "", false); agreed {
		ui.After(u.delete)
	} else if left {
		u.leaving = nil
	}
}

// deletionForm asks for the name of a user or a role before it is deleted.
func deletionForm(title, about, name string, typed *string, busy bool, failure string, role bool) (agreed, left bool) {
	cancelled := false
	dismissed, closed := dialog{title: tr(title), width: 448, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			dangerNote(about)
			if role {
				confirmField(typed, "Enter the complete role name to confirm deletion", "Enter this text exactly (case-sensitive):", "Complete role name", name).AutoFocus()
			} else {
				confirmField(typed, "Enter the complete username to confirm deletion", "Enter this text exactly (case-sensitive):", "Complete username", name).AutoFocus()
			}
			if failure != "" {
				ui.Wrap(failure).FontSize(12).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton(tr("Cancel"), outlineButton, nil), !busy).Clicked()
		agreed = enabled(textButton(tr("Delete"), dangerButton, nil), !busy && *typed == name).Clicked()
	})
	return agreed, (cancelled || dismissed || closed) && !busy
}
