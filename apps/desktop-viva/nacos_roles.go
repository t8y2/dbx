package main

import (
	"cmp"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// nacosPermission is a rule of a role, as the server has it.
type nacosPermission struct {
	Role     string `json:"role"`
	Resource string `json:"resourceRaw"`
	Action   string `json:"actionRaw"`
	Scope    *struct {
		Kind      string `json:"kind"`
		Namespace string `json:"namespaceId,omitempty"`
	} `json:"parsedScope,omitempty"`
}

// The actions of a rule that is for a whole namespace.
const (
	readAction  = "r"
	writeAction = "w"
	bothActions = "rw"
)

// managed reports whether a rule is one of those the forms make: for a namespace.
func (p *nacosPermission) managed() bool {
	return p.Scope != nil && p.Scope.Kind == "namespace" && slices.Contains([]string{readAction, writeAction, bothActions}, p.Action)
}

// joined is what two actions allow together.
func joined(a, b string) string {
	all := a + b
	read, write := strings.Contains(all, readAction), strings.Contains(all, writeAction)
	switch {
	case a == b:
		return a
	case read && write:
		return bothActions
	case read:
		return readAction
	case write:
		return writeAction
	}
	return b
}

func actionName(action string) string {
	switch action {
	case readAction:
		return tr("Read only")
	case writeAction:
		return tr("Write only")
	case bothActions:
		return tr("Read and write")
	}
	return action
}

type nacosRole struct {
	Name        string `json:"role"`
	Members     int    `json:"memberCount"`
	Permissions int    `json:"permissionCount"`
	Complete    bool   `json:"complete"`
	Admin       bool   `json:"administrator"`
}

// nacosAccessFacts are all users, roles and rules of a server.
type nacosAccessFacts struct {
	Users       []nacosUser       `json:"users"`
	Bindings    []nacosBinding    `json:"roleBindings"`
	Permissions []nacosPermission `json:"permissions"`
	Roles       []nacosRole       `json:"roles"`
	Namespaces  []nacosNamespace  `json:"namespaces"`
	Current     string            `json:"currentUsername"`
}

func (f *nacosAccessFacts) user(name string) *nacosUser {
	if i := slices.IndexFunc(f.Users, func(u nacosUser) bool { return u.Name == name }); i >= 0 {
		return &f.Users[i]
	}
	return nil
}

func (f *nacosAccessFacts) role(name string) *nacosRole {
	if i := slices.IndexFunc(f.Roles, func(r nacosRole) bool { return r.Name == name }); i >= 0 {
		return &f.Roles[i]
	}
	return nil
}

// members are the users that have a role.
func (f *nacosAccessFacts) members(role string) (names []string) {
	for _, binding := range f.Bindings {
		if binding.Role == role {
			names = append(names, binding.User)
		}
	}
	return names
}

// rules are those of a role: the ones for a namespace, and the others.
func (f *nacosAccessFacts) rules(role string) (managed, advanced []nacosPermission) {
	for _, permission := range f.Permissions {
		switch {
		case permission.Role != role:
		case permission.managed():
			managed = append(managed, permission)
		default:
			advanced = append(advanced, permission)
		}
	}
	return managed, advanced
}

// place is the name of what a rule is for.
func (f *nacosAccessFacts) place(p *nacosPermission) string {
	if p.Scope == nil || p.Scope.Namespace == "" {
		return p.Resource
	}
	for _, n := range f.Namespaces {
		if publicNamespace(n.ID) == p.Scope.Namespace {
			return n.label()
		}
	}
	return p.Scope.Namespace + " (" + tr("deleted namespace") + ")"
}

// nacosGrant is what a user may do with something, and the roles that say so.
type nacosGrant struct {
	resource, name, action string
	roles                  []string
}

// grants are the rules of all roles of a user together.
func (f *nacosAccessFacts) grants(user *nacosUser) (grants []nacosGrant) {
	if slices.Contains(user.Roles, nacosAdmin) {
		return []nacosGrant{{"*:*:*", tr("All resources"), bothActions, []string{nacosAdmin}}}
	}
	at := map[string]int{}
	for i := range f.Permissions {
		p := &f.Permissions[i]
		if !slices.Contains(user.Roles, p.Role) {
			continue
		}
		key := "raw:" + p.Resource
		if p.Scope != nil && p.Scope.Kind == "namespace" {
			key = "namespace:" + p.Scope.Namespace
		} else if p.Resource == ":*:*" || p.Resource == "public:*:*" {
			key = "namespace:public"
		}
		j, known := at[key]
		if !known {
			at[key] = len(grants)
			grants = append(grants, nacosGrant{p.Resource, f.place(p), p.Action, []string{p.Role}})
			continue
		}
		grant := &grants[j]
		if grant.resource == ":*:*" && p.Resource == "public:*:*" {
			grant.resource = p.Resource
		}
		grant.action = joined(grant.action, p.Action)
		if !slices.Contains(grant.roles, p.Role) {
			grant.roles = append(grant.roles, p.Role)
			slices.Sort(grant.roles)
		}
	}
	return grants
}

// nacosAccessRequest is a change that takes several steps on the server.
type nacosAccessRequest struct {
	Kind         string           `json:"kind"`
	User         string           `json:"username,omitempty"`
	Password     string           `json:"password,omitempty"`
	Role         string           `json:"role,omitempty"`
	Roles        []string         `json:"roles"`
	Members      []string         `json:"members"`
	NewUsers     []nacosNewUser   `json:"newUsers"`
	Permissions  []nacosRule      `json:"permissions"`
	Permission   *nacosPermission `json:"permission,omitempty"`
	Confirmation string           `json:"confirmation,omitempty"`
}

type nacosNewUser struct {
	Name     string `json:"username"`
	Password string `json:"password"`
}

type nacosRule struct {
	Namespaces []string `json:"namespaceIds"`
	Action     string   `json:"action"`
}

// nacosChange is how far such a change came.
type nacosChange struct {
	ID       string            `json:"operationId"`
	Status   string            `json:"status"`
	Steps    []nacosChangeStep `json:"steps"`
	CanRetry bool              `json:"canRetry"`
	CanUndo  bool              `json:"canUndo"`
}

type nacosChangeStep struct {
	ID            string `json:"id"`
	Action        string `json:"action"`
	Target        string `json:"target"`
	Status        string `json:"status"`
	NeedsPassword bool   `json:"needsPassword"`
	Message       string `json:"message"`
}

func (s *nacosChangeStep) asksPassword() bool {
	return s.NeedsPassword && (s.Status == "failed" || s.Status == "skipped")
}

const nacosAccessPage = 30

// nacosRoles shows users and roles beside what they are about (NacosRoleAccessControl.vue).
type nacosRoles struct {
	page    *nacosAccess
	facts   *nacosAccessFacts
	loading bool
	failure string
	loads   int

	search  string
	seeking bool
	at      int // the page of the list
	user    string
	role    string

	account *nacosAccountForm
	rights  *nacosRoleForm
	raw     *nacosPermission // that is to be revoked
	typed   string
	busy    bool
	wrong   string // about the form

	change    *nacosChange
	passwords map[string]*string // typed again, by the user
}

func (r *nacosRoles) turned() { r.search, r.at = "", 1 }

func (r *nacosRoles) load() {
	r.loads++
	load := r.loads
	r.loading, r.failure = true, ""
	askNacos(r.page.workspace, "access", r.page.at.ConnectionID, nil, func(facts nacosAccessFacts, err error) {
		if r.loads != load {
			return
		}
		if r.loading = false; err != nil {
			r.failure = err.Error()
			return
		}
		r.facts = &facts
		if facts.user(r.user) == nil && len(facts.Users) > 0 {
			r.user = facts.Users[0].Name
		}
		if facts.role(r.role) == nil && len(facts.Roles) > 0 {
			r.role = facts.Roles[0].Name
		}
	})
}

// run asks for a change and shows what became of its steps.
func (r *nacosRoles) run(about string, request nacosAccessRequest) {
	p := r.page
	p.guard(about, func() {
		r.busy, r.wrong = true, ""
		askNacos(p.workspace, "changeAccess", p.at.ConnectionID, request, func(change nacosChange, err error) {
			if r.busy = false; err != nil {
				r.wrong = err.Error()
				return
			}
			r.account, r.rights, r.raw = nil, nil, nil
			r.take(change)
		})
	})
}

func (r *nacosRoles) take(change nacosChange) {
	r.change, r.passwords = &change, map[string]*string{}
	for _, step := range change.Steps {
		if step.asksPassword() {
			r.passwords[step.Target] = new(string)
		}
	}
	r.load()
}

// follow does more about the change that shows: its failed steps again, or all back.
func (r *nacosRoles) follow(method, about string, body any) {
	p := r.page
	p.guard(tr(about)+": "+r.change.ID, func() {
		r.busy = true
		askNacos(p.workspace, method, p.at.ConnectionID, body, func(change nacosChange, err error) {
			if r.busy = false; err != nil {
				r.failure = err.Error()
				return
			}
			r.take(change)
		})
	})
}

func (r *nacosRoles) retry() {
	users := []nacosNewUser{}
	for _, name := range slices.Sorted(maps.Keys(r.passwords)) {
		users = append(users, nacosNewUser{name, *r.passwords[name]})
	}
	r.follow("retryAccess", "Retry failed steps", map[string]any{"operationId": r.change.ID, "credentials": users})
}

func (r *nacosRoles) undo() { r.follow("undoAccess", "Undo created items", r.change.ID) }

func (r *nacosRoles) declare() {
	r.at = max(r.at, 1)
	ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Column().Width(256).Shrink(0).FillHeight().Background(muted.WithAlpha(muted.Alpha * 0.1)).DrawOver(drawRightEdge).Children(r.declareList)
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() {
			switch user, role := r.chosenUser(), r.chosenRole(); {
			case r.failure != "":
				ui.Wrap(r.failure).FontSize(14).Color(danger).Margin(16)
			case r.facts == nil:
				declareNotice(tr("Loading..."), mutedInk, true)
			case !r.page.byRole && user != nil:
				r.declareUser(user)
			case r.page.byRole && role != nil:
				r.declareRole(role)
			default:
				declareNotice(tr("Select an item from the directory"), mutedInk, false)
			}
		})
	})
}

func (r *nacosRoles) chosenUser() *nacosUser {
	if r.facts == nil {
		return nil
	}
	return r.facts.user(r.user)
}

func (r *nacosRoles) chosenRole() *nacosRole {
	if r.facts == nil {
		return nil
	}
	return r.facts.role(r.role)
}

func (r *nacosRoles) declareList() {
	can, byRole := r.page.can(), r.page.byRole
	ui.Row().FillWidth().Height(48).Shrink(0).PadX(12).PadBottom(1).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		name, label, icon := "Search users", "Create user", lucide.UserPlus
		if byRole {
			name, label, icon = "Search roles", "Create role", lucide.ShieldPlus
		}
		before := r.search
		field := ui.TextField(&r.search, tr(name), tr(name)).Icon(lucide.Search).Basis(0).Grow(1).Height(32).FontSize(13)
		if r.seeking {
			r.seeking = false
			field.RequestFocus()
		}
		if r.search != before {
			r.at = 1
		}
		add := ui.ButtonBase(tr(label)).Size(32, 32).Shrink(0).Radius(6).Background(primaryInk).Focus(focusLook()).Tooltip(tr(label)).
			Children(func() { ui.Icon(icon).Size(14, 14).Color(onPrimary) })
		capability := can.CreateUser
		if byRole {
			if capability = can.AssignRole; capability.Supported {
				capability = can.Grant
			}
		}
		if r.page.writes(add, capability).Clicked() {
			ui.After(func() {
				if r.wrong = ""; byRole {
					r.rights = newRoleForm(createForm, "")
				} else {
					r.account = &nacosAccountForm{kind: createForm, roles: map[string]bool{}}
				}
			})
		}
	})
	if r.facts == nil {
		ui.Spacer()
		return
	}
	query := strings.ToLower(strings.TrimSpace(r.search))
	var names []string
	if byRole {
		for i := range r.facts.Roles {
			names = append(names, r.facts.Roles[i].Name)
		}
	} else {
		for i := range r.facts.Users {
			names = append(names, r.facts.Users[i].Name)
		}
	}
	names = slices.DeleteFunc(names, func(name string) bool { return !strings.Contains(strings.ToLower(name), query) })
	pages := pagesOf(len(names), nacosAccessPage)
	r.at = min(r.at, pages)
	shown := names[(r.at-1)*nacosAccessPage : min(r.at*nacosAccessPage, len(names))]
	if len(shown) == 0 {
		declareNotice(tr(map[bool]string{false: "No users found", true: "No roles found"}[byRole]), mutedInk, false)
	} else {
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			ui.Column().FillWidth().Pad(6).Gap(2).Children(func() {
				for _, name := range shown {
					ui.Key(name)
					r.declareName(name)
				}
			})
		})
	}
	ui.Row().FillWidth().Height(45).Shrink(0).PadX(12).PadTop(1).Gap(6).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		ui.Textf("%d", len(names)).FontSize(12).Color(mutedInk)
		ui.Spacer()
		declarePages(r.at, pages, false, func(at int) { r.at = at })
	})
}

// declareName is a user or a role in the list.
func (r *nacosRoles) declareName(name string) {
	byRole := r.page.byRole
	chosen, height := &r.user, float32(40)
	if byRole {
		chosen, height = &r.role, 46
	}
	row := ui.ButtonBase(name).FillWidth().Height(height).Shrink(0).PadX(8).Gap(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
	if *chosen == name {
		row.Background(accent)
	}
	row.Children(func() {
		if !byRole {
			ui.Icon(lucide.UserRound).Size(16, 16).Shrink(0).Color(mutedInk)
			ui.Text(name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
			if user := r.facts.user(name); slices.Contains(user.Roles, nacosAdmin) {
				nacosBadge(tr("Admin"), ink, muted).Background(muted)
			}
			return
		}
		role := r.facts.role(name)
		tint := amberStrong
		if role.Complete {
			tint = successInk
		}
		ui.Icon(lucide.ShieldCheck).Size(16, 16).Shrink(0).Color(tint)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Text(name).FontSize(14).LineHeight(18).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Text(trf("%d members · %d permissions", role.Members, role.Permissions)).FontSize(11).LineHeight(15).Color(mutedInk).Ellipsis()
		})
	})
	if row.Clicked() {
		*chosen = name
		ui.Canvas().RequestFrame()
	}
}

// declareTitle is the head of a user or a role, with what can be done with it.
func (r *nacosRoles) declareTitle(icon gfx.Icon, name, about string, marks, buttons func()) {
	ui.Row().FillWidth().MinHeight(64).Shrink(0).PadX(20).PadY(12).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Size(36, 36).Shrink(0).Radius(4).Border(1, hairline).Center().Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(name).FontSize(16).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
				marks()
			})
			ui.Text(about).FontSize(12).Color(mutedInk).Ellipsis()
		})
		buttons()
	})
}

// sectionOf is a part of the page with its title, and what stands at the end of that.
func sectionOf(title, about string, end, content func()) {
	ui.Key(title)
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(12).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
				ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
				ui.Wrap(tr(about)).FontSize(12).Color(mutedInk).FillWidth()
			})
			ui.Row().Shrink(0).Gap(8).Items(ui.Center).Children(end)
		})
		content()
	})
}

func nothing() {}

// declareLinks are names that lead to what they name.
func declareLinks(names []string, icon gfx.Icon, hint, none string, open func(name string)) {
	if len(names) == 0 {
		ui.Row().FillWidth().Height(80).Radius(4).Border(1, hairline).Center().Children(func() { ui.Text(tr(none)).FontSize(14).Color(mutedInk) })
		return
	}
	ui.Flow().FillWidth().Pad(6).Gap(6).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		for _, name := range names {
			ui.Key(name)
			link := ui.ButtonBase(name).Size(208, 36).PadX(8).Gap(8).Radius(4).Border(1, hairline).Background(paper).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Tooltip(trf(hint, name))
			link.Children(func() {
				ui.Row().Size(24, 24).Shrink(0).Radius(12).Border(1, hairline).Center().Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() { ui.Icon(icon).Size(14, 14).Color(ink) })
				ui.Text(name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
				ui.Icon(lucide.Link2).Size(14, 14).Shrink(0).Color(mutedInk)
			})
			if link.Clicked() {
				ui.After(func() { open(name) })
			}
		}
	})
}

// declareRules lists what something is allowed for, in columns.
func declareRules(columns []readColumn, count int, none string, cell func(row, column int)) {
	line := func(cell func(column int)) {
		for i, column := range columns {
			box := ui.Row().PadX(12).PadY(8).Items(ui.Center).MinWidth(0)
			if column.width > 0 {
				box.Width(column.width).Shrink(0)
			} else {
				box.Basis(0).Grow(1)
			}
			box.Children(func() { cell(i) })
		}
	}
	ui.Column().FillWidth().Radius(4).Border(1, hairline).Clip().Children(func() {
		ui.Row().FillWidth().Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
			line(func(column int) {
				ui.Text(tr(columns[column].title)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			})
		})
		for row := range count {
			ui.KeyInt(row)
			ui.Row().FillWidth().DrawOver(drawUpperEdge).Children(func() { line(func(column int) { cell(row, column) }) })
		}
		if count == 0 {
			ui.Row().FillWidth().Height(80).Center().DrawOver(drawUpperEdge).Children(func() { ui.Text(tr(none)).FontSize(14).Color(mutedInk) })
		}
	})
}

// declarePlace is a namespace with the resource it is for.
func declarePlace(name, resource string) {
	ui.Column().MinWidth(0).Gap(2).Children(func() {
		ui.Text(name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		if name != resource {
			ui.Text(resource).FontSize(12).Mono().Color(mutedInk).Ellipsis()
		}
	})
}

func (r *nacosRoles) declareUser(user *nacosUser) {
	can := r.page.can()
	r.declareTitle(lucide.UserRound, user.Name, tr("Roles and effective namespace access"), nothing, func() {
		if r.page.writes(pageButton("Reset password", &lucide.KeyRound, outlineButton).Height(32), can.UpdateUser).Clicked() {
			ui.After(func() { r.account, r.wrong = &nacosAccountForm{kind: passwordOnly, name: user.Name}, "" })
		}
		capability := can.DeleteUser
		if len(user.Roles) > 0 && !can.RemoveRole.Supported {
			capability = can.RemoveRole
		}
		if r.page.writes(glyphButton("Delete user", 32, lucide.Trash2, 16), capability).Clicked() {
			ui.After(func() { r.account, r.wrong = &nacosAccountForm{kind: deleteForm, name: user.Name}, "" })
		}
	})
	r.declareSections(func() {
		sectionOf("Associated roles", "Permissions are inherited from every associated role.", func() {
			nacosBadge(strconv.Itoa(len(user.Roles)), ink, muted).Background(muted)
			capability := can.AssignRole
			if !capability.Supported {
				capability = can.RemoveRole
			}
			if r.page.writes(pageButton("Edit", &lucide.Pencil, outlineButton), capability).Clicked() {
				ui.After(func() {
					r.account, r.wrong = &nacosAccountForm{kind: rolesOnly, name: user.Name, roles: setOf(user.Roles)}, ""
				})
			}
		}, func() {
			declareLinks(user.Roles, lucide.Shield, "View role %s", "No roles associated", func(name string) {
				r.role = name
				r.page.turn(true)
			})
		})
		grants := r.facts.grants(user)
		sectionOf("Effective permissions", "Combined access with the role that grants each permission.", nothing, func() {
			declareRules([]readColumn{{title: "Namespace"}, {title: "Action", width: 140}, {title: "Source role"}}, len(grants), "This user has no effective permissions", func(row, column int) {
				grant := &grants[row]
				switch column {
				case 0:
					declarePlace(grant.name, grant.resource)
				case 1:
					nacosBadge(actionName(grant.action), ink, hairline)
				case 2:
					ui.Flow().Gap(4).Children(func() {
						for _, role := range grant.roles {
							nacosBadge(role, ink, muted).Background(muted)
						}
					})
				}
			})
		})
	})
}

func (r *nacosRoles) declareSections(sections func()) {
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Row().FillWidth().Justify(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).MaxWidth(1024).Pad(20).Gap(28).Children(sections)
		})
	})
}

func (r *nacosRoles) declareRole(role *nacosRole) {
	can := r.page.can()
	members := r.facts.members(role.Name)
	managed, advanced := r.facts.rules(role.Name)
	r.declareTitle(lucide.ShieldCheck, role.Name, trf("%d associated members", role.Members), func() {
		if role.Admin {
			nacosBadge(tr("Global administrator"), ink, muted).Background(muted)
		} else if !role.Complete {
			nacosBadge(tr("Needs repair"), amberStrong, amber500)
		}
	}, func() {
		if r.page.writes(pageButton("Edit", &lucide.Pencil, outlineButton).Height(32), anyOf(can.AssignRole, can.RemoveRole, can.Grant, can.Revoke, can.CreateUser)).Clicked() {
			ui.After(func() {
				r.rights, r.wrong = newRoleForm(editForm, role.Name), ""
				r.rights.admin, r.rights.members = role.Admin, setOf(members)
				for i := range managed {
					place := managed[i].Scope.Namespace
					r.rights.rules[place] = joined(cmp.Or(r.rights.rules[place], managed[i].Action), managed[i].Action)
				}
				r.rights.before = maps.Clone(r.rights.rules)
				r.rights.had = setOf(members)
			})
		}
		if role.Admin {
			return
		}
		capability := nacosCapability{Supported: true}
		if len(members) > 0 && !can.RemoveRole.Supported {
			capability = can.RemoveRole
		} else if len(managed)+len(advanced) > 0 && !can.Revoke.Supported {
			capability = can.Revoke
		}
		if r.page.writes(glyphButton("Delete role", 32, lucide.Trash2, 16), capability).Clicked() {
			ui.After(func() { r.rights, r.wrong = newRoleForm(deleteForm, role.Name), "" })
		}
	})
	r.declareSections(func() {
		if !role.Complete {
			warningLine(tr("This role has no members or namespace permissions. Add namespace permissions before saving; members may remain empty."))
		}
		sectionOf("Permission scope", "Namespace rules managed by this role.", nothing, func() {
			if role.Admin {
				ui.Row().FillWidth().PadX(12).PadY(16).Gap(12).Items(ui.Center).Radius(4).Border(1, hairline).Children(func() {
					ui.Icon(lucide.LockKeyhole).Size(20, 20).Shrink(0).Color(amberStrong)
					ui.Column().Gap(2).Children(func() {
						ui.Text(tr("All resources")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
						ui.Text(tr("ROLE_ADMIN bypasses ordinary namespace permission checks.")).FontSize(12).Color(mutedInk)
					})
				})
				return
			}
			declareRules([]readColumn{{title: "Namespace"}, {title: "Action", width: 160}}, len(managed), "No namespace permissions configured", func(row, column int) {
				if column == 0 {
					declarePlace(r.facts.place(&managed[row]), managed[row].Resource)
				} else {
					nacosBadge(actionName(managed[row].Action), ink, hairline)
				}
			})
		})
		sectionOf("Members", "Users currently associated with this role.", func() { nacosBadge(strconv.Itoa(len(members)), ink, muted).Background(muted) }, func() {
			declareLinks(members, lucide.UserRound, "View user %s", "No associated members", func(name string) {
				r.user = name
				r.page.turn(false)
			})
		})
		if len(advanced) == 0 {
			return
		}
		sectionOf("Advanced permissions", "Raw rules are preserved exactly and are not overwritten by namespace editing.", nothing, func() {
			declareRules([]readColumn{{title: "Namespace"}, {title: "Action", width: 120}, {title: "Actions", width: 100}}, len(advanced), "", func(row, column int) {
				switch column {
				case 0:
					ui.Text(advanced[row].Resource).FontSize(13).Mono().Color(ink).Ellipsis()
				case 1:
					nacosBadge(advanced[row].Action, ink, hairline)
				case 2:
					if r.page.writes(glyphButton("Revoke raw permission", 28, lucide.Trash2, 14), can.Revoke).Clicked() {
						permission := advanced[row]
						ui.After(func() { r.raw, r.typed, r.wrong = &permission, "", "" })
					}
				}
			})
		})
	})
}

// anyOf is the first of some capabilities that the server has, or why it has not the first.
func anyOf(capabilities ...nacosCapability) nacosCapability {
	for _, capability := range capabilities {
		if capability.Supported {
			return capability
		}
	}
	return capabilities[0]
}
