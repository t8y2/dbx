package main

import (
	"encoding/json"
	"errors"
)

// statementRun is what one statement of a query did.
type statementRun struct {
	SQL string `json:"sql"`
	// ExecutedSQL is the statement that was sent, which reads one page of the result,
	// and CountSQL counts its rows; empty for a result that has no pages.
	ExecutedSQL string `json:"executedSql"`
	CountSQL    string `json:"countSql"`
	// Query is its QueryResult, null when a statement before it failed.
	Query json.RawMessage `json:"query"`
	Error string          `json:"error"`

	result  queryResult // Query as it is shown
	ran     bool
	failure error // Error, and where in the SQL it is
}

// queryPageReply is what a query did: the statement whose result is shown first, and
// all of them.
type queryPageReply struct {
	statementRun
	Statements []statementRun `json:"statements"`
}

// resultPage is which rows of a result to read, and their order when the database
// sorts them.
type resultPage struct {
	Size   int           `json:"pageSize"`
	Offset int           `json:"offset"`
	Sort   *databaseSort `json:"sort,omitempty"`
	by     *columnSort   // what the user chose, which the grid may do itself
}

type databaseSort struct {
	Columns     []string `json:"columns"`
	Column      int      `json:"column"`
	Direction   string   `json:"direction"`
	TieBreakers []int    `json:"tieBreakers"`
}

// query runs sql and reads the first page of each of its results. The error of a
// single statement is returned; one among several is kept with it.
// record is set for what the user wrote, which goes into the history.
func (core *coreSession) query(at target, sql string, pageSize int, record *recording) (queryPageReply, error) {
	return core.runQuery(at, sql, resultPage{Size: pageSize}, record)
}

func (core *coreSession) readPage(at target, sql string, page resultPage) (queryPageReply, error) {
	return core.runQuery(at, sql, page, nil)
}

func (core *coreSession) runQuery(at target, sql string, page resultPage, record *recording) (queryPageReply, error) {
	var reply queryPageReply
	err := core.call("query.run", struct {
		target
		SQL string `json:"sql"`
		resultPage
		History *recording `json:"history,omitempty"`
	}{at, sql, page, record}, &reply)
	if err != nil {
		return reply, locateError(err)
	}
	for i := range reply.Statements {
		if err := reply.Statements[i].read(); err != nil {
			return reply, err
		}
	}
	reply.statementRun = reply.Statements[firstShown(reply.Statements)]
	if len(reply.Statements) == 1 {
		return reply, reply.failure
	}
	return reply, nil
}

func (run *statementRun) read() error {
	if run.Error != "" {
		run.failure = locateError(errors.New(run.Error))
		run.Error = run.failure.Error()
	}
	if run.ran = len(run.Query) > 0 && string(run.Query) != "null"; !run.ran {
		return nil
	}
	return json.Unmarshal(run.Query, &run.result)
}

func (core *coreSession) count(at target, sql string) (int, error) {
	var total int
	err := core.call("query.count", struct {
		target
		SQL string `json:"sql"`
	}{at, sql}, &total)
	return total, err
}

func (core *coreSession) describe(at target, sql string) (resultSource, error) {
	var source resultSource
	err := core.call("query.describe", struct {
		target
		SQL string `json:"sql"`
	}{at, sql}, &source)
	return source, err
}

type saveReply struct {
	Statements        []string `json:"statements"`
	NeedsConfirmation bool     `json:"needsConfirmation"`
	AffectedRows      int      `json:"affectedRows"`
}

type saveRequest struct {
	target
	Changes tableChanges `json:"changes"`
	// Confirmed is the user's agreement to write to a production database.
	Confirmed bool `json:"confirmed"`
}

func (core *coreSession) previewSave(request saveRequest) (saveReply, error) {
	var reply saveReply
	err := core.call("grid.preview", request, &reply)
	return reply, err
}

func (core *coreSession) save(request saveRequest) (saveReply, error) {
	var reply saveReply
	err := core.call("grid.save", request, &reply)
	return reply, err
}

// extract is the clipboard text of a block of cells: the value itself for one, and
// otherwise TSV that tells an empty string from NULL.
func (core *coreSession) extract(columns []string, rows [][]value) (string, error) {
	type column struct {
		DisplayName string `json:"displayName"`
		SourceIndex int    `json:"sourceIndex"`
	}
	request := struct {
		Version   int       `json:"version"`
		Extractor string    `json:"extractor"`
		Columns   []column  `json:"columns"`
		Selected  []int     `json:"selectedColumnIndexes"`
		Rows      [][]value `json:"rows"`
		Options   struct {
			TSV struct {
				NullText string `json:"nullText"`
			} `json:"dsv"`
		} `json:"options"`
	}{Version: 1, Extractor: "tsv", Rows: rows}
	if len(rows) == 1 && len(columns) == 1 {
		request.Extractor = "raw"
	}
	for i, name := range columns {
		request.Columns = append(request.Columns, column{name, i})
		request.Selected = append(request.Selected, i)
	}
	var output struct {
		Text string `json:"text"`
	}
	err := core.call("grid.extract", request, &output)
	return output.Text, err
}
