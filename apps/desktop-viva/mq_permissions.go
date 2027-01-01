package main

import (
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// mqPermissions shows who may use a topic or a namespace (PermissionsPanel.vue).
type mqPermissions struct {
	page    *mqPage
	request mqRequest
	saving  mqRequest
	all     map[string][]string // the actions of each role
	roles   []string
	role    string
	actions map[string]*bool
	problem string
	notice  string
	table   mqTable
	tokens  pulsarTokens
}

func newMqPermissions(p *mqPage) *mqPermissions {
	s := &mqPermissions{page: p, actions: map[string]*bool{}, table: mqTable{name: "permissions"}}
	for _, action := range s.offered() {
		on := action == "produce" || action == "consume"
		s.actions[action] = &on
	}
	return s
}

func (s *mqPermissions) offered() []string {
	if s.page.look().flat() {
		return []string{"produce", "consume"}
	}
	return []string{"produce", "consume", "functions", "sources", "sinks", "packages"}
}

// actionName is an action as the systems call it. For RocketMQ there are words.
func (s *mqPermissions) actionName(action string) string {
	if s.page.is(rocketQueue) {
		switch action {
		case "produce":
			return tr("Produce")
		case "consume":
			return tr("Consume")
		}
	}
	return action
}

// place is what the permissions are for. Kafka has them for all topics too.
func (s *mqPermissions) place() map[string]any {
	p := s.page
	if scope := p.scope(); scope != nil {
		return scope
	}
	if place := p.where(); place.whole() {
		return map[string]any{"level": "namespace", "tenant": place.Tenant, "namespace": place.Namespace}
	}
	return nil
}

// noAuthorizer reports whether the server has nothing that checks permissions.
func noAuthorizer(failure string) bool {
	return strings.Contains(failure, "SecurityDisabled") || strings.Contains(failure, "No Authorizer") || strings.Contains(failure, "authorizer")
}

func (s *mqPermissions) load() {
	scope := s.place()
	if scope == nil {
		return
	}
	mqRead(s.page, &s.request, "mq.permissions", map[string]any{"scope": scope}, func(all map[string][]string) {
		s.all, s.roles = all, slices.Sorted(maps.Keys(all))
	})
}

func (s *mqPermissions) grant() {
	p := s.page
	role := strings.TrimSpace(s.role)
	s.problem, s.notice, s.saving.failure = "", "", ""
	var actions []string
	for _, action := range s.offered() {
		if *s.actions[action] {
			actions = append(actions, action)
		}
	}
	switch {
	case role == "":
		s.problem = tr("Role name is required")
		return
	case len(actions) == 0:
		s.problem = tr("Select at least one action")
		return
	}
	scope := s.place()
	operation := mqOperation("Grant", "scope", p.scopeName(), "role", role, "actions", strings.Join(actions, ", "))
	p.workspace.guardMq(p.at, operation, func() {
		p.write(&s.saving, "mq.grant", map[string]any{"scope": scope, "role": role, "actions": actions}, func() {
			s.notice, s.role = trf("Granted %s", role), ""
			s.load()
		})
	})
}

func (s *mqPermissions) revoke(role string) {
	p := s.page
	p.ask("Revoke", trf("Revoke permissions for role \"%s\"?", role), mqOperation("Revoke", "scope", p.scopeName(), "role", role),
		"mq.revoke", map[string]any{"scope": s.place(), "role": role}, func() {
			s.notice = trf("Revoked %s", role)
			s.load()
		})
}

func (s *mqPermissions) declare() {
	p := s.page
	s.tokens.declare(s)
	title := "Permissions"
	if p.is(rocketQueue) {
		title = "Access control"
	}
	mqBar(title, func() {
		ui.Text(p.scopeName()).FontSize(13).Color(mutedInk).Ellipsis()
		ui.Spacer()
		mqRefresh(&s.request, func() {
			s.notice = ""
			s.load()
		})
	})
	if s.place() == nil {
		mqNotice(tr("Select a namespace or topic first"))
		return
	}
	switch failure := s.saving.failure; {
	case failure != "" && noAuthorizer(failure):
		mqFailure(tr("This Kafka cluster has no authorizer enabled. Enable an authorizer in broker config to grant permissions."))
	case failure != "":
		mqFailure(failure)
	case s.request.failure != "" && !noAuthorizer(s.request.failure):
		mqFailure(s.request.failure)
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Column().FillWidth().Shrink(0).Pad(16).Gap(12).DrawOver(drawLowerEdge).Children(func() {
			if s.notice != "" {
				mqSaid(s.notice)
			}
			if noAuthorizer(s.request.failure) {
				mqHint(tr("This Kafka cluster has no authorizer configured. Add authorizer.class.name in broker config for ACL support."))
			}
			ui.Text(tr("Grant role")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			ui.Flow().FillWidth().Gap(16).Items(ui.Center).Children(func() {
				submitted := ui.TextField(&s.role, tr("Role name"), tr("e.g. app-producer")).Width(280).Height(32).Submitted()
				ui.Text(trIn("mqPermissions.actions", "Actions")).FontSize(13).Color(mutedInk)
				for _, action := range s.offered() {
					ui.Key(action)
					mqNamedCheck(s.actions[action], s.actionName(action))
				}
				if enabled(textButton("Grant", primaryButton, nil), !s.saving.busy).Clicked() || submitted {
					ui.After(s.grant)
				}
			})
			mqProblem(s.problem)
		})
		ui.Text(tr("Current permissions")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Shrink(0).MarginSides(14, 16, 10, 16)
		if len(s.roles) == 0 {
			if s.request.busy {
				mqNotice(tr("Loading..."))
			} else {
				mqNotice(tr("No permission records"))
			}
			return
		}
		s.table.columns = []mqColumn{{name: "Role", width: 220, least: 100, grows: 1}, {name: "Actions", said: trIn("mqPermissions.actions", "Actions"), width: 300, least: 120, grows: 1}, {name: "Operations", said: trIn("mqPermissions.operations", "Operations"), width: 160, least: 100}}
		s.table.declare(p.workspace, tr("Current permissions"), len(s.roles), 42, nil, func(i, column int) {
			role := s.roles[i]
			switch column {
			case 0:
				mqCellText(role).Weight(gfx.WeightMedium)
			case 1:
				for _, action := range s.all[role] {
					ui.Key(action)
					mqBadge(s.actionName(action), blue500)
				}
			case 2:
				if p.is(pulsarQueue) && mqAction("Token", outlineButton).Clicked() {
					ui.After(func() { s.tokens.show(s, role) })
				}
				if mqAction("Revoke", dangerButton).Clicked() {
					ui.After(func() { s.revoke(role) })
				}
			}
		})
	})
}
