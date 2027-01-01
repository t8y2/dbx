package main

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	consulNamespaces = "namespace"
	consulPartitions = "partition"
)

// consulDivisions are the parts of a cluster that are of Consul Enterprise: namespaces and partitions
// (ConsulScope.vue).
type consulDivisions struct {
	page    *consulPage
	kind    string
	asked   string
	round   int
	loading bool
	found   []consulRule
	problem string
	busy    bool
	editor  consulEditor
}

// consulContents are how much is in a namespace or a partition.
type consulContents struct {
	Services    int      `json:"services"`
	Nodes       int      `json:"nodes"`
	Keys        int      `json:"kvKeys"`
	Checks      int      `json:"healthChecks"`
	Sessions    int      `json:"sessions"`
	Configs     int      `json:"configEntries"`
	Intentions  int      `json:"intentions"`
	Peerings    int      `json:"peerings"`
	Namespaces  int      `json:"namespaces"`
	Tokens      int      `json:"aclTokens"`
	Policies    int      `json:"aclPolicies"`
	Roles       int      `json:"aclRoles"`
	Methods     int      `json:"aclAuthMethods"`
	Rules       int      `json:"aclBindingRules"`
	Complete    bool     `json:"complete"`
	Filtered    bool     `json:"filteredByAcls"`
	Unavailable []string `json:"unavailableResources"`
}

func (c *consulContents) String() string {
	var lines []string
	for _, one := range []struct {
		name  string
		count int
	}{
		{"Services", c.Services}, {"Nodes", c.Nodes}, {"KV keys", c.Keys}, {"Health checks", c.Checks}, {"Sessions", c.Sessions}, {"Config entries", c.Configs},
		{"Intentions", c.Intentions}, {"Peerings", c.Peerings}, {"Namespaces", c.Namespaces}, {"ACL tokens", c.Tokens}, {"ACL policies", c.Policies}, {"ACL roles", c.Roles},
		{"ACL auth methods", c.Methods}, {"ACL binding rules", c.Rules},
	} {
		lines = append(lines, tr(one.name)+": "+strconv.Itoa(one.count))
	}
	return strings.Join(lines, "\n")
}

// kept is why what has these contents cannot be deleted, or "".
func (c *consulContents) kept() string {
	if c.Complete {
		return ""
	}
	why := []string{tr("Impact is incomplete or ACL-filtered. Deletion is blocked.")}
	if c.Filtered {
		why = []string{tr("Consul reports ACL-filtered results; deletion is blocked.")}
	}
	if len(c.Unavailable) > 0 {
		why = append(why, trf("Could not enumerate: %s", strings.Join(c.Unavailable, ", ")))
	}
	return strings.Join(why, " ")
}

func (d *consulDivisions) workspace() *workspace { return d.page.workspace }
func (d *consulDivisions) id() string            { return d.page.at.ConnectionID }

func (d *consulDivisions) can() string {
	switch {
	case d.page.can == nil:
		return ""
	case d.kind == consulNamespaces:
		return d.page.can.Namespaces
	}
	return d.page.can.Partitions
}

func (d *consulDivisions) load() {
	d.asked = d.kind
	d.round++
	round := d.round
	d.loading, d.problem, d.found = true, "", nil
	askConsul(d.workspace(), "enterpriseList", d.id(), d.kind, func(reply json.RawMessage, err error) {
		if d.round != round {
			return
		}
		if d.loading = false; err != nil {
			d.problem = err.Error()
			return
		}
		for _, raw := range consulItems[[]json.RawMessage](reply) {
			one := consulRule{raw: raw}
			_ = json.Unmarshal(raw, &one) // one that cannot be read shows without a name
			d.found = append(d.found, one)
		}
	})
}

func (d *consulDivisions) edit(one *consulRule) {
	kind, name := d.kind, "Namespace"
	if kind == consulPartitions {
		name = "Admin Partition"
	}
	editor := consulEditor{title: trf("Create %s", tr(name)), action: "Save", review: "Preview", readOnly: d.page.readOnly()}
	var of any
	if one != nil {
		of = one.Name
		editor.title, editor.before = trf("Edit %s", tr(name)), spacedJSON(one.raw)
		editor.text = editor.before
	} else {
		made := map[string]any{"Name": "", "Description": "", "Meta": map[string]string{}}
		if kind == consulNamespaces {
			settings := d.page.settings()
			made["Partition"] = firstText(settings.Partition, "default")
		}
		text, _ := json.MarshalIndent(made, "", "  ")
		editor.text = string(text)
	}
	editor.send = func(item json.RawMessage, done func(error)) {
		askConsul(d.workspace(), "enterpriseApply", d.id(), []any{of, map[string]any{"kind": kind, "item": item}}, func(_ json.RawMessage, err error) {
			if done(err); err == nil {
				d.load()
			}
		})
	}
	d.editor.show(editor)
}

func (d *consulDivisions) remove(name string) {
	kind := d.kind
	d.busy, d.problem = true, ""
	askConsul(d.workspace(), "enterpriseImpact", d.id(), []string{kind, name}, func(has consulContents, err error) {
		if d.busy = false; err != nil {
			d.problem = err.Error()
			return
		}
		if kept := has.kept(); kept != "" {
			d.problem = trf("Delete %s", name) + ": " + kept
			return
		}
		d.workspace().askConsulLoss(d.id(), redisQuestion{
			title: "Delete", action: "Delete", message: trf("Delete %s", name), details: has.String(),
			proceed: func() {
				d.busy = true
				askConsul(d.workspace(), "enterpriseDelete", d.id(), []string{kind, name}, func(_ json.RawMessage, err error) {
					if d.busy = false; err != nil {
						d.problem = err.Error()
						return
					}
					d.load()
				})
			},
		})
	})
}

func (d *consulDivisions) declare() {
	can := d.can()
	if can == consulSupported && d.asked != d.kind {
		d.load()
	}
	writes := can == consulSupported && !d.page.readOnly()
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			s := d.page.settings()
			ui.Row().FillWidth().PadX(12).PadY(8).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				at := tr("Datacenter") + ": " + firstText(s.Datacenter, "default") + " · " + tr("Admin Partition") + ": " + firstText(s.Partition, "default") + " · " + tr("Namespace") + ": " + firstText(s.Namespace, "default")
				ui.Text(at).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			})
			kind, turned := declareConsulBar(d.kind, words{{consulNamespaces, "Namespaces"}, {consulPartitions, "Admin Partitions"}}, func() {
				if d.busy {
					ui.Spinner().Size(14, 14)
				}
				if writes && textButton("Create", primaryButton, &lucide.Plus).Clicked() {
					ui.After(func() { d.edit(nil) })
				}
			})
			if turned {
				d.kind, d.found, d.problem = kind, nil, ""
				ui.Canvas().RequestFrame()
			}
			if can != consulSupported {
				declareMissing(trf("Enterprise capability: %s. Lifecycle actions are unavailable.", consulCans.options().name(can)))
				return
			}
			declareConsulProblem(d.problem)
			consulRows(len(d.found), d.loading, "No resources", func(i int) {
				one := d.found[i]
				consulRow(orDash(one.Name), orDash(one.Description), func() {
					if glyphButton("Edit", 28, lucide.Pencil, 14).Clicked() {
						ui.After(func() { d.edit(&one) })
					}
					if writes && enabled(glyphButton("Inspect impact and delete", 28, lucide.Trash2, 14), !d.busy).Clicked() {
						ui.After(func() { d.remove(one.Name) })
					}
				})
			})
		})
	})
	d.editor.declare(d.workspace(), d.id())
}
