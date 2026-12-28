package main

import (
	"fmt"
	"strings"
)

// Build only the requested dictionary branches. Filtering a complete catalog
// UNION afterwards still gives Oracle expensive object/index views to plan and
// join, even for a single page of tables or triggers.
func oracleRequestedMetadataListQuery(schema, typeOwner string, constraints metadataListConstraints, sessionUser, tablesOnly bool) (oracleMetadataListQuery, bool) {
	kinds := normalizedMetadataObjectTypes(constraints.ObjectTypes)
	if len(kinds) == 0 {
		return oracleMetadataListQuery{}, false
	}
	requested := make(map[string]bool, len(kinds))
	for _, kind := range kinds {
		requested[kind] = true
	}
	prefix := "ALL_"
	if sessionUser {
		prefix = "USER_"
	}
	var args []any
	ownerPredicate := func(alias, owner string) string {
		if sessionUser {
			return "1=1"
		}
		args = append(args, owner)
		return fmt.Sprintf("%s.OWNER = :%d", alias, len(args))
	}
	typeColumn := "OBJECT_TYPE"
	selectList := "OBJECT_NAME, OBJECT_TYPE, COMMENTS, PARENT_SCHEMA, PARENT_NAME, OBJECT_STATUS, CREATED_AT, UPDATED_AT"
	orderSQL := oracleListObjectsOrderSQL
	parentColumns := ", CAST(NULL AS VARCHAR2(128)) AS PARENT_SCHEMA, CAST(NULL AS VARCHAR2(128)) AS PARENT_NAME"
	if tablesOnly {
		typeColumn = "TABLE_TYPE"
		selectList = "OBJECT_NAME, TABLE_TYPE, COMMENTS"
		orderSQL = oracleListTablesOrderSQL
		parentColumns = ""
	}
	// Object lists carry oracle validity (ALL_OBJECTS.STATUS) and timestamps
	// (CREATED / LAST_DDL_TIME); tables and synonyms stay on their specialized
	// dictionaries and project NULL timestamps until enrichObjectTimestamps fills
	// only the returned page. listTables (tablesOnly) keeps its three-column shape.
	statusProjection := func(expr string) string {
		if tablesOnly {
			return ""
		}
		return ", " + expr + " AS OBJECT_STATUS"
	}
	timestampProjection := func(createdExpr, updatedExpr string) string {
		if tablesOnly {
			return ""
		}
		return ", " + createdExpr + " AS CREATED_AT, " + updatedExpr + " AS UPDATED_AT"
	}
	objectTimestamps := timestampProjection("TO_CHAR(o.CREATED, 'YYYY-MM-DD HH24:MI:SS')", "TO_CHAR(o.LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS')")
	nullTimestamps := timestampProjection("CAST(NULL AS VARCHAR2(19))", "CAST(NULL AS VARCHAR2(19))")
	projection := func(name, kind string) string {
		comments := "CAST(NULL AS VARCHAR2(4000))"
		if kind == "TABLE" || kind == "VIEW" || kind == "MATERIALIZED_VIEW" {
			comments = "c.COMMENTS"
		}
		return fmt.Sprintf("SELECT %s AS OBJECT_NAME, '%s' AS %s, %s AS COMMENTS%s", name, kind, typeColumn, comments, parentColumns)
	}
	commentJoin := func(alias, name, kind string) string {
		dictionary, column := "TAB_COMMENTS", "TABLE_NAME"
		condition := " AND c.TABLE_TYPE = '" + kind + "'"
		if kind == "MATERIALIZED_VIEW" {
			dictionary, column, condition = "MVIEW_COMMENTS", "MVIEW_NAME", ""
		}
		owner := "c.OWNER = " + alias + ".OWNER AND "
		if sessionUser {
			owner = ""
		}
		return " LEFT JOIN " + prefix + dictionary + " c ON " + owner + "c." + column + " = " + name + condition
	}
	var branches []string
	if requested["TABLE"] {
		mvDictionary := prefix + "MVIEWS mv"
		mvOwner := "mv.OWNER = t.OWNER AND "
		mvName := "mv.MVIEW_NAME = t.TABLE_NAME"
		if sessionUser {
			// USER_MVIEWS is absent on some Oracle-compatible servers; classify
			// materialized views through USER_OBJECTS like the broad object query.
			mvDictionary = prefix + "OBJECTS mv"
			mvOwner = ""
			mvName = "mv.OBJECT_NAME = t.TABLE_NAME AND mv.OBJECT_TYPE = 'MATERIALIZED VIEW'"
		}
		branches = append(branches, projection("t.TABLE_NAME", "TABLE")+statusProjection("CAST(NULL AS VARCHAR2(8))")+nullTimestamps+
			" FROM "+prefix+"TABLES t"+commentJoin("t", "t.TABLE_NAME", "TABLE")+" WHERE "+ownerPredicate("t", schema)+" AND t.NESTED = 'NO'"+
			" AND NOT EXISTS (SELECT 1 FROM "+mvDictionary+" WHERE "+mvOwner+mvName+")")
	}
	if requested["VIEW"] {
		if tablesOnly {
			branches = append(branches, projection("v.VIEW_NAME", "VIEW")+
				" FROM "+prefix+"VIEWS v"+commentJoin("v", "v.VIEW_NAME", "VIEW")+" WHERE "+ownerPredicate("v", schema))
		} else {
			// ALL_OBJECTS is the canonical dictionary for view status (same source
			// the broad object list and DBeaver use); ALL_VIEWS has no STATUS.
			branches = append(branches, projection("o.OBJECT_NAME", "VIEW")+statusProjection("o.STATUS")+objectTimestamps+
				" FROM "+prefix+"OBJECTS o"+commentJoin("o", "o.OBJECT_NAME", "VIEW")+" WHERE "+ownerPredicate("o", schema)+" AND o.OBJECT_TYPE = 'VIEW'")
		}
	}
	if requested["MATERIALIZED_VIEW"] {
		if tablesOnly {
			branches = append(branches, projection("mv.MVIEW_NAME", "MATERIALIZED_VIEW")+
				" FROM "+prefix+"MVIEWS mv"+commentJoin("mv", "mv.MVIEW_NAME", "MATERIALIZED_VIEW")+" WHERE "+ownerPredicate("mv", schema))
		} else {
			branches = append(branches, projection("o.OBJECT_NAME", "MATERIALIZED_VIEW")+statusProjection("o.STATUS")+objectTimestamps+
				" FROM "+prefix+"OBJECTS o"+commentJoin("o", "o.OBJECT_NAME", "MATERIALIZED_VIEW")+" WHERE "+ownerPredicate("o", schema)+" AND o.OBJECT_TYPE = 'MATERIALIZED VIEW'")
		}
	}
	if !tablesOnly {
		addObjects := func(owner string, supported []string) {
			var objectTypes []string
			for _, kind := range supported {
				if requested[kind] {
					// The names come only from this fixed supported list.
					objectTypes = append(objectTypes, "'"+strings.ReplaceAll(kind, "_", " ")+"'")
				}
			}
			if len(objectTypes) == 0 {
				return
			}
			branches = append(branches, "SELECT o.OBJECT_NAME, REPLACE(o.OBJECT_TYPE, ' ', '_') AS OBJECT_TYPE, "+
				"CAST(NULL AS VARCHAR2(4000)) AS COMMENTS"+parentColumns+statusProjection("o.STATUS")+objectTimestamps+
				" FROM "+prefix+"OBJECTS o WHERE "+ownerPredicate("o", owner)+
				" AND o.OBJECT_TYPE IN ("+strings.Join(objectTypes, ",")+")")
		}
		addObjects(schema, []string{"PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "PACKAGE", "PACKAGE_BODY"})
		addObjects(typeOwner, []string{"TYPE", "TYPE_BODY"})
		if requested["INDEX"] {
			// An index must report the same validity whether it is listed in the broad
			// object list (ALL_OBJECTS.STATUS) or through an INDEX-only request, so this
			// branch joins the object dictionary instead of hardcoding a NULL status.
			// USER_INDEXES has no OWNER column; USER_OBJECTS is already user-scoped.
			indexJoin := "o.OWNER = i.OWNER AND o.OBJECT_NAME = i.INDEX_NAME"
			if sessionUser {
				indexJoin = "o.OBJECT_NAME = i.INDEX_NAME"
			}
			branches = append(branches, "SELECT i.INDEX_NAME AS OBJECT_NAME, 'INDEX' AS OBJECT_TYPE, "+
				"CAST(NULL AS VARCHAR2(4000)) AS COMMENTS, i.TABLE_OWNER AS PARENT_SCHEMA, i.TABLE_NAME AS PARENT_NAME"+
				statusProjection("o.STATUS")+objectTimestamps+
				" FROM "+prefix+"INDEXES i LEFT JOIN "+prefix+"OBJECTS o ON "+indexJoin+" AND o.OBJECT_TYPE = 'INDEX'"+
				" WHERE "+ownerPredicate("i", schema))
		}
		if requested["SYNONYM"] {
			branches = append(branches, projection("s.SYNONYM_NAME", "SYNONYM")+statusProjection("CAST(NULL AS VARCHAR2(8))")+nullTimestamps+
				" FROM "+prefix+"SYNONYMS s WHERE "+ownerPredicate("s", schema))
		}
	}
	if len(branches) == 0 {
		// Keep the existing handling of unsupported filter values.
		return oracleMetadataListQuery{}, false
	}
	return oracleConstrainedMetadataListQuery(strings.Join(branches, "\nUNION ALL\n"), selectList, typeColumn, orderSQL, args, constraints), true
}
