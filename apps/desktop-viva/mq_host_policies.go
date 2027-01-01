package main

import (
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type rabbitPolicy struct {
	Name       string         `json:"name"`
	Host       string         `json:"vhost"`
	Pattern    string         `json:"pattern"`
	ApplyTo    string         `json:"applyTo"`
	Priority   int            `json:"priority"`
	Definition map[string]any `json:"definition"`
}

// about is the definition on one line.
func (r *rabbitPolicy) about() string {
	var parts []string
	for _, name := range slices.Sorted(maps.Keys(r.Definition)) {
		parts = append(parts, name+": "+mqArgument(r.Definition[name]))
	}
	return strings.Join(parts, " · ")
}

// rabbitPolicies lists the policies of a virtual host (RabbitMqPoliciesPanel.vue).
type rabbitPolicies struct {
	page    *mqPage
	request mqRequest
	all     []rabbitPolicy
	table   mqTable
	form    rabbitPolicyForm
}

func newRabbitPolicies(p *mqPage) *rabbitPolicies {
	return &rabbitPolicies{page: p, table: mqTable{name: "rabbit policies"}}
}

func (r *rabbitPolicies) load() {
	mqRead(r.page, &r.request, "mq.hostPolicies", map[string]any{"ns": r.page.where()}, func(all []rabbitPolicy) { r.all = all })
}

func (r *rabbitPolicies) declare() {
	p := r.page
	mqBar("Policies", func() {
		if len(r.all) > 0 {
			ui.Text(strconv.Itoa(len(r.all))).FontSize(13).Color(mutedInk)
		}
		ui.Spacer()
		if pageButton("Create Policy", nil, outlineButton).Clicked() {
			r.form.show(p, nil)
		}
		mqRefresh(&r.request, r.load)
	})
	switch {
	case r.request.failure != "":
		mqFailure(r.request.failure)
	case r.request.busy && len(r.all) == 0:
		mqNotice(tr("Loading..."))
	case len(r.all) == 0:
		mqNotice(tr("No policies"))
	default:
		r.declareTable()
	}
	r.form.declare(r)
}

func (r *rabbitPolicies) declareTable() {
	p := r.page
	r.table.columns = []mqColumn{{name: "Name", width: 160, least: 80, grows: 1}, {name: "Virtual host", width: 120, least: 80}, {name: "Pattern", width: 150, least: 80, grows: 1}, {name: "Apply to", width: 100, least: 70},
		{name: "Priority", width: 80, least: 60}, {name: "Definition", width: 260, least: 100, grows: 2}, {name: "Actions", width: 150, least: 100}}
	r.table.declare(p.workspace, tr("Policies"), len(r.all), 42, nil, func(i, column int) {
		policy := r.all[i]
		switch column {
		case 0:
			mqCellText(policy.Name).Weight(gfx.WeightMedium)
		case 1:
			mqCellText(policy.Host)
		case 2:
			mqCellText(policy.Pattern).Mono().FontSize(12)
		case 3:
			mqCellText(policy.ApplyTo)
		case 4:
			mqCellText(strconv.Itoa(policy.Priority))
		case 5:
			mqCellText(policy.about()).Mono().FontSize(12)
		case 6:
			if mqAction("Edit", outlineButton).Clicked() {
				ui.After(func() { r.form.show(p, &policy) })
			}
			if mqAction("Delete", dangerButton).Clicked() {
				ui.After(func() {
					p.ask("Delete", trf("Delete policy \"%s\" on virtual host \"%s\"?", policy.Name, policy.Host),
						mqOperation("Delete policy", "virtual host", policy.Host, "policy", policy.Name),
						"mq.deleteHostPolicy", map[string]any{"ns": mqPlace{rabbitTenant, policy.Host}, "name": policy.Name}, r.load)
				})
			}
		}
	})
}

type rabbitEntry struct {
	name, value string
	names       mqNameField
}

// rabbitPolicyForm makes a policy or changes one, which keeps its name and virtual host.
type rabbitPolicyForm struct {
	mqDialog
	editing  bool
	policy   rabbitPolicy
	priority string
	entries  []*rabbitEntry
}

// rabbitLimits are what a policy usually sets. The numbers among them are sent as such.
var (
	rabbitLimits  = []string{"message-ttl", "expires", "max-length", "max-length-bytes", "dead-letter-exchange", "dead-letter-routing-key", "max-age"}
	rabbitNumbers = []string{"message-ttl", "expires", "max-length", "max-length-bytes"}
)

func (f *rabbitPolicyForm) show(p *mqPage, policy *rabbitPolicy) {
	f.entries, f.priority = nil, "0"
	if f.editing = policy != nil; f.editing {
		f.policy, f.priority = *policy, strconv.Itoa(policy.Priority)
		f.policy.ApplyTo = firstText(policy.ApplyTo, "queues")
		for _, name := range slices.Sorted(maps.Keys(policy.Definition)) {
			f.entries = append(f.entries, &rabbitEntry{name: name, value: mqArgument(policy.Definition[name])})
		}
	} else {
		f.policy = rabbitPolicy{Host: p.hostToChange(), ApplyTo: "queues"}
	}
	f.mqDialog.show()
}

// definition is what was typed. A value stays of the kind it was, which its text does not
// tell.
func (f *rabbitPolicyForm) definition() map[string]any {
	definition := map[string]any{}
	for _, entry := range f.entries {
		name, value := strings.TrimSpace(entry.name), strings.TrimSpace(entry.value)
		if name == "" {
			continue
		}
		definition[name] = value
		before, had := f.policy.Definition[name]
		_, counted := before.(float64)
		number, err := strconv.ParseFloat(value, 64)
		switch {
		case had && mqArgument(before) == value:
			definition[name] = before
		case err == nil && (counted || slices.Contains(rabbitNumbers, name)):
			definition[name] = number
		}
	}
	return definition
}

func (f *rabbitPolicyForm) submit(r *rabbitPolicies) {
	policy := f.policy
	policy.Name, policy.Pattern = strings.TrimSpace(policy.Name), strings.TrimSpace(policy.Pattern)
	priority, err := strconv.Atoi(firstText(strings.TrimSpace(f.priority), "0"))
	switch {
	case policy.Name == "":
		f.problem = tr("Policy name is required")
		return
	case policy.Host == "" || policy.Host == rabbitAllHosts:
		f.problem = tr("Select a virtual host")
		return
	case policy.Pattern == "":
		f.problem = tr("Pattern is required")
		return
	case err != nil:
		f.problem = tr("Priority") + ": 0, 1, 2…"
		return
	}
	policy.Priority, policy.Definition = priority, f.definition()
	f.send(r.page, mqOperation("Save policy", "virtual host", policy.Host, "policy", policy.Name, "pattern", policy.Pattern, "apply to", policy.ApplyTo, "priority", strconv.Itoa(priority), "definition", policy.about()),
		"mq.setHostPolicy", map[string]any{"ns": mqPlace{rabbitTenant, policy.Host}, "policy": policy}, r.load)
}

func (f *rabbitPolicyForm) declare(r *rabbitPolicies) {
	title := tr("Create Policy")
	if f.editing {
		title = tr("Edit Policy")
	}
	itself := func(name string) string { return name }
	f.mqDialog.declare("policy", title, "Save", func(func()) {
		mqField(tr("Name"), func() {
			field := ui.TextField(&f.policy.Name, tr("Name"), "").FillWidth().Disabled(f.editing)
			if !f.editing {
				field.AutoFocus()
			}
		})
		mqField(tr("Virtual host"), func() {
			hosts := r.page.hosts
			if !slices.Contains(hosts, f.policy.Host) && f.policy.Host != "" {
				hosts = append(slices.Clone(hosts), f.policy.Host)
			}
			enabled(ui.Select(&f.policy.Host, hosts, itself).Label(tr("Virtual host")).Placeholder(tr("Select a virtual host")).FillWidth(), !f.editing)
		})
		mqField(tr("Pattern"), func() {
			ui.TextField(&f.policy.Pattern, tr("Pattern"), "^dbx-").FillWidth()
			mqHint(tr("Regular expression matched against queue/exchange names."))
		})
		mqField(tr("Apply to"), func() {
			ui.Select(&f.policy.ApplyTo, []string{"queues", "exchanges", "all"}, itself).Label(tr("Apply to")).FillWidth()
		})
		mqField(tr("Priority"), func() { ui.TextField(&f.priority, tr("Priority"), "0").FillWidth() })
		mqField(tr("Definition"), func() {
			for i, entry := range f.entries {
				ui.Key("entry " + strconv.Itoa(i))
				ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
					ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() { entry.names.declare(&entry.name, tr("Key"), tr("Key"), rabbitLimits) })
					ui.TextField(&entry.value, tr("Value"), tr("Value")).Basis(0).Grow(1).MinWidth(0)
					if glyphButton(tr("Remove"), 28, lucide.X, 14).Clicked() {
						ui.After(func() { f.entries = slices.Delete(f.entries, i, i+1) })
					}
				})
			}
			ui.Row().Children(func() {
				if mqAction("Add definition entry", outlineButton).Clicked() {
					f.entries = append(f.entries, &rabbitEntry{})
					ui.Canvas().RequestFrame()
				}
			})
		})
	}, func() { f.submit(r) })
}
