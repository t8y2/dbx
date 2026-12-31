package main

import (
	"encoding/json"

	"github.com/vivaui/viva/ui/datagrid"
)

// tableInfo is what table.open tells of a table; see TablePage in table.rs.
type tableInfo struct {
	resultSource
	Names   []columnName `json:"names"`
	Quote   string       `json:"quote"`
	Filters []string     `json:"filters"`
	// Keyless is a table whose rows are only found by all of their values.
	Keyless bool `json:"keyless"`
}

// columnName is how a column is written in a statement: quoted only when it has to be,
// and always.
type columnName struct {
	Plain  string `json:"plain"`
	Quoted string `json:"quoted"`
}

// rowsOfTable is what a page of a table has besides its rows.
type rowsOfTable struct {
	// Locators are where the server keeps each row of a table without a key.
	Locators []value `json:"locators"`
	// Shortened are the cells that hold only the start of their value.
	Shortened []struct {
		Row    int `json:"row_index"`
		Column int `json:"column_index"`
	} `json:"shortened"`
}

// tableQuery is which rows of a table to read, and in which order.
type tableQuery struct {
	Where   string `json:"where"`
	OrderBy string `json:"orderBy"`
}

// openTable looks a table up. identifier is the columns the user said tell its rows apart.
func (core *coreSession) openTable(object objectRequest, identifier []string) (*tableInfo, error) {
	info := new(tableInfo)
	err := core.call("table.open", struct {
		objectRequest
		Identifier []string `json:"identifier,omitempty"`
	}{object, identifier}, info)
	if err != nil {
		return nil, locateError(err)
	}
	return info, nil
}

func (core *coreSession) tableRows(at target, table *resultTable, query tableQuery, page resultPage) (queryPageReply, error) {
	return core.rowsOf(at, table, query, page, nil)
}

// rowsOf reads a page of a table, or of it only the rows with keys.
func (core *coreSession) rowsOf(at target, table *resultTable, query tableQuery, page resultPage, keys [][]value) (queryPageReply, error) {
	var reply queryPageReply
	err := core.call("table.rows", struct {
		target
		Table json.RawMessage `json:"table"`
		tableQuery
		Size   int       `json:"pageSize"`
		Offset int       `json:"offset"`
		Keys   [][]value `json:"keys,omitempty"`
	}{at, table.raw, query, page.Size, page.Offset, keys}, &reply)
	if err != nil {
		return reply, locateError(err)
	}
	run := &reply.Statements[0]
	if err := run.read(); err != nil {
		return reply, err
	}
	run.result.locators, run.result.shortened = run.Locators, map[datagrid.Cell]bool{}
	for _, cell := range run.Shortened {
		run.result.shortened[datagrid.Cell{Row: cell.Row, Column: cell.Column}] = true
	}
	reply.statementRun = *run
	return reply, nil
}

// tableValues reads whole rows by their keys.
func (core *coreSession) tableValues(at target, table *resultTable, keys [][]value) ([][]value, error) {
	var rows [][]value
	err := core.call("table.values", struct {
		target
		Table json.RawMessage `json:"table"`
		Keys  [][]value       `json:"keys"`
	}{at, table.raw, keys}, &rows)
	return rows, err
}
