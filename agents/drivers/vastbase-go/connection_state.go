package main

import (
	"database/sql"
	"reflect"
	"regexp"
	"strings"
)

var (
	sessionAffinityFunction = regexp.MustCompile(`(?is)\b(?:SET_CONFIG|PG_(?:TRY_)?ADVISORY_(?:(?:XACT_)?LOCK(?:_SHARED)?|UNLOCK(?:_SHARED|_ALL)?)|GET_LOCK|RELEASE_LOCK|SP_GETAPPLOCK|DBMS_LOCK)\s*\(`)
	sessionUserVariable     = regexp.MustCompile(`(?is)(?:SET\s+)?@[A-Z0-9_$]+\s*(?::=|=)`)
	sessionTemporaryObject  = regexp.MustCompile(`(?is)(?:^|[^A-Z0-9_$])#{1,2}[A-Z0-9_$]+`)
)

func sqlConnectionIdentity(conn *sql.Conn) uintptr {
	var identity uintptr
	_ = conn.Raw(func(raw any) error {
		value := reflect.ValueOf(raw)
		if value.IsValid() && value.Kind() == reflect.Pointer {
			identity = value.Pointer()
		}
		return nil
	})
	return identity
}

func (s *server) resetSchemaCache() {
	s.currentSchema = ""
	s.schemaInitialized = false
	s.schemaConnectionID = 0
}

func (s *server) invalidateSchemaAfterSQL(sqlText string) {
	if sqlMayChangeSessionState(sqlText) {
		s.resetSchemaCache()
	}
}

func (s *server) noteSQLSessionState(sqlText string) {
	s.invalidateSchemaAfterSQL(sqlText)
	if sqlRequiresSessionAffinity(sqlText) {
		s.sessionAffinity = true
	}
}

func sqlRequiresSessionAffinity(sqlText string) bool {
	normalized := strings.ToUpper(sanitizeSessionStateSQL(sqlText))
	if sessionAffinityFunction.MatchString(normalized) || sessionUserVariable.MatchString(normalized) || sessionTemporaryObject.MatchString(normalized) {
		return true
	}
	for _, statement := range strings.Split(normalized, ";") {
		fields := strings.Fields(statement)
		if len(fields) == 0 {
			continue
		}
		switch fields[0] {
		case "BEGIN", "SET", "RESET", "UNSET", "USE", "DATABASE", "DECLARE", "PREPARE", "DEALLOCATE", "ATTACH", "DETACH", "PRAGMA", "CALL", "EXEC", "EXECUTE", "DO", "LISTEN", "UNLISTEN", "LOAD", "INSTALL":
			return true
		case "START":
			if len(fields) > 1 && fields[1] == "TRANSACTION" {
				return true
			}
		case "ALTER":
			if len(fields) > 1 && fields[1] == "SESSION" {
				return true
			}
		case "LOCK", "UNLOCK":
			if len(fields) > 1 && strings.HasPrefix(fields[1], "TABLE") {
				return true
			}
		case "CREATE":
			for _, field := range fields[1:] {
				if field == "TEMP" || field == "TEMPORARY" || field == "VOLATILE" {
					return true
				}
				if field == "TABLE" {
					break
				}
			}
		case "SELECT":
			for index, field := range fields {
				if field == "INTO" && index+1 < len(fields) && (fields[index+1] == "TEMP" || fields[index+1] == "TEMPORARY") {
					return true
				}
			}
		case "ADD", "DELETE":
			if len(fields) > 1 && (fields[1] == "JAR" || fields[1] == "FILE" || fields[1] == "ARCHIVE") {
				return true
			}
		case "CACHE", "UNCACHE":
			if len(fields) > 1 && fields[1] == "TABLE" {
				return true
			}
		}
	}
	return false
}

func sqlMayChangeSessionState(sqlText string) bool {
	normalized := strings.ToUpper(sanitizeSessionStateSQL(sqlText))
	if strings.Contains(normalized, "SET_CONFIG") {
		return true
	}
	for _, statement := range strings.Split(normalized, ";") {
		fields := strings.Fields(statement)
		if len(fields) == 0 {
			continue
		}
		switch fields[0] {
		case "SET", "RESET", "DISCARD":
			return true
		case "ALTER":
			if len(fields) > 1 && fields[1] == "SESSION" {
				return true
			}
		}
	}
	return false
}

func sanitizeSessionStateSQL(sqlText string) string {
	return maskSQLText(sqlText, true)
}

// maskSQLText blanks comments and quotes while retaining the bytes that
// separate SQL tokens. Session tracking keeps its permissive dialect rules.
// Statement routing leaves ambiguous syntax visible or declines to classify it.
func maskSQLText(sqlText string, sessionState bool) string {
	var masked strings.Builder
	masked.Grow(len(sqlText))
	for index := 0; index < len(sqlText); {
		end := index
		switch {
		case strings.HasPrefix(sqlText[index:], "--"), sessionState && sqlText[index] == '#':
			end = len(sqlText)
			if newline := strings.IndexAny(sqlText[index:], "\r\n"); newline >= 0 {
				end = index + newline
			}
		case strings.HasPrefix(sqlText[index:], "/*"):
			end = len(sqlText)
			body := sqlText[index+2:]
			closing := strings.Index(body, "*/")
			if !sessionState && (closing < 0 || strings.Contains(body[:closing], "/*")) {
				return ""
			}
			if closing >= 0 {
				end = index + 2 + closing + 2
			}
		case sqlText[index] == '\'' || sqlText[index] == '"' || sqlText[index] == '`' || sessionState && sqlText[index] == '[':
			closing := sqlText[index]
			if closing == '[' {
				closing = ']'
			}
			end = sqlQuotedEnd(sqlText, index, closing, true)
			// A backslash adjacent to a quote can change the token boundary
			// depending on the server's compatibility and string settings.
			if !sessionState && (end < 0 || end != sqlQuotedEnd(sqlText, index, closing, false)) {
				return ""
			}
			if end < 0 {
				end = len(sqlText)
			}
		case sqlText[index] == '$' && (sessionState || index == 0 || !sqlIdentifierByte(sqlText[index-1])):
			delimiter := sqlDollarQuoteDelimiter(sqlText, index)
			if delimiter != "" {
				body := index + len(delimiter)
				if closing := strings.Index(sqlText[body:], delimiter); closing >= 0 {
					end = body + closing + len(delimiter)
				} else if !sessionState {
					return ""
				}
			}
		}
		if end == index {
			masked.WriteByte(sqlText[index])
			index++
			continue
		}
		for ; index < end; index++ {
			char := sqlText[index]
			if char == '\n' || char == '\r' || sessionState && char == ';' {
				masked.WriteByte(char)
			} else {
				masked.WriteByte(' ')
			}
		}
	}
	return masked.String()
}

func sqlQuotedEnd(sqlText string, start int, closing byte, backslashEscapes bool) int {
	for index := start + 1; index < len(sqlText); index++ {
		if sqlText[index] == closing {
			if index+1 < len(sqlText) && sqlText[index+1] == closing {
				index++
				continue
			}
			return index + 1
		}
		if backslashEscapes && sqlText[index] == '\\' {
			index++
		}
	}
	return -1
}

func sqlDollarQuoteDelimiter(sqlText string, start int) string {
	for index := start + 1; index < len(sqlText); index++ {
		if sqlText[index] == '$' {
			return sqlText[start : index+1]
		}
		char := sqlText[index]
		if !((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char == '_') {
			return ""
		}
	}
	return ""
}
