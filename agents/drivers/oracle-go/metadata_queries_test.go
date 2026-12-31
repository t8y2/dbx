package main

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestRequestedMetadataKindsExcludeUnrelatedDictionaries(t *testing.T) {
	tests := []struct {
		name                 string
		kinds                []string
		want                 []string
		unrelated            []string
		sessionUserWant      []string
		sessionUserUnrelated []string
	}{
		{"tables", []string{"TABLE"}, []string{"_TABLES", "_MVIEWS"}, []string{"_VIEWS", "_OBJECTS", "_INDEXES", "_SYNONYMS"},
			[]string{"_TABLES", "_OBJECTS", "'MATERIALIZED VIEW'"}, []string{"_VIEWS", "_MVIEWS", "_INDEXES", "_SYNONYMS"}},
		{"views", []string{"VIEW"}, []string{"_OBJECTS", "'VIEW'"}, []string{"_TABLES", "_VIEWS", "_MVIEWS", "_INDEXES", "_SYNONYMS"}, nil, nil},
		{"materialized views", []string{"MATERIALIZED_VIEW"}, []string{"_OBJECTS", "'MATERIALIZED VIEW'"}, []string{"_TABLES", "_VIEWS", "_MVIEWS", "_INDEXES", "_SYNONYMS"}, nil, nil},
		{"indexes", []string{"INDEX"}, []string{"_INDEXES", "I.TABLE_OWNER", "I.TABLE_NAME", "_OBJECTS", "O.STATUS"}, []string{"_TABLES", "_VIEWS", "_MVIEWS", "_SYNONYMS"}, nil, nil},
		{"triggers", []string{"TRIGGER"}, []string{"_OBJECTS", "'TRIGGER'"}, []string{"_TABLES", "_VIEWS", "_MVIEWS", "_INDEXES", "_SYNONYMS", "_SOURCE"}, nil, nil},
		{"routines", []string{"FUNCTION", "PACKAGE_BODY"}, []string{"_OBJECTS", "'FUNCTION'", "'PACKAGE BODY'"}, []string{"_TABLES", "_VIEWS", "_MVIEWS", "_INDEXES", "_SYNONYMS"}, nil, nil},
		{"synonyms", []string{"SYNONYM"}, []string{"_SYNONYMS"}, []string{"_TABLES", "_VIEWS", "_MVIEWS", "_OBJECTS", "_INDEXES"}, nil, nil},
		{"types", []string{"TYPE", "TYPE_BODY"}, []string{"_OBJECTS", "'TYPE'", "'TYPE BODY'"}, []string{"_TABLES", "_VIEWS", "_MVIEWS", "_INDEXES", "_SYNONYMS"}, nil, nil},
	}
	for _, test := range tests {
		for _, ownSchema := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/ownSchema=%t", test.name, ownSchema), func(t *testing.T) {
				constraints := metadataListConstraints{ObjectTypes: test.kinds, Limit: 51, Offset: 100}
				query := oracleListObjectsQuery("APP", constraints)
				if ownSchema {
					query = oracleListSessionUserObjectsQuery(constraints)
				}
				want, unrelated := test.want, test.unrelated
				if ownSchema && len(test.sessionUserWant) > 0 {
					want, unrelated = test.sessionUserWant, test.sessionUserUnrelated
				}
				upper := strings.ToUpper(query.SQL)
				for _, wantToken := range want {
					if !strings.Contains(upper, wantToken) {
						t.Errorf("requested metadata missing %s: %s", wantToken, query.SQL)
					}
				}
				for _, unrelatedToken := range unrelated {
					if strings.Contains(upper, unrelatedToken) {
						t.Errorf("requested kinds %v unnecessarily read %s: %s", test.kinds, unrelatedToken, query.SQL)
					}
				}
				if !strings.Contains(upper, "ROWNUM <=") || !strings.Contains(upper, "DBX_RN >") {
					t.Errorf("requested metadata lost server paging: %s", query.SQL)
				}
			})
		}
	}
}

// The same index must carry the same validity projection no matter which entry
// point lists it: the broad object list reads ALL_OBJECTS for INDEX rows, so an
// INDEX-only request must join ALL_OBJECTS instead of returning a NULL status.
func TestIndexValidityProjectedForBroadAndIndexOnlyQueries(t *testing.T) {
	for _, ownSchema := range []bool{false, true} {
		broad := oracleListObjectsQuery("APP", metadataListConstraints{})
		indexOnly := oracleListObjectsQuery("APP", metadataListConstraints{ObjectTypes: []string{"INDEX"}})
		if ownSchema {
			broad = oracleListSessionUserObjectsQuery(metadataListConstraints{})
			indexOnly = oracleListSessionUserObjectsQuery(metadataListConstraints{ObjectTypes: []string{"INDEX"}})
		}
		for name, query := range map[string]oracleMetadataListQuery{"broad": broad, "index-only": indexOnly} {
			if !strings.Contains(strings.ToUpper(query.SQL), "O.STATUS AS OBJECT_STATUS") {
				t.Errorf("ownSchema=%t %s listing should read the object status: %s", ownSchema, name, query.SQL)
			}
		}
		upperIndexOnly := strings.ToUpper(indexOnly.SQL)
		if strings.Contains(upperIndexOnly, "CAST(NULL AS VARCHAR2(8)) AS OBJECT_STATUS") {
			t.Errorf("ownSchema=%t index-only listing must not hardcode a NULL status: %s", ownSchema, indexOnly.SQL)
		}
		if !strings.Contains(upperIndexOnly, "_OBJECTS") {
			t.Errorf("ownSchema=%t index-only listing should join the object dictionary: %s", ownSchema, indexOnly.SQL)
		}
	}
}

func TestRequestedTableKindsExcludeUnrelatedDictionaries(t *testing.T) {
	for _, ownSchema := range []bool{false, true} {
		constraints := metadataListConstraints{ObjectTypes: []string{"TABLE"}, Filter: "ord_%", Limit: 20, Offset: 40}
		query := oracleListTablesQuery("APP", constraints)
		if ownSchema {
			query = oracleListSessionUserTablesQuery(constraints)
		}
		upper := strings.ToUpper(query.SQL)
		if strings.Contains(upper, "_VIEWS") || strings.Contains(upper, "_INDEXES") || (!ownSchema && strings.Contains(upper, "_OBJECTS")) {
			t.Errorf("table-only page includes unrelated dictionaries: %s", query.SQL)
		}
		if ownSchema {
			// Own-schema classification must not depend on USER_MVIEWS.
			if strings.Contains(upper, "_MVIEWS") {
				t.Errorf("session-user table-only page should not read USER_MVIEWS: %s", query.SQL)
			}
			if !strings.Contains(upper, "NOT EXISTS") || !strings.Contains(upper, "MV.OBJECT_NAME = T.TABLE_NAME") || !strings.Contains(upper, "MV.OBJECT_TYPE = 'MATERIALIZED VIEW'") {
				t.Errorf("materialized view backing tables must remain excluded via USER_OBJECTS: %s", query.SQL)
			}
		} else if !strings.Contains(upper, "NOT EXISTS") || !strings.Contains(upper, "MV.MVIEW_NAME = T.TABLE_NAME") {
			t.Errorf("materialized view backing tables must remain excluded: %s", query.SQL)
		}
		if !reflect.DeepEqual(query.Args[len(query.Args)-4:], []any{"%O%R%D%\\_%\\%%", "TABLE", 60, 40}) {
			t.Errorf("filter or paging changed: %#v", query.Args)
		}
	}
}

func TestSessionUserRequestedObjectsAvoidMissingDictionaryViews(t *testing.T) {
	for _, kinds := range [][]string{{"TABLE"}, {"TABLE", "VIEW"}, {"TABLE", "MATERIALIZED_VIEW"}} {
		query := oracleListSessionUserObjectsQuery(metadataListConstraints{ObjectTypes: kinds})
		upper := strings.ToUpper(query.SQL)
		if strings.Contains(upper, "USER_MVIEWS") || strings.Contains(upper, "USER_VIEWS") {
			t.Errorf("session-user kinds %v must not read USER_MVIEWS/USER_VIEWS: %s", kinds, query.SQL)
		}
		if !strings.Contains(upper, "USER_OBJECTS") || !strings.Contains(upper, "USER_TABLES") {
			t.Errorf("session-user kinds %v should classify tables via USER_OBJECTS: %s", kinds, query.SQL)
		}
	}
}
