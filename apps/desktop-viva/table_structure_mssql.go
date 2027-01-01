package main

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// What only SQL Server has in the structure of a table.

var mssqlIndexTypes = []string{"NONCLUSTERED", "CLUSTERED", "COLUMNSTORE", "NONCLUSTERED COLUMNSTORE", "XML", "SPATIAL"}

var mssqlPresets = append(slices.Clone(defaultPresets[:4]), [2]string{"GETDATE()", "datetime"}, [2]string{"GETUTCDATE()", "datetime"}, defaultPresets[4], [2]string{"NEWID()", "uuid"})

func (l *structureLimits) triggerTimings() []string {
	if l.timings != nil {
		return l.timings
	}
	return []string{"BEFORE", "AFTER"}
}

// computedColumn is how a column is computed. Without an expression and a storage it is
// not computed any more.
type computedColumn struct {
	Expression string `json:"expression"`
	Storage    string `json:"storage,omitempty"`
}

const (
	computedStored = "PERSISTED"
	computedLater  = "VIRTUAL"
)

func (c *columnDraft) computed() (how computedColumn, on bool) {
	if len(c.Extra.Generated) == 0 || json.Unmarshal(c.Extra.Generated, &how) != nil {
		return how, false
	}
	return how, how.Expression != "" || how.Storage != ""
}

func (c *columnDraft) setComputed(how *computedColumn) {
	if how == nil {
		c.Extra.Generated = nil
		if c.wasComputed() {
			c.Extra.Generated, _ = json.Marshal(computedColumn{}) // which takes it away
		}
		return
	}
	c.Extra.Generated, _ = json.Marshal(how)
	if how.Storage != computedStored { // only a stored value can be a key or be told never to be empty
		c.Nullable, c.Key = true, false
	}
}

var computedBefore = regexp.MustCompile(`(?i)"extra":"(?:computed|as\s*\()`)

func (c *columnDraft) wasComputed() bool { return computedBefore.Match(c.Original) }

var mssqlCounting = regexp.MustCompile(`(?i)^(?:tinyint|smallint|int|integer|bigint|(?:numeric|decimal)\s*(?:\(\s*\d+\s*(?:,\s*0\s*)?\))?)$`)

// declareMssqlExtra is what the server fills a column with: numbers that count up, or what
// an expression gives.
func (s *tableStructure) declareMssqlExtra(c *columnDraft, name string, enabled bool) {
	how, computed := c.computed()
	if !computed {
		s.declareCounting(c, enabled, mssqlCounting)
	}
	if c.counts() {
		return
	}
	if on := computed; structureCheck(&on, trIn("structureEditor.computedColumn", "Computed"), enabled) {
		if on {
			c.setComputed(&computedColumn{Storage: computedLater})
			s.lists.open = name // for its expression
		} else {
			c.setComputed(nil)
		}
		ui.Canvas().RequestFrame()
		return
	}
	if !computed {
		ui.Text(trIn("structureEditor.computedColumn", "Computed")).FontSize(11).Color(faint(ink, enabled)).Shrink(0)
		return
	}
	shown := tr("Set formula")
	if how.Expression != "" {
		shown = strings.TrimSpace("AS (" + how.Expression + ") " + strings.TrimPrefix(how.Storage, computedLater))
	}
	ui.Text(shown).FontSize(11).Mono().Color(mutedInk).Basis(0).Grow(1).MinWidth(0).Ellipsis().EllipsisTooltip(true)
	button := structureIcon(tr("Computed expression"), lucide.Pencil, enabled)
	s.lists.declareList(button, name, ui.PopoverSpec{Width: 420, Align: ui.End, Padding: 10}, func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			ui.Text(tr("Computed expression")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			expression := how.Expression
			if ui.TextArea(&expression, tr("Computed expression"), tr("e.g. QTY * PRICE or ([ColA] + [ColB])")).FillWidth().Height(96).FontSize(11).Mono().AutoFocus().Changed() {
				how.Expression = expression
				c.setComputed(&how)
			}
			stored := how.Storage == computedStored
			if structureNamedCheck(&stored, "Store physically", enabled) {
				if how.Storage = computedLater; stored {
					how.Storage = computedStored
				}
				c.setComputed(&how)
			}
			mqHint(tr("Enabling PERSISTED physically stores computed values on disk, allowing NOT NULL and indexes; the expression must be deterministic."))
		})
	})
}

// structureNamedCheck is a check box with its name beside it.
func structureNamedCheck(on *bool, label string, enabled bool) (changed bool) {
	ui.Row().Gap(6).Items(ui.Center).Children(func() {
		changed = structureCheck(on, label, enabled)
		ui.Text(tr(label)).FontSize(11).Color(faint(ink, enabled))
	})
	return changed
}
