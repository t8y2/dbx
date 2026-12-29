package main

import (
	"database/sql"
	"strings"
)

// The routine body can return cursors without the caller spelling RETURN_RESULT.
// Use QueryContext once for multi-result invocations, never replay a side effect.
// Keep single-result clients on the original explicit-call path.
func oracleImplicitResultBlock(sqlText string, all bool) bool {
	start := trimLeadingSQLComments(sqlText)
	if all {
		return startsWithSQLKeyword(start, "begin") || startsWithSQLKeyword(start, "declare") || startsWithSQLKeyword(start, "call")
	}
	if !(startsWithSQLKeyword(start, "begin") || startsWithSQLKeyword(start, "declare")) || !strings.Contains(strings.ToUpper(start), "RETURN_RESULT") {
		return false
	}
	source := plDebugNativeSource{}
	for i, line := range strings.Split(start, "\n") {
		source.Lines = append(source.Lines, plDebugNativeSourceLine{Number: int64(i + 1), Text: line})
	}
	tokens, err := plDebugNativeSourceTokens(source)
	if err != nil {
		return false
	}
	for i := 0; i+3 < len(tokens); i++ {
		if tokens[i].Identifier && tokens[i].Text == "DBMS_SQL" && tokens[i+1].word(".") &&
			tokens[i+2].Identifier && tokens[i+2].Text == "RETURN_RESULT" && tokens[i+3].word("(") {
			return true
		}
	}
	return false
}

func (s *server) executeImplicitResults(sqlText string, maxRows, timeoutSecs int, all bool) (result queryResult, err error) {
	rows, err := s.queryRowsWithTimeout(sqlText, nil, timeoutSecs)
	if err != nil {
		return queryResult{}, err
	}
	defer func() {
		if closeErr := s.closeRows(rows); err == nil {
			err = closeErr
		}
	}()
	return readOracleImplicitResults(rows, maxRows, all)
}

func readOracleImplicitResults(rows *sql.Rows, maxRows int, all bool) (queryResult, error) {
	var result queryResult
	for {
		columns, err := rows.Columns()
		if err != nil {
			return queryResult{}, err
		}
		if len(columns) > 0 {
			current := queryResult{Columns: columns, ColumnTypes: columnTypeNames(rows), Rows: [][]any{}}
			for rows.Next() {
				if len(current.Rows) >= maxRows {
					current.Truncated = true
					break
				}
				row, err := scanRow(rows, len(columns), current.ColumnTypes)
				if err != nil {
					return queryResult{}, err
				}
				current.Rows = append(current.Rows, row)
			}
			if err := rows.Err(); err != nil {
				return queryResult{}, err
			}
			if len(result.Columns) == 0 {
				result = current
			} else {
				result.implicitResults = append(result.implicitResults, current)
			}
			if !all {
				break
			}
		}
		if !rows.NextResultSet() {
			break
		}
	}
	return result, rows.Err()
}
