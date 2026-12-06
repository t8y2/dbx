package main

import (
	"database/sql"
	"fmt"
	"strings"
)

type oracleObjectTimestamps struct {
	createdAt *string
	updatedAt *string
}

func oracleObjectTimestamp(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	trimmed := strings.TrimSpace(value.String)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

// Read CREATED and LAST_DDL_TIME only for the returned TABLE/SYNONYM page so
// their enumeration queries stay on the specialized ALL_TABLES/ALL_SYNONYMS
// dictionaries without sorting ALL_OBJECTS (which can be very slow on 11g).
func (s *server) enrichObjectTimestamps(objects []objectInfo, schema string, sessionUser bool) {
	const batchSize = 500 // Below Oracle 11g's 1000-expression IN-list limit.
	for _, objectType := range []string{"TABLE", "SYNONYM"} {
		indexes := make(map[string][]int)
		names := make([]string, 0)
		for i, object := range objects {
			if object.ObjectType != objectType || object.CreatedAt != nil || object.UpdatedAt != nil {
				continue
			}
			if _, exists := indexes[object.Name]; !exists {
				names = append(names, object.Name)
			}
			indexes[object.Name] = append(indexes[object.Name], i)
		}
		for start := 0; start < len(names); start += batchSize {
			end := start + batchSize
			if end > len(names) {
				end = len(names)
			}
			timestamps, err := s.objectTimestampBatch(schema, objectType, names[start:end], sessionUser)
			if err != nil {
				// Timestamps are optional: permissions, cancellation and dictionary failures
				// must not discard the object list or repeat the same failing read.
				return
			}
			for name, ts := range timestamps {
				for _, i := range indexes[name] {
					if ts.createdAt != nil {
						value := *ts.createdAt
						objects[i].CreatedAt = &value
					}
					if ts.updatedAt != nil {
						value := *ts.updatedAt
						objects[i].UpdatedAt = &value
					}
				}
			}
		}
	}
}

func (s *server) objectTimestampBatch(schema, objectType string, names []string, sessionUser bool) (map[string]oracleObjectTimestamps, error) {
	query := "SELECT OBJECT_NAME, TO_CHAR(CREATED, 'YYYY-MM-DD HH24:MI:SS'), TO_CHAR(LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS') FROM ALL_OBJECTS WHERE OWNER = :1 AND OBJECT_TYPE = :2 AND SUBOBJECT_NAME IS NULL AND "
	args := []any{schema, objectType}
	if sessionUser {
		query = "SELECT OBJECT_NAME, TO_CHAR(CREATED, 'YYYY-MM-DD HH24:MI:SS'), TO_CHAR(LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS') FROM USER_OBJECTS WHERE OBJECT_TYPE = :1 AND SUBOBJECT_NAME IS NULL AND "
		args = []any{objectType}
	}
	binds := make([]string, 0, len(names))
	for _, name := range names {
		args = append(args, name)
		binds = append(binds, fmt.Sprintf(":%d", len(args)))
	}
	query += "OBJECT_NAME IN (" + strings.Join(binds, ", ") + ")"
	rows, err := s.queryRowsWithTimeout(query, args, 2)
	if err != nil {
		return nil, err
	}
	defer s.closeRows(rows)
	timestamps := make(map[string]oracleObjectTimestamps)
	for rows.Next() {
		var name string
		var createdAt, updatedAt sql.NullString
		if err := rows.Scan(&name, &createdAt, &updatedAt); err != nil {
			return nil, err
		}
		entry := oracleObjectTimestamps{
			createdAt: oracleObjectTimestamp(createdAt),
			updatedAt: oracleObjectTimestamp(updatedAt),
		}
		if entry.createdAt != nil || entry.updatedAt != nil {
			timestamps[name] = entry
		}
	}
	return timestamps, rows.Err()
}
