package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The users and roles of Oracle on the page of users. It follows DatabaseUserAdmin.vue and
// OracleSecurityDetails.vue; what the dictionary is asked and the statements that change it
// are written by the web client's code, see oracle.rs.

// oracleUsers is what of the page only Oracle has.
type oracleUsers struct {
	snapshot  json.RawMessage // what was read of the dictionary, which the script is given back
	principal oraclePrincipal
	detailed  bool // the sources of the grants are shown
	members   bool // and who belongs to which role
	reading   bool // and what was read to find that
	owner     string
	object    string
	sources   ui.ListState
	role      string // that is granted
}

type oraclePrincipal struct {
	SQL         string `json:"sql"`
	Incomplete  bool   `json:"incomplete"`
	Bounded     bool   `json:"bounded"`
	Login       bool   `json:"login"`
	Password    bool   `json:"password"`
	OldPassword bool   `json:"oldPassword"`
	Edits       bool   `json:"edits"`
	IsRole      bool   `json:"isRole"`
	Sources     []struct {
		Privilege string  `json:"privilege"`
		Kind      string  `json:"kind"`
		Owner     string  `json:"owner"`
		Name      string  `json:"name"`
		Column    string  `json:"column"`
		Source    string  `json:"source"`
		Grantee   string  `json:"grantee"`
		RolePath  string  `json:"rolePath"`
		Option    bool    `json:"option"`
		Grantor   *string `json:"grantor"` // nil where a grant has none
	} `json:"sources"`
	Memberships []struct {
		Grantee string `json:"grantee"`
		Role    string `json:"role"`
		Admin   bool   `json:"adminOption"`
		Default *bool  `json:"defaultRole"`
	} `json:"memberships"`
	Profile          string       `json:"profile"`
	PasswordRequired *string      `json:"passwordRequired"` // of a role
	Reads            []oracleRead `json:"reads"`
}

// oracleRead is how one part of the dictionary was read.
type oracleRead struct {
	Section   string `json:"section"`
	State     string `json:"state"`
	Rows      int    `json:"rows"`
	Complete  bool   `json:"complete"`
	Truncated bool   `json:"truncated"`
	Message   string `json:"message"`
	Source    string `json:"source"`
}

// oracleUserChange is a change of a user or role, which the script writes statements for.
type oracleUserChange struct {
	Kind        string           `json:"kind"` // lock, unlock, password, grant or revoke
	Scope       privilegeScope   `json:"scope,omitempty"`
	Role        string           `json:"role,omitempty"`
	Privileges  []string         `json:"privileges,omitempty"`
	Access      []databaseAccess `json:"access,omitempty"`
	Grantable   bool             `json:"grantable"`
	Password    string           `json:"password,omitempty"`
	OldPassword string           `json:"oldPassword,omitempty"`
}

const systemScope privilegeScope = "system"

// What the dictionary calls these, which stays as it is.
var oracleProfile, oraclePasswordRequired = "PROFILE", "PASSWORD_REQUIRED"

var (
	oracleSystemPrivileges = []string{"CREATE SESSION", "CREATE TABLE", "CREATE VIEW", "CREATE SEQUENCE", "CREATE PROCEDURE", "CREATE TRIGGER", "CREATE SYNONYM"}
	oracleObjectPrivileges = []string{"SELECT", "INSERT", "UPDATE", "DELETE", "REFERENCES", "ALTER", "INDEX", "EXECUTE"}
	oracleScopes           = []privilegeScope{systemScope, tableScope, roleScope}
	oracleScopeNames       = map[privilegeScope]string{systemScope: "System", tableScope: "Object", roleScope: "Role membership"}
	oracleSourceNames      = map[string]string{"system": "System", "object": "Object", "column": "Column", "direct": "Direct", "role": "Role", "public": "PUBLIC"}
	oracleSectionNames     = map[string]string{"currentUser": "Current user", "users": "Users", "roles": "Roles", "roleGrants": "Role grants", "systemGrants": "System grants", "objectGrants": "Object grants", "columnGrants": "Column grants"}
	oracleStateNames       = map[string]string{"ok": "Loaded", "empty": "Empty in visible scope", "denied": "Permission denied", "unavailable": "View absent or inaccessible", "error": "Read failed", "unsupported": "Unsupported"}
)

// isOracle reports whether the users are those of Oracle.
func (p *usersPage) isOracle() bool { return hasLinks(p.workspace.databaseType(p.at)) }

func (p *usersPage) readOracle() {
	first := p.oracle.snapshot == nil
	p.asked = true
	p.loads++
	p.loading, p.failure, p.oracle.snapshot = true, "", nil
	load, w := p.loads, p.workspace
	if first {
		p.abilities.TablePrivileges, p.abilities.Privileges = oracleObjectPrivileges, oracleObjectPrivileges
		p.chooseOracleScope(tableScope)
	}
	w.background.run(func() func() {
		var reply struct {
			Snapshot   json.RawMessage `json:"snapshot"`
			Principals []struct {
				Name   string `json:"name"`
				Detail string `json:"detail"`
			} `json:"principals"`
		}
		err := w.core.askOracle(p.at, "security", nil, &reply)
		return func() {
			if p.loads != load {
				return
			}
			p.loading = false
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.oracle.snapshot, p.stale = reply.Snapshot, true
			p.roles = make([]role, len(reply.Principals))
			for i, principal := range reply.Principals {
				detail := principal.Detail // the status of an account, as the server names it
				switch detail {
				case "Role":
					detail = tr("Role")
				case "Account status unavailable":
					detail = tr("Account status unavailable")
				}
				p.roles[i] = role{roleID: roleID{Name: principal.Name}, Detail: detail}
			}
			if p.role() == nil && len(p.roles) > 0 {
				p.selected = p.roles[0].roleID
			}
			p.loadPrincipal()
		}
	})
}

// nameOf is what a user or role is listed as. Of Oracle the one without a name stands for
// the grants on all objects.
func (p *usersPage) nameOf(r *role) string {
	if r.label() == "" && p.isOracle() {
		return tr("All visible object grants")
	}
	return cmp.Or(r.label(), tr("Anonymous"))
}

// loadPrincipal reads of the snapshot what is shown of the selected user or role.
func (p *usersPage) loadPrincipal() {
	p.grantLoads++
	load, w, name, snapshot := p.grantLoads, p.workspace, p.selected.Name, p.oracle.snapshot
	p.granting, p.grantsFailure = true, ""
	p.oracle.detailed = name == "" // there is nothing else to show of no one
	if snapshot == nil {
		return
	}
	w.background.run(func() func() {
		var principal oraclePrincipal
		err := w.core.askOracle(p.at, "principal", map[string]any{"snapshot": snapshot, "name": name}, &principal)
		return func() {
			if p.grantLoads != load {
				return
			}
			p.granting = false
			if err != nil {
				p.grantsFailure = err.Error()
				return
			}
			p.oracle.principal = principal
			p.oracle.sources.Label = func(i int) string { return principal.Sources[i].Privilege }
			switch sql := principal.SQL; {
			case sql != "":
				p.grants.show(dialectFor(w.databaseType(p.at)), sql)
			case principal.Incomplete:
				p.grants.show(dialectFor(w.databaseType(p.at)), tr("Grant sources are incomplete; other grants may exist."))
			default:
				p.grants.show(dialectFor(w.databaseType(p.at)), tr("No grants in the current visible result and filter scope."))
			}
		}
	})
}

// reviewOracle shows the statements of a change in a dialog that can run them.
func (p *usersPage) reviewOracle(change oracleUserChange, danger bool) {
	w, name, snapshot := p.workspace, p.selected.Name, p.oracle.snapshot
	w.background.run(func() func() {
		var steps []struct {
			Label string `json:"label"`
			SQL   string `json:"sql"`
			Shown string `json:"shown"` // in place of a statement with a password
		}
		err := w.core.askOracle(p.at, "userSql", map[string]any{"snapshot": snapshot, "name": name, "change": change}, &steps)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			plan := statementPlan{}
			var statements []string
			for i, step := range steps {
				next := planStep{Does: namedStep, Values: []string{step.Label}, Database: p.at.Database, SQL: step.SQL}
				if i > 0 {
					next.DependsOn = []int{i - 1}
				}
				plan.Steps, statements = append(plan.Steps, next), append(statements, cmp.Or(step.Shown, step.SQL))
			}
			plan.SQL = strings.Join(statements, "\n")
			w.admin.plan.show(w, planDialog{
				at: p.at, source: fromAdmin, title: "SQL Preview", action: "Apply SQL", danger: danger, subject: name,
				secret: change.Password, plan: plan, note: tr("Management statements may commit implicitly. Revoke targets direct grants to the selected principal; other sources may still apply."),
				done: func(results []stepResult) {
					if _, failed := planOutcome(results); !failed {
						w.toast(tr("User privileges updated"))
						w.admin.password.open = false
						p.readOracle()
					}
				},
			})
		}
	})
}

// declarePrincipal is what is right of the list.
func (p *usersPage) declarePrincipal(chosen *role) {
	o := &p.oracle
	ui.Row().FillWidth().Height(48).Shrink(0).PadX(16).PadBottom(1).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Size(32, 32).Shrink(0).Radius(6).Center().Background(primaryInk.WithAlpha(0.1)).Children(func() { ui.Icon(lucide.UserRound).Size(16, 16).Color(ink) })
		ui.Row().Gap(8).Shrink(1).Items(ui.Center).Children(func() {
			ui.Text(p.nameOf(chosen)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			if chosen.Detail != "" {
				roleBadge(chosen.Detail, 20)
			}
		})
		ui.Spacer()
		ui.Row().Gap(6).Shrink(0).Children(func() {
			ready := !p.granting
			if o.principal.Password && enabled(foldingButton("Change Password", &lucide.KeyRound, outlineButton, p.narrow), ready).Clicked() {
				p.workspace.admin.password = passwordForm{open: true, page: p, role: chosen.roleID}
			}
			if o.principal.Login {
				if enabled(foldingButton("Lock", &lucide.Lock, outlineButton, p.narrow), ready).Clicked() {
					ui.After(func() { p.reviewOracle(oracleUserChange{Kind: "lock"}, true) })
				}
				if enabled(foldingButton("Unlock", &lucide.LockOpen, outlineButton, p.narrow), ready).Clicked() {
					ui.After(func() { p.reviewOracle(oracleUserChange{Kind: "unlock"}, true) })
				}
			}
		})
	})
	editor := float32(320)
	if p.slim {
		editor = 290
	}
	ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
		grants := ui.Column().Basis(0).Grow(1).FillHeight()
		if o.principal.Edits {
			grants.DrawOver(drawRightEdge)
		}
		grants.Children(p.declareOracleGrants)
		if o.principal.Edits {
			ui.Column().Width(editor).Shrink(0).FillHeight().Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(p.declareOracleEditor)
		}
	})
}

func (p *usersPage) declareOracleGrants() {
	o := &p.oracle
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).PadBottom(1).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
		ui.Icon(lucide.ShieldCheck).Size(14, 14).Color(ink)
		ui.Text(tr("Grants")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
	note := func(text string, color gfx.Color) { ui.Wrap(text).FillWidth().FontSize(12).LineHeight(16).Color(color) }
	switch {
	case p.grantsFailure != "":
		ui.Wrap(p.grantsFailure).FontSize(12).Color(danger).Margin(12)
	case p.granting || p.grants.view == nil:
		declareNotice(tr("Loading grants..."), mutedInk, true)
	default:
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Gap(12).Children(func() {
			note(tr("Visible direct grants only, not effective session permissions or a complete replay script. Inheritance and grantors are in the source details."), mutedInk)
			if o.principal.Incomplete {
				note(tr("Grant sources are incomplete; other grants may exist."), mutedInk)
			}
			if o.principal.Bounded {
				note(tr("Role traversal reached its limit; the following provenance is incomplete."), danger)
			}
			if p.selected.Name != "" && !o.detailed {
				background := muted.WithAlpha(muted.Alpha * 0.3).Over(paper)
				ui.Column().FillWidth().Basis(0).Grow(1).Radius(6).Background(background).Children(func() { p.grants.fill(background, 20) })
			}
			fold(tr("Source"), &o.detailed)
			if o.detailed {
				p.declareSources()
			}
		})
	}
}

// declareSources is where each grant of the principal comes from.
func (p *usersPage) declareSources() {
	o := &p.oracle
	ui.Wrap(tr("Grant sources do not represent effective session permissions.")).FillWidth().FontSize(12).LineHeight(16).Color(mutedInk)
	ui.Row().FillWidth().Gap(8).Children(func() {
		ui.TextField(&o.owner, tr("Exact object owner"), tr("Exact object owner")).Width(160).Height(28).FontSize(12)
		ui.TextField(&o.object, tr("Exact object name"), tr("Exact object name")).Width(190).Height(28).FontSize(12)
	})
	var shown []int
	for i, row := range o.principal.Sources {
		if (o.owner == "" || row.Owner == o.owner) && (o.object == "" || row.Name == o.object) {
			shown = append(shown, i)
		}
	}
	ui.Row().FillWidth().Height(28).Shrink(0).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		sourceCells(mutedInk, gfx.WeightMedium, [4][]string{{tr("Privilege")}, {tr("Object")}, {tr("Source")}, {tr("Grant option")}})
	})
	switch {
	case len(shown) > 0:
		ui.List(&o.sources, len(shown), func(listed ui.ListRow) { p.declareSource(listed, shown[listed.Index]) }).
			Label(tr("Source")).FillWidth().Basis(0).Grow(1)
	case !o.principal.Incomplete:
		ui.Wrap(tr("No grants in the current visible result and filter scope.")).FillWidth().FontSize(12).Color(mutedInk)
	}
	p.declareMemberships()
	p.declareReads()
}

// sourceCells are the four columns of the sources, each a line or a few below one another.
func sourceCells(color gfx.Color, weight float32, cells [4][]string) {
	for i, share := range []float32{3, 3, 3, 1.4} {
		ui.KeyInt(i)
		ui.Column().Basis(0).Grow(share).MinWidth(0).PadX(6).Children(func() {
			for line, text := range cells[i] {
				ink := color
				if line > 0 {
					ink = mutedInk
				}
				ui.KeyInt(line)
				ui.Text(text).FontSize(12).LineHeight(16).Color(ink).Weight(weight).Ellipsis().EllipsisTooltip(true)
			}
		})
	}
}

func (p *usersPage) declareSource(listed ui.ListRow, at int) {
	row := p.oracle.principal.Sources[at]
	object := "—"
	if row.Owner != "" {
		object = row.Owner + "." + row.Name
		if row.Column != "" {
			object += "." + row.Column
		}
	}
	from := []string{tr(oracleSourceNames[row.Source]) + " · " + row.Grantee}
	if row.RolePath != "" {
		from = append(from, row.RolePath)
	}
	if row.Grantor != nil {
		from = append(from, "grantor: "+cmp.Or(*row.Grantor, tr("Unknown")))
	}
	option := tr("No")
	if row.Option {
		option = tr("Yes")
	}
	listed.Element.FillWidth().PadY(6).Items(ui.Start).DrawOver(drawLowerEdge).Children(func() {
		sourceCells(ink, 0, [4][]string{{row.Privilege, tr(oracleSourceNames[row.Kind])}, {object}, from, {option}})
	})
}

// fold is a heading that shows or hides what is below it.
func fold(title string, open *bool) {
	chevron := lucide.ChevronRight
	if *open {
		chevron = lucide.ChevronDown
	}
	ui.Row().Shrink(0).Children(func() {
		head := ui.ButtonBase(title).Gap(4).Items(ui.Center).Radius(4).Focus(focusLook())
		head.Children(func() {
			ui.Icon(chevron).Size(14, 14).Color(ink)
			ui.Text(title).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		})
		if head.Clicked() {
			*open = !*open
		}
	})
}

func (p *usersPage) declareMemberships() {
	o := &p.oracle
	fold(tr("Role memberships")+" · "+strconv.Itoa(len(o.principal.Memberships)), &o.members)
	if !o.members {
		return
	}
	line := func(color gfx.Color, cells [4]string) {
		sourceCells(color, 0, [4][]string{{cells[0]}, {cells[1]}, {cells[2]}, {cells[3]}})
	}
	ui.Row().FillWidth().Shrink(0).Children(func() {
		line(mutedInk, [4]string{tr("Grantee"), tr("Role"), "ADMIN OPTION", "DEFAULT ROLE"})
	})
	ui.Scroll().FillWidth().MaxHeight(120).Shrink(0).Children(func() {
		ui.Column().FillWidth().Children(func() {
			for i, m := range o.principal.Memberships {
				ui.KeyInt(i)
				admin, byDefault := tr("No"), tr("Unavailable")
				if m.Admin {
					admin = tr("Yes")
				}
				if m.Default != nil {
					byDefault = tr("No")
					if *m.Default {
						byDefault = tr("Yes")
					}
				}
				ui.Row().FillWidth().Height(24).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
					line(ink, [4]string{m.Grantee, m.Role, admin, byDefault})
				})
			}
		})
	})
}

// declareReads tells what was read of the dictionary and how that went.
func (p *usersPage) declareReads() {
	o := &p.oracle
	fold(tr("Read details"), &o.reading)
	if !o.reading {
		return
	}
	note := func(text string, color gfx.Color) { ui.Wrap(text).FillWidth().FontSize(12).LineHeight(16).Color(color) }
	ui.Scroll().FillWidth().MaxHeight(200).Shrink(0).Children(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			note(tr("Shows grants visible to the current account. Role inheritance does not imply that a role is enabled in this session. Limited visibility cannot prove the absence of other grants. One discovered inheritance path is shown per role from each of the selected principal and PUBLIC; other paths may exist."), mutedInk)
			if o.principal.Profile != "" {
				note(oracleProfile+": "+o.principal.Profile, ink)
			}
			if required := o.principal.PasswordRequired; required != nil {
				note(oraclePasswordRequired+": "+cmp.Or(*required, tr("Unavailable")), ink)
			}
			for _, read := range o.principal.Reads {
				ui.Key(read.Section)
				ui.Column().FillWidth().Shrink(0).Gap(4).PadTop(8).DrawOver(drawUpperEdge).Children(func() {
					scope := tr("Limited visibility")
					if read.Complete {
						scope = tr("Full dictionary scope")
					}
					if read.Truncated {
						scope += tr(", row limit reached")
					}
					note(fmt.Sprintf("%s · %s · %d · %s", tr(oracleSectionNames[read.Section]), tr(oracleStateNames[read.State]), read.Rows, scope), ink)
					if read.Message != "" {
						note(read.Message, danger)
					}
					note(read.Source, mutedInk)
				})
			}
		})
	})
}

// chooseOracleScope starts the editor over with what is usual for a scope.
func (p *usersPage) chooseOracleScope(scope privilegeScope) {
	p.scope, p.grantable, p.oracle.role, p.privileges = scope, false, "", map[string]bool{}
	switch scope {
	case systemScope:
		p.privileges["CREATE SESSION"] = true
	case tableScope:
		p.access.start(p, true)
	}
}

func (p *usersPage) declareOracleEditor() {
	o := &p.oracle
	label := func(text string) {
		ui.Text(tr(text)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
	}
	ui.Column().FillWidth().Shrink(0).Pad(12).PadBottom(13).Gap(4).DrawOver(drawLowerEdge).Children(func() {
		label("Privilege Editor")
		ui.Wrap(tr("Management statements may commit implicitly. Revoke targets direct grants to the selected principal; other sources may still apply.")).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
	})
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Gap(8).Children(func() {
		label("Grant scope")
		scope := p.scope
		chosen := ui.Select(&scope, oracleScopes, func(s privilegeScope) string { return tr(oracleScopeNames[s]) }).
			Label(tr("Grant scope")).FillWidth().Height(32).FontSize(12)
		if chosen.Changed() || scope != p.scope {
			p.chooseOracleScope(scope)
		}
		switch p.scope {
		case roleScope:
			label("Member role")
			ui.TextField(&o.role, tr("Member role"), tr("Member role")).FillWidth().Height(32)
		case systemScope:
			label("Privileges")
			privilegeChips(oracleSystemPrivileges, 2, true, func(name string) bool { return p.privileges[name] }, func(name string, on bool) { p.privileges[name] = on })
		default:
			ui.Text(tr("Limited visibility")).FontSize(11).Color(mutedInk)
			if len(p.access.chosen) > 0 && !p.access.ready() {
				ui.Wrap(tr("Select specific objects and privileges applicable to every selected object.")).FontSize(11).LineHeight(15).Color(danger).FillWidth()
			}
			p.access.declare()
		}
	})
	// A grant option is not for PUBLIC, nor on an object for a role.
	if p.selected.Name != "PUBLIC" && (p.scope != tableScope || !o.principal.IsRole) {
		option, hint := "Allow further grants (WITH GRANT OPTION)", "Applies to GRANT statements only; REVOKE ignores it."
		switch p.scope {
		case systemScope:
			option = "Allow membership management (WITH ADMIN OPTION)"
		case roleScope:
			option, hint = "Allow membership management (WITH ADMIN OPTION)", ""
		}
		p.declareFurther(option, hint)
	} else {
		p.grantable = false
	}
	ui.Row().FillWidth().Height(53).Shrink(0).PadX(12).PadTop(1).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		var privileges []string
		for _, name := range oracleSystemPrivileges {
			if p.privileges[name] {
				privileges = append(privileges, name)
			}
		}
		ready := !p.granting
		switch p.scope {
		case roleScope:
			ready = ready && strings.TrimSpace(o.role) != ""
		case systemScope:
			ready = ready && len(privileges) > 0
		default:
			ready = ready && len(p.access.chosen) > 0 && p.access.ready()
		}
		change := func(kind string) {
			change := oracleUserChange{Kind: kind, Scope: p.scope, Role: o.role, Grantable: p.grantable}
			switch p.scope {
			case systemScope:
				change.Privileges = slices.Clone(privileges)
			case tableScope:
				change.Access = p.access.access()
			}
			ui.After(func() { p.reviewOracle(change, kind == "revoke") })
		}
		ui.Spacer()
		if enabled(pageButton("Revoke", nil, outlineButton), ready).Clicked() {
			change("revoke")
		}
		if enabled(pageButton("Grant", nil, primaryButton), ready).Clicked() {
			change("grant")
		}
	})
}
