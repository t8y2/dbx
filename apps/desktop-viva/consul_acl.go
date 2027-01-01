package main

import (
	"encoding/json"
	"strconv"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	consulTokens    = "token"
	consulTemplated = "templatedPolicy"
)

var (
	consulAclKinds = words{{consulTokens, "Tokens"}, {"policy", "Policies"}, {"role", "Roles"}, {"authMethod", "Auth Methods"}, {"bindingRule", "Binding Rules"}, {consulTemplated, "Templated Policies"}}
	// consulAclNew is what a new one begins with.
	consulAclNew = map[string]string{
		consulTokens:  `{"Description":"","Local":false,"Policies":[],"Roles":[]}`,
		"policy":      `{"Name":"","Description":"","Rules":"","Datacenters":[]}`,
		"role":        `{"Name":"","Description":"","Policies":[]}`,
		"authMethod":  `{"Name":"","Type":"jwt","DisplayName":"","Description":"","Config":{}}`,
		"bindingRule": `{"Description":"","AuthMethod":"","Selector":"","BindType":"service","BindName":""}`,
	}
)

// consulRule is a token, a policy or another of the things that say who may do what.
type consulRule struct {
	Accessor    string `json:"AccessorID"`
	ID          string `json:"ID"`
	Name        string `json:"Name"`
	Template    string `json:"TemplateName"`
	Description string `json:"Description"`
	raw         json.RawMessage
}

func (r *consulRule) id() string { return firstText(r.Accessor, r.ID, r.Name, r.Template) }

func (r *consulRule) label() string {
	return firstText(r.Name, r.Description, r.Accessor, r.ID, r.Template, "-")
}

// consulUses are what refers to a rule.
type consulUses struct {
	Tokens   []string `json:"tokenAccessorIds"`
	Roles    []string `json:"roleIds"`
	Rules    []string `json:"bindingRuleIds"`
	Complete bool     `json:"complete"`
}

// consulAcl has the rules of who may do what (ConsulAcl.vue).
type consulAcl struct {
	page    *consulPage
	kind    string
	asked   string // the kind that was read last
	round   int
	loading bool
	rules   []consulRule
	problem string
	busy    bool
	editor  consulEditor
	secret  consulSecret
	clone   consulClone
}

// consulClone is a token that gets a copy.
type consulClone struct {
	open    bool
	from    string
	about   string
	busy    bool
	failure string
}

func (a *consulAcl) workspace() *workspace { return a.page.workspace }
func (a *consulAcl) id() string            { return a.page.at.ConnectionID }

func (a *consulAcl) can() string {
	can := a.page.can
	if can == nil {
		return ""
	}
	switch a.kind {
	case "authMethod":
		return can.AuthMethods
	case "bindingRule":
		return can.BindingRules
	case consulTemplated:
		return can.Templated
	}
	return can.ACL
}

func (a *consulAcl) writes() bool {
	return !a.page.readOnly() && a.can() == consulSupported && a.kind != consulTemplated
}

func (a *consulAcl) load() {
	a.asked = a.kind
	a.round++
	round := a.round
	a.loading, a.problem, a.rules = true, "", nil
	askConsul(a.workspace(), "aclList", a.id(), a.kind, func(reply json.RawMessage, err error) {
		if a.round != round {
			return
		}
		if a.loading = false; err != nil {
			a.problem = err.Error()
			return
		}
		for _, raw := range consulItems[[]json.RawMessage](reply) {
			var rule consulRule
			_ = json.Unmarshal(raw, &rule) // one that cannot be read shows as "-"
			rule.raw, _ = withoutField(raw, "SecretID")
			a.rules = append(a.rules, rule)
		}
	})
}

func (a *consulAcl) edit(rule *consulRule) {
	kind := consulAclKinds.options().name(a.kind)
	if rule == nil {
		a.show(trf("Create %s", kind), "", "", consulAclNew[a.kind], nil)
		return
	}
	id := rule.id()
	if a.kind == consulTemplated {
		a.show(trf("Edit %s", kind), id, "", string(rule.raw), rule.raw)
		return
	}
	w, asks := a.workspace(), a.kind == "policy" || a.kind == "role" || a.kind == "authMethod"
	about := a.kind
	a.busy, a.problem = true, ""
	w.background.run(func() func() {
		whole, err := callConsul[struct {
			Item json.RawMessage `json:"item"`
		}](w.core, "acl", a.id(), []string{about, id})
		var uses consulUses
		if err == nil && asks {
			uses, err = callConsul[consulUses](w.core, "aclReferences", a.id(), []string{about, id})
		}
		return func() {
			if a.busy = false; err != nil {
				a.problem = err.Error()
				return
			}
			known := ""
			if asks {
				known = trf("Known impact: %s tokens, %s roles, %s binding rules", strconv.Itoa(len(uses.Tokens)), strconv.Itoa(len(uses.Roles)), strconv.Itoa(len(uses.Rules)))
				if !uses.Complete {
					known += " " + tr("(incomplete)")
				}
			}
			item, _ := withoutField(whole.Item, "SecretID")
			a.show(trf("Edit %s", kind), id, known, string(item), item)
		}
	})
}

// show opens the editor, for a new rule without an ID.
func (a *consulAcl) show(title, id, about, text string, before json.RawMessage) {
	kind := a.kind
	a.editor.show(consulEditor{
		title: title, about: about, action: "Save", review: "Review ACL changes", readOnly: !a.writes(),
		before: indentedOr(before), text: spacedJSON(json.RawMessage(text)),
		send: func(item json.RawMessage, done func(error)) {
			item, _ = withoutField(item, "SecretID")
			var of any
			if id != "" {
				of = id
			}
			askConsul(a.workspace(), "aclApply", a.id(), []any{of, map[string]any{"kind": kind, "item": item}}, func(made struct {
				Item json.RawMessage `json:"item"`
			}, err error) {
				if done(err); err == nil {
					a.keep(made.Item)
					a.load()
				}
			})
		},
	})
}

func indentedOr(data json.RawMessage) string {
	if data == nil {
		return ""
	}
	return spacedJSON(data)
}

// keep shows the secret of a token that the server has made.
func (a *consulAcl) keep(token json.RawMessage) {
	if _, secret := withoutField(token, "SecretID"); secret != "" {
		a.secret = consulSecret{text: secret}
	}
}

// remove asks with what else refers to the rule.
func (a *consulAcl) remove(rule consulRule) {
	kind, id := a.kind, rule.id()
	a.busy, a.problem = true, ""
	askConsul(a.workspace(), "aclReferences", a.id(), []string{kind, id}, func(uses consulUses, err error) {
		if a.busy = false; err != nil {
			a.problem = err.Error()
			return
		}
		if !uses.Complete {
			a.problem = trf("Delete %s", rule.label()) + ": " + tr("Impact is incomplete or ACL-filtered. Deletion is blocked.")
			return
		}
		a.workspace().askConsulLoss(a.id(), redisQuestion{
			title: "Delete", action: "Delete",
			message: trf("Delete %s", rule.label()),
			details: trf("Token references: %s · Role references: %s · Binding rule references: %s", strconv.Itoa(len(uses.Tokens)), strconv.Itoa(len(uses.Roles)), strconv.Itoa(len(uses.Rules))),
			proceed: func() {
				a.busy = true
				askConsul(a.workspace(), "aclDelete", a.id(), []string{kind, id}, func(_ json.RawMessage, err error) {
					if a.busy = false; err != nil {
						a.problem = err.Error()
						return
					}
					a.load()
				})
			},
		})
	})
}

func (a *consulAcl) copyToken() {
	c := &a.clone
	a.workspace().guardConsul(a.id(), tr("Clone token")+": "+c.from, func() {
		c.busy, c.failure = true, ""
		askConsul(a.workspace(), "aclClone", a.id(), []any{c.from, map[string]string{"Description": c.about}}, func(made json.RawMessage, err error) {
			if c.busy = false; err != nil {
				c.failure = err.Error()
				return
			}
			c.open = false
			a.keep(made)
			a.load()
		})
	})
}

func (a *consulAcl) declare() {
	if a.can() == consulSupported && a.asked != a.kind {
		a.load()
	}
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			kind, turned := declareConsulBar(a.kind, consulAclKinds, func() {
				if a.busy {
					ui.Spinner().Size(14, 14)
				}
				if a.writes() && enabled(textButton("Create", primaryButton, &lucide.Plus), !a.busy).Clicked() {
					ui.After(func() { a.edit(nil) })
				}
			})
			if turned {
				a.kind, a.secret, a.rules, a.problem = kind, consulSecret{}, nil, ""
				ui.Canvas().RequestFrame()
			}
			a.secret.declare(a.workspace())
			if can := a.can(); can != consulSupported {
				declareMissing(trf("Capability: %s", consulCans.options().name(can)))
				return
			}
			declareConsulProblem(a.problem)
			consulRows(len(a.rules), a.loading, "No resources", func(i int) { a.declareRule(a.rules[i]) })
		})
	})
	a.editor.declare(a.workspace(), a.id())
	a.declareClone()
}

func (a *consulAcl) declareRule(rule consulRule) {
	consulRow(rule.label(), rule.id(), func() {
		view := lucide.Eye
		if a.writes() {
			view = lucide.Pencil
		}
		if enabled(glyphButton("View or edit", 28, view, 14), !a.busy).Clicked() {
			ui.After(func() { a.edit(&rule) })
		}
		if !a.writes() {
			return
		}
		if a.kind == consulTokens && enabled(glyphButton("Clone token", 28, lucide.Copy, 14), !a.busy).Clicked() {
			a.clone = consulClone{open: true, from: rule.id(), about: rule.Description}
		}
		if enabled(glyphButton("Delete and inspect references", 28, lucide.Trash2, 14), !a.busy).Clicked() {
			ui.After(func() { a.remove(rule) })
		}
	})
}

func (a *consulAcl) declareClone() {
	c := &a.clone
	if !c.open {
		return
	}
	ui.Key("clone")
	agreed, left := nacosForm("Clone token", "", "Create", 480, c.busy, c.failure, func() {
		formField(&c.about, "Description for cloned token", "", !c.busy)
	})
	if left {
		c.open = false
	}
	if agreed {
		ui.After(a.copyToken)
	}
}
