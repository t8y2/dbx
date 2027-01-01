package main

import (
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// formKind is what a form about a user or a role is for.
type formKind uint8

const (
	createForm formKind = iota
	editForm            // of a role
	rolesOnly           // of a user
	passwordOnly
	deleteForm
)

// nacosAccountForm creates a user, or changes the roles or the password of one.
type nacosAccountForm struct {
	kind         formKind
	name         string
	password     string
	roles        map[string]bool
	confirmation string
}

// nacosRoleForm makes a role, or changes who has it and what it allows.
type nacosRoleForm struct {
	kind         formKind
	name         string
	admin        bool
	members      map[string]bool
	newUsers     []*nacosNewUser
	rules        map[string]string // the action by the namespace
	confirmation string

	before map[string]string // the rules and the members as they are
	had    map[string]bool

	free, granted             string // what is looked for among the namespaces
	pickedFree, pickedGranted map[string]bool
}

func newRoleForm(kind formKind, name string) *nacosRoleForm {
	return &nacosRoleForm{kind: kind, name: name, members: map[string]bool{}, rules: map[string]string{}, pickedFree: map[string]bool{}, pickedGranted: map[string]bool{}}
}

// membersWanted are those that are chosen, and the new ones.
func (f *nacosRoleForm) membersWanted() map[string]bool {
	wanted := setOf(namesOf(f.members))
	for _, user := range f.newUsers {
		if name := strings.TrimSpace(user.Name); name != "" {
			wanted[name] = true
		}
	}
	return wanted
}

// adds reports whether a set has something that the other lacks.
func adds(before, after map[string]bool) bool {
	return slices.ContainsFunc(namesOf(after), func(name string) bool { return !before[name] })
}

// allowed reports whether the server lets all be done that the form asks for.
func (f *nacosRoleForm) allowed(can *nacosAccessing, members, rules int) bool {
	assign, remove, grant, revoke := can.AssignRole.Supported, can.RemoveRole.Supported, can.Grant.Supported, can.Revoke.Supported
	creates := len(f.newUsers) == 0 || can.CreateUser.Supported
	switch f.kind {
	case createForm:
		return assign && grant && creates
	case deleteForm:
		return (members == 0 || remove) && (rules == 0 || revoke)
	}
	grants, revokes := false, false
	for place, action := range f.rules {
		if before := f.before[place]; before != action {
			grants, revokes = true, revokes || before != ""
		}
	}
	for place := range f.before {
		revokes = revokes || f.rules[place] == ""
	}
	wanted := f.membersWanted()
	return creates && (!adds(f.had, wanted) || assign) && (!adds(wanted, f.had) || remove) && (!grants || grant) && (!revokes || revoke)
}

// confirms is the name the user has to type before the members of the administrators
// change, or "" when there is no need.
func (f *nacosRoleForm) confirms(current string) string {
	if !f.admin || f.kind != editForm || maps.Equal(f.had, f.membersWanted()) {
		return ""
	}
	if current != "" && f.had[current] && !f.members[current] {
		return current
	}
	return nacosAdmin
}

// wrong is what is missing in the form, or "".
func (f *nacosRoleForm) wrong() string {
	switch needs := f.kind == createForm || f.admin; {
	case strings.TrimSpace(f.name) == "" || needs && len(namesOf(f.members))+len(f.newUsers) == 0:
		return tr("A role requires at least one member.")
	case !f.admin && len(f.rules) == 0:
		return tr("A role requires at least one namespace permission.")
	case slices.ContainsFunc(f.newUsers, func(user *nacosNewUser) bool { return strings.TrimSpace(user.Name) == "" || user.Password == "" }):
		return tr("Every new user requires a username and password.")
	}
	return ""
}

func (f *nacosRoleForm) request() nacosAccessRequest {
	request := nacosAccessRequest{Kind: "updateRole", Role: strings.TrimSpace(f.name), Members: namesOf(f.members), NewUsers: []nacosNewUser{}, Permissions: []nacosRule{}, Confirmation: f.confirmation}
	if f.kind == createForm {
		request.Kind = "createRole"
	}
	for _, user := range f.newUsers {
		request.NewUsers = append(request.NewUsers, nacosNewUser{strings.TrimSpace(user.Name), user.Password})
	}
	for _, place := range slices.Sorted(maps.Keys(f.rules)) {
		request.Permissions = append(request.Permissions, nacosRule{[]string{place}, f.rules[place]})
	}
	return request
}

func (r *nacosRoles) submitRole() {
	form := r.rights
	if form.kind == deleteForm {
		r.run(tr("Delete role")+": "+form.name, nacosAccessRequest{Kind: "deleteRole", Role: form.name, Confirmation: form.confirmation})
		return
	}
	if r.wrong = form.wrong(); r.wrong != "" {
		return
	}
	about := tr("Edit role")
	if form.kind == createForm {
		about = tr("Create role")
	}
	request := form.request()
	r.run(about+": "+request.Role, request)
}

func (r *nacosRoles) submitUser() {
	form, p := r.account, r.page
	name := strings.TrimSpace(form.name)
	switch form.kind {
	case deleteForm:
		r.run(tr("Delete user")+": "+name, nacosAccessRequest{Kind: "deleteUser", User: name, Confirmation: form.confirmation})
	case rolesOnly:
		r.run(tr("Edit user roles")+": "+name, nacosAccessRequest{Kind: "updateUserRoles", User: name, Roles: namesOf(form.roles), Confirmation: form.confirmation})
	case createForm:
		if name == "" || form.password == "" {
			r.wrong = tr("Username and password are required.")
			return
		}
		r.run(tr("Create user")+": "+name, nacosAccessRequest{Kind: "createUser", User: name, Password: form.password, Roles: namesOf(form.roles), Confirmation: form.confirmation})
	default:
		if form.password == "" {
			r.wrong = tr("Enter a new password.")
			return
		}
		p.guard(tr("Reset password")+": "+name, func() {
			r.busy, r.wrong = true, ""
			askNacos(p.workspace, "updateUser", p.at.ConnectionID, map[string]string{"username": name, "password": form.password}, func(_ done, err error) {
				if r.busy = false; err != nil {
					r.wrong = err.Error()
					return
				}
				r.account = nil
				p.workspace.toast(trf("Reset password for %s", name))
				p.ownPassword(name, form.password, func(note string) {
					if note != "" {
						p.workspace.toast(note)
					}
				})
			})
		})
	}
}

func (r *nacosRoles) declareDialogs() {
	if r.facts == nil {
		return
	}
	r.declareAccount()
	r.declareRights()
	r.declareRevoke()
	r.declareChange()
}

func (r *nacosRoles) declareAccount() {
	form, can := r.account, r.page.can()
	if form == nil {
		return
	}
	if form.kind == deleteForm {
		if agreed, left := deletionForm("Delete user", trf("Delete user %s? This cannot be undone.", form.name), form.name, &form.confirmation, r.busy, r.wrong, false); agreed {
			ui.After(r.submitUser)
		} else if left {
			r.account = nil
		}
		return
	}
	title, about := "Create user", tr("Create an account and optionally associate existing roles.")
	switch form.kind {
	case rolesOnly:
		title, about = "Edit user roles", trf("Update roles associated with %s.", form.name)
	case passwordOnly:
		title, about = "Reset password", trf("Set a new password for %s.", form.name)
	}
	agreed, left := nacosForm(title, about, "Save", 512, r.busy, r.wrong, func() {
		if form.kind == createForm {
			formField(&form.name, "Username", "", true).AutoFocus()
		}
		if form.kind != rolesOnly {
			password := formField(&form.password, "Password", "", true).Secure()
			if form.kind == passwordOnly {
				password.AutoFocus()
			}
		}
		if form.kind == passwordOnly {
			return
		}
		ui.Text(tr("Associated roles")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		had := map[string]bool{}
		if user := r.facts.user(form.name); user != nil && form.kind == rolesOnly {
			had = setOf(user.Roles)
		}
		r.declareChecks(208, "No complete roles are available", func(check func(name, note string, set map[string]bool, usable bool)) {
			for i := range r.facts.Roles {
				role := &r.facts.Roles[i]
				if !role.Admin && role.Permissions == 0 {
					continue
				}
				note := ""
				if !role.Complete {
					note = tr("Needs repair")
				}
				usable := can.AssignRole.Supported
				if had[role.Name] {
					usable = can.RemoveRole.Supported
				}
				check(role.Name, note, form.roles, usable)
			}
		})
		if form.roles[nacosAdmin] || form.name != "" && form.name == r.facts.Current {
			formField(&form.confirmation, trf("Type %s to confirm this high-risk account change", form.name), "", true)
		}
	})
	if agreed {
		ui.After(r.submitUser)
	} else if left {
		r.account = nil
	}
}

// declareChecks is a list of names to choose from. each calls check for every one.
func (r *nacosRoles) declareChecks(most float32, none string, each func(check func(name, note string, set map[string]bool, usable bool))) {
	count := 0
	ui.Scroll().FillWidth().MaxHeight(most).Radius(4).Border(1, hairline).Children(func() {
		ui.Column().FillWidth().Pad(8).Children(func() {
			each(func(name, note string, set map[string]bool, usable bool) {
				count++
				ui.Key(name)
				on := set[name]
				ui.Row().FillWidth().Height(36).PadX(8).Gap(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6))).Children(func() {
					if ui.Checkbox(&on, name).FontSize(14).Gap(8).Disabled(!usable).Changed() {
						set[name] = on
					}
					ui.Spacer()
					ui.Text(note).FontSize(12).Color(amberStrong)
				})
			})
			if count == 0 {
				ui.Wrap(tr(none)).FontSize(12).Color(mutedInk).Pad(12)
			}
		})
	})
}

func (r *nacosRoles) declareRights() {
	form, can := r.rights, r.page.can()
	if form == nil {
		return
	}
	managed, advanced := r.facts.rules(form.name)
	allowed := form.allowed(can, len(r.facts.members(form.name)), len(managed)+len(advanced))
	if form.kind == deleteForm {
		about := trf("Deleting %s removes every permission and member binding. Successful deletions are not restored after a partial failure.", form.name)
		if agreed, left := deletionForm("Delete role", about, form.name, &form.confirmation, r.busy || !allowed, r.wrong, true); agreed {
			ui.After(r.submitRole)
		} else if left && !r.busy {
			r.rights = nil
		}
		return
	}
	title, about, members := "Create role", "Configure members and namespace permissions together.", "Select existing users or create users inline. At least one is required."
	if form.kind == editForm {
		title, about = "Edit role", "Changes are applied as a reconciled set of member and permission operations."
		if !form.admin {
			members = "An existing ordinary role may keep its permissions without any associated members."
		}
	}
	cancelled, agreed := false, false
	dismissed, closed := dialog{title: tr(title), width: 800, fills: true, stays: true}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Wrap(tr(about)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			name := formField(&form.name, "Role", "app_developer", form.kind == createForm)
			if form.kind == createForm {
				name.AutoFocus()
			}
			ui.Column().FillWidth().Gap(8).Children(func() {
				ui.Row().FillWidth().Gap(12).Items(ui.End).Children(func() {
					ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
						sectionTitle("Members")
						ui.Wrap(tr(members)).FontSize(12).Color(mutedInk).FillWidth()
					})
					if enabled(pageButton("Create user inline", &lucide.Plus, outlineButton), can.CreateUser.Supported && can.AssignRole.Supported).Clicked() {
						ui.After(func() { form.newUsers = append(form.newUsers, &nacosNewUser{}) })
					}
				})
				r.declareChecks(176, "No users found", func(check func(name, note string, set map[string]bool, usable bool)) {
					for i := range r.facts.Users {
						name := r.facts.Users[i].Name
						usable := can.AssignRole.Supported
						if form.had[name] {
							usable = can.RemoveRole.Supported
						}
						check(name, "", form.members, usable)
					}
				})
				for i, user := range form.newUsers {
					ui.KeyInt(i)
					ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
						ui.TextField(&user.Name, tr("Username"), tr("Username")).Basis(0).Grow(1)
						ui.TextField(&user.Password, tr("Password"), tr("Password")).Secure().Basis(0).Grow(1)
						if glyphButton("Remove", 32, lucide.X, 16).Clicked() {
							ui.After(func() {
								form.newUsers = slices.DeleteFunc(form.newUsers, func(other *nacosNewUser) bool { return other == user })
							})
						}
					})
				}
			})
			if form.admin {
				warningLine(tr("The global administrator permission is built into Nacos and cannot be edited as namespace rules."))
			} else {
				ui.Column().FillWidth().Gap(8).Children(func() {
					sectionTitle("Permission scope")
					ui.Wrap(tr("Select namespaces, then set the action for each one.")).FontSize(12).Color(mutedInk).FillWidth()
					r.declareNamespaces(form, can)
				})
			}
			if name := form.confirms(r.facts.Current); name != "" {
				formField(&form.confirmation, trf("Type %s to confirm this high-risk account change", name), "", true)
			}
			if r.wrong != "" {
				ui.Wrap(r.wrong).FontSize(14).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton(tr("Cancel"), outlineButton, nil), !r.busy).Clicked()
		agreed = enabled(textButton(tr("Save"), primaryButton, nil), !r.busy && allowed).Clicked()
	})
	if agreed {
		ui.After(r.submitRole)
	} else if (cancelled || dismissed || closed) && !r.busy {
		r.rights = nil
	}
}

// declareNamespaces moves namespaces between those a role allows something in and the rest.
func (r *nacosRoles) declareNamespaces(form *nacosRoleForm, can *nacosAccessing) {
	type place struct{ id, name string }
	var free, granted []place
	known := map[string]string{}
	for _, n := range nacosNamespaces(r.facts.Namespaces) {
		id := publicNamespace(n.ID)
		if known[id] = n.label(); form.rules[id] == "" {
			free = append(free, place{id, n.label()})
		}
	}
	for _, id := range slices.Sorted(maps.Keys(form.rules)) {
		granted = append(granted, place{id, firstText(known[id], id)})
	}
	found := func(places []place, query string) []place {
		query = strings.ToLower(strings.TrimSpace(query))
		return slices.DeleteFunc(places, func(p place) bool { return !strings.Contains(strings.ToLower(p.name+"\n"+p.id), query) })
	}
	side := func(share float32, title string, query *string, places []place, none string, row func(p place)) {
		ui.Key(title)
		ui.Column().Basis(0).Grow(share).MinWidth(0).FillHeight().Radius(4).Border(1, hairline).Clip().Children(func() {
			ui.Row().FillWidth().PadX(12).PadY(8).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() { sectionTitle(title) })
			ui.Row().FillWidth().Pad(8).DrawOver(drawLowerEdge).Children(func() {
				ui.TextField(query, tr("Search by namespace name or ID"), tr("Search by namespace name or ID")).Icon(lucide.Search).FillWidth().Height(32).FontSize(13)
			})
			if len(places) == 0 {
				ui.Wrap(tr(none)).FontSize(12).Color(mutedInk).Margin(16)
				return
			}
			ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
				ui.Column().FillWidth().Pad(6).Children(func() {
					for _, p := range places {
						ui.Key(p.id)
						ui.Row().FillWidth().MinHeight(42).PadX(8).PadY(4).Gap(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6))).Children(func() { row(p) })
					}
				})
			})
		})
	}
	named := func(p place, set map[string]bool) {
		on := set[p.id]
		if ui.Checkbox(&on, "").Label(p.name).Size(14, 14).Changed() {
			set[p.id] = on
		}
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Text(p.name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			if p.name != p.id {
				ui.Text(p.id).FontSize(10).Mono().Color(mutedInk).Ellipsis()
			}
		})
	}
	ui.Row().FillWidth().Height(288).Gap(8).Children(func() {
		side(1, "Unassigned namespaces", &form.free, found(free, form.free), "No namespaces available to add", func(p place) { named(p, form.pickedFree) })
		ui.Column().Width(32).Shrink(0).FillHeight().Gap(8).Center().Children(func() {
			if enabled(squareButton("Grant selected namespaces", lucide.ChevronRight), len(namesOf(form.pickedFree)) > 0 && can.Grant.Supported).Clicked() {
				ui.After(func() {
					for _, id := range namesOf(form.pickedFree) {
						form.rules[id] = bothActions
					}
					clear(form.pickedFree)
				})
			}
			if enabled(squareButton("Remove selected namespaces", lucide.ChevronLeft), len(namesOf(form.pickedGranted)) > 0 && can.Revoke.Supported).Clicked() {
				ui.After(func() {
					for _, id := range namesOf(form.pickedGranted) {
						delete(form.rules, id)
					}
					clear(form.pickedGranted)
				})
			}
		})
		side(1.3, "Granted namespaces", &form.granted, found(granted, form.granted), "Select namespaces to grant access", func(p place) {
			named(p, form.pickedGranted)
			usable := can.Grant.Supported && (form.before[p.id] == "" || can.Revoke.Supported)
			action := form.rules[p.id]
			ui.Select(&action, []string{readAction, writeAction, bothActions}, actionName).Label(tr("Action")).Width(132).Height(28).FontSize(12).Shrink(0).Disabled(!usable)
			form.rules[p.id] = action
		})
	})
}

func (r *nacosRoles) declareRevoke() {
	permission := r.raw
	if permission == nil {
		return
	}
	cancelled, agreed := false, false
	dismissed, closed := dialog{title: tr("Revoke raw permission"), width: 448, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(tr("This removes exactly the displayed role, resource, and action tuple.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Column().FillWidth().Pad(12).Gap(8).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				ui.Wrap(permission.Resource).FontSize(14).Mono().Color(ink).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				ui.Text(permission.Role + " · " + permission.Action).FontSize(12).Color(mutedInk)
			})
			formField(&r.typed, trf("Type %s to confirm role deletion", permission.Role), "", true).AutoFocus()
			if r.wrong != "" {
				ui.Wrap(r.wrong).FontSize(14).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton(tr("Cancel"), outlineButton, nil), !r.busy).Clicked()
		agreed = enabled(textButton(tr("Revoke raw permission"), dangerButton, nil), !r.busy && r.typed == permission.Role).Clicked()
	})
	if agreed {
		ui.After(func() {
			r.run(tr("Revoke raw permission")+": "+permission.Role, nacosAccessRequest{Kind: "revokePermission", Permission: permission, Confirmation: r.typed})
		})
	} else if (cancelled || dismissed || closed) && !r.busy {
		r.raw = nil
	}
}

var changeStates = map[string]string{
	"running": "The operation is still running.", "partial": "Some steps succeeded and some require attention.", "succeeded": "Every step completed successfully.",
	"failed": "The operation did not complete.", "undoing": "Created items are being removed.", "undone": "Created items were removed.",
}

var changeSteps = map[string]string{
	"createUser": "Create user", "deleteUser": "Delete user", "assignRole": "Associate role", "removeRole": "Remove role association", "grantPermission": "Grant permission", "revokePermission": "Revoke permission",
}

// declareChange shows what became of each step of a change.
func (r *nacosRoles) declareChange() {
	change := r.change
	if change == nil {
		return
	}
	left := false
	dismissed, closed := dialog{title: tr("Operation result"), width: 576}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(firstText(tr(changeStates[change.Status]), change.Status)).FontSize(14).Color(mutedInk).FillWidth()
			ui.Scroll().FillWidth().MaxHeight(320).Radius(4).Border(1, hairline).Children(func() {
				ui.Column().FillWidth().Children(func() {
					for _, step := range change.Steps {
						ui.Key(step.ID)
						ui.Row().FillWidth().PadX(12).PadY(10).Gap(12).DrawOver(drawLowerEdge).Children(func() {
							switch step.Status {
							case "succeeded", "compensated":
								ui.Icon(lucide.Check).Size(16, 16).Shrink(0).Color(successInk)
							case "failed":
								ui.Icon(lucide.CircleAlert).Size(16, 16).Shrink(0).Color(danger)
							case "running":
								ui.Spinner().Size(16, 16).Shrink(0)
							default:
								ui.Slot().Size(12, 12).Shrink(0).Radius(6).Border(1, hairline).Margin(2)
							}
							ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
								ui.Text(firstText(tr(changeSteps[step.Action]), step.Action)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
								ui.Text(step.Target).FontSize(12).Color(mutedInk).Ellipsis()
								if step.Message != "" {
									ui.Wrap(step.Message).FontSize(12).Color(danger).FillWidth()
								}
								if password := r.passwords[step.Target]; password != nil && step.asksPassword() {
									ui.TextField(password, tr("Password"), tr("Enter the password again to retry")).Secure().FillWidth().Height(32).MarginTop(6)
								}
							})
						})
					}
				})
			})
		})
	}, func() {
		ui.Spacer()
		if change.CanUndo && enabled(textButton(tr("Undo created items"), outlineButton, &lucide.RotateCcw), !r.busy).Clicked() {
			ui.After(r.undo)
		}
		if change.CanRetry && enabled(textButton(tr("Retry failed steps"), primaryButton, &lucide.RefreshCw), !r.busy).Clicked() {
			ui.After(r.retry)
		}
		if !change.CanRetry {
			left = textButton(tr("Close"), primaryButton, nil).Clicked()
		}
	})
	if (left || dismissed || closed) && !r.busy {
		r.change = nil
	}
}
