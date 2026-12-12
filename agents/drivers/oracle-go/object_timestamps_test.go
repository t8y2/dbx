package main

import (
	"database/sql"
	"database/sql/driver"
	"errors"
	"testing"
)

func TestListObjectsEnrichesTableTimestampsForDefaultSchemaPage(t *testing.T) {
	columns := []string{"OBJECT_NAME", "OBJECT_TYPE", "COMMENTS", "PARENT_SCHEMA", "PARENT_NAME", "OBJECT_STATUS", "CREATED_AT", "UPDATED_AT"}
	for _, sessionUser := range []bool{false, true} {
		name := "current_schema_differs_from_login"
		login := "OTHER"
		timestampView := "FROM ALL_OBJECTS WHERE OWNER = :1 AND OBJECT_TYPE = :2 AND SUBOBJECT_NAME IS NULL"
		timestampArgs := []driver.Value{"APP", "TABLE", "ORDERS", "USERS"}
		listView := "FROM ALL_TABLES"
		listArgs := []driver.Value{"APP", "TABLE", int64(5), int64(3)}
		if sessionUser {
			name = "current_schema_matches_login"
			login = "APP"
			timestampView = "FROM USER_OBJECTS WHERE OBJECT_TYPE = :1 AND SUBOBJECT_NAME IS NULL"
			timestampArgs = []driver.Value{"TABLE", "ORDERS", "USERS"}
			listView = "FROM USER_TABLES"
			listArgs = []driver.Value{"TABLE", int64(5), int64(3)}
		}
		t.Run(name, func(t *testing.T) {
			steps := []oracleViewSourceQueryStep{
				{queryContains: "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')", args: []driver.Value{}, rows: [][]driver.Value{{"APP"}}},
				{queryContains: "SYS_CONTEXT('USERENV', 'SESSION_USER')", args: []driver.Value{}, rows: [][]driver.Value{{login}}},
				{
					queryContains: listView,
					args:          listArgs,
					columns:       columns,
					rows: [][]driver.Value{
						{"ORDERS", "TABLE", "order records", nil, nil, nil, nil, nil},
						{"USERS", "TABLE", nil, nil, nil, nil, nil, nil},
					},
				},
			}
			if sessionUser {
				steps = append(steps, oracleViewSourceQueryStep{
					queryContains: "FROM USER_TAB_COMMENTS",
					args:          []driver.Value{"USERS"},
					columns:       []string{"TABLE_NAME", "COMMENTS"},
					rows:          [][]driver.Value{{"USERS", "user records"}},
				})
			}
			steps = append(steps, oracleViewSourceQueryStep{
				queryContains: timestampView,
				args:          timestampArgs,
				columns:       []string{"OBJECT_NAME", "CREATED_AT", "UPDATED_AT"},
				rows: [][]driver.Value{
					{"ORDERS", "2026-01-01 10:00:00", "2026-01-05 12:30:00"},
					{"USERS", "2026-01-02 09:15:00", nil},
				},
			})
			db, scripted := openOracleViewSourceTestDB(t, steps)
			s := newServer()
			s.db = db
			objects, err := s.listObjects("", metadataListConstraints{Limit: 2, Offset: 3, ObjectTypes: []string{"TABLE"}})
			if err != nil {
				t.Fatal(err)
			}
			if scripted.next != len(scripted.steps) || scripted.unexpectedQuery {
				t.Fatalf("expected %d queries, ran %d (unexpected query: %t)", len(scripted.steps), scripted.next, scripted.unexpectedQuery)
			}
			if len(objects) != 2 {
				t.Fatalf("unexpected object count: %#v", objects)
			}
			if objects[0].Comment == nil || *objects[0].Comment != "order records" {
				t.Fatalf("comment lost after timestamp enrichment: %#v", objects[0])
			}
			if sessionUser && (objects[1].Comment == nil || *objects[1].Comment != "user records") {
				t.Fatalf("missing user comment was not enriched: %#v", objects[1])
			}
			if !sessionUser && objects[1].Comment != nil {
				t.Fatalf("uncommented object has a comment: %#v", objects[1])
			}
			if objects[0].CreatedAt == nil || *objects[0].CreatedAt != "2026-01-01 10:00:00" ||
				objects[0].UpdatedAt == nil || *objects[0].UpdatedAt != "2026-01-05 12:30:00" {
				t.Fatalf("ORDERS timestamps mismatch: %#v", objects[0])
			}
			if objects[1].CreatedAt == nil || *objects[1].CreatedAt != "2026-01-02 09:15:00" || objects[1].UpdatedAt != nil {
				t.Fatalf("USERS timestamps mismatch: %#v", objects[1])
			}
		})
	}
}

func TestListObjectsKeepsRowsWhenTimestampEnrichmentFails(t *testing.T) {
	columns := []string{"OBJECT_NAME", "OBJECT_TYPE", "COMMENTS", "PARENT_SCHEMA", "PARENT_NAME", "OBJECT_STATUS", "CREATED_AT", "UPDATED_AT"}
	db, scripted := openOracleViewSourceTestDB(t, []oracleViewSourceQueryStep{
		{
			queryContains: "FROM ALL_TABLES",
			args:          []driver.Value{"APP", "TABLE"},
			columns:       columns,
			rows:          [][]driver.Value{{"ORDERS", "TABLE", "order records", nil, nil, nil, nil, nil}},
		},
		{
			queryContains: "FROM ALL_OBJECTS WHERE OWNER = :1 AND OBJECT_TYPE = :2 AND SUBOBJECT_NAME IS NULL",
			args:          []driver.Value{"APP", "TABLE", "ORDERS"},
			err:           errors.New("ORA-01013: user requested cancel of current operation"),
		},
	})
	s := newServer()
	s.db = db
	objects, err := s.listObjects("APP", metadataListConstraints{ObjectTypes: []string{"TABLE"}})
	if err != nil {
		t.Fatalf("timestamp lookup failure must stay non-fatal: %v", err)
	}
	if len(objects) != 1 || objects[0].Name != "ORDERS" ||
		objects[0].Comment == nil || *objects[0].Comment != "order records" ||
		objects[0].CreatedAt != nil || objects[0].UpdatedAt != nil {
		t.Fatalf("unexpected fallback object: %#v", objects)
	}
	if scripted.next != len(scripted.steps) || scripted.unexpectedQuery {
		t.Fatalf("expected %d queries, ran %d (unexpected query: %t)", len(scripted.steps), scripted.next, scripted.unexpectedQuery)
	}
}

func TestOracleObjectTimestampNormalization(t *testing.T) {
	strPtr := func(value string) *string { return &value }
	tests := []struct {
		name  string
		value sql.NullString
		want  *string
	}{
		{"null", sql.NullString{}, nil},
		{"empty", sql.NullString{String: "", Valid: true}, nil},
		{"whitespace", sql.NullString{String: "   ", Valid: true}, nil},
		{"trimmed", sql.NullString{String: " 2026-05-01 12:34:56 ", Valid: true}, strPtr("2026-05-01 12:34:56")},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := oracleObjectTimestamp(test.value)
			if (got == nil) != (test.want == nil) || (got != nil && *got != *test.want) {
				t.Fatalf("oracleObjectTimestamp(%v) = %v, want %v", test.value, got, test.want)
			}
		})
	}
}
