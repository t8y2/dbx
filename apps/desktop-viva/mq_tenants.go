package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type pulsarTenant struct {
	Name     string   `json:"name"`
	Roles    []string `json:"adminRoles"`
	Clusters []string `json:"allowedClusters"`
}

// pulsarTenants lists the tenants of Pulsar (TenantsPanel.vue).
type pulsarTenants struct {
	page    *mqPage
	request mqRequest
	all     []pulsarTenant
	table   mqTable
	form    pulsarTenantForm
}

func newPulsarTenants(p *mqPage) *pulsarTenants {
	return &pulsarTenants{page: p, table: mqTable{name: "tenants"}}
}

func (s *pulsarTenants) load() {
	mqRead(s.page, &s.request, "mq.tenants", nil, func(all []pulsarTenant) { s.all = all })
}

// clusters are those the server knows.
func (p *mqPage) clusters() (names []string) {
	if p.info == nil {
		return nil
	}
	known, _ := p.info.Extra["clusters"].([]any)
	for _, one := range known {
		name, _ := one.(string)
		names = mqAdd(names, name)
	}
	return names
}

// mqAdd puts a name at the end of a list that does not have it.
func mqAdd(names []string, name string) []string {
	if name = strings.TrimSpace(name); name == "" || slices.Contains(names, name) {
		return names
	}
	return append(names, name)
}

func (s *pulsarTenants) declare() {
	mqBar("Tenant Management", func() {
		ui.Spacer()
		mqRefresh(&s.request, s.load)
		if enabled(pageButton("Create Tenant", &lucide.Plus, primaryButton), !s.request.busy).Clicked() {
			s.form.show(pulsarTenant{Clusters: s.page.clusters()}, false)
		}
	})
	switch {
	case s.request.failure != "":
		mqFailure(s.request.failure)
	case s.request.busy && len(s.all) == 0:
		mqNotice(tr("Loading..."))
	default:
		s.declareTable()
	}
	s.form.declare(s)
}

func (s *pulsarTenants) declareTable() {
	p := s.page
	s.table.columns = []mqColumn{{name: "Name", width: 200, least: 100, grows: 1}, {name: "Admin Roles", width: 260, least: 100, grows: 1}, {name: "Allowed Clusters*", width: 260, least: 100, grows: 1}, {name: "Actions", width: 160, least: 100}}
	s.table.declare(p.workspace, tr("Tenants"), len(s.all), 42, func(i int, row ui.ListRow) {
		name := s.all[i].Name
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if name == p.tenant {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			ui.After(func() { p.openTenant(name) })
		}
	}, func(i, column int) {
		tenant := s.all[i]
		tags := func(names []string) {
			if len(names) == 0 {
				mqQuietText(tr("None"))
			}
			for _, name := range names {
				ui.Key(name)
				mqBadge(name, mutedInk)
			}
		}
		switch column {
		case 0:
			mqCellText(tenant.Name).Weight(gfx.WeightMedium)
		case 1:
			tags(tenant.Roles)
		case 2:
			tags(tenant.Clusters)
		case 3:
			if mqAction("Edit", outlineButton).Clicked() {
				s.form.show(tenant, true)
			}
			if mqAction("Delete", dangerButton).Clicked() {
				ui.After(func() {
					p.ask("Delete", trf("Delete tenant \"%s\"? This action cannot be undone.", tenant.Name), mqOperation("Delete tenant", "tenant", tenant.Name),
						"mq.deleteTenant", map[string]any{"name": tenant.Name, "force": false}, func() {
							if p.tenant == tenant.Name {
								p.tenant, p.namespace, p.topic, p.subscription = "", "", nil, ""
							}
							s.load()
						})
				})
			}
		}
	})
}

type pulsarTenantForm struct {
	mqDialog
	editing       bool
	tenant        pulsarTenant
	role, cluster string // that are typed
}

func (f *pulsarTenantForm) show(tenant pulsarTenant, editing bool) {
	f.tenant, f.editing, f.role, f.cluster = tenant, editing, "", ""
	f.tenant.Roles, f.tenant.Clusters = append([]string{}, tenant.Roles...), append([]string{}, tenant.Clusters...)
	f.mqDialog.show()
}

func (f *pulsarTenantForm) submit(s *pulsarTenants) {
	// What is typed and was not added yet is meant too.
	f.tenant.Roles, f.tenant.Clusters = mqAdd(f.tenant.Roles, f.role), mqAdd(f.tenant.Clusters, f.cluster)
	f.role, f.cluster = "", ""
	name := strings.TrimSpace(f.tenant.Name)
	switch {
	case name == "":
		f.problem = tr("Tenant name is required")
		return
	case len(f.tenant.Clusters) == 0:
		f.problem = tr("Allowed clusters are required")
		return
	}
	action, method := "Create tenant", "mq.createTenant"
	if f.editing {
		action, method = "Change tenant", "mq.updateTenant"
	}
	f.send(s.page, mqOperation(action, "tenant", name, "admin roles", strings.Join(f.tenant.Roles, ", "), "allowed clusters", strings.Join(f.tenant.Clusters, ", ")),
		method, map[string]any{"name": name, "cfg": map[string]any{"adminRoles": f.tenant.Roles, "allowedClusters": f.tenant.Clusters}}, s.load)
}

func (f *pulsarTenantForm) declare(s *pulsarTenants) {
	title := tr("Create Tenant")
	agreeing := "Create"
	if f.editing {
		title, agreeing = trf("Edit Tenant: %s", f.tenant.Name), "Save"
	}
	f.mqDialog.declare("tenant", title, agreeing, func(func()) {
		if !f.editing {
			mqField(tr("Tenant name*"), func() {
				ui.TextField(&f.tenant.Name, tr("Tenant name*"), tr("e.g. my-tenant")).FillWidth().AutoFocus()
			})
		}
		mqField(tr("Admin Roles"), func() { mqNames(&f.tenant.Roles, &f.role, tr("Admin Roles"), tr("Add role"), nil) })
		mqField(tr("Allowed Clusters*"), func() {
			known := s.page.clusters()
			if len(known) > 0 {
				ui.Flow().FillWidth().Gap(14).Children(func() {
					for _, cluster := range known {
						ui.Key(cluster)
						on := slices.Contains(f.tenant.Clusters, cluster)
						if mqNamedCheck(&on, cluster).Changed() {
							if on {
								f.tenant.Clusters = append(f.tenant.Clusters, cluster)
							} else {
								f.tenant.Clusters = slices.DeleteFunc(f.tenant.Clusters, func(name string) bool { return name == cluster })
							}
						}
					}
				})
			} else {
				mqHint(tr("No clusters detected; add manually"))
			}
			mqNames(&f.tenant.Clusters, &f.cluster, tr("Allowed Clusters*"), tr("Add cluster manually"), known)
			if len(f.tenant.Clusters) == 0 {
				mqProblem(tr("Select or add at least one allowed cluster"))
			}
		})
	}, func() { f.submit(s) })
}

// mqNames is a list of names, each of which can be taken away, with a field for one more.
// Those in elsewhere are shown by something else.
func mqNames(names *[]string, typed *string, label, placeholder string, elsewhere []string) {
	ui.Key(label)
	ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		submitted := ui.TextField(typed, label, placeholder).Basis(0).Grow(1).MinWidth(0).Submitted()
		if enabled(textButton("Add", outlineButton, nil), strings.TrimSpace(*typed) != "").Clicked() || submitted {
			*names, *typed = mqAdd(*names, *typed), ""
			ui.Canvas().RequestFrame()
		}
	})
	if !slices.ContainsFunc(*names, func(name string) bool { return !slices.Contains(elsewhere, name) }) {
		return
	}
	ui.Key("names of " + label)
	ui.Flow().FillWidth().Gap(6).Children(func() {
		for i, name := range *names {
			if slices.Contains(elsewhere, name) {
				continue
			}
			ui.Key(name)
			tag := ui.ButtonBase(tr("Remove") + ": " + name).Height(24).PadX(8).Gap(6).Radius(4).Items(ui.Center).Background(muted).Focus(focusLook())
			tag.Children(func() {
				ui.Text(name).FontSize(12).Color(ink)
				ui.Text("×").FontSize(13).Color(mutedInk)
			})
			if tag.Clicked() {
				ui.After(func() { *names = slices.Delete(*names, i, i+1) })
			}
		}
	})
}
