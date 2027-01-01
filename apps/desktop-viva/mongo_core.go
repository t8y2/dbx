package main

import (
	"encoding/json"

	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// scriptText shows a complaint of the script, which has the texts of the web client.
func scriptText(text string) string { return language.Text(text) }

// mongoQuery is which documents to read, with the conditions as they are typed.
type mongoQuery struct {
	Filter string `json:"filter"`
	Sort   string `json:"sort"`
	// Filters is off to read all documents without losing the filter.
	Filters bool `json:"filters"`
	// What an index is searched for besides; see indexSearch.
	Text  string `json:"text,omitempty"`
	Rules string `json:"rules,omitempty"`
	// Index is that of a table of DynamoDB, in place of the table itself.
	Index string `json:"index,omitempty"`
}

// mongoSource is documents as the core gave them, to be handed back for what is made of them.
type mongoSource struct {
	Documents []json.RawMessage `json:"documents"`
	// Typed has every BSON type written out. It is nil when the driver does not tell.
	Typed []json.RawMessage `json:"typed"`
}

// of is the source of one document.
func (s mongoSource) of(row int) mongoSource {
	one := mongoSource{Documents: s.Documents[row : row+1]}
	if s.Typed != nil {
		one.Typed = s.Typed[row : row+1]
	}
	return one
}

// mongoField is a field that documents have, for completion.
type mongoField struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// mongoDocuments is a page of a collection; see Page in mongo_documents.rs.
type mongoDocuments struct {
	Filter       *string      `json:"filter"` // in JSON
	Preview      string       `json:"preview"`
	SortedBy     *mongoSorted `json:"sortedBy"`
	Columns      []string     `json:"columns"`
	Types        []string     `json:"types"`
	Rows         [][]mongoCell
	Previews     []string     `json:"previews"`
	IDs          []string     `json:"ids"`
	Fields       []mongoField `json:"fields"`
	Source       mongoSource  `json:"source"`
	Total        int          `json:"total"`
	Exact        bool         `json:"exact"`
	Milliseconds float64      `json:"milliseconds"`

	cursors []string // of an index; see takeIndex
	mapping []mongoField
	table   *dynamoTable
}

type mongoSorted struct {
	Column     string `json:"column"`
	Descending bool   `json:"descending"`
}

// mongoCell is a value as the script gives it: plain, or with what the grid shows for it.
type mongoCell struct{ value }

func (c *mongoCell) UnmarshalJSON(data []byte) error {
	if data[0] != '{' {
		return json.Unmarshal(data, &c.value)
	}
	var cell struct {
		Text, Shown string
		JSON        bool
	}
	if err := json.Unmarshal(data, &cell); err != nil {
		return err
	}
	c.value = value{kind: textValue, text: cell.Text, shown: cell.Shown}
	if cell.JSON {
		c.kind = jsonValue
	}
	return nil
}

func (core *coreSession) mongoPage(object objectRequest, query mongoQuery, page resultPage) (*mongoDocuments, error) {
	documents := new(mongoDocuments)
	err := core.call("mongo.page", struct {
		target
		Name string `json:"name"`
		mongoQuery
		Skip  int `json:"skip"`
		Limit int `json:"limit"`
	}{object.target, object.Name, query, page.Offset, page.Size}, documents)
	return documents, err
}

// result is the page as a result of a query.
func (d *mongoDocuments) result() queryResult {
	return queryResult{Columns: d.Columns, ColumnTypes: d.Types, Rows: plainRows(d.Rows)}
}

func (core *coreSession) countDocuments(method string, object objectRequest, filter *string) (int, error) {
	var total int
	err := core.call(method, struct {
		target
		Name   string  `json:"name"`
		Filter *string `json:"filter"`
	}{object.target, object.Name, filter}, &total)
	return total, err
}

// mongoSave is changes for mongo.plan and mongo.save.
type mongoSave struct {
	target
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Changes   any    `json:"changes"`
	Confirmed bool   `json:"confirmed"`
}

// mongoChanges are the drafts of a grid as the script takes them.
type mongoChanges struct {
	mongoSource
	Collection string           `json:"collection"`
	Columns    []string         `json:"columns"`
	Cells      []mongoCellDraft `json:"cells"`
	Deleted    []int            `json:"deleted"`
	Added      []mongoAddition  `json:"added"`
}

type mongoCellDraft struct {
	Row    int `json:"row"`
	Column int `json:"column"`
	Value  any `json:"value"`
}

// mongoAddition is a document to add. One that is a copy keeps the types of the original in
// all fields but the edited ones.
type mongoAddition struct {
	Values []any `json:"values"`
	CopyOf *int  `json:"copyOf,omitempty"`
	Edited []int `json:"edited"`
}

// draftedValue is a draft for the script. A NULL is no field, as in the web client, except
// where it was copied from a field that is null.
func draftedValue(v value) any {
	switch {
	case v.kind == nullValue && v.shown != "":
		return map[string]bool{"$null": true}
	case v.kind == jsonValue:
		return v.text
	}
	return v
}

func mongoDrafts(set *resultSet, collection string, source mongoSource) mongoChanges {
	changes := mongoChanges{mongoSource: source, Collection: collection, Columns: set.result.Columns, Cells: []mongoCellDraft{}, Added: []mongoAddition{}}
	plain := set.changes()
	changes.Deleted = plain.Deleted
	for _, row := range plain.Dirty {
		for _, cell := range row.cells {
			changes.Cells = append(changes.Cells, mongoCellDraft{row.row, cell[0].(int), draftedValue(cell[1].(value))})
		}
	}
	for _, added := range set.drafts.added {
		if !added.touched {
			continue
		}
		addition := mongoAddition{Edited: []int{}}
		if added.copyOf > 0 {
			from := added.copyOf - 1
			addition.CopyOf = &from
		}
		for column, v := range added.values {
			addition.Values = append(addition.Values, draftedValue(v))
			if added.copyOf > 0 && v != set.result.Rows[added.copyOf-1][column] {
				addition.Edited = append(addition.Edited, column)
			}
		}
		changes.Added = append(changes.Added, addition)
	}
	return changes
}

// names reports whether a cell is the _id a stored document is found by, which cannot be
// changed in place.
func (set *resultSet) names(cell datagrid.Cell) bool {
	column := set.column(cell.Column)
	return set.documents() && (set.added(cell.Row) == nil && set.result.Columns[column] == "_id" || set.table[column] != nil && set.table[column].fixed)
}

// documents reports whether the rows are documents of a collection.
func (set *resultSet) documents() bool { return set.source != nil && string(set.source.raw) == "null" }

// copied is the row of the result that a row is, counted from one, or 0.
func (set *resultSet) copied(row int) int {
	if place := set.place(row); place < len(set.result.Rows) {
		return place + 1
	}
	return 0
}
