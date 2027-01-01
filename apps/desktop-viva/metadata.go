package main

import (
	"maps"
	"slices"
	"strings"
)

// databaseObject is a table or view of a schema. Apply is its name as SQL has to
// write it.
type databaseObject struct {
	Name    string `json:"name"`
	Apply   string `json:"apply"`
	Schema  string `json:"schema"`
	Kind    string `json:"kind"`
	Comment string `json:"comment"`
}

type columnDetails struct {
	Name       string `json:"name"`
	Apply      string `json:"apply"`
	DataType   string `json:"dataType"`
	PrimaryKey bool   `json:"primaryKey"`
	Nullable   bool   `json:"nullable"`
	Comment    string `json:"comment"`
}

type foreignKey struct {
	Column    string `json:"column"`
	RefSchema string `json:"refSchema"`
	RefTable  string `json:"refTable"`
	RefColumn string `json:"refColumn"`
}

// tableColumns is what completion and hovering know of a table.
type tableColumns struct {
	Columns     []columnDetails `json:"columns"`
	ForeignKeys []foreignKey    `json:"foreignKeys"`
	loaded      bool
}

func (core *coreSession) objects(at target) ([]databaseObject, error) {
	var objects []databaseObject
	err := core.call("editor.objects", at, &objects)
	return objects, err
}

func (core *coreSession) columns(at target, table string) (tableColumns, error) {
	var columns tableColumns
	err := core.call("editor.columns", struct {
		target
		Table string `json:"table"`
	}{at, table}, &columns)
	return columns, err
}

// metadata is what is in the databases that were asked about. It is read in the
// background when something first needs it, and kept until the window closes or a
// statement changes the schema.
type metadata struct {
	databases map[target]*databaseIndex
	names     map[string][]string // of the databases of a connection, by its ID
	version   int                 // counts what was read, for a list that waits for it
	revision  int                 // counts what was dropped, for what keeps its own reading
}

type databaseIndex struct {
	schemas []string
	objects []databaseObject
	columns map[string]*tableColumns // by schema, a dot and the name
	reading int
}

// maxCompletionSchemas is how many schemas are read for completion.
const maxCompletionSchemas = 40

// database is the index of the database at names, which is empty while it is read.
func (m *metadata) database(w *workspace, at target) *databaseIndex {
	at.Schema = ""
	if index := m.databases[at]; index != nil {
		return index
	}
	if m.databases == nil {
		m.databases = make(map[target]*databaseIndex)
	}
	index := &databaseIndex{columns: make(map[string]*tableColumns), reading: 1}
	m.databases[at] = index
	w.background.run(func() func() {
		schemas, err := w.core.schemasInBackground(at)
		if err != nil || len(schemas) == 0 {
			schemas = []string{""} // a database without schemas
		}
		return func() {
			index.reading--
			if schemas[0] != "" {
				index.schemas = schemas
			}
			m.version++
			for _, schema := range schemas[:min(len(schemas), maxCompletionSchemas)] {
				m.readObjects(w, index, target{ConnectionID: at.ConnectionID, Database: at.Database, Schema: schema})
			}
		}
	})
	return index
}

func (m *metadata) readObjects(w *workspace, index *databaseIndex, at target) {
	index.reading++
	w.background.run(func() func() {
		objects, _ := w.core.objects(at)
		return func() {
			index.reading--
			index.objects = append(index.objects, objects...)
			slices.SortStableFunc(index.objects, func(a, b databaseObject) int { return strings.Compare(a.Name, b.Name) })
			m.version++
		}
	})
}

// table finds a relation by the name SQL gives it. Without a schema the one that
// unqualified names look in wins.
func (index *databaseIndex) table(schema, name, preferred string) *databaseObject {
	var found *databaseObject
	for i := range index.objects {
		object := &index.objects[i]
		if !strings.EqualFold(object.Name, name) || schema != "" && !strings.EqualFold(object.Schema, schema) {
			continue
		}
		if found == nil || object.Schema == preferred {
			found = object
		}
	}
	return found
}

// tableColumns is the columns of a relation, which are read when first asked for.
func (m *metadata) tableColumns(w *workspace, at target, object *databaseObject) *tableColumns {
	index := m.database(w, at)
	key := object.Schema + "." + object.Name
	if columns := index.columns[key]; columns != nil {
		return columns
	}
	columns := new(tableColumns)
	index.columns[key] = columns
	index.reading++
	at.Schema = object.Schema
	name := object.Name
	w.background.run(func() func() {
		read, _ := w.core.columns(at, name)
		return func() {
			index.reading--
			*columns = read
			columns.loaded = true
			m.version++
		}
	})
	return columns
}

// databaseNames are the databases of a connection, which are read when first asked for.
func (m *metadata) databaseNames(w *workspace, connectionID string) []string {
	if names, asked := m.names[connectionID]; asked {
		return names
	}
	if m.names == nil {
		m.names = make(map[string][]string)
	}
	m.names[connectionID] = nil
	w.background.run(func() func() {
		names, _ := w.core.databases(target{ConnectionID: connectionID})
		return func() {
			m.names[connectionID] = names
			m.version++
		}
	})
	return nil
}

// forget drops what is known of the databases of a connection.
func (m *metadata) forget(connectionID string) {
	m.revision++
	delete(m.names, connectionID)
	maps.DeleteFunc(m.databases, func(at target, _ *databaseIndex) bool { return at.ConnectionID == connectionID })
}
