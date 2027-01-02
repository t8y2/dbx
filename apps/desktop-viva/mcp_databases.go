package main

// The databases of one connection that MCP clients reach, and the level of each
// (McpDatabaseAccessDialog.vue). What it edits is part of the draft, and it can be saved on
// its own.

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mcpAccess is McpDatabaseAccess of mcpDatabaseAccess.ts.
type mcpAccess struct {
	Scope    string            `json:"databaseScope"`
	Allowed  []string          `json:"allowedDatabases"`
	Policies []mcpDatabaseRule `json:"databasePolicies"`
}

func (a *mcpAccess) level(name string) mcpLevel {
	for _, rule := range a.Policies {
		if rule.DatabaseName == name {
			return mcpLevelOf(rule.ReadOnly, rule.AllowDangerousSQL)
		}
	}
	return mcpInherit
}

// without returns the rules of the databases other than name.
func (a *mcpAccess) without(name string) []mcpDatabaseRule {
	return slices.DeleteFunc(slices.Clone(orEmpty(a.Policies)), func(rule mcpDatabaseRule) bool { return rule.DatabaseName == name })
}

func (a mcpAccess) withLevel(name string, level mcpLevel) mcpAccess {
	a.Policies = a.without(name)
	if level != mcpInherit {
		readOnly, dangerous := level.flags()
		a.Policies = append(a.Policies, mcpDatabaseRule{name, readOnly, dangerous})
	}
	return a
}

func (a mcpAccess) with(name string, allowed bool) mcpAccess {
	a.Allowed = slices.DeleteFunc(slices.Clone(orEmpty(a.Allowed)), func(other string) bool { return other == name })
	if allowed {
		a.Allowed = append(a.Allowed, name)
		slices.Sort(a.Allowed)
	} else {
		a.Policies = a.without(name)
	}
	return a
}

type mcpAccessReply struct {
	Access    mcpAccess `json:"access"`
	Effective mcpLevel  `json:"effective"`
	Source    mcpOrigin `json:"source"`
	Visible   bool      `json:"visible"`
}

type mcpDatabaseDialog struct {
	id, name string // of the connection; the dialog is closed without an id
	loading  bool
	found    []string // the databases the account sees
	loaded   bool
	failure  string
	// left lists the databases that are not selected, right those that are.
	left, right mcpPane
	// selection is what was selected before the scope changed to all or none.
	selection *mcpAccess
	manual    string
	saving    bool
	saved     bool
	problem   string // why saving failed
	// edited are the databases whose level this dialog changed.
	edited map[string]bool
	draft  mcpCached[mcpAccessReply]
	stored mcpCached[mcpAccessReply]
}

func (w *workspace) openMCPDatabases(id, name string) {
	w.settings.mcp.perm.databases = mcpDatabaseDialog{id: id, name: name, edited: map[string]bool{}}
	w.readMCPDatabases()
}

func (w *workspace) readMCPDatabases() {
	d := &w.settings.mcp.perm.databases
	id := d.id
	d.loading, d.failure = true, ""
	w.background.run(func() func() {
		names, err := w.core.databases(target{ConnectionID: id})
		return func() {
			if d.id != id {
				return
			}
			d.loading = false
			if err != nil {
				d.failure = err.Error()
				return
			}
			slices.Sort(names)
			d.found, d.loaded = slices.Compact(names), true
		}
	})
}

func (w *workspace) mcpAccessOf(cache *mcpCached[mcpAccessReply], policy mcpPolicy) (*mcpAccessReply, error) {
	return cache.ask(w.core, "databaseAccess", map[string]any{
		"policy": policy.sent(), "connectionId": w.settings.mcp.perm.databases.id, "layout": w.mcpLayout(), "connections": w.settings.mcp.connections,
	})
}

// mergeMCPAccess is policy with the databases of the dialog's connection changed.
func (w *workspace) mergeMCPAccess(policy mcpPolicy, access mcpAccess) (mcpPolicy, error) {
	var rules []mcpConnectionRule
	access.Allowed, access.Policies = orEmpty(access.Allowed), orEmpty(access.Policies)
	err := w.core.mcpScript("mergeDatabaseAccess", map[string]any{
		"policy": policy.sent(), "connectionId": w.settings.mcp.perm.databases.id, "access": access,
		"layout": w.mcpLayout(), "connections": w.settings.mcp.connections,
	}, &rules)
	policy = policy.clone()
	policy.ConnectionPolicies = rules
	return policy, err
}

// applyMCPDatabases saves the databases of one connection and leaves the other drafts.
func (w *workspace) applyMCPDatabases(access mcpAccess) {
	p := &w.settings.mcp
	d := &p.perm.databases
	// An old rule is a ceiling, which a permission that is not applied yet can make look
	// wider. Only the levels chosen here carry that into what is saved.
	if rule, known := p.stored.connectionRule(d.id); known && rule.legacy() {
		saved, err := w.mcpAccessOf(&d.stored, p.stored)
		if err != nil {
			d.problem = err.Error()
			return
		}
		access.Policies = slices.Clone(access.Policies)
		for i, entry := range access.Policies {
			j := slices.IndexFunc(saved.Access.Policies, func(other mcpDatabaseRule) bool { return other.DatabaseName == entry.DatabaseName })
			if !d.edited[entry.DatabaseName] && j >= 0 {
				access.Policies[i] = saved.Access.Policies[j]
			}
		}
	}
	stored, err := w.mergeMCPAccess(p.stored, access)
	draft := p.draft
	if err == nil {
		draft, err = w.mergeMCPAccess(p.draft, access)
	}
	if err != nil {
		d.problem = err.Error()
		return
	}
	id := d.id
	d.saving, d.problem = true, ""
	w.background.run(func() func() {
		err := w.core.saveMCPPolicy(stored)
		return func() {
			if err == nil {
				p.stored, p.draft = stored, draft
			}
			if d.id != id {
				w.report(err)
				return
			}
			d.saving, d.saved = false, err == nil
			if err == nil {
				d.selection = nil
			}
			if err != nil {
				d.problem = trf("Could not apply: %s. Your changes are kept; try again.", err)
			}
		}
	})
}

func (w *workspace) declareMCPDatabases() {
	p := &w.settings.mcp
	d := &p.perm.databases
	if d.id == "" {
		return
	}
	current, err := w.mcpAccessOf(&d.draft, p.draft)
	if err != nil {
		w.report(err)
		d.id = ""
		return
	}
	saved, _ := w.mcpAccessOf(&d.stored, p.stored)
	access := current.Access
	inherited := levelName(current.Effective) + " · " + current.Source.text()
	dirty := !access.same(saved.Access)
	locked := d.saving || !p.editable()
	change := func(next mcpAccess) {
		draft, err := w.mergeMCPAccess(p.draft, next)
		if err != nil {
			d.problem = err.Error()
			return
		}
		p.draft, d.saved, d.problem = draft, false, ""
	}
	// drop asks before a change that takes the levels of databases with it.
	drop := func(question string, dropsRules bool, next mcpAccess) {
		if dropsRules {
			p.confirm.ask(tr(question), func() { change(next) })
			return
		}
		change(next)
	}
	// setLevels gives databases a level of their own, and asks before full access.
	setLevels := func(names []string, level mcpLevel, question string) {
		next := access
		var targets []string
		for _, name := range names {
			if access.level(name) != level {
				targets, next = append(targets, name), next.withLevel(name, level)
			}
		}
		if len(targets) == 0 {
			return
		}
		set := func() {
			for _, name := range targets {
				d.edited[name] = true
			}
			change(next)
		}
		if level == mcpFull {
			p.confirm.ask(question, set)
			return
		}
		set()
	}
	apply, cancel := false, false
	dismissed, closed := dialog{name: "mcp databases", title: trf("%s / Database access", d.name), width: 1024, stays: true, foot: 98}.declare(func() {
		ui.Column().FillWidth().Gap(12).PadY(4).Children(func() {
			warn := func(text string) {
				ui.Wrap(text).FontSize(12).LineHeight(18).Color(warning).FillWidth()
			}
			mcpNote(tr("Select databases and set their permissions. Moving an item to the right takes effect only after applying."))
			mcpNote(trf("Inherited access: %s", inherited))
			if before := levelName(saved.Effective) + " · " + saved.Source.text(); before != inherited {
				warn(trf("Parent permissions have pending changes. Applying only database access still inherits the saved permissions: %s", before))
			}
			if !saved.Visible {
				warn(tr("This connection is currently hidden from MCP. Applying database access does not expose the connection."))
			}
			scope := access.Scope
			names := map[string]string{
				allDatabases: tr("All databases"), selectedDatabases: trf("Selected (%d)", len(access.Allowed)), "none": tr("No databases"),
			}
			field := ui.Select(&scope, []string{allDatabases, selectedDatabases, "none"}, func(scope string) string { return names[scope] }).
				Label(tr("Databases")).Width(256).Height(32).Disabled(locked)
			if field.Changed() && scope != access.Scope {
				if access.Scope == selectedDatabases {
					kept := access
					d.selection = &kept
				}
				next := access
				next.Scope = scope
				if scope == selectedDatabases && d.selection != nil {
					next = *d.selection
				}
				drop("Changing this database scope will remove its database permission exceptions. Continue?", scope != selectedDatabases && len(access.Policies) > 0, next)
			}
			switch {
			case access.Scope == allDatabases:
				mcpNote(tr("Includes existing and future databases, using the connection permissions."))
			case access.Scope == "none" || len(access.Allowed) == 0:
				mcpNote(tr("Applying will deny access to every database."))
			}
			if access.Scope != selectedDatabases {
				return
			}
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				status := trf("Loaded %d databases visible to this account", len(d.found))
				if d.loading {
					status = tr("Loading databases...")
				}
				mcpLine(status)
				if enabled(compactButton("Refresh databases", nil), !d.loading && !locked).Clicked() {
					ui.After(w.readMCPDatabases)
				}
			})
			if d.failure != "" {
				ui.Wrap(trf("Could not load databases: %s. You can still add names manually.", d.failure)).FontSize(12).LineHeight(18).Color(danger).FillWidth()
			}
			available := slices.Concat(d.found, access.Allowed)
			slices.Sort(available)
			available = slices.DeleteFunc(slices.Compact(available), func(name string) bool { return slices.Contains(access.Allowed, name) })
			others, chosen := d.left.matching(available), d.right.matching(access.Allowed)
			var checked []string // of the selected databases that the search shows
			for _, name := range chosen {
				if slices.Contains(d.right.checked, name) {
					checked = append(checked, name)
				}
			}
			ui.Row().FillWidth().Gap(12).Items(ui.Stretch).Children(func() {
				d.left.declare("left", trf("Not selected (%d)", len(available)), others, 1, locked, nil, nil)
				ui.Column().Shrink(0).Gap(8).Justify(ui.Center).Children(func() {
					if enabled(compactButton("Add →", nil), len(d.left.checked) > 0 && !locked).Clicked() {
						next := access
						for _, name := range d.left.checked {
							next = next.with(name, true)
						}
						d.left.checked = nil
						change(next)
					}
					if enabled(compactButton("← Remove", nil), len(d.right.checked) > 0 && !locked).Clicked() {
						next, ruled := access, false
						for _, name := range d.right.checked {
							ruled = ruled || access.level(name) != mcpInherit
							next = next.with(name, false)
						}
						d.right.checked = nil
						drop("Removing the selected databases also removes their permission overrides. Continue?", ruled, next)
					}
				})
				d.right.declare("right", trf("Selected (%d)", len(access.Allowed)), chosen, 1.5, locked, func() {
					level := mcpLevel("")
					count := trf("Set access for checked (%d)", len(checked))
					bulk := ui.Select(&level, []mcpLevel{mcpInherit, mcpReadOnly, mcpSafeWrite, mcpFull}, levelName).
						Placeholder(count).Label(count).Width(220).Height(28).FontSize(12).Disabled(locked || len(checked) == 0)
					if bulk.Changed() && level != "" {
						setLevels(checked, level, trf("Allow full access for %d checked databases? Connection read-only and production protections still apply.", len(checked)))
					}
				}, func(name string) {
					level := access.level(name)
					choice := ui.Select(&level, []mcpLevel{mcpInherit, mcpReadOnly, mcpSafeWrite, mcpFull}, levelName).
						Label(trf("%s: permission", name)).Width(144).Height(28).FontSize(12).Disabled(locked)
					if choice.Changed() {
						setLevels([]string{name}, level, tr("Allow high-risk writes for this database? Connection read-only and production protections still apply."))
					}
					from := trf("Inherited access: %s", inherited)
					if access.level(name) != mcpInherit {
						from = tr("database setting")
					}
					if d.loaded && !d.loading && d.failure == "" && !slices.Contains(d.found, name) {
						from += " · " + tr("Not found in this discovery")
					}
					ui.Row().Hit(ui.ID(), name+" / "+from).Shrink(0).Tooltip(name + " / " + from).Children(func() {
						ui.Icon(lucide.CircleQuestionMark).Size(14, 14).Color(mutedInk)
					})
				})
			})
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				field := ui.TextField(&d.manual, tr("Add a database name"), tr("Add a database name")).Basis(0).Grow(1).Height(32).FontSize(12).Disabled(locked)
				name := strings.TrimSpace(d.manual)
				if (enabled(textButton(tr("Add"), outlineButton, nil), name != "" && !locked).Clicked() || field.Submitted()) && name != "" {
					d.manual = ""
					change(access.with(name, true))
				}
			})
		})
	}, func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			if d.problem != "" {
				ui.Wrap(d.problem).FontSize(12).LineHeight(18).Color(danger).FillWidth()
			}
			mcpNote(tr("Saves only this connection’s database scope and individual permissions. Other drafts are retained."))
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				status := ""
				switch {
				case d.saving:
					status = "Applying…"
				case dirty:
					status = "Closing keeps your changes. You can also apply them from Settings."
				case d.saved:
					status = "Current configuration applied"
				}
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
					if status != "" {
						mcpNote(tr(status))
					}
				})
				cancel = enabled(textButton(tr("Close"), outlineButton, nil), !d.saving).Clicked()
				apply = enabled(textButton(tr("Apply database access"), primaryButton, nil), dirty && !locked).Clicked()
			})
		})
	})
	switch {
	case apply:
		ui.After(func() { w.applyMCPDatabases(access) })
	case (dismissed || closed || cancel) && !d.saving && p.confirm.apply == nil:
		d.id = ""
	}
}

// mcpPane is one of the two lists of the dialog.
type mcpPane struct {
	search  string
	checked []string
	more    int // rows shown beyond the first hundred
}

// matching are the names the search of the pane leaves.
func (p *mcpPane) matching(names []string) []string {
	query := strings.ToLower(strings.TrimSpace(p.search))
	return slices.DeleteFunc(slices.Clone(names), func(name string) bool { return !strings.Contains(strings.ToLower(name), query) })
}

// declare shows the names, each with a box to check it and what extra adds after it.
func (p *mcpPane) declare(side, title string, names []string, grow float32, locked bool, tools func(), extra func(name string)) {
	ui.Key(side)
	ui.Column().Basis(0).Grow(grow).MinWidth(0).Radius(6).Border(1, hairline).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(8).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			ui.Text(title).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			if ui.TextField(&p.search, tr("Search database names"), tr("Search database names")).FillWidth().Height(32).FontSize(12).Changed() {
				p.checked, p.more = nil, 0
			}
			ui.Row().FillWidth().MinHeight(28).Gap(8).Items(ui.Center).Children(func() {
				all := len(names) > 0 && !slices.ContainsFunc(names, func(name string) bool { return !slices.Contains(p.checked, name) })
				if ui.Checkbox(&all, trf("Select current search results (%d)", len(names))).FontSize(12).Disabled(locked || len(names) == 0).Changed() {
					p.checked = nil
					if all {
						p.checked = slices.Clone(names)
					}
				}
				ui.Spacer()
				if tools != nil {
					tools()
				}
			})
		})
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
		ui.Scroll().FillWidth().Height(min(ui.PageBounds().Height*0.4, 384)).Children(func() {
			ui.Column().FillWidth().Pad(4).Children(func() {
				shown := names[:min(len(names), 100+p.more)]
				for _, name := range shown {
					ui.Key(name)
					ui.Row().FillWidth().MinHeight(32).PadX(8).Gap(8).Items(ui.Center).Children(func() {
						checked := slices.Contains(p.checked, name)
						if ui.Checkbox(&checked, name).FontSize(13).Disabled(locked).Changed() {
							p.checked = toggleIn(p.checked, name)
						}
						ui.Spacer()
						if extra != nil {
							extra(name)
						}
					})
				}
				if len(names) == 0 {
					ui.Row().FillWidth().Height(48).Center().Children(func() { mcpLine("No matching resources") })
				}
				if len(names) > len(shown) && textButton(trf("Show more (%d/%d shown)", len(shown), len(names)), outlineButton, nil).Clicked() {
					p.more += 100
				}
			})
		})
	})
}

func (a mcpAccess) same(other mcpAccess) bool {
	return a.Scope == other.Scope && slices.Equal(a.Allowed, other.Allowed) && slices.Equal(a.Policies, other.Policies)
}

// mcpLine is a short muted text beside others.
func mcpLine(text string) {
	ui.Text(tr(text)).FontSize(12).Color(mutedInk).Weight(gfx.WeightRegular).Ellipsis().MinWidth(0)
}
