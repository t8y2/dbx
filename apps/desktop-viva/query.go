package main

import "encoding/json"

// queryPageReply is the first page of a query and the statement that read it.
type queryPageReply struct {
	ExecutedSQL string          `json:"executedSql"`
	Query       json.RawMessage `json:"query"`
}

func (core *coreSession) query(at target, sql string, pageSize int) (queryPageReply, error) {
	var page queryPageReply
	err := core.call("query.run", struct {
		target
		SQL      string `json:"sql"`
		PageSize int    `json:"pageSize"`
	}{at, sql, pageSize}, &page)
	return page, locateError(err)
}

func (core *coreSession) describe(at target, sql string) (resultSource, error) {
	var source resultSource
	err := core.call("query.describe", struct {
		target
		SQL string `json:"sql"`
	}{at, sql}, &source)
	return source, err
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
