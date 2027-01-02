package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// Oracle keeps a state of each foreign key and constraint, and its statements are made and
// run by the web client's code, which asks the catalogue first; see oracle.rs.

// keyState is the state of a foreign key or a constraint.
type keyState struct {
	Enabled           bool `json:"enabled"`
	Validated         bool `json:"validated"`
	Deferrable        bool `json:"deferrable"`
	InitiallyDeferred bool `json:"initiallyDeferred"`
	Rely              bool `json:"rely"`
}

var newKeyState = keyState{Enabled: true, Validated: true}

// fit takes back what cannot be together.
func (s *keyState) fit() {
	s.InitiallyDeferred = s.InitiallyDeferred && s.Deferrable
	s.Rely = s.Rely && !s.Validated
}

// oracleKey is a foreign key as the web client's code takes it.
type oracleKey struct {
	Name       string   `json:"name"`
	Columns    []string `json:"columns"`
	RefSchema  string   `json:"refSchema"`
	RefTable   string   `json:"refTable"`
	RefColumns []string `json:"refColumns"`
	OnDelete   string   `json:"onDelete"`
	State      keyState `json:"state"`
}

type oracleKeyChange struct {
	Original *oracleKey `json:"original"`
	Target   *oracleKey `json:"target"`
}

func (key *foreignKeyDraft) oracle() *oracleKey {
	return &oracleKey{key.Name, splitNames(key.Column), key.RefSchema, key.RefTable, splitNames(key.RefColumn), cmp.Or(key.OnDelete, "NO ACTION"), *key.State}
}

// oracleKeyChanges are the foreign keys that are new, and those the user opened and
// changed.
func oracleKeyChanges(keys []*foreignKeyDraft) []oracleKeyChange {
	var changes []oracleKeyChange
	for _, key := range keys {
		switch {
		case key.State == nil: // it was not opened
		case key.Original == nil:
			changes = append(changes, oracleKeyChange{nil, key.oracle()})
		case key.Dropped:
			changes = append(changes, oracleKeyChange{key.Read, nil})
		case !reflect.DeepEqual(key.oracle(), key.Read):
			changes = append(changes, oracleKeyChange{key.Read, key.oracle()})
		}
	}
	return changes
}

// oracleConstraint is a constraint of a table, with what of it can be changed.
type oracleConstraint struct {
	tableConstraint
	Editable json.RawMessage `json:"editable"` // kept as it came, which the core compares with
}

// constraintDraft is the change of one constraint, which is applied by itself.
type constraintDraft struct {
	read             json.RawMessage // what it was, or nil for a new one
	kind             string          // check or unique
	name, expression string
	columns          []string // of UNIQUE
	state            keyState
	dropped          bool
	// policy is what becomes of the index of a UNIQUE constraint: keep or drop. A new one
	// has none until it is chosen, as in the web client.
	policy string
}

func draftOf(read json.RawMessage) *constraintDraft {
	var was struct {
		Kind       string `json:"kind"`
		Definition struct {
			Name       string   `json:"name"`
			Expression string   `json:"expression"`
			Columns    []string `json:"columns"`
			State      keyState `json:"state"`
		} `json:"definition"`
	}
	_ = json.Unmarshal(read, &was) // it was written as one
	d := was.Definition
	return &constraintDraft{read: read, kind: was.Kind, name: d.Name, expression: d.Expression, columns: d.Columns, state: d.State, policy: "keep"}
}

// constraintEdit is what web-oracle.ts makes a change of.
type constraintEdit struct {
	Original   json.RawMessage `json:"original"`
	Kind       string          `json:"kind"`
	Name       string          `json:"name"`
	Expression string          `json:"expression"`
	Columns    []string        `json:"columns"`
	State      keyState        `json:"state"`
	Dropped    bool            `json:"dropped"`
	Policy     string          `json:"policy,omitempty"`
}

// edit is what the core is asked for, or nil while nothing differs.
func (d *constraintDraft) edit() *constraintEdit {
	if d == nil {
		return nil
	}
	if d.read != nil && !d.dropped {
		was := draftOf(d.read)
		if was.name == d.name && was.expression == d.expression && slices.Equal(was.columns, d.columns) && was.state == d.state {
			return nil
		}
	}
	return &constraintEdit{d.read, d.kind, d.name, d.expression, append([]string{}, d.columns...), d.state, d.dropped, d.policy}
}

// oracleParts is what of a structure only Oracle has.
type oracleParts struct {
	constraints []oracleConstraint
	asked, read bool // for the constraints
	constraint  *constraintDraft
	opening     bool // a foreign key
	triggers    bool // their sources were asked for
}

// oracleTrigger is what the web client's code keeps with a trigger of Oracle.
type oracleTrigger struct {
	OracleExact      *triggerOwner `json:"oracleExact,omitempty"`
	LoadedSource     *string       `json:"loadedOracleSource,omitempty"`
	LoadedStructured *bool         `json:"loadedOracleStructured,omitempty"`

	editable bool // the form can write it
}

type triggerOwner struct {
	Owner      string `json:"owner"`
	ParentType string `json:"parentType"`
}

func (s *tableStructure) schema() string { return cmp.Or(s.page.object.Schema, s.page.object.Database) }

func (s *tableStructure) startOracleTrigger(trigger *triggerDraft) {
	if s.page.tab.databaseType() != "oracle" {
		return
	}
	enabled := true
	trigger.Enabled, trigger.OracleExact = &enabled, &triggerOwner{s.schema(), "TABLE"}
	trigger.Timing, trigger.Statement = "BEFORE EACH ROW", "BEGIN\n  NULL;\nEND"
}

// readTriggers reads the sources of the triggers once they are shown, which a change of
// one is compared with.
func (s *tableStructure) readTriggers() {
	if s.page.tab.databaseType() != "oracle" || s.oracle.triggers {
		return
	}
	s.oracle.triggers = true
	if !slices.ContainsFunc(s.triggers, func(trigger *triggerDraft) bool { return trigger.Original != nil }) {
		return
	}
	w, object, was := s.page.tab.workspace, s.page.object, s.was
	w.background.run(func() func() {
		var sources []struct {
			Name       string  `json:"name"`
			Owner      string  `json:"owner"`
			Source     *string `json:"source"`
			Structured bool    `json:"structured"`
			Editable   bool    `json:"editable"`
		}
		err := w.core.call("oracle.read", struct {
			objectRequest
			What string `json:"what"`
		}{object, "triggerSources"}, &sources)
		return func() {
			if s.was != was {
				return
			}
			if err != nil {
				s.problem = err.Error()
				return
			}
			for _, trigger := range s.triggers {
				for _, source := range sources {
					if trigger.Original != nil && source.Name == trigger.Name && source.Owner != "" {
						trigger.OracleExact = &triggerOwner{source.Owner, "TABLE"}
						trigger.LoadedSource, trigger.LoadedStructured, trigger.editable = source.Source, &source.Structured, source.Editable
					}
				}
			}
		}
	})
}

// declareOracleTriggerTools switches a trigger off and on, and opens its source.
func (s *tableStructure) declareOracleTriggerTools(trigger *triggerDraft, enabled bool) {
	if trigger.Enabled != nil {
		label := "Disabled"
		if *trigger.Enabled {
			label = "Enabled"
		}
		toggle := ui.ButtonBase(tr(label)).Height(structureControl).Shrink(0).PadX(8).Radius(6).Border(1, hairline).Center().Disabled(!enabled)
		toggle.Children(func() { ui.Text(tr(label)).FontSize(11).Weight(gfx.WeightMedium).Color(faint(ink, enabled)) })
		if toggle.Clicked() {
			next := !*trigger.Enabled
			trigger.Enabled = &next
		}
	}
	if trigger.Original != nil && s.rowCommand("Edit full source", lucide.FileCode).Clicked() {
		ui.After(func() { s.openTriggerSource(trigger) })
	}
}

func (s *tableStructure) openTriggerSource(trigger *triggerDraft) {
	object := s.page.object
	source := objectRequest{target: object.target, Name: trigger.Name, Kind: triggerKind}
	if trigger.OracleExact != nil {
		source.Schema = trigger.OracleExact.Owner
	}
	s.page.tab.workspace.openSource(source, trigger.Name)
}

// triggersChanged reports whether a trigger is new, goes, or differs from what it was.
func (s *tableStructure) triggersChanged() bool {
	return slices.ContainsFunc(s.triggers, func(trigger *triggerDraft) bool {
		var was struct {
			Name      string `json:"name"`
			Timing    string `json:"timing"`
			Event     string `json:"event"`
			Statement string `json:"statement"`
			Enabled   *bool  `json:"enabled"`
		}
		if trigger.Original == nil || trigger.Dropped || json.Unmarshal(trigger.Original, &was) != nil {
			return true
		}
		return trigger.Name != was.Name || trigger.Timing != was.Timing || trigger.Event != was.Event ||
			strings.TrimSpace(trigger.Statement) != strings.TrimSpace(was.Statement) ||
			trigger.Enabled != nil && was.Enabled != nil && *trigger.Enabled != *was.Enabled
	})
}

// oracleRequest is the parameters of oracle.plan, or nil when the drafts need none of it.
type oracleRequest struct {
	Draft       json.RawMessage   `json:"draft"`
	ForeignKeys []oracleKeyChange `json:"foreignKeys,omitempty"`
	Constraint  *constraintEdit   `json:"constraint,omitempty"`
	// Triggers are all of them, with what the core's drafts do not keep.
	Triggers []*triggerDraft `json:"triggers,omitempty"`
}

func (s *tableStructure) oracleRequest(draft string) *oracleRequest {
	if s.page.tab.databaseType() != "oracle" {
		return nil
	}
	request := &oracleRequest{Draft: json.RawMessage(draft), ForeignKeys: oracleKeyChanges(s.foreignKeys), Constraint: s.oracle.constraint.edit()}
	if request.ForeignKeys == nil && request.Constraint == nil && s.triggersChanged() {
		request.Triggers = s.triggers
	}
	if request.ForeignKeys == nil && request.Constraint == nil && request.Triggers == nil {
		return nil
	}
	return request
}

// oraclePlan is a plan of the web client's code, which runs it as well.
type oraclePlan struct {
	action     string
	plan       json.RawMessage
	statements []string
}

func (core *coreSession) planOracle(request *oracleRequest) (changePlan, error) {
	var reply struct {
		Plan       json.RawMessage `json:"plan"`
		Statements []string        `json:"statements"`
	}
	err := core.call("oracle.plan", request, &reply)
	action := "applyForeignKeys"
	switch {
	case request.Constraint != nil:
		action = "applyConstraint"
	case request.Triggers != nil:
		action = "applyTriggers"
	}
	return changePlan{Statements: reply.Statements, oracle: &oraclePlan{action, reply.Plan, reply.Statements}}, err
}

// applyOracle runs a plan, and tells how far it came when it did not come to the end.
func (core *coreSession) applyOracle(object objectRequest, plan *oraclePlan, creating bool) error {
	var outcome *struct {
		Steps []struct {
			SQL   string `json:"sql"`
			State string `json:"state"`
			Error string `json:"error"`
			// Failed is set for a step that was run and is not as it should be.
			Failed bool `json:"failed"`
		} `json:"steps"`
		ReadbackError string   `json:"readbackError"`
		RecoverySQL   []string `json:"recoverySql"`
	}
	err := core.call("oracle.apply", struct {
		objectRequest
		Action     string          `json:"action"`
		Plan       json.RawMessage `json:"plan"`
		Statements []string        `json:"statements"`
		Creating   bool            `json:"creating"`
	}{object, plan.action, plan.plan, plan.statements, creating}, &outcome)
	if err != nil || outcome == nil {
		return err
	}
	failed := outcome.ReadbackError != ""
	var told []string
	for i, step := range outcome.Steps {
		failed = failed || step.State != "committed" || step.Failed
		state := map[string]string{"committed": "Committed", "rejected": "Rejected", "unknown": "Outcome unknown", "notExecuted": "Not executed"}[step.State]
		told = append(told, strings.TrimSpace(strconv.Itoa(i+1)+". "+tr(state)+"\n"+step.SQL+"\n"+step.Error))
	}
	if !failed {
		return nil
	}
	if outcome.ReadbackError != "" {
		told = append(told, outcome.ReadbackError)
	}
	return errors.New(strings.Join(append(told, outcome.RecoverySQL...), "\n\n"))
}

// openKey reads what a foreign key is, which its editing needs.
func (s *tableStructure) openKey(key *foreignKeyDraft) {
	s.oracle.opening = true
	w, object, was := s.page.tab.workspace, s.page.object, s.was
	w.background.run(func() func() {
		var keys []oracleKey
		err := w.core.call("oracle.read", struct {
			objectRequest
			What string `json:"what"`
		}{object, "foreignKeys"}, &keys)
		return func() {
			s.oracle.opening = false
			if s.was != was {
				return // the table was read again since
			}
			i := slices.IndexFunc(keys, func(read oracleKey) bool { return read.Name == key.Name })
			switch {
			case err != nil:
				s.problem = err.Error()
			case i < 0:
				s.problem = tr("Required metadata is incomplete. Refresh the table definition.")
			default:
				read := keys[i]
				key.Read = &read
				state := read.State
				key.State, key.Column, key.RefColumn = &state, strings.Join(read.Columns, ", "), strings.Join(read.RefColumns, ", ")
				key.RefSchema, key.RefTable, key.OnDelete = read.RefSchema, read.RefTable, read.OnDelete
			}
		}
	})
}

// declareKeyState is the switches of a foreign key of Oracle.
func (s *tableStructure) declareKeyState(state *keyState, enabled bool) {
	ui.Flow().FillWidth().Gap(12).Items(ui.Center).Children(func() {
		for i, option := range []struct {
			label string
			value *bool
			able  bool
		}{
			{"Enabled", &state.Enabled, true},
			{"Validated", &state.Validated, true},
			{"DEFERRABLE", &state.Deferrable, true},
			{"INITIALLY DEFERRED", &state.InitiallyDeferred, state.Deferrable},
			{"RELY", &state.Rely, !state.Validated},
		} {
			ui.KeyInt(i)
			ui.Checkbox(option.value, tr(option.label)).FontSize(11).Gap(4).Disabled(!enabled || !option.able)
		}
	})
	state.fit()
}

// readConstraints reads the constraints once they are shown.
func (s *tableStructure) readConstraints() {
	if s.oracle.asked {
		return
	}
	s.oracle.asked = true
	w, object, was := s.page.tab.workspace, s.page.object, s.was
	w.background.run(func() func() {
		var constraints []oracleConstraint
		err := w.core.call("oracle.read", struct {
			objectRequest
			What string `json:"what"`
		}{object, "constraints"}, &constraints)
		return func() {
			if s.was != was {
				return
			}
			s.oracle.constraints, s.oracle.read = constraints, true
			if err != nil {
				s.problem = err.Error()
			}
		}
	})
}

// addConstraint starts a new constraint with a name none has.
func (s *tableStructure) addConstraint(kind string) {
	prefix := "DBX_" + strings.ToUpper(kind) + "_"
	taken := func(name string) bool {
		return slices.ContainsFunc(s.oracle.constraints, func(c oracleConstraint) bool { return c.Name == name })
	}
	number := 1
	for taken(prefix + strconv.Itoa(number)) {
		number++
	}
	s.oracle.constraint = &constraintDraft{kind: kind, name: prefix + strconv.Itoa(number), state: newKeyState}
}

// constraintTools are the buttons that add a constraint. A change of one is applied by
// itself, so there is no other beside it.
func (s *tableStructure) constraintTools() {
	free := s.was != nil && s.oracle.read && !s.saving && s.oracle.constraint == nil && !s.changed()
	if structureButton("Add CHECK Constraint", lucide.Plus, free).Clicked() {
		s.addConstraint("check")
	}
	if structureButton("Add UNIQUE Constraint", lucide.Plus, free).Clicked() {
		s.addConstraint("unique")
	}
}

func (s *tableStructure) declareConstraints() {
	s.readConstraints()
	draft := s.oracle.constraint
	if !s.oracle.read || len(s.oracle.constraints) == 0 && draft == nil {
		ui.Row().FillWidth().PadY(40).Justify(ui.Center).Children(func() {
			if !s.oracle.read {
				ui.Spinner().Size(16, 16).Color(mutedInk)
			} else {
				ui.Text(tr("No records")).FontSize(14).Color(mutedInk)
			}
		})
		return
	}
	card := func() ui.Box { return ui.Column().FillWidth().Pad(6).Gap(6).Radius(6).Border(1, hairline) }
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().PadX(6).PadBottom(6).Gap(6).Children(func() {
			for _, c := range s.oracle.constraints {
				ui.Key(c.Name)
				edited := draft != nil && draft.read != nil && draftOf(draft.read).name == c.Name
				card().Children(func() {
					s.declareConstraintLine(c)
					if edited {
						s.declareConstraintDraft(draft)
					}
				})
			}
			if draft != nil && draft.read == nil {
				ui.Key("new")
				card().Children(func() { s.declareConstraintDraft(draft) })
			}
		})
	})
}

func (s *tableStructure) declareConstraintLine(c oracleConstraint) {
	state := func(value *bool, yes, no, unknown string) string {
		switch {
		case value == nil:
			return unknown
		case *value:
			return yes
		}
		return no
	}
	ui.Flow().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		ui.Text(c.Name).FontSize(11).Mono().Color(ink)
		for i, badge := range []string{c.Type, tr(state(c.Enabled, "Enabled", "Disabled", "Enabled: Unknown")), tr(state(c.Valid, "Validated", "Not validated", "Validation: Unknown"))} {
			ui.KeyInt(i)
			color := ink
			if i > 0 {
				color = mutedInk
			}
			ui.Row().Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Children(func() { ui.Text(badge).FontSize(11).Weight(gfx.WeightMedium).Color(color) })
		}
		if c.Editable == nil {
			return
		}
		free := s.oracle.constraint == nil && !s.saving && !s.changed()
		command := func(label string) bool {
			return ui.ButtonBase(tr(label)).Height(structureControl).PadX(9).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Disabled(!free).Children(func() {
				ui.Text(tr(label)).FontSize(11).Weight(gfx.WeightMedium).Color(faint(ink, free))
			}).Clicked()
		}
		if command("Edit") {
			ui.After(func() { s.oracle.constraint = draftOf(c.Editable) })
		}
		if command("Delete") {
			ui.After(func() {
				s.oracle.constraint = draftOf(c.Editable)
				s.oracle.constraint.dropped = true
			})
		}
	})
	if len(c.Columns) > 0 {
		ui.Text(strings.Join(c.Columns, ", ")).FontSize(11).Mono().Color(mutedInk).Ellipsis()
	}
	if c.Definition != "" {
		ui.Wrap(c.Definition).FillWidth().FontSize(11).Mono().Color(mutedInk)
	}
}

func (s *tableStructure) declareConstraintDraft(d *constraintDraft) {
	enabled := !s.saving
	if !d.dropped {
		ui.Row().FillWidth().Children(func() {
			structureField(&d.name, "Constraint name", "Constraint name", enabled).Border(1, hairline)
		})
		if d.kind == "check" {
			ui.TextArea(&d.expression, tr("CHECK expression"), tr("CHECK expression")).FillWidth().Height(80).FontSize(12).Mono().Disabled(!enabled)
		}
	}
	if d.kind == "unique" {
		s.declareIndexPolicy(d, enabled)
	}
	if d.kind == "unique" && !d.dropped {
		s.declareUniqueColumns(d, enabled)
	}
	if !d.dropped {
		ui.Row().Gap(12).Children(func() {
			ui.Checkbox(&d.state.Enabled, tr("Enabled")).FontSize(11).Gap(4).Disabled(!enabled)
			ui.Checkbox(&d.state.Validated, tr("Validated")).FontSize(11).Gap(4).Disabled(!enabled)
		})
		d.state.fit()
	}
	ui.Row().Children(func() {
		if s.rowCommand("Cancel", lucide.X).Clicked() {
			ui.After(func() { s.oracle.constraint = nil })
		}
	})
}

// declareIndexPolicy chooses what becomes of the index of a UNIQUE constraint.
func (s *tableStructure) declareIndexPolicy(d *constraintDraft, enabled bool) {
	policies := []struct{ value, label string }{{"keep", "Keep the original index"}, {"drop", "Drop the original index"}}
	chosen := ""
	for _, policy := range policies {
		if policy.value == d.policy {
			chosen = tr(policy.label)
		}
	}
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		ui.Text(tr("Supporting index")).FontSize(11).Color(mutedInk)
		ui.Row().Width(190).Radius(6).Border(1, hairline).Children(func() {
			s.structureChoice("policy", "Supporting index", chosen, "", 1, ink, enabled, ui.PopoverSpec{Width: 190, Align: ui.Start, Padding: 4}, func() {
				for i, policy := range policies {
					ui.KeyInt(i)
					if s.lists.listItem(tr(policy.label), ink, policy.value == d.policy) {
						d.policy = policy.value
					}
				}
			})
		})
	})
}

// declareUniqueColumns is the columns of a UNIQUE constraint in their order, and the list
// that adds one.
func (s *tableStructure) declareUniqueColumns(d *constraintDraft, enabled bool) {
	for i, name := range d.columns {
		ui.Key(name)
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			ui.Text(strconv.Itoa(i+1) + ". " + name).FontSize(11).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
			move := func(label string, icon gfx.Icon, by int) {
				able := enabled && i+by >= 0 && i+by < len(d.columns)
				button := ui.ButtonBase(tr(label)).Size(24, 24).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Disabled(!able)
				button.Children(func() { ui.Icon(icon).Size(12, 12).Color(faint(ink, able)) })
				if button.Clicked() {
					ui.After(func() { d.columns[i], d.columns[i+by] = d.columns[i+by], d.columns[i] })
				}
			}
			move("Move up", lucide.ChevronUp, -1)
			move("Move down", lucide.ChevronDown, 1)
			remove := ui.ButtonBase(tr("Delete")).Size(24, 24).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Disabled(!enabled)
			remove.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(ink) })
			if remove.Clicked() {
				ui.After(func() { d.columns = slices.Concat(d.columns[:i], d.columns[i+1:]) })
			}
		})
	}
	ui.Row().Width(260).Radius(6).Border(1, hairline).Children(func() {
		s.structureChoice("unique", "Add Column", "", "Add Column", 1, ink, enabled, ui.PopoverSpec{Width: 260, Align: ui.Start, Padding: 4}, func() {
			for i, column := range s.columns {
				if column.Dropped || slices.Contains(d.columns, column.Name) {
					continue
				}
				ui.KeyInt(i)
				if s.lists.listItem(column.Name, ink, false) {
					d.columns = append(d.columns, column.Name)
				}
			}
		})
	})
}
