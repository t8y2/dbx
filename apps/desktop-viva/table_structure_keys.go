package main

import (
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// foreignKeyDraft is a foreign key as it shall be. Several columns are written with commas
// between them.
type foreignKeyDraft struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Column    string          `json:"column"`
	RefSchema string          `json:"refSchema"`
	RefTable  string          `json:"refTable"`
	RefColumn string          `json:"refColumn"`
	OnUpdate  string          `json:"onUpdate"`
	OnDelete  string          `json:"onDelete"`
	Original  json.RawMessage `json:"original,omitempty"`
	Dropped   bool            `json:"markedForDrop"`
	// State is that of a key of Oracle, once it is new or was read, and Read what it was.
	State *keyState  `json:"oracleState,omitempty"`
	Read  *oracleKey `json:"oracleOriginal,omitempty"`

	number int
}

var (
	notInKeyName  = regexp.MustCompile(`[^a-zA-Z0-9_]+`)
	severalScores = regexp.MustCompile(`_+`)
)

// freeKeyName is the name a new foreign key of a table begins with.
func freeKeyName(table string, taken []string) string {
	base := strings.Trim(severalScores.ReplaceAllString(notInKeyName.ReplaceAllString("fk_"+table+"_column", "_"), "_"), "_")
	name := base
	for i := 2; slices.Contains(taken, strings.ToLower(name)); i++ {
		name = base + "_" + strconv.Itoa(i)
	}
	return name
}

func (s *tableStructure) addForeignKey() {
	var taken []string
	for _, key := range s.foreignKeys {
		taken = append(taken, strings.ToLower(strings.TrimSpace(key.Name)))
	}
	key := &foreignKeyDraft{Name: freeKeyName(s.page.object.Name, taken), number: s.number()}
	key.ID = "new:" + strconv.Itoa(key.number)
	if s.page.tab.databaseType() == "oracle" {
		state := newKeyState
		key.State = &state
	}
	s.foreignKeys = append(s.foreignKeys, key)
}

func (s *tableStructure) declareForeignKeys() {
	if len(s.foreignKeys) == 0 {
		ui.Row().FillWidth().PadY(40).Justify(ui.Center).Children(func() { ui.Text(tr("No records")).FontSize(14).Color(mutedInk) })
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().PadX(6).PadBottom(6).Gap(6).Children(func() {
			for _, key := range s.foreignKeys {
				ui.KeyInt(key.number)
				s.declareForeignKey(key)
			}
		})
	})
}

func (s *tableStructure) declareForeignKey(key *foreignKeyDraft) {
	enabled := !key.Dropped && !s.saving && s.limits().foreignKeys
	oracle := s.page.tab.databaseType() == "oracle"
	closed := oracle && key.State == nil // a key of Oracle is read before it is changed
	enabled = enabled && !closed
	card := ui.Column().FillWidth().Pad(6).Gap(6).Radius(6).Border(1, hairline)
	if key.Dropped {
		card.Background(danger.WithAlpha(0.05)).Opacity(0.6)
	}
	card.Children(func() {
		ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
			for _, part := range []struct {
				text  *string
				label string
				share float32
			}{
				{&key.Name, trIn("structureEditor.foreignKeyName", "Foreign key"), 1.25}, {&key.Column, "Column", 1.25}, {&key.RefTable, "Ref table", 1.25},
				{&key.RefColumn, "Ref column", 1}, {&key.RefSchema, "Ref schema", 1},
			} {
				ui.Row().Basis(0).Grow(part.share).Children(func() {
					structureField(part.text, part.label, part.label, enabled).Border(1, hairline)
				})
			}
			label, icon := "Drop", lucide.Trash2
			switch {
			case key.Original == nil:
				label, icon = "Remove", lucide.X
			case key.Dropped:
				label = trIn("structureEditor.restore", "Restore")
			}
			if closed && s.rowCommand("Edit", lucide.Pencil).Disabled(s.oracle.opening || s.saving).Clicked() {
				ui.After(func() { s.openKey(key) })
			}
			if s.limits().foreignKeys {
				drop := s.rowCommand(label, icon).Disabled(closed || s.saving)
				if closed {
					drop.Opacity(0.5)
				}
				if drop.Clicked() {
					ui.After(func() { s.dropForeignKey(key) })
				}
			}
		})
		if oracle && key.State != nil {
			s.declareKeyState(key.State, enabled)
		}
		ui.Row().Gap(6).Children(func() {
			s.declareRule(key, "delete", "On delete", &key.OnDelete, enabled)
			if !oracle { // which has no rule for it
				s.declareRule(key, "update", "On update", &key.OnUpdate, enabled)
			}
		})
		to := key.RefTable + "." + key.RefColumn
		if key.RefSchema != "" {
			to = key.RefSchema + "." + to
		}
		ui.Text(key.Column + " -> " + to).FontSize(11).Mono().Color(mutedInk).Ellipsis()
	})
}

func (s *tableStructure) dropForeignKey(key *foreignKeyDraft) {
	if key.Original == nil {
		s.foreignKeys = slices.DeleteFunc(s.foreignKeys, func(other *foreignKeyDraft) bool { return other == key })
		return
	}
	key.Dropped = !key.Dropped
}

// keyRules are what happens to the rows when the row they refer to goes or changes.
var keyRules = []string{"", "CASCADE", "SET NULL", "RESTRICT", "NO ACTION"}

func (s *tableStructure) declareRule(key *foreignKeyDraft, name, label string, rule *string, enabled bool) {
	words := func(rule string) string {
		if rule == "" {
			return tr("Default")
		}
		return rule
	}
	ui.Row().Width(268).Gap(8).Items(ui.Center).Children(func() {
		ui.Text(tr(label)).FontSize(11).Color(mutedInk).Width(56).Shrink(0)
		ui.Row().Width(130).Radius(6).Border(1, hairline).Children(func() {
			s.structureChoice(name+strconv.Itoa(key.number), label, words(*rule), "", 1, ink, enabled, ui.PopoverSpec{Width: 140, Align: ui.Start, Padding: 4}, func() {
				for i, option := range keyRules {
					if option == "RESTRICT" && (s.limits().noRestrict || s.page.tab.databaseType() == "oracle") {
						continue
					}
					ui.KeyInt(i)
					if s.lists.listItem(words(tr(option)), ink, option == *rule) {
						*rule = option
					}
				}
			})
		})
	})
}
