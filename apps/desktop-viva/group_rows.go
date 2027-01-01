package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var badgeFill, badgeEdge = gfx.RGBA(251, 44, 54, 0.1), gfx.RGBA(251, 44, 54, 0.4)

// declareGroupLabel is the name of a group and how many of its connections are open,
// or the field that renames it.
func (s *sidebar) declareGroupLabel(n *treeNode) {
	if s.groups.renaming == n {
		s.declareRename()
		return
	}
	weight, color, found := float32(gfx.WeightMedium), sidebarInk, foundInk
	if n == s.selected {
		weight, color, found = gfx.WeightSemibold, selectedLabel, foundSelected
	}
	ui.Text(n.label).FontSize(treeFontSize).Color(color).Weight(weight).Ellipsis().Shrink(1).MinWidth(0).PadBottom(2).Highlight(s.search.mark(n.label), found)
	if prefs.GroupCounts {
		ids := s.groups.layout.connections(n.group)
		open := 0
		for _, root := range s.contents.roots {
			if slices.Contains(ids, root.at.ConnectionID) && s.connected(root) {
				open++
			}
		}
		ui.Part("count")
		about := trf("Connected %d of %d", open, len(ids))
		ui.Row().Shrink(0).Gap(8).Items(ui.Center).Hit(ui.ID(), tr(about)).Tooltip(tr(about)).Children(func() {
			ui.Slot().Width(1).Height(12).Background(hairline)
			ui.Text(fmt.Sprintf("%d/%d", open, len(ids))).FontSize(12.6).Color(mutedInk)
		})
	}
	if slices.Contains(s.groups.pins, n.group) {
		ui.Slot().Size(12, 12).Shrink(0).Draw(func(d *ui.DrawContext) {
			d.Canvas.DrawIcon(lucide.PinBody, d.Rect, primaryInk)
			d.Canvas.DrawIcon(lucide.Pin, d.Rect, primaryInk)
		})
	}
	ui.Spacer()
	s.declarePick(n)
}

func (s *sidebar) declareRename() {
	g := &s.groups
	n := g.renaming
	ui.Key("rename group")
	field := ui.TextFieldBase(&g.name, tr("Group name"), "", ui.SelectAllOnFocus()).AutoFocus().Basis(0).Grow(1).MinWidth(0).Height(23).
		PadX(5).MarginRight(23).FontSize(treeFontSize).Radius(4).Border(1, primaryInk.WithAlpha(0.5)).
		OnKey(func(event gfx.KeyEvent) gfx.EventResult {
			if event.Key != gfx.KeyEscape || event.Release {
				return gfx.EventResult{}
			}
			g.renaming, g.returning = nil, n
			return gfx.EventResult{Handled: true, Repaint: true}
		})
	focused := ui.Canvas().Focused() == field.N().ID
	switch {
	case field.Submitted():
		s.finishRename(true)
		g.returning = n
		ui.Canvas().RequestFrame()
	case g.nameID != (gfx.ID{}) && !focused:
		s.finishRename(true)
		ui.Canvas().RequestFrame()
	case focused:
		g.nameID = field.N().ID
	}
}

// production reports whether what is in a database is in production, and with which
// scope the user is told in the sidebar.
func (c *connection) production(database string) (active bool, scope string) {
	active = c.Production
	name := productionName(database)
	for marked := range strings.SplitSeq(c.ProductionDatabases, "\n") {
		active = active || name != "" && productionName(marked) == name
	}
	return active, firstText(c.BadgeScope, "database")
}

func productionName(database string) string {
	return strings.ToLower(strings.TrimRight(strings.TrimLeft(strings.TrimSpace(database), "`\"["), "`\"]"))
}

// marksProduction reports whether a row says that it is in production, as
// sidebarProductionBadge.ts.
func (s *sidebar) marksProduction(n *treeNode) bool {
	c := s.workspace.connection(n.at.ConnectionID)
	if c == nil {
		return false
	}
	database := n.at.Database
	if n.kind == namespaceNode {
		database = publicNamespace(database)
	}
	active, scope := c.production(database)
	switch n.kind {
	case connectionNode:
		return active || scope == "connection" && c.ProductionDatabases != ""
	case databaseNode, schemaNode, namespaceNode:
		return active && scope != "connection"
	case objectNode, extensionNode, eventTriggerNode:
		return active && scope == "table"
	}
	return false
}

func productionBadge() {
	ui.Part("production")
	ui.Row().Height(20).PadX(7).Gap(4).Items(ui.Center).Shrink(0).Radius(4).Background(badgeFill).Border(1, badgeEdge).
		Hit(ui.ID(), tr("Production safeguards")).Tooltip(tr("Production safeguards")).Children(func() {
		ui.Icon(lucide.ShieldAlert).Size(12, 12).Color(productionInk)
		ui.Text(tr("PROD")).FontSize(10).Mono().Weight(gfx.WeightSemibold).Color(productionInk)
	})
}

// productionMark is the badge where there is no room for its word.
func productionMark() {
	ui.Part("production")
	ui.Row().Size(16, 16).Shrink(0).Items(ui.Center).Justify(ui.Center).Hit(ui.ID(), tr("Production safeguards")).Tooltip(tr("Production safeguards")).Children(func() {
		ui.Icon(lucide.ShieldAlert).Size(12, 12).Color(productionInk)
	})
}

// declareMarks are the badges at the end of a row.
func (s *sidebar) declareMarks(n *treeNode) {
	marked := s.marksProduction(n)
	switch {
	case !marked:
	case n.kind == connectionNode:
		productionBadge()
	case n.kind != databaseNode && n.kind != schemaNode:
		productionMark()
	}
	if c := s.workspace.connection(n.at.ConnectionID); n.kind == connectionNode && c != nil && (c.ReadOnly || c.Decoded) {
		s.workspace.declareLock(c.ID)
	}
}
