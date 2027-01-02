package main

// The permission tab: the default level (McpDefaultAccessPanel.vue), the tree over groups,
// connections and databases (McpAccessTree.vue) and the confirmation of calls
// (McpCallSafetyPanel.vue). The rows of the tree are the web client's own (js/mcp.ts).

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type mcpPermissions struct {
	details, safety     bool // opened
	query               string
	exceptionsOnly      bool
	openGroups, openIDs []string // groups and connections that show what is in them
	// what was chosen before all connections became visible
	lastGroups, lastConnections []string
	tree                        mcpCached[mcpTree]
	databases                   mcpDatabaseDialog
}

// mcpConfirm asks before an edit.
type mcpConfirm struct {
	message string
	apply   func()
}

func (c *mcpConfirm) ask(message string, apply func()) {
	if c.apply == nil {
		c.message, c.apply = message, apply
	}
}

type mcpOrigin struct {
	Kind      string `json:"kind"`
	GroupName string `json:"groupName"`
}

func (s mcpOrigin) text() string {
	switch s.Kind {
	case "group":
		return trf("from group %s", s.GroupName)
	case "connection":
		return tr("connection setting")
	case "database":
		return tr("database setting")
	}
	return tr("global default")
}

// mcpRow is McpTreeRow of mcpAccessTree.ts.
type mcpRow struct {
	Type         string    `json:"type"`
	Key          string    `json:"key"`
	Depth        int       `json:"depth"`
	Visible      bool      `json:"visible"`
	Effective    mcpLevel  `json:"effective"`
	Source       mcpOrigin `json:"source"`
	Setting      mcpLevel  `json:"setting"`
	ID           string    `json:"id"`
	Name         string    `json:"name"`
	PathIDs      []string  `json:"pathIds"`
	Selected     bool      `json:"selected"`
	CoveredBy    string    `json:"coveredBy"`
	Count        int       `json:"connectionCount"`
	VisibleCount int       `json:"visibleConnectionCount"`
	Children     int       `json:"childCount"`
	Scope        string    `json:"databaseScope"`
	Databases    int       `json:"databaseCount"`
	Legacy       bool      `json:"legacy"`
	Salesforce   bool      `json:"salesforceDml"`
	DBType       string    `json:"dbType"`
	PluginID     string    `json:"pluginId"`
	ConnectionID string    `json:"connectionId"`
	Database     string    `json:"database"`
}

type mcpTree struct {
	Rows       []mcpRow `json:"rows"`
	Visible    int      `json:"visible"`
	Total      int      `json:"total"`
	Exceptions struct {
		Groups      int `json:"groups"`
		Connections int `json:"connections"`
		Databases   int `json:"databases"`
	} `json:"exceptions"`
}

func levelName(level mcpLevel) string {
	switch level {
	case mcpInherit:
		return tr("Inherit")
	case mcpReadOnly:
		return tr("Read only")
	case mcpSafeWrite:
		return tr("Data read/write")
	}
	return tr("Full access")
}

func levelInk(level mcpLevel) gfx.Color {
	switch level {
	case mcpSafeWrite:
		return warning
	case mcpFull:
		return danger
	}
	return ink
}

var mcpLevelAbout = map[mcpLevel]string{
	mcpReadOnly:  "Allows only requests DBX classifies as reads; blocks recognized database writes and connection changes. Database-account permissions remain the final hard boundary.",
	mcpSafeWrite: "Allows regular INSERT, filtered UPDATE/DELETE, verifiably scoped MongoDB changes, and ordinary Redis writes or explicit-key deletion; blocks table-wide and structural changes.",
	mcpFull:      "In addition to data read/write, allows table-wide changes, DDL, TRUNCATE, database clearing, and other high-risk operations. Production and connection read-only protections still apply.",
}

// mcpCapabilityRows is what each level allows, of read only, data read/write and full.
var mcpCapabilityRows = []struct {
	name    string
	allowed [3]bool
}{
	{"Queries and reads", [3]bool{true, true, true}},
	{"Scoped data changes (INSERT, filtered UPDATE/DELETE, explicit-key writes/deletion)", [3]bool{false, true, true}},
	{"Table-wide updates/deletes and data clearing", [3]bool{false, false, true}},
	{"DDL, structural changes, and high-risk administration", [3]bool{false, false, true}},
	{"Add/duplicate MCP connections (global default permission)", [3]bool{false, true, true}},
	{"Remove MCP connections (global default permission)", [3]bool{false, false, true}},
}

func (w *workspace) declareMCPPermissions() {
	p := &w.settings.mcp
	w.declareMCPDefault()
	w.declareMCPTree()
	p.declareSafety()
	mcpNote(tr("Global, group and connection changes use Apply below. Database permissions can also be applied in their dialog. Namespace and other sub-scope settings save immediately. Discarding drafts does not undo saved changes."))
	w.declareMCPDatabases()
}

// declare is the question before an edit that gives more, or drops something.
func (c *mcpConfirm) declare() {
	if c.apply == nil {
		return
	}
	cancelID, agreeID := dialogPart("mcp confirm", "cancel"), dialogPart("mcp confirm", "agree")
	cancelled, agreed := false, false
	dismissed, closed := dialog{name: "mcp confirm", title: tr("Confirm"), width: 420, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().PadY(4).Children(func() { paragraph(c.message) })
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = textButton(tr("Confirm"), primaryButton, nil).Hit(agreeID, tr("Confirm")).Clicked()
	})
	if agreed {
		apply := c.apply
		c.apply = nil
		ui.After(apply)
	} else if cancelled || dismissed || closed {
		c.apply = nil
	}
}

func (w *workspace) declareMCPDefault() {
	p := &w.settings.mcp
	mcpCard("MCP global default permission", "Resources without their own permission use this default. Set different permissions in Access control below.", func() {
		current := p.draft.level()
		ui.Row().FillWidth().Gap(8).Items(ui.Stretch).Children(func() {
			for _, level := range mcpLevels {
				choice := ui.ButtonBase(levelName(level)).Basis(0).Grow(1).MinWidth(0).Height(40).Center().PadX(8).Radius(6).Border(1, hairline).
					Background(raised).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Disabled(!p.editable())
				if level == current {
					choice.Background(primaryInk.WithAlpha(0.1)).Border(1, primaryInk.WithAlpha(0.4)).Ring(1, primaryInk.WithAlpha(0.3))
				}
				choice.Children(func() { ui.Text(levelName(level)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis() })
				if choice.Clicked() && level != current {
					if level == mcpFull {
						p.confirm.ask(tr("Full access allows table-wide changes, DDL, TRUNCATE, database clearing, and other high-risk operations. Enable it?"), func() { p.draft.setLevel(level) })
					} else {
						p.draft.setLevel(level)
					}
				}
			}
		})
		mcpNote(tr(mcpLevelAbout[current]))
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
		mcpDisclosure("Permission details", "", &p.perm.details)
		if !p.perm.details {
			return
		}
		mcpNote(tr("The table describes access levels; tools must also be enabled under Capabilities. Insufficient permissions are rejected. Call safety controls confirmation separately and explains legacy temporary authorization."))
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
			row := func(name string, head bool, cell func(column int)) {
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Children(func() {
					tint := ink
					if head {
						tint = mutedInk
					}
					ui.Column().Basis(0).Grow(3).MinWidth(0).Children(func() {
						ui.Wrap(tr(name)).FontSize(12).LineHeight(18).Color(tint).FillWidth()
					})
					for column := range 3 {
						ui.Row().Basis(0).Grow(1).MinWidth(0).Justify(ui.Center).Children(func() { cell(column) })
					}
				})
			}
			row("Capability", true, func(column int) {
				ui.Text(levelName(mcpLevels[column])).FontSize(12).Color(mutedInk).Ellipsis()
			})
			for _, capability := range mcpCapabilityRows {
				ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
				row(capability.name, false, func(column int) {
					icon, tint, label := lucide.X, mutedInk.WithAlpha(0.6), "Blocked"
					if capability.allowed[column] {
						icon, tint, label = lucide.Check, success, "Allowed"
					}
					ui.Row().Hit(ui.ID(), tr(label)).Children(func() { ui.Icon(icon).Size(16, 16).Color(tint) })
				})
			}
		})
		mcpNote(tr("Every mode remains subject to the connection allowlist, connection read-only protection, production protection, and database-account permissions."))
	})
}

// mcpDisclosure is the summary line of a details element.
func mcpDisclosure(title, status string, open *bool) {
	line := ui.ButtonBase(tr(title)).Shrink(0).Gap(8).Items(ui.Center).Justify(ui.Start).Radius(4).Focus(focusLook())
	line.Children(func() {
		icon := lucide.ChevronRight
		if *open {
			icon = lucide.ChevronDown
		}
		ui.Icon(icon).Size(14, 14).Color(ink)
		ui.Text(tr(title)).FontSize(13).Weight(gfx.WeightSemibold).Color(ink)
		if status != "" {
			ui.Text(tr(status)).FontSize(12).Color(mutedInk)
		}
	})
	if line.Clicked() {
		*open = !*open
	}
}

// askTree reads the rows of the tree for the draft.
func (w *workspace) askTree() (*mcpTree, error) {
	p := &w.settings.mcp
	perm := &p.perm
	return perm.tree.ask(w.core, "tree", map[string]any{
		"policy": p.draft.sent(), "layout": w.mcpLayout(), "connections": p.connections,
		"expandedGroups": orEmpty(perm.openGroups), "expandedConnections": orEmpty(perm.openIDs),
		"query": perm.query, "exceptionsOnly": perm.exceptionsOnly, "scopeExceptions": []string{},
	})
}

func (w *workspace) mcpLayout() connectionLayout {
	layout := w.sidebar.groups.layout
	layout.Groups, layout.Order = orEmpty(layout.Groups), orEmpty(layout.Order)
	return layout
}

func (w *workspace) declareMCPTree() {
	p := &w.settings.mcp
	perm := &p.perm
	tree, err := w.askTree()
	mcpCard("", "", func() {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.Text(tr("Access control")).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Color(ink)
			mcpNote(tr("Set permissions for groups, connections and databases. Inherit uses the parent setting; Effective shows the resulting permission and its source."))
			ui.Wrap(trf("%d/%d connections visible · exceptions: %d groups, %d connections, %d databases", tree.Visible, tree.Total,
				tree.Exceptions.Groups, tree.Exceptions.Connections, tree.Exceptions.Databases)).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
		})
		custom := p.draft.customScope()
		scope := func() {
			for _, mode := range []bool{false, true} {
				label := "All connections"
				if mode {
					label = "Selected only"
				}
				choice, tint := ui.ButtonBase(tr(label)).Height(26).Shrink(0).PadX(10).Center().Radius(4).Focus(focusLook()).Disabled(!p.editable()), mutedInk
				if mode == custom {
					choice.Background(muted)
					tint = ink
				}
				choice.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
				if choice.Clicked() && mode != custom {
					p.setScope(mode)
				}
			}
		}
		ui.Row().FillWidth().Children(func() { // which keeps the choices as wide as their words
			ui.Row().Shrink(0).Pad(2).Gap(2).Radius(6).Border(1, hairline).Children(scope)
		})
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.TextField(&perm.query, tr("Search groups, connections or databases"), tr("Search groups, connections or databases")).
				Icon(lucide.Search).Basis(0).Grow(1).Height(32).FontSize(12)
			ui.Checkbox(&perm.exceptionsOnly, tr("Only show individual settings")).FontSize(12)
		})
		if err != nil {
			mcpNote(err.Error())
			return
		}
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
			ui.Row().FillWidth().Height(32).PadX(12).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.5)).Children(func() {
				head := func(label string, grow float32, middle bool) {
					cell := ui.Row().Basis(0).Grow(grow).MinWidth(0)
					if middle {
						cell.Justify(ui.Center)
					}
					cell.Children(func() {
						ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
					})
				}
				head("Resource", 42, false)
				head("Visible", 10, true)
				head("Permission", 20, false)
				head("Effective", 28, false)
			})
			for _, row := range tree.Rows {
				ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
				ui.Key(row.Key)
				w.declareMCPRow(row)
			}
			if len(tree.Rows) == 0 {
				text := "No connections yet"
				if perm.query != "" || perm.exceptionsOnly {
					text = "No matching resources"
				}
				ui.Row().FillWidth().Height(48).Center().Children(func() { ui.Text(tr(text)).FontSize(12).Color(mutedInk) })
			}
		})
		mcpNote(tr("Priority: database > connection > closest group > parent group > global default. Connection read-only protection, production protection and database credentials always apply on top."))
	})
}

// setScope shows all connections or only chosen ones, and keeps what was chosen.
func (p *mcpPage) setScope(custom bool) {
	perm := &p.perm
	if custom {
		p.draft.AllowedGroupIDs, p.draft.AllowedConnectionIDs = slices.Clone(perm.lastGroups), orEmpty(slices.Clone(perm.lastConnections))
		return
	}
	apply := func() {
		perm.lastGroups, perm.lastConnections = p.draft.AllowedGroupIDs, p.draft.AllowedConnectionIDs
		p.draft.AllowedGroupIDs, p.draft.AllowedConnectionIDs = []string{}, nil
	}
	if len(p.draft.AllowedGroupIDs) > 0 || len(p.draft.AllowedConnectionIDs) > 0 {
		p.confirm.ask(tr("Switching to all connections removes the current custom group and connection rules. Continue?"), apply)
		return
	}
	apply()
}

func toggleIn(list []string, id string) []string {
	if slices.Contains(list, id) {
		return slices.DeleteFunc(slices.Clone(list), func(other string) bool { return other == id })
	}
	return append(slices.Clone(list), id)
}

func (w *workspace) declareMCPRow(row mcpRow) {
	p := &w.settings.mcp
	perm := &p.perm
	partial := row.Type == "group" && !row.Visible && row.VisibleCount > 0
	shown := row.Visible || partial
	line := ui.Row().FillWidth().Height(40).PadX(12).Items(ui.Center)
	line.Children(func() {
		ui.Row().Basis(0).Grow(42).MinWidth(0).Gap(6).Items(ui.Center).PadSides(0, 8, 0, float32(row.Depth*16)).Children(func() {
			group := row.Type == "group" && row.Children > 0
			if group || row.Type == "connection" && row.Databases > 0 {
				opened := &perm.openIDs
				if group {
					opened = &perm.openGroups
				}
				icon := lucide.ChevronRight
				if slices.Contains(*opened, row.ID) {
					icon = lucide.ChevronDown
				}
				button := ui.ButtonBase(trf("Expand %s", row.Name)).Size(14, 14).Shrink(0).Radius(3).Focus(focusLook())
				button.Children(func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) })
				if button.Clicked() {
					*opened = toggleIn(*opened, row.ID)
				}
			} else {
				ui.Slot().Width(14).Shrink(0)
			}
			icon, name := lucide.Database, row.Database
			switch row.Type {
			case "group":
				icon, name = lucide.Folder, row.Name
			case "connection":
				icon, name = lucide.Server, row.Name
			}
			ui.Icon(icon).Size(14, 14).Shrink(0).Color(mutedInk)
			tint := ink
			if !shown {
				tint = mutedInk
			}
			text := ui.Text(name).FontSize(12).Color(tint).Ellipsis().MinWidth(0)
			if row.Type == "database" {
				text.Mono()
			} else {
				text.Weight(gfx.WeightMedium)
			}
			note := func(value string) { ui.Text(value).FontSize(10).Color(mutedInk).Shrink(0) }
			switch row.Type {
			case "group":
				note(trf("%d connections", row.Count))
			case "connection":
				ui.Text(row.DBType).FontSize(10).Mono().Color(mutedInk).Shrink(0)
				if row.Legacy {
					ui.Row().Hit(ui.ID(), tr("legacy")).Shrink(0).PadX(4).Radius(3).Border(1, hairline).
						Tooltip(tr("Saved by an older version: it can only narrow what the connection inherits. Choose a permission again to make it a regular setting.")).
						Children(func() { note(tr("legacy")) })
				}
			}
		})
		ui.Row().Basis(0).Grow(10).MinWidth(0).Justify(ui.Center).Children(func() {
			if row.Type == "database" {
				return
			}
			checked := !p.draft.customScope() || row.Selected || row.CoveredBy != ""
			locked := !p.draft.customScope() || row.CoveredBy != "" || !p.editable()
			label := trf("%s: visible", row.Name)
			if partial {
				checked = false
			}
			box := ui.ButtonBase(label).Size(14, 14).Shrink(0).Radius(3).Center().Border(1, nativeLine).Background(nativePaper).Focus(focusLook()).Disabled(locked)
			if checked || partial {
				box.Border(1, nativeFill).Background(nativeFill)
				if locked { // gray, as the browser shows a box that cannot be changed
					box.Border(1, nativeLine).Background(nativeLine)
				}
			}
			if row.CoveredBy != "" {
				box.Tooltip(tr("Visible through a selected parent group"))
			}
			box.Children(func() {
				switch {
				case partial:
					ui.Icon(lucide.Minus).Size(11, 11).Color(nativeMark)
				case checked:
					ui.Icon(lucide.Check).Size(11, 11).Color(nativeMark)
				}
			})
			if box.Clicked() {
				if row.Type == "group" {
					layout := w.mcpLayout()
					groups, connections := groupContents(&layout, row.ID)
					p.draft.setGroupVisible(row.ID, groups, connections, !checked)
				} else {
					p.draft.setConnectionVisible(row.ID, !checked)
				}
			}
		})
		ui.Row().Basis(0).Grow(20).MinWidth(0).PadSides(0, 8, 0, 0).Children(func() {
			if row.Type == "database" {
				ui.Text(levelName(row.Setting)).FontSize(12).Color(ink).Ellipsis()
				return
			}
			level := row.Setting
			field := ui.Select(&level, []mcpLevel{mcpInherit, mcpReadOnly, mcpSafeWrite, mcpFull}, levelName).
				Label(trf("%s: permission", row.Name)).FillWidth().Height(28).FontSize(12).Disabled(!p.editable() || !shown)
			if field.Changed() {
				w.setRowLevel(row, level)
			}
		})
		ui.Row().Basis(0).Grow(28).MinWidth(0).Gap(6).Items(ui.Center).Children(func() {
			switch {
			case partial:
				ui.Text(trf("Some connections visible (%d/%d)", row.VisibleCount, row.Count)).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			case !row.Visible:
				ui.Text(tr("Not visible to MCP")).FontSize(12).Color(mutedInk).Ellipsis()
			default:
				ui.Text(levelName(row.Effective)).FontSize(12).Weight(gfx.WeightMedium).Color(levelInk(row.Effective)).Shrink(0)
				ui.Text(row.Source.text()).FontSize(11).Color(mutedInk).Ellipsis().MinWidth(0)
			}
		})
	})
	if row.Type == "connection" && row.Visible {
		w.declareMCPRowExtras(row)
	}
}

func (w *workspace) setRowLevel(row mcpRow, level mcpLevel) {
	p := &w.settings.mcp
	var question string
	var apply func()
	switch row.Type {
	case "group":
		question = "Allow high-risk writes for this group? Connection read-only and production protections still apply."
		apply = func() { p.draft.setGroupLevel(row.ID, level) }
	default:
		question = "Full access allows table-wide changes, DDL, TRUNCATE, database clearing, and other high-risk operations. Enable it?"
		apply = func() { p.draft.setConnectionLevel(row.ID, row.PathIDs, level) }
	}
	if level == mcpFull {
		p.confirm.ask(tr(question), apply)
		return
	}
	apply()
}

// declareMCPRowExtras is the line under a connection: its databases, and the writing of
// Salesforce records.
func (w *workspace) declareMCPRowExtras(row mcpRow) {
	p := &w.settings.mcp
	databases := row.PluginID == "" && row.DBType != "nacos" && row.DBType != "consul"
	if !databases && row.DBType != "salesforce" {
		return
	}
	ui.Row().FillWidth().MinHeight(32).PadY(2).PadSides(0, 12, 0, float32(row.Depth*16+34)).Gap(12).Items(ui.Center).
		Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		note := func(text string) { ui.Text(text).FontSize(11).Color(mutedInk).Shrink(0) }
		if databases {
			note(tr("Databases"))
			switch row.Scope {
			case "none":
				note(tr("No databases"))
			case selectedDatabases:
				note(trf("Selected (%d)", row.Databases))
			default:
				note(tr("All databases"))
			}
			if rule, known := p.draft.connectionRule(row.ID); known && len(rule.DatabasePolicies) > 0 {
				note(trf("%d overrides", len(rule.DatabasePolicies)))
			}
			if enabled(sizedButton("Configure database access", outlineButton, nil, 26, 11), p.editable()).Clicked() {
				ui.After(func() { w.openMCPDatabases(row.ID, row.Name) })
			}
		}
		if row.DBType == "salesforce" {
			allowed := row.Salesforce
			if ui.Checkbox(&allowed, tr("Allow DML")).FontSize(11).Disabled(!p.editable() || row.Effective == mcpReadOnly).Changed() {
				if !p.draft.allowSalesforceDML(row.ID, row.PathIDs, allowed) {
					w.toaster.Show(tr("This connection is read-only, so Salesforce DML stays disabled. Choose a write-capable execution mode first."), "", ui.ToastDefault)
				}
			}
		}
	})
}

// declareSafety is the confirmation of high-risk calls.
func (p *mcpPage) declareSafety() {
	legacy := p.draft.CallConfirmation != "high_risk" && p.draft.PromptHighRiskSQL
	confirming := p.draft.CallConfirmation == "high_risk"
	status := "No additional confirmation"
	switch {
	case legacy:
		status = "Legacy temporary authorization"
	case confirming:
		status = "Confirm each high-risk call"
	}
	set := func(confirm bool) {
		p.draft.PromptHighRiskSQL, p.draft.CallConfirmation = false, "off"
		if confirm {
			p.draft.CallConfirmation = "high_risk"
		}
	}
	mcpCard("", "", func() {
		mcpDisclosure("Call safety", status, &p.perm.safety)
		if !p.perm.safety {
			return
		}
		if legacy {
			mcpNote(tr("Legacy behavior is preserved: data-write access can temporarily run some high-risk operations after confirmation; full access does not prompt. Switching policies rejects insufficient permissions and also confirms high-risk calls with full access."))
			ui.Flow().FillWidth().Gap(8).Children(func() {
				if enabled(textButton(tr("Use the new confirmation policy"), outlineButton, nil), p.editable()).Clicked() {
					set(true)
				}
				if enabled(textButton(tr("Disable legacy authorization"), ghostButton, nil), p.editable()).Clicked() {
					set(false)
				}
			})
			return
		}
		if ui.Checkbox(&confirming, tr("Request human confirmation before high-risk tool calls")).FontSize(12).Disabled(!p.editable()).Changed() {
			set(confirming)
		}
		mcpNote(tr("Applies to built-in and plugin calls identified as high-risk. Permissions are checked first; full access also follows this policy. Confirmation never grants additional access."))
		mcpNote(tr("Confirmation requires DBX desktop and approves only the current call. Unavailable, denied or timed-out confirmations do not execute. Read-only and production protections always apply. Click Apply to save changes."))
	})
}
