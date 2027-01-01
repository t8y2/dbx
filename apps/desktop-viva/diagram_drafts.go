package main

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

// waitingChange is a change of a table the diagram keeps until the user syncs it to the
// database. It is a part of the arrangement, so it can be undone and is there the next time.
type waitingChange struct {
	Schema string `json:"schema"`
	Name   string `json:"name"`
	New    bool   `json:"new,omitempty"`
	Drop   bool   `json:"drop,omitempty"`
	// Draft asks for the statements as the structure editor does. A table to drop has none.
	Draft json.RawMessage `json:"draft,omitempty"`
}

// tableDrafts are the parts of tableStructure.draft that can be read back.
type tableDrafts struct {
	Columns     []*columnDraft     `json:"columns"`
	Indexes     []*indexDraft      `json:"indexes"`
	ForeignKeys []*foreignKeyDraft `json:"foreignKeys"`
	Triggers    []*triggerDraft    `json:"triggers"`
	Comment     string             `json:"comment"`
	Options     tableOptions       `json:"options"`
}

func readDrafts(draft json.RawMessage) (drafts tableDrafts) {
	_ = json.Unmarshal(draft, &drafts) // draft wrote it
	return drafts
}

// originals is what a table was when its drafts were made.
func originals(drafts tableDrafts) string {
	var all []string
	add := func(original json.RawMessage) {
		var value any
		if json.Unmarshal(original, &value) == nil && value != nil {
			text, _ := json.Marshal(value) // the same for the same value, however it was written
			all = append(all, string(text))
		}
	}
	for _, column := range drafts.Columns {
		add(column.Original)
	}
	for _, index := range drafts.Indexes {
		add(index.Original)
	}
	for _, key := range drafts.ForeignKeys {
		add(key.Original)
	}
	slices.Sort(all)
	return strings.Join(all, "\n")
}

// restore puts drafts that were kept in place of the table as it is. It reports false when
// the table has changed since: the drafts would undo that.
func (s *tableStructure) restore(kept json.RawMessage) bool {
	drafts := readDrafts(kept)
	if !s.creating && originals(drafts) != originals(tableDrafts{Columns: s.columns, Indexes: s.indexes, ForeignKeys: s.foreignKeys}) {
		return false
	}
	s.columns, s.indexes, s.foreignKeys, s.triggers = drafts.Columns, drafts.Indexes, drafts.ForeignKeys, drafts.Triggers
	s.comment, s.options = drafts.Comment, drafts.Options
	// What is added from now on gets a number none of these has.
	made := func(id string) {
		if number, err := strconv.Atoi(strings.TrimPrefix(id, "new:")); err == nil {
			s.made = max(s.made, number)
		}
	}
	for _, column := range s.columns {
		made(column.ID)
	}
	for _, index := range s.indexes {
		made(index.ID)
	}
	for _, key := range s.foreignKeys {
		made(key.ID)
	}
	for _, trigger := range s.triggers {
		made(trigger.ID)
	}
	return true
}

const changedSinceDraft = "%s was changed in the database after its draft was made. Edit its structure again."

// waiting is the change that is kept for a table, or nil.
func (d *schemaDiagram) waiting(schema, name string) *waitingChange {
	for i := range d.Waiting {
		if d.Waiting[i].Schema == schema && d.Waiting[i].Name == name {
			return &d.Waiting[i]
		}
	}
	return nil
}

// keepDraft keeps what is in the editor of a table for the next sync. It returns what is
// wrong with it.
func (d *schemaDiagram) keepDraft(w *workspace, schema, before string, s *tableStructure) string {
	name := strings.TrimSpace(s.page.object.Name)
	taken := func(table diagramTable) bool { return table.Schema == schema && table.Name == name }
	if s.creating && name != before && slices.ContainsFunc(d.tables, taken) {
		return tr("A table with this name already exists")
	}
	change := waitingChange{Schema: schema, Name: name, New: s.creating, Draft: json.RawMessage(s.planned)}
	d.change(w, func() {
		old := d.idOf(schema, before)
		at := slices.IndexFunc(d.Waiting, func(c waitingChange) bool { return c.Schema == schema && c.Name == before })
		if at < 0 {
			d.Waiting = append(d.Waiting, change)
		} else {
			d.Waiting[at] = change
		}
		d.compose()
		if id := d.idOf(schema, name); before != "" && id != old { // it stays where it is by its new name
			if place, ok := d.Places[old]; ok {
				d.Places[id] = place
				delete(d.Places, old)
			}
			for i := range d.Layers {
				if at := slices.Index(d.Layers[i].Tables, old); at >= 0 {
					d.Layers[i].Tables[at] = id
				}
			}
		}
		d.placeNew()
	})
	if len(d.focus) > 0 {
		d.focus = append(d.focus, name) // it may have no relation to the others yet
		d.arrange()
	}
	d.edit.tab = nil
	if d.show(schema, name); s.creating {
		d.view.Fit() // it is below the others
	}
	return ""
}

// forget takes back what waits for a table.
func (d *schemaDiagram) forget(w *workspace, schema, name string) {
	d.change(w, func() {
		d.Waiting = slices.DeleteFunc(d.Waiting, func(c waitingChange) bool { return c.Schema == schema && c.Name == name })
	})
}

// dropTable has a table dropped by the next sync, once the user agrees.
func (d *schemaDiagram) dropTable(w *workspace, schema, name string) {
	d.question = resultDialog{
		open: true, danger: true, title: "Delete table", action: "Delete table",
		message: tr("Mark this table for DROP TABLE when you sync to the database?"),
		proceed: func() {
			d.change(w, func() {
				d.Waiting = slices.DeleteFunc(d.Waiting, func(c waitingChange) bool { return c.Schema == schema && c.Name == name })
				d.Waiting = append(d.Waiting, waitingChange{Schema: schema, Name: name, Drop: true})
			})
		},
	}
}

func (d *schemaDiagram) show(schema, name string) {
	for node, i := range d.shown {
		if d.tables[i].Name == name && (schema == "" || d.tables[i].Schema == schema) {
			d.view.Choose(node)
		}
	}
}

// idOf is the name a table has in the diagram: with its schema where there are several.
func (d *schemaDiagram) idOf(schema, table string) string {
	if d.several && schema != "" {
		return schema + "." + table
	}
	return table
}

// compose puts the changes that wait on top of what was read.
func (d *schemaDiagram) compose() {
	d.tables, d.keys, d.suggested = slices.Clone(d.facts.tables), nil, nil
	schemas := map[string]bool{}
	for _, table := range d.tables {
		schemas[table.Schema] = true
	}
	for _, change := range d.Waiting {
		schemas[change.Schema] = true
	}
	d.several = len(schemas) > 1
	gone := map[string]bool{} // the foreign keys that are to be dropped
	for i := range d.Waiting {
		change := &d.Waiting[i]
		at := slices.IndexFunc(d.tables, func(t diagramTable) bool { return t.Schema == change.Schema && t.Name == change.Name })
		if at < 0 {
			if !change.New {
				continue // it was dropped by someone else
			}
			at = len(d.tables)
			d.tables = append(d.tables, diagramTable{Schema: change.Schema, Name: change.Name})
		} else if change.New || change.Drop {
			d.tables[at].waits = change // someone else made it, or it is as it is until it goes
			continue
		}
		table := &d.tables[at]
		table.waits = change
		drafts := readDrafts(change.Draft)
		table.Comment, table.Columns, table.Indexes = drafts.Comment, nil, nil
		for _, c := range drafts.Columns {
			table.Columns = append(table.Columns, diagramColumn{
				Name: c.Name, DataType: c.DataType, Key: c.Key, Nullable: c.Nullable && !c.Key, Comment: c.Comment,
				added: !change.New && c.Original == nil, dropped: c.Dropped,
			})
		}
		for _, index := range drafts.Indexes {
			if !index.Dropped {
				table.Indexes = append(table.Indexes, tableIndex{Columns: index.Columns, Unique: index.Unique, Primary: index.Primary})
			}
		}
		for _, key := range drafts.ForeignKeys {
			switch {
			case key.Dropped:
				gone[change.Schema+"\x00"+change.Name+"\x00"+key.Name] = true
			case key.Original == nil && key.RefTable != "":
				schema := key.RefSchema
				if schema == "" {
					schema = change.Schema
				}
				d.keys = append(d.keys, diagramRelation{
					Name: key.Name, From: d.idOf(change.Schema, change.Name), FromColumn: key.Column,
					To: d.idOf(schema, key.RefTable), ToColumn: key.RefColumn, ToOne: true,
				})
			}
		}
	}
	for i := range d.tables {
		d.tables[i].id = d.idOf(d.tables[i].Schema, d.tables[i].Name)
	}
	named := func(fact relationFact) diagramRelation {
		relation := fact.relation
		relation.From, relation.To = d.idOf(fact.from, relation.From), d.idOf(fact.to, relation.To)
		return relation
	}
	for _, fact := range d.facts.keys {
		if !gone[fact.from+"\x00"+fact.relation.From+"\x00"+fact.relation.Name] {
			d.keys = append(d.keys, named(fact))
		}
	}
	for _, fact := range d.facts.suggested {
		d.suggested = append(d.suggested, named(fact))
	}
}

// diagramFacts are the tables and relations as they were read.
type diagramFacts struct {
	tables          []diagramTable
	keys, suggested []relationFact
}

// relationFact is a relation between tables without their schemas, which are from and to.
type relationFact struct {
	relation diagramRelation
	from, to string
}

func (t *diagramTable) goes() bool { return t.waits != nil && t.waits.Drop }

// badge says what waits for a table, if anything does.
func (t *diagramTable) badge() string {
	switch {
	case t.waits == nil:
		return ""
	case t.waits.New:
		return "Draft"
	case t.waits.Drop:
		return "Drop table"
	}
	return "Pending changes"
}

// declareDrafts is what can be done about the change that waits for a table.
func (d *schemaDiagram) declareDrafts(w *workspace, table *diagramTable) {
	if !d.edits(w) {
		return
	}
	label, act := "Delete table", func() { d.dropTable(w, table.Schema, table.Name) }
	switch {
	case table.waits == nil:
	case table.waits.New:
		label, act = "Delete draft table", func() { d.forget(w, table.Schema, table.Name) }
	default:
		label, act = "Discard changes", func() { d.forget(w, table.Schema, table.Name) }
	}
	if ui.Button(tr(label)).Outline().Small().FontSize(12).FillWidth().Height(32).Color(danger).Clicked() {
		ui.After(act)
	}
}
