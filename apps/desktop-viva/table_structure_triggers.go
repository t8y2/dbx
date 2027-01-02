package main

import (
	"encoding/json"
	"slices"
	"strconv"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// triggerDraft is a trigger as it shall be.
type triggerDraft struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Timing    string          `json:"timing"`
	Event     string          `json:"event"`
	Statement string          `json:"statement"`
	Original  json.RawMessage `json:"original,omitempty"`
	Dropped   bool            `json:"markedForDrop"`
	// Enabled is told for the databases that can switch a trigger off.
	Enabled *bool `json:"enabled,omitempty"`
	oracleTrigger

	number int
}

func (s *tableStructure) addTrigger() {
	trigger := &triggerDraft{Timing: s.limits().triggerTimings()[0], Event: "INSERT", Statement: "BEGIN\n  \nEND", number: s.number()}
	if s.page.tab.databaseType() == "sqlserver" {
		trigger.Statement = "BEGIN\n  SET NOCOUNT ON;\nEND" // or the client is told of rows it did not change
	}
	trigger.ID = "new:" + strconv.Itoa(trigger.number)
	s.startOracleTrigger(trigger)
	s.triggers = append(s.triggers, trigger)
	s.focus = trigger.number
}

func (s *tableStructure) dropTrigger(trigger *triggerDraft) {
	if trigger.Original == nil {
		s.triggers = slices.DeleteFunc(s.triggers, func(other *triggerDraft) bool { return other == trigger })
		return
	}
	trigger.Dropped = !trigger.Dropped
}

func (s *tableStructure) declareTriggers() {
	s.readTriggers()
	if len(s.triggers) == 0 {
		ui.Row().FillWidth().PadY(40).Justify(ui.Center).Children(func() { ui.Text(tr("No records")).FontSize(14).Color(mutedInk) })
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().PadX(6).PadBottom(6).Gap(6).Children(func() {
			for _, trigger := range s.triggers {
				ui.KeyInt(trigger.number)
				s.declareTrigger(trigger)
			}
		})
	})
}

func (s *tableStructure) declareTrigger(trigger *triggerDraft) {
	enabled := !trigger.Dropped && !s.saving
	oracle := s.page.tab.databaseType() == "oracle"
	// A trigger of Oracle that the form cannot write is changed in its source.
	writes := enabled && (!oracle || trigger.Original == nil || trigger.editable)
	card := ui.Column().FillWidth().Pad(6).Gap(6).Radius(6).Border(1, hairline)
	if trigger.Dropped {
		card.Background(danger.WithAlpha(0.05)).Opacity(0.6)
	}
	card.Children(func() {
		ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
			name := structureField(&trigger.Name, trIn("structureEditor.triggerName", "Trigger"), trIn("structureEditor.triggerName", "Trigger"), writes).Mono().Border(1, hairline)
			if s.focus == trigger.number {
				s.focus = 0
				ui.Canvas().RequestFocus(name.N().ID)
			}
			if oracle { // which has more timings and events than a list would take
				for i, field := range []struct {
					label string
					text  *string
				}{{"Timing", &trigger.Timing}, {"Event", &trigger.Event}} {
					ui.KeyInt(i)
					ui.Row().Width(144).Shrink(0).Children(func() {
						structureField(field.text, field.label, field.label, writes).Border(1, hairline)
					})
				}
				s.declareOracleTriggerTools(trigger, enabled)
			}
			for _, choice := range []struct {
				label   string
				text    *string
				options []string
			}{{"Timing", &trigger.Timing, s.limits().triggerTimings()}, {"Event", &trigger.Event, []string{"INSERT", "UPDATE", "DELETE"}}} {
				if oracle {
					break
				}
				ui.Row().Width(96).Shrink(0).Radius(6).Border(1, hairline).Children(func() {
					s.structureChoice(choice.label+strconv.Itoa(trigger.number), choice.label, *choice.text, "", 1, ink, enabled, ui.PopoverSpec{Width: 130, Align: ui.Start, Padding: 4}, func() {
						for i, option := range choice.options {
							ui.KeyInt(i)
							if s.lists.listItem(tr(option), ink, option == *choice.text) {
								*choice.text = option
							}
						}
					})
				})
			}
			label, icon := "Drop", lucide.Trash2
			switch {
			case trigger.Original == nil:
				label, icon = "Remove", lucide.X
			case trigger.Dropped:
				label = trIn("structureEditor.restore", "Restore")
			}
			if s.rowCommand(label, icon).Clicked() {
				ui.After(func() { s.dropTrigger(trigger) })
			}
		})
		ui.Text(tr("Trigger statement")).FontSize(11).Color(mutedInk)
		ui.TextArea(&trigger.Statement, tr("Trigger statement"), "").FillWidth().Height(150).FontSize(12).Mono().Disabled(!writes)
	})
}
