package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type mqNamespace struct {
	Tenant string   `json:"tenant"`
	Name   string   `json:"namespace"`
	Roles  []string `json:"adminRoles"`
}

// mqNamespaces lists the namespaces of a tenant, which are the virtual hosts of RabbitMQ
// (NamespacesPanel.vue).
type mqNamespaces struct {
	page    *mqPage
	request mqRequest
	all     []mqNamespace
	table   mqTable
}

func newMqNamespaces(p *mqPage) *mqNamespaces {
	return &mqNamespaces{page: p, table: mqTable{name: "namespaces"}}
}

func (s *mqNamespaces) load() {
	p := s.page
	if tenant := p.where().Tenant; tenant != "" {
		mqRead(p, &s.request, "mq.namespaces", map[string]any{"tenant": tenant}, func(all []mqNamespace) {
			s.all = all
			p.noteHosts(all)
		})
	}
}

func (s *mqNamespaces) declare() {
	p := s.page
	tenant := p.where().Tenant
	mqBar("Namespace Management", func() {
		ui.Spacer()
		if enabled(pageButton("Create Namespace", &lucide.Plus, primaryButton), !s.request.busy && tenant != "").Clicked() {
			p.newNamespace.show(func(string) { s.load() })
		}
	})
	switch {
	case tenant == "":
		mqNotice(tr("Select a tenant first"))
		return
	case s.request.failure != "":
		mqFailure(s.request.failure)
		return
	case s.request.busy && len(s.all) == 0:
		mqNotice(tr("Loading..."))
		return
	}
	// RabbitMQ has no tenants. The web client shows the name it made up for one.
	s.table.columns = []mqColumn{{name: "Name", width: 240, least: 120, grows: 1}}
	if p.is(pulsarQueue) {
		s.table.columns = append(s.table.columns, mqColumn{name: "Tenant", width: 180, least: 80, grows: 1})
	}
	if p.can.Permissions {
		s.table.columns = append(s.table.columns, mqColumn{name: "Admin Roles", width: 220, least: 100, grows: 1})
	}
	s.table.columns = append(s.table.columns, mqColumn{name: "Actions", width: 200, least: 100})
	s.table.declare(p.workspace, tr("Namespaces"), len(s.all), 42, func(i int, row ui.ListRow) {
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		name := s.all[i].Name
		if name == p.namespace {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			ui.After(func() { p.openNamespace(name, mqTopicsSide) })
		}
	}, func(i, column int) {
		namespace := &s.all[i]
		switch s.table.columns[column].name {
		case "Name":
			mqCellText(namespace.Name).Weight(gfx.WeightMedium)
		case "Tenant":
			mqCellText(namespace.Tenant)
		case "Admin Roles":
			if len(namespace.Roles) == 0 {
				mqQuietText(tr("None"))
			}
			for _, role := range namespace.Roles {
				ui.Key(role)
				mqBadge(role, mutedInk)
			}
		case "Actions":
			name := namespace.Name
			if p.can.Permissions && mqAction("Edit Roles", outlineButton).Clicked() {
				ui.After(func() { p.openNamespace(name, mqPermissionsSide) })
			}
			if mqAction("Delete", dangerButton).Clicked() {
				ui.After(func() {
					p.ask("Delete", trf("Delete namespace \"%s\"? This action cannot be undone.", name), mqOperation("Delete namespace", "namespace", p.placeName(name)),
						"mq.deleteNamespace", map[string]any{"ns": mqPlace{tenant, name}, "force": false}, func() {
							if p.namespace == name {
								p.namespace, p.topic, p.subscription = p.firstNamespace(), nil, ""
							}
							s.load()
						})
				})
			}
		}
	})
}

// placeName is a namespace as the user knows it.
func (p *mqPage) placeName(namespace string) string {
	if p.is(pulsarQueue) {
		return p.tenant + "/" + namespace
	}
	return namespace
}

// openNamespace goes to a tab for a namespace.
func (p *mqPage) openNamespace(name string, side mqSide) {
	p.namespace, p.topic, p.subscription = name, nil, ""
	p.goTo(side)
}

// mqNamespaceForm makes a namespace.
type mqNamespaceForm struct {
	mqDialog
	name string
	done func(name string)
}

func (f *mqNamespaceForm) show(done func(name string)) {
	f.name, f.done = "", done
	f.mqDialog.show()
}

func (f *mqNamespaceForm) submit(p *mqPage) {
	name := strings.TrimSpace(f.name)
	if name == "" {
		f.problem = tr("Namespace name is required")
		return
	}
	f.send(p, mqOperation("Create namespace", "namespace", p.placeName(name)), "mq.createNamespace",
		map[string]any{"ns": mqPlace{p.where().Tenant, name}, "cfg": map[string]any{}}, func() { f.done(name) })
}

func (f *mqNamespaceForm) declare(p *mqPage) {
	f.mqDialog.declare("new namespace", tr("Create Namespace"), "Create", func(agree func()) {
		if p.is(pulsarQueue) {
			mqFixed(tr("Tenant"), p.tenant)
		}
		mqField(tr("Namespace name*"), func() {
			if ui.TextField(&f.name, tr("Namespace name*"), tr("e.g. my-namespace")).FillWidth().AutoFocus().Submitted() {
				agree()
			}
		})
	}, func() { f.submit(p) })
}

// The virtual hosts of RabbitMQ, which the page is about one of, or all.

func (p *mqPage) loadHosts() {
	mqRead(p, &p.hosting, "mq.namespaces", map[string]any{"tenant": rabbitTenant}, p.noteHosts)
}

func (p *mqPage) noteHosts(all []mqNamespace) {
	p.hosts = p.hosts[:0]
	for _, host := range all {
		p.hosts = append(p.hosts, host.Name)
	}
}

// allHosts reports whether the page lists what all virtual hosts have.
func (p *mqPage) allHosts() bool { return p.is(rabbitQueue) && p.namespace == rabbitAllHosts }

// hostOf is the virtual host a topic is in, or empty for a system that has none.
func (p *mqPage) hostOf(topic mqTopicRef) string {
	if p.is(rabbitQueue) {
		return topic.Namespace
	}
	return ""
}

const mqNewHost = "\x00new"

func (p *mqPage) declareHosts() {
	names := []string{rabbitAllHosts}
	if !slices.Contains(p.hosts, p.namespace) && p.namespace != rabbitAllHosts { // not read yet, or not allowed
		names = append(names, p.namespace)
	}
	names = append(append(names, p.hosts...), mqNewHost)
	chosen := p.namespace
	ui.Row().PadX(12).Shrink(0).Items(ui.Center).Children(func() {
		ui.Select(&chosen, names, func(name string) string {
			switch name {
			case rabbitAllHosts:
				return tr("All namespaces")
			case mqNewHost:
				return "+ " + tr("New namespace")
			}
			return name
		}).Label(tr("Namespace")).Width(180).Height(28).FontSize(12)
	})
	switch chosen {
	case p.namespace:
	case mqNewHost:
		p.newNamespace.show(func(name string) {
			p.loadHosts()
			p.openNamespace(name, p.side)
		})
	default:
		p.openNamespace(chosen, p.side)
		ui.Canvas().RequestFrame()
	}
}
