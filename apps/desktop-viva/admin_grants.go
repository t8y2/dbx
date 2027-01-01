package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// grantsForm grants the privileges on a table to a role and takes them back. It follows
// PostgresTablePrivilegesDialog.vue.
type grantsForm struct {
	open    bool
	table   objectRequest
	roles   []string
	role    string
	asked   string // the role direct is for
	direct  []string
	chosen  map[string]bool
	loading bool
	loads   int // tells the reply of the last load from one it replaced
	failure string
	refused string // why the last change failed
}

// grantsOn reports whether privileges on a table can be granted here.
func (w *workspace) grantsOn(table objectRequest) bool {
	kind := strings.ToUpper(cmp.Or(table.TableType, "TABLE"))
	return w.databaseType(table.target) == "postgres" && table.Schema != "" && slices.Contains([]string{"TABLE", "BASE TABLE", "PARTITIONED TABLE"}, kind) && table.Kind == tableKind
}

func (w *workspace) openGrants(table objectRequest) {
	f := &w.admin.grants
	*f = grantsForm{open: true, table: table, loads: f.loads, chosen: map[string]bool{}}
	f.load(w)
}

// load reads the roles the first time, and what was granted to the chosen one.
func (f *grantsForm) load(w *workspace) {
	f.loads++
	f.loading, f.failure, f.direct, f.asked = true, "", nil, f.role
	load, chosen, table, roles := f.loads, f.role, f.table, f.roles
	w.background.run(func() func() {
		var direct []string
		var err error
		if roles == nil {
			var all []role
			if all, err = w.core.roles(table.ConnectionID); err == nil {
				for _, role := range all {
					roles = append(roles, role.Name)
				}
			}
		}
		if err == nil && chosen != "" {
			err = w.core.call("roles.tableGrants", struct {
				target
				Table string `json:"table"`
				Role  string `json:"role"`
			}{table.target, table.Name, chosen}, &direct)
		}
		return func() {
			if f.loads != load {
				return
			}
			f.loading, f.roles, f.direct = false, roles, direct
			if err != nil {
				f.failure = err.Error()
			}
		}
	})
}

// subject says which table it is about.
func (f *grantsForm) subject(w *workspace) string {
	return w.connectionName(f.table.ConnectionID) + " · " + f.table.Database + ` · "` + f.table.Schema + `"."` + f.table.Name + `"`
}

func (f *grantsForm) change(w *workspace, change string) {
	var privileges []string
	for _, name := range scopePrivileges[tableScope] {
		if f.chosen[name] {
			privileges = append(privileges, name)
		}
	}
	form := f.loads
	w.reviewRole(roleChange{roleID: roleID{Name: f.role}, Change: change, Scope: tableScope, On: f.table.Schema, Table: f.table.Name, Privileges: privileges}, planDialog{
		at: target{ConnectionID: f.table.ConnectionID, Database: f.table.Database}, title: "Table privileges", danger: change == "revoke",
		action: map[string]string{"grant": "Grant", "revoke": "Revoke"}[change],
		brief:  true,
		note:   trf("%s\nReview the SQL before changing permissions on this table.", f.subject(w)),
		done: func(results []stepResult) {
			if f.loads != form {
				return
			}
			f.refused = results[0].message
			if results[0].state == stepDone {
				clear(f.chosen)
			} else {
				w.admin.plan.open = false // the form tells why
			}
			f.load(w)
		},
	})
}

func (f *grantsForm) declare(w *workspace) {
	if !f.open || w.admin.plan.open { // the statement takes the form's place while it is reviewed
		return
	}
	if f.role != f.asked {
		f.refused = ""
		clear(f.chosen)
		f.load(w)
	}
	grant, revoke := false, false
	dismissed, closed := dialog{title: tr("Table privileges"), width: 520}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Wrap(f.subject(w)).
				FontSize(14).LineHeight(20).Color(mutedInk).MarginTop(-8).FillWidth()
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr("Role name")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
				choices := f.roles
				if f.role == "" {
					choices = append([]string{""}, choices...)
				}
				ui.Select(&f.role, choices, func(role string) string { return cmp.Or(role, tr("Choose a role")) }).Label(tr("Role name")).FillWidth().Height(32)
			})
			switch {
			case f.failure != "":
				ui.Wrap(f.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth()
				if textButton(tr("Retry"), outlineButton, nil).Clicked() {
					ui.After(func() { f.load(w) })
				}
			case f.loading:
				ui.Text(tr("Loading grants...")).FontSize(14).LineHeight(20).Color(mutedInk)
			case f.role != "":
				f.declareRole()
			}
			if f.refused != "" {
				ui.Wrap(f.refused).FontSize(14).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ready := !f.loading && f.failure == "" && slices.ContainsFunc(scopePrivileges[tableScope], func(name string) bool { return f.chosen[name] })
		ui.Spacer()
		revoke = enabled(textButton(tr("Revoke"), outlineButton, nil), ready).Clicked()
		grant = enabled(textButton(tr("Grant"), primaryButton, nil), ready).Clicked()
	})
	switch {
	case grant:
		ui.After(func() { f.change(w, "grant") })
	case revoke:
		ui.After(func() { f.change(w, "revoke") })
	case dismissed || closed:
		f.open = false
	}
}

func (f *grantsForm) declareRole() {
	ui.Wrap(trf("Visible direct grants %s", cmp.Or(strings.Join(f.direct, ", "), "—"))).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	names := scopePrivileges[tableScope]
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Text(tr("Privileges")).FontSize(14).LineHeight(20).Color(ink)
		ui.Column().FillWidth().Pad(12).Gap(8).Radius(4).Border(1, hairline).Children(func() {
			for i := 0; i < len(names); i += 3 {
				ui.KeyInt(i)
				ui.Row().FillWidth().Height(20).Gap(8).Children(func() {
					for _, name := range names[i:min(i+3, len(names))] {
						ui.Key(name)
						ui.Row().Width(148).Children(func() {
							on := f.chosen[name]
							if ui.Checkbox(&on, name).FontSize(14).Weight(0).Gap(8).Changed() {
								f.chosen[name] = on
							}
						})
					}
				})
			}
		})
	})
}

// grantsButton opens the form from the drawer with the parts of a table.
func (t *tablePage) grantsButton() {
	if t.tab.workspace.grantsOn(t.object) && drawerButton("Table privileges", lucide.ShieldCheck, false).Clicked() {
		ui.After(func() { t.tab.workspace.openGrants(t.object) })
	}
}
