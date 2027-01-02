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
	// Writes is set for a statement that may have changed something. Nothing but Refresh,
	// which asks first, runs it again.
	Writes bool `json:"writes"`
	// Query is its QueryResult, null when a statement before it failed.
	Query json.RawMessage `json:"query"`
	Error string          `json:"error"`
	// ErrorStage is set when the database refused the statement.
	ErrorStage string `json:"errorStage"`
	rowsOfTable
	mongoRun
	elasticRun
	// Graph has the nodes and edges of a graph database.
	Graph *graphResult `json:"graph"`

	result  queryResult // Query as it is shown
	ran     bool
	failure error // Error, and where in the SQL it is
}

// queryPageReply is what a query did: the statement whose result is shown first, and
// all of them.
type queryPageReply struct {
	statementRun
	Statements []statementRun `json:"statements"`
	// Database is the one a command of the MongoDB shell went over to.
	Database string `json:"database"`
	// Databases has for each statement the one a USE before it went over to, or "".
	Databases []string `json:"databases"`
	aftermath
}

// resultPage is which rows of a result to read, and their order when the database
// sorts them.
type resultPage struct {
	Size   int           `json:"pageSize"`
	Offset int           `json:"offset"`
	Sort   *databaseSort `json:"sort,omitempty"`
	by     *columnSort   // what the user chose, which the grid may do itself
	// Cursor is where to read from and Steps the pages to read over, for Elasticsearch.
	Cursor string `json:"cursor,omitempty"`
	Steps  int    `json:"steps,omitempty"`
}

type databaseSort struct {
	Columns     []string `json:"columns"`
	Column      int      `json:"column"`
	Direction   string   `json:"direction"`
	TieBreakers []int    `json:"tieBreakers"`
}

// query runs sql and reads the first page of each of its results. The error of a
// single statement is returned; one among several is kept with it.
// record is set for a query that goes into the history.
func (core *coreSession) query(at target, where place, sql string, pageSize int, record *recording) (queryPageReply, error) {
	return core.runQuery(at, where, sql, resultPage{Size: pageSize}, record)
}

func (core *coreSession) readPage(at target, where place, sql string, page resultPage) (queryPageReply, error) {
	return core.runQuery(at, where, sql, page, nil)
}

func (core *coreSession) runQuery(at target, where place, sql string, page resultPage, record *recording) (queryPageReply, error) {
	var reply queryPageReply
	err := core.call("query.run", struct {
		target
		place
		SQL string `json:"sql"`
		resultPage
		History *recording `json:"history,omitempty"`
	}{at, where, sql, page, record}, &reply)
	if err != nil {
		return reply, locateError(err)
	}
	for i := range reply.Statements {
		if err := reply.Statements[i].read(); err != nil {
			return reply, err
		}
	}
	placeFailures(sql, reply.Statements)
	reply.statementRun = reply.Statements[firstShown(reply.Statements)]
	if len(reply.Statements) == 1 {
		return reply, reply.failure
	}
	return reply, nil
}

// anyFailure is the first error, also of a statement whose result is not the one shown.
func (reply *queryPageReply) anyFailure() error {
	for _, run := range reply.Statements {
		if run.failure != nil {
			return run.failure
		}
	}
	return reply.failure
}

func (run *statementRun) read() error {
	if run.Error != "" {
		run.failure = locateError(errors.New(run.Error))
		run.Error = run.failure.Error()
	}
	if run.ran = len(run.Query) > 0 && string(run.Query) != "null"; !run.ran {
		return nil
	}
	err := json.Unmarshal(run.Query, &run.result)
	if len(run.Cells) > 0 {
		run.result.Rows = plainRows(run.Cells)
	}
	return err
}

func (core *coreSession) count(at target, where place, sql string) (int, error) {
	var total int
	err := core.call("query.count", struct {
		target
		place
		SQL string `json:"sql"`
	}{at, where, sql}, &total)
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
	Error             string   `json:"error"` // for a save in a transaction
	aftermath
}

type saveRequest struct {
	target
	place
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
	if err == nil && reply.Error != "" {
		err = locateError(errors.New(reply.Error))
	}
	return reply, err
}
