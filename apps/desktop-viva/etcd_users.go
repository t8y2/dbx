package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const etcdUsersKind tabKind = "etcd-access-control"

// etcdUsersPage changes the users of etcd, their roles and what these may do, as
// EtcdAccessControl.vue does.
type etcdUsersPage struct {
	serverPage
	byRole  bool // the roles are listed, not the users
	users   []string
	roles   []string
	loading bool
	failure string
	loads   int

	user, role string // that is shown
	held       []string
	grants     []keyGrant
	reading    bool
	read       string // what held or grants are of
	reads      int
	busy       bool
	assigned   string // the role that is to be given

	form     etcdUserForm
	question redisQuestion
}

// etcdUserForm is the dialog that makes a user or a role, or changes one.
type etcdUserForm struct {
	kind    string
	name    string
	secret  string
	roles   map[string]bool
	grant   grantDraft
	edits   *keyGrant
	problem string
	fields  fieldStates
}

const (
	newEtcdUser   = "user"
	newEtcdRole   = "role"
	etcdPassword  = "password"
	etcdGrantForm = "grant"
)

// grantDraft is a permission as the user enters it.
type grantDraft struct{ resource, key, access string }

func (d *grantDraft) complete() bool { return d.resource == "all" || d.key != "" }

func (d *grantDraft) params(role string) map[string]any {
	key := d.key
	if d.resource == "all" {
		key = ""
	}
	return map[string]any{"role": role, "key": key, "resource": d.resource, "access": d.access}
}

// params names a permission that there is, by the key as it is stored.
func (g *keyGrant) params(role string) map[string]any {
	return map[string]any{"role": role, "key": g.Key.shown(), "keyBytes": g.Key, "resource": g.resource(), "access": g.Access}
}

// resource is what a permission is about, which old agents do not tell.
func (g *keyGrant) resource() string {
	switch end := g.End.bytes(); {
	case g.Resource != "":
		return g.Resource
	case len(g.Key.bytes()) == 0 && len(end) == 1 && end[0] == 0:
		return "all"
	case len(end) > 0:
		return "prefix"
	}
	return "key"
}

func (w *workspace) openEtcdUsers(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *etcdUsersPage { return &etcdUsersPage{serverPage: w.serverPage(at)} })
}

func (*etcdUsersPage) kind() tabKind               { return etcdUsersKind }
func (*etcdUsersPage) icon() (gfx.Icon, gfx.Color) { return lucide.ShieldCheck, skyInk }
func (p *etcdUsersPage) closed()                   { p.loads++; p.reads++ }
func (p *etcdUsersPage) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+":access-control")
}

type etcdUsersState struct {
	View string `json:"view,omitempty"` // users or roles
	User string `json:"selectedUser,omitempty"`
	Role string `json:"selectedRole,omitempty"`
}

func (p *etcdUsersPage) snapshot() savedTab {
	state := etcdUsersState{View: "users", User: p.user, Role: p.role}
	if p.byRole {
		state.View = "roles"
	}
	data, _ := json.Marshal(state)
	return savedTab{State: data}
}

func (w *workspace) reopenEtcdUsers(saved savedTab) tabPage {
	var state etcdUsersState
	_ = json.Unmarshal(saved.State, &state) // the first user is as good
	return &etcdUsersPage{serverPage: w.serverPage(saved.place()), byRole: state.View == "roles", user: state.User, role: state.Role}
}

func (p *etcdUsersPage) guarded() bool {
	c := p.workspace.connection(p.at.ConnectionID)
	return c != nil && c.ReadOnly
}

func (p *etcdUsersPage) load() {
	p.asked, p.loading, p.failure = true, true, ""
	p.loads++
	w, id, load := p.workspace, p.at.ConnectionID, p.loads
	w.background.run(func() func() {
		var users struct {
			Users []string `json:"users"`
		}
		var roles struct {
			Roles []string `json:"roles"`
		}
		err := w.core.etcd("auth", id, "user_list", struct{}{}, &users)
		if err == nil {
			err = w.core.etcd("auth", id, "role_list", struct{}{}, &roles)
		}
		return func() {
			if p.loads != load {
				return
			}
			w.noteOpenConnections()
			if p.loading = false; err != nil {
				p.failure = keyProblem(err, false)
				return
			}
			p.users, p.roles = users.Users, roles.Roles
			p.show(p.name())
		}
	})
}

// name is what is selected in the list that shows.
func (p *etcdUsersPage) name() string {
	if p.byRole {
		return p.role
	}
	return p.user
}

func (p *etcdUsersPage) names() []string {
	if p.byRole {
		return p.roles
	}
	return p.users
}

// show selects a user or a role, or the first when there is no such one, and reads what it
// has.
func (p *etcdUsersPage) show(name string) {
	if names := p.names(); !slices.Contains(names, name) {
		if name = ""; len(names) > 0 {
			name = names[0]
		}
	}
	operation, field := "user_get", "user"
	if p.byRole {
		operation, field = "role_get", "role"
		p.role = name
	} else {
		p.user = name
	}
	p.reads++
	p.held, p.grants, p.read, p.assigned = nil, nil, "", ""
	if p.reading = name != ""; !p.reading {
		return
	}
	w, id, reads := p.workspace, p.at.ConnectionID, p.reads
	w.background.run(func() func() {
		var found struct {
			Roles       []string   `json:"roles"`
			Permissions []keyGrant `json:"permissions"`
		}
		err := w.core.etcd("auth", id, operation, map[string]any{field: name}, &found)
		return func() {
			if p.reads != reads {
				return
			}
			if p.reading = false; err != nil {
				p.failure = keyProblem(err, false)
				return
			}
			p.held, p.grants, p.read = found.Roles, found.Permissions, name
		}
	})
}

// etcdAuthStep is an operation on users and roles.
type etcdAuthStep struct {
	operation string
	params    any
}

// change runs steps in order. failed says what to tell when one after the first fails, as the
// first is done then.
func (p *etcdUsersPage) change(steps []etcdAuthStep, failed, done string, after func(err error, partly bool)) {
	p.busy = true
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		var err error
		partly := false
		for i, step := range steps {
			if err = w.core.etcd("auth", id, step.operation, step.params, new(any)); err != nil {
				if partly = i > 0; partly {
					err = errors.New(trf(failed, keyProblem(err, false)))
				}
				break
			}
		}
		return func() {
			if p.busy = false; err == nil {
				w.toaster.Show(done, "", ui.ToastSuccess)
			}
			after(err, partly)
		}
	})
}

// closing closes a form after its change, or shows in it why there was none. When only a part
// was done, entering it again would not help.
func (p *etcdUsersPage) closing(then func()) func(err error, partly bool) {
	return func(err error, partly bool) {
		if err != nil && p.form.kind != "" && !partly {
			p.form.problem = keyProblem(err, false)
			return
		}
		p.workspace.report(err)
		p.form = etcdUserForm{}
		if then != nil {
			then()
		}
	}
}

func (p *etcdUsersPage) ask(message, details, action string, proceed func()) {
	p.question.ask(redisQuestion{title: "Confirm dangerous operation", message: message, details: details, action: action, proceed: proceed})
}

const authMessage = "This operation directly changes etcd Auth data."

func (p *etcdUsersPage) declare() {
	if !p.asked {
		p.load()
	}
	if ui.Shortcut(0, "f5") && !p.loading {
		p.load()
	}
	ui.Key("etcd users")
	ui.Column().Fill().Background(paper).Children(func() {
		ui.Row().FillWidth().Height(44).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			for _, roles := range []bool{false, true} {
				label, icon := "Users", lucide.Users
				if roles {
					label, icon = "Roles", lucide.KeyRound
				}
				if keysModeButton(label, icon, p.byRole == roles).Clicked() && p.byRole != roles {
					ui.After(func() {
						p.byRole = roles
						p.show(p.name())
					})
				}
			}
			ui.Text(tr("Manage native etcd users, roles, and Key permissions")).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1).MinWidth(0)
			if p.guarded() {
				pill(tr("Read-only connection"), mutedInk)
			}
			if enabled(compactButton("Refresh", &lucide.RefreshCw), !p.loading).Clicked() {
				ui.After(p.load)
			}
		})
		if p.failure != "" {
			ui.Column().FillWidth().Shrink(0).PadX(16).PadTop(12).Children(func() {
				ui.Wrap(p.failure).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			})
		}
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			ui.Column().Width(256).Shrink(0).FillHeight().Children(p.declareNames)
			ui.Slot().Width(1).FillHeight().Shrink(0).Background(hairline)
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() {
				switch {
				case p.name() == "" && p.loading, p.reading:
					declareNotice(tr("Loading..."), mutedInk, true)
				case p.name() == "" && p.byRole:
					declareNotice(tr("Select a role on the left to view and manage permissions"), mutedInk, false)
				case p.name() == "":
					declareNotice(tr("Select a user on the left to view roles and credential actions"), mutedInk, false)
				case p.read != p.name(): // the failure is above
				case p.byRole:
					p.declareRole()
				default:
					p.declareUser()
				}
			})
		})
	})
	p.declareForm()
	p.question.declare()
}

func (p *etcdUsersPage) declareNames() {
	title, add, empty := trf("Users (%d)", len(p.users)), "Create user", "No etcd users have been created"
	if p.byRole {
		title, add, empty = trf("Roles (%d)", len(p.roles)), "Create role", "No etcd roles have been created"
	}
	ui.Row().FillWidth().Height(40).Shrink(0).PadLeft(12).PadRight(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(title).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		if enabled(glyphButton(add, 28, lucide.Plus, 14), !p.guarded()).Clicked() {
			ui.After(func() {
				p.form = etcdUserForm{kind: newEtcdUser, roles: map[string]bool{}, grant: grantDraft{resource: "prefix", access: "readwrite"}, fields: newFieldStates()}
				if p.byRole {
					p.form.kind = newEtcdRole
				}
			})
		}
	})
	names := p.names()
	if len(names) == 0 {
		if !p.loading {
			ui.Column().FillWidth().Pad(12).Children(func() { hint(empty) })
		}
		return
	}
	ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).Pad(4).Children(func() {
		for _, name := range names {
			ui.Key(name)
			row := ui.ButtonBase(name).FillWidth().Height(32).Shrink(0).PadX(8).Radius(6).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
			if name == p.name() {
				row.Background(accent)
			} else {
				row.Hover(ui.Look{}.Background(muted))
			}
			row.Children(func() { ui.Text(name).FontSize(13).Color(ink).Ellipsis() })
			if row.Clicked() {
				ui.After(func() { p.show(name) })
			}
		}
	})
}

func (p *etcdUsersPage) declareTitle(name, about string, buttons func()) {
	ui.Row().FillWidth().Shrink(0).PadBottom(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(name).FontSize(15).Mono().Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			ui.Wrap(about).FontSize(12).LineHeight(18).Color(mutedInk).FillWidth()
		})
		buttons()
	})
}

func (p *etcdUsersPage) declareUser() {
	may, user := !p.guarded() && !p.busy, p.user
	again := func() { p.show(user) }
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			p.declareTitle(user, trf("%d roles assigned. Passwords are never read, displayed, or stored by the client.", len(p.held)), func() {
				if enabled(compactButton("Change password", &lucide.Lock), may).Clicked() {
					ui.After(func() { p.form = etcdUserForm{kind: etcdPassword, name: user, fields: newFieldStates()} })
				}
				if enabled(compactButton("Delete user", &lucide.Trash2), may).Clicked() {
					ui.After(func() {
						p.ask(authMessage, user, "Delete user", func() {
							p.change([]etcdAuthStep{{"user_delete", map[string]any{"user": user}}}, "", trf("Deleted user %s", user), p.closing(p.load))
						})
					})
				}
			})
			ui.Text(tr("Role assignments")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
			hint("Roles determine the Key ranges this user can read and write.")
			if len(p.held) == 0 {
				hint("This user has no assigned roles.")
			} else {
				ui.Column().FillWidth().MaxWidth(760).Radius(6).Border(1, hairline).Children(func() {
					for i, role := range p.held {
						ui.Key(role)
						line := ui.Row().FillWidth().Height(40).Shrink(0).PadX(12).Gap(10).Items(ui.Center)
						if i < len(p.held)-1 {
							line.DrawOver(drawLowerEdge)
						}
						line.Children(func() {
							ui.Icon(lucide.KeyRound).Size(14, 14).Color(mutedInk)
							ui.Text(role).FontSize(13).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
							if enabled(keysButton("Revoke association", nil), may).Clicked() {
								ui.After(func() {
									p.ask(authMessage, user+" → "+role, "Revoke association", func() {
										p.change([]etcdAuthStep{{"user_revoke_role", map[string]any{"user": user, "role": role}}}, "", trf("Revoked role %s from %s", role, user), p.closing(again))
									})
								})
							}
						})
					}
				})
			}
			ui.Text(tr("Assign a role")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
			choices := options{{"", tr("Select a role")}}
			for _, role := range p.roles {
				if !slices.Contains(p.held, role) {
					choices = append(choices, struct{ value, name string }{role, role})
				}
			}
			if len(choices) == 1 {
				choices[0].name = tr("No roles are available to assign")
			}
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				var box ui.Box
				p.assigned, box = choose("Select a role", p.assigned, choices)
				box.Width(260).Disabled(!may || len(choices) == 1)
				if enabled(compactButton("Assign role", &lucide.Plus), may && p.assigned != "").Clicked() {
					role := p.roles[slices.Index(p.roles, p.assigned)]
					ui.After(func() {
						p.ask(authMessage, user+" → "+role, "Assign role", func() {
							p.change([]etcdAuthStep{{"user_grant_role", map[string]any{"user": user, "role": role}}}, "", trf("Assigned role %s to %s", role, user), p.closing(again))
						})
					})
				}
			})
		})
	})
}

var (
	grantResources = words{{"all", "All Keys"}, {"prefix", "Prefix"}, {"key", "Exact Key"}}
	grantAccesses  = words{{"read", "Read"}, {"write", "Write"}, {"readwrite", "Read & write"}}
)

// said is the text of a choice.
func (w words) said(value string) string {
	for _, one := range w {
		if one.value == value {
			return tr(one.text)
		}
	}
	return ""
}

func (p *etcdUsersPage) declareRole() {
	may, role := !p.guarded() && !p.busy, p.role
	again := func() { p.show(role) }
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			p.declareTitle(role, tr("Permissions can cover all Keys, a prefix, or an exact Key. Prefixes are stored as etcd half-open ranges."), func() {
				if enabled(compactButton("Grant permission", &lucide.Plus), may).Clicked() {
					ui.After(func() {
						p.form = etcdUserForm{kind: etcdGrantForm, name: role, grant: grantDraft{resource: "prefix", access: "readwrite"}}
					})
				}
				if enabled(compactButton("Delete role", &lucide.Trash2), may).Clicked() {
					ui.After(func() {
						p.ask(authMessage, role, "Delete role", func() {
							p.change([]etcdAuthStep{{"role_delete", map[string]any{"role": role}}}, "", trf("Deleted role %s", role), p.closing(p.load))
						})
					})
				}
			})
			ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
				declareColumns([]listColumn{{"Resource", 110}, {"Key or prefix", 0}, {"Permission", 120}, {"Actions", 130}})
				if len(p.grants) == 0 {
					ui.Row().FillWidth().Height(72).Center().Children(func() {
						ui.Text(tr("This role has no permissions.")).FontSize(12).Color(mutedInk)
					})
				}
				for i := range p.grants {
					grant := &p.grants[i]
					ui.KeyInt(i)
					ui.Row().FillWidth().Height(40).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
						key := grant.Key.shown()
						if grant.resource() == "all" {
							key = tr("Entire keyspace")
						}
						ui.Text(grantResources.said(grant.resource())).FontSize(12).Color(mutedInk).Width(110).Shrink(0)
						ui.Text(key).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
						ui.Text(grantAccesses.said(grant.Access)).FontSize(12).Color(ink).Width(120).Shrink(0)
						ui.Row().Width(130).Shrink(0).Children(func() {
							if enabled(keysButton("Edit", nil), may).Clicked() {
								old := *grant
								ui.After(func() {
									draft := grantDraft{resource: old.resource(), access: old.Access}
									if draft.resource != "all" {
										draft.key = old.Key.shown()
									}
									p.form = etcdUserForm{kind: etcdGrantForm, name: role, grant: draft, edits: &old}
								})
							}
							if enabled(keysButton("Revoke", nil), may).Clicked() {
								old := *grant
								ui.After(func() {
									p.ask(authMessage, role+" → "+key, "Revoke", func() {
										p.change([]etcdAuthStep{{"role_revoke_permission", old.params(role)}}, "", tr("Revoked role permission"), p.closing(again))
									})
								})
							}
						})
					})
				}
			})
		})
	})
}

func (p *etcdUsersPage) declareForm() {
	f := &p.form
	if f.kind == "" {
		return
	}
	ui.Key("etcd user form")
	title, action, ready := "", "", false
	marked := 0
	for _, on := range f.roles {
		if on {
			marked++
		}
	}
	name := strings.TrimSpace(f.name)
	switch f.kind {
	case newEtcdUser:
		title, action, ready = tr("Create etcd user"), tr("Create user"), name != "" && f.secret != ""
		if marked > 0 {
			action = trf("Create and assign %d roles", marked)
		}
	case newEtcdRole:
		title, action, ready = tr("Create etcd role"), tr("Create role"), name != ""
		if f.grant.complete() {
			action = tr("Create and grant permission")
		}
	case etcdPassword:
		title, action, ready = tr("Change password"), tr("Change password"), f.secret != ""
	case etcdGrantForm:
		title, action, ready = tr("Grant permission"), tr("Grant permission"), f.grant.complete()
		if f.edits != nil {
			title, action = tr("Edit role permission"), tr("Save changes")
		}
	}
	cancel, agreed := false, false
	dismissed, closed := dialog{title: title, width: 512, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(14).Children(func() {
			label := func(text string) {
				ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			}
			switch f.kind {
			case newEtcdUser:
				ui.Column().FillWidth().Gap(6).Children(func() {
					label("Username")
					lineField(&f.name, "Username", "")
				})
				ui.Column().FillWidth().Gap(6).Children(func() {
					label("Password")
					f.fields.secret(&f.secret, "Password", "")
				})
				ui.Column().FillWidth().Gap(6).Children(func() {
					label("Initial roles")
					if len(p.roles) == 0 {
						hint("There are no roles yet. You can create the user first and assign roles from its details.")
						return
					}
					hint("The selected roles will be assigned immediately after creation.")
					ui.Scroll().FillWidth().MaxHeight(176).Radius(6).Border(1, hairline).Children(func() {
						for _, role := range p.roles {
							ui.Key(role)
							ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Gap(10).Items(ui.Center).Children(func() {
								on := f.roles[role]
								box := ui.Checkbox(&on, role).Size(14, 14)
								if box.Changed() {
									f.roles[role] = on
								}
								ui.Text(role).FontSize(13).Mono().Color(ink).LabelFor(box.N().ID)
							})
						}
					})
				})
			case newEtcdRole:
				ui.Column().FillWidth().Gap(6).Children(func() {
					label("Role name")
					lineField(&f.name, "Role name", "")
				})
				ui.Column().FillWidth().Gap(6).Children(func() {
					label("Initial permission")
					hint("When provided, this permission is granted as the role is created.")
					f.declareGrant()
				})
			case etcdPassword:
				hint("The new password is sent only with this request and cleared from the interface after submission.")
				f.fields.secret(&f.secret, "New password", "")
			case etcdGrantForm:
				if f.edits != nil {
					hint("etcd Auth has no atomic update. Saving revokes the old permission and then grants the new one. If granting fails, DBX attempts to restore the old permission.")
				}
				f.declareGrant()
			}
			if f.problem != "" {
				ui.Wrap(f.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton(action, primaryButton, nil), ready && !p.busy).Clicked()
	})
	switch {
	case agreed:
		ui.After(p.submit)
	case (cancel || dismissed || closed) && !p.busy:
		p.form = etcdUserForm{}
	}
}

func (f *etcdUserForm) declareGrant() {
	ui.Column().FillWidth().Gap(8).Children(func() {
		if f.grant.resource == "all" {
			hint("This grants access to all Keys.")
		} else {
			lineField(&f.grant.key, "Key or prefix", "/path/to/key")
		}
		ui.Row().FillWidth().Gap(8).Children(func() {
			var box ui.Box
			f.grant.resource, box = choose("Resource", f.grant.resource, grantResources.options())
			box.Basis(0).Grow(1)
			f.grant.access, box = choose("Permission", f.grant.access, grantAccesses.options())
			box.Basis(0).Grow(1)
		})
	})
}

// submit does what the form is for.
func (p *etcdUsersPage) submit() {
	f := &p.form
	name := strings.TrimSpace(f.name)
	f.problem = ""
	switch f.kind {
	case newEtcdUser:
		steps := []etcdAuthStep{{"user_add", map[string]any{"user": name, "password": f.secret}}}
		for _, role := range p.roles {
			if f.roles[role] {
				steps = append(steps, etcdAuthStep{"user_grant_role", map[string]any{"user": name, "role": role}})
			}
		}
		done := trf("Created user %s", name)
		if len(steps) > 1 {
			done = trf("Created user %s and assigned %d roles", name, len(steps)-1)
		}
		p.change(steps, "The user was created, but assigning the initial roles failed: %s", done, p.closing(func() { p.user = name; p.load() }))
	case newEtcdRole:
		steps, done := []etcdAuthStep{{"role_add", map[string]any{"role": name}}}, trf("Created role %s", name)
		if f.grant.complete() {
			steps = append(steps, etcdAuthStep{"role_grant_permission", f.grant.params(name)})
			done = trf("Created role %s and granted its initial permission", name)
		}
		p.change(steps, "The role was created, but granting its initial permission failed: %s", done, p.closing(func() { p.role = name; p.load() }))
	case etcdPassword:
		p.change([]etcdAuthStep{{"user_change_password", map[string]any{"user": name, "password": f.secret}}}, "", trf("Updated password for %s", name), p.closing(nil))
	case etcdGrantForm:
		again := func() { p.show(name) }
		grant := etcdAuthStep{"role_grant_permission", f.grant.params(name)}
		if f.edits == nil {
			p.change([]etcdAuthStep{grant}, "", tr("Granted role permission"), p.closing(again))
			return
		}
		old := *f.edits
		if same := (grantDraft{old.resource(), old.Key.shown(), old.Access}); same == f.grant || old.resource() == "all" && f.grant.resource == "all" && f.grant.access == old.Access {
			p.form = etcdUserForm{}
			return
		}
		p.replaceGrant(name, old, grant)
	}
}

// replaceGrant puts a permission in the place of another, and the old one back when that
// fails.
func (p *etcdUsersPage) replaceGrant(role string, old keyGrant, grant etcdAuthStep) {
	p.busy = true
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		err := w.core.etcd("auth", id, "role_revoke_permission", old.params(role), new(any))
		if err == nil {
			if err = w.core.etcd("auth", id, grant.operation, grant.params, new(any)); err != nil {
				if lost := w.core.etcd("auth", id, "role_grant_permission", old.params(role), new(any)); lost != nil {
					err = errors.New(keyProblem(err, false) + "\n" + trf("The old permission could not be restored: %s", keyProblem(lost, false)))
				}
			}
		}
		return func() {
			if p.busy = false; err == nil {
				w.toaster.Show(tr("Updated role permission"), "", ui.ToastSuccess)
			}
			p.closing(nil)(err, false)
			p.show(role) // what there is now, also when it failed
		}
	})
}
