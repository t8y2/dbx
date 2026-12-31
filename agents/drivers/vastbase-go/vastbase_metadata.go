package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	pq "gitcode.com/opengauss/openGauss-connector-go-pq"
)

const metadataTimeout = 15 * time.Second

// Escape '_' so only Vastbase internal SYS_/XLOG_ prefixes are hidden; names
// such as SYSTEMS and SYSLOG may be user-created schemas in MySQL mode.
const vastbaseMySQLCompatListSchemasSQL = `SELECT schema_name FROM information_schema.schemata WHERE UPPER(schema_name) <> 'INFORMATION_SCHEMA' AND UPPER(schema_name) NOT LIKE 'SYS\_%' ESCAPE '\' AND UPPER(schema_name) NOT LIKE 'XLOG\_%' ESCAPE '\' ORDER BY schema_name`

var postgresDataTypes = []string{
	"bigint", "bigserial", "bit", "bit varying", "boolean", "bytea", "char", "character",
	"character varying", "date", "decimal", "double precision", "integer", "interval", "json",
	"jsonb", "money", "numeric", "real", "smallint", "smallserial", "serial", "text", "time",
	"time with time zone", "timestamp", "timestamp with time zone", "uuid", "varchar", "xml",
}

type vastbaseMode struct {
	compatibilityMode         string
	compatibilityModeRaw      string
	postgresCatalog           bool
	mysqlCompat               bool
	sqlServerIdentity         bool
	supportsDisableConstraint bool
}

type databaseInfo struct {
	Name string `json:"name"`
	// CompatibilityMode lets the desktop decide which object groups exist in
	// this database: Oracle-compatible databases expose packages, the other
	// modes do not. Agent connections never reach the native openGauss probe,
	// so without this field the A-mode package entry stays unreachable.
	CompatibilityMode string `json:"compatibility_mode,omitempty"`
}

type tableInfo struct {
	Name      string  `json:"name"`
	TableType string  `json:"table_type"`
	Comment   *string `json:"comment"`
}

type objectInfo struct {
	Name           string  `json:"name"`
	ObjectType     string  `json:"object_type"`
	Schema         string  `json:"schema"`
	Comment        *string `json:"comment"`
	Valid          *bool   `json:"valid,omitempty"`
	CustomTypeKind *string `json:"custom_type_kind,omitempty"`
	HasMembers     *bool   `json:"has_members,omitempty"`
}

type metadataListConstraints struct {
	Filter      string
	Limit       int
	Offset      int
	ObjectTypes []string
}

type columnInfo struct {
	Name                   string  `json:"name"`
	DataType               string  `json:"data_type"`
	ResolvedSchema         *string `json:"resolved_schema,omitempty"`
	FullDataType           string  `json:"-"`
	IsNullable             bool    `json:"is_nullable"`
	ColumnDefault          *string `json:"column_default"`
	IsPrimaryKey           bool    `json:"is_primary_key"`
	Extra                  *string `json:"extra"`
	Comment                *string `json:"comment"`
	NumericPrecision       *int    `json:"numeric_precision"`
	NumericScale           *int    `json:"numeric_scale"`
	CharacterMaximumLength *int    `json:"character_maximum_length"`
}

type indexInfo struct {
	Name            string   `json:"name"`
	Columns         []string `json:"columns"`
	IsUnique        bool     `json:"is_unique"`
	IsPrimary       bool     `json:"is_primary"`
	Filter          *string  `json:"filter"`
	IndexType       *string  `json:"index_type"`
	IncludedColumns []string `json:"included_columns"`
	Comment         *string  `json:"comment"`
}

type vastbaseCatalogIndex struct {
	name          string
	indexType     string
	unique        bool
	primary       bool
	columnNumbers string
}

func (i indexInfo) MarshalJSON() ([]byte, error) {
	type alias indexInfo
	value := alias(i)
	if value.Columns == nil {
		value.Columns = []string{}
	}
	if value.IncludedColumns == nil {
		value.IncludedColumns = []string{}
	}
	return json.Marshal(value)
}

type foreignKeyInfo struct {
	Name      string `json:"name"`
	Column    string `json:"column"`
	RefTable  string `json:"ref_table"`
	RefColumn string `json:"ref_column"`
}

type constraintInfo struct {
	Name              string   `json:"name"`
	ConstraintType    string   `json:"constraint_type"`
	Definition        string   `json:"definition"`
	Columns           []string `json:"columns"`
	RefSchema         *string  `json:"ref_schema,omitempty"`
	RefTable          *string  `json:"ref_table,omitempty"`
	RefColumns        []string `json:"ref_columns"`
	MatchType         *string  `json:"match_type,omitempty"`
	OnUpdate          *string  `json:"on_update,omitempty"`
	OnDelete          *string  `json:"on_delete,omitempty"`
	Deferrable        bool     `json:"deferrable"`
	InitiallyDeferred bool     `json:"initially_deferred"`
	Enabled           bool     `json:"enabled"`
	Valid             bool     `json:"valid"`
}

type triggerInfo struct {
	Name   string `json:"name"`
	Event  string `json:"event"`
	Timing string `json:"timing"`
}

func (s *server) identifierQuote() string {
	// Vastbase MySQL compatibility mode follows MySQL identifier quoting;
	// other modes retain the PostgreSQL-compatible double quote.
	if s.mode.mysqlCompat {
		return "`"
	}
	return `"`
}

func (s *server) connectionInfo() (map[string]any, error) {
	db, err := s.metadataDatabase()
	if err != nil {
		return nil, err
	}
	var database, username, version string
	var schema sql.NullString
	err = db.QueryRow("SELECT current_database(), current_user, version(), current_schema()").Scan(&database, &username, &version, &schema)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"database": database, "username": username, "version": version, "schema": schema.String,
		"compatibilityMode": s.mode.compatibilityMode, "compatibilityModeRaw": s.mode.compatibilityModeRaw,
		"mysql_compat_mode": s.mode.mysqlCompat,
		"identifierQuote":   s.identifierQuote(),
		"databaseInfo": map[string]string{
			"productName":            "Vastbase",
			"productVersion":         version,
			"unquotedIdentifierCase": "lower",
			"quotedIdentifierCase":   "mixed",
			"driverName":             agentDriverName,
			"driverVersion":          agentDriverVersion,
		},
	}, nil
}

func (s *server) listDatabases() ([]databaseInfo, error) {
	// datcompatibility exists on every openGauss-derived kernel and is what the
	// desktop compares against "A"; older or pruned catalogs fall back to a
	// name-only listing so the database picker keeps working.
	for _, catalogs := range [][2]string{{"sys_catalog", "sys"}, {"pg_catalog", "pg"}} {
		query := fmt.Sprintf(
			"SELECT datname, datcompatibility FROM %s.%s_database WHERE NOT datistemplate AND datallowconn ORDER BY datname",
			catalogs[0], catalogs[1])
		rows, err := s.metadataQuery(query)
		if err != nil {
			continue
		}
		result := []databaseInfo{}
		for rows.Next() {
			var name string
			var mode sql.NullString
			if rows.Scan(&name, &mode) == nil {
				result = append(result, databaseInfo{Name: name, CompatibilityMode: strings.TrimSpace(mode.String)})
			}
		}
		err = rows.Err()
		_ = rows.Close()
		if err == nil && len(result) > 0 {
			return result, nil
		}
	}
	queries := []string{
		"SELECT datname FROM sys_catalog.sys_database WHERE NOT datistemplate AND datallowconn ORDER BY datname",
		"SELECT datname FROM pg_catalog.pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname",
		"SELECT current_database()",
	}
	for _, query := range queries {
		rows, err := s.metadataQuery(query)
		if err != nil {
			continue
		}
		result := []databaseInfo{}
		for rows.Next() {
			var name string
			if rows.Scan(&name) == nil {
				result = append(result, databaseInfo{Name: name})
			}
		}
		err = rows.Err()
		_ = rows.Close()
		if err == nil && len(result) > 0 {
			return result, nil
		}
	}
	return []databaseInfo{{Name: s.params.Database, CompatibilityMode: s.mode.compatibilityModeRaw}}, nil
}

func vastbaseListSchemasSQL(mode vastbaseMode, showSystemSchemas bool) string {
	if mode.mysqlCompat {
		if showSystemSchemas {
			return "SELECT schema_name FROM information_schema.schemata ORDER BY schema_name"
		}
		return vastbaseMySQLCompatListSchemasSQL
	}
	if mode.postgresCatalog {
		if showSystemSchemas {
			return "SELECT nspname FROM pg_catalog.pg_namespace ORDER BY nspname"
		}
		return "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%' ORDER BY nspname"
	}
	if showSystemSchemas {
		return "SELECT nspname FROM sys_catalog.sys_namespace ORDER BY nspname"
	}
	return "SELECT nspname FROM sys_catalog.sys_namespace WHERE nspname NOT LIKE 'sys_temp_%' AND nspname NOT LIKE 'sys_toast_temp_%' ORDER BY nspname"
}

func (s *server) listSchemas(visible []string, showSystemSchemas bool) ([]string, error) {
	query := vastbaseListSchemasSQL(s.mode, showSystemSchemas)
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	allowed := stringSet(visible)
	result := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		if len(allowed) == 0 || allowed[strings.ToLower(name)] {
			result = append(result, name)
		}
	}
	return result, rows.Err()
}

func (s *server) listTables(schema string, constraints metadataListConstraints) ([]tableInfo, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	if !constraintsAllowsTableLike(constraints) {
		return []tableInfo{}, nil
	}
	catalog := "sys_catalog"
	if s.mode.postgresCatalog {
		catalog = "pg_catalog"
	}
	query := fmt.Sprintf(`SELECT c.relname,
CASE c.relkind WHEN 'r' THEN 'TABLE' WHEN 'p' THEN 'TABLE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED_VIEW' WHEN 'f' THEN 'FOREIGN_TABLE' ELSE 'TABLE' END,
obj_description(c.oid)
FROM %s.%s_class c
JOIN %s.%s_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') ORDER BY c.relname`, catalog, catalogPrefix(catalog), catalog, catalogPrefix(catalog))
	rows, err := s.cachedListTablesQuery(query, effective)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []tableInfo{}
	for rows.Next() {
		var name, kind string
		var comment sql.NullString
		if err := rows.Scan(&name, &kind, &comment); err != nil {
			return nil, err
		}
		item := tableInfo{Name: name, TableType: normalizeTableType(kind), Comment: nullStringPtr(comment)}
		if constraintsMatch(constraints, item.Name, item.TableType) {
			result = append(result, item)
		}
	}
	return pageTables(result, constraints), rows.Err()
}

func (s *server) cachedListTablesQuery(query, schema string) (*sql.Rows, error) {
	if s.connectionRuntime != nil && !s.sessionAffinity {
		return s.connectionRuntime.queryListTables(query, schema)
	}
	db, err := s.requireDB()
	if err != nil {
		return nil, err
	}
	if s.listTablesStatement == nil {
		statement, prepareErr := db.Prepare(query)
		if prepareErr != nil {
			return nil, prepareErr
		}
		s.listTablesStatement = statement
	}
	return s.listTablesStatement.Query(schema)
}

func (s *server) getTableComment(schema, table string) (*string, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	catalog := "sys_catalog"
	if s.mode.postgresCatalog {
		catalog = "pg_catalog"
	}
	prefix := catalogPrefix(catalog)
	query := fmt.Sprintf(`SELECT obj_description(c.oid)
FROM %s.%s_class c
JOIN %s.%s_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = %s AND c.relname = %s AND c.relkind IN ('r','p','v','m','f')
LIMIT 1`, catalog, prefix, catalog, prefix, quoteLiteral(effective), quoteLiteral(table))
	var comment sql.NullString
	if err := s.requireDBQueryRow(query, &comment); err != nil {
		if err == sql.ErrNoRows {
			return nil, nil
		}
		return nil, err
	}
	return nullStringPtr(comment), nil
}

// listCustomTypes lists user-defined types visible in the given schema.
//
// Only explicitly created types are returned: base types (b), standalone
// composite types (c), domains (d), enums (e), ranges (r) and multiranges (m).
// Relation auto-generated row types (table/view/materialized view/foreign
// table/partitioned table) are excluded via `typrelid = 0 OR relkind = 'c'`,
// and array companion types are excluded via `typelem = 0`. MySQL
// compatibility mode has no pg_type catalog contract and returns nothing.
//
// The comment join scopes description entries to the type catalog itself via
// a regclass cast. `t.tableoid` cannot be used because Kingbase's native
// sys_type catalog has no tableoid system column. Kingbase and Vastbase both
// key COMMENT ON TYPE entries with the pg_type identity (oid 1247) even when
// the server is in sys_catalog compatibility mode, so the filter always
// references pg_catalog.pg_type.
func (s *server) listCustomTypes(schema string) ([]objectInfo, error) {
	if s.mode.mysqlCompat {
		return []objectInfo{}, nil
	}
	catalog := "sys_catalog"
	if s.mode.postgresCatalog {
		catalog = "pg_catalog"
	}
	prefix := catalogPrefix(catalog)
	query := fmt.Sprintf(`SELECT t.typname, d.description, t.typtype::text,
CASE
  WHEN t.typtype = 'c' THEN EXISTS (
    SELECT 1 FROM %s.%s_attribute a
    WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
  )
  WHEN t.typtype = 'e' THEN EXISTS (
    SELECT 1 FROM %s.%s_enum e WHERE e.enumtypid = t.oid
  )
  ELSE false
END AS has_members
FROM %s.%s_type t
JOIN %s.%s_namespace n ON n.oid = t.typnamespace
LEFT JOIN %s.%s_class c ON c.oid = t.typrelid
LEFT JOIN %s.%s_description d ON d.objoid = t.oid AND d.classoid = 'pg_catalog.pg_type'::regclass AND d.objsubid = 0
WHERE n.nspname = %s
  AND t.typtype IN ('b','c','d','e','r','m')
  AND t.typisdefined
  AND t.typelem = 0
  AND (t.typrelid = 0 OR c.relkind = 'c')
  AND n.nspname <> 'pg_catalog'
  AND n.nspname <> 'information_schema'
  AND n.nspname NOT LIKE 'pg_toast%%'
  AND n.nspname NOT LIKE 'pg_temp%%'
ORDER BY t.typname`, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(schema))
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []objectInfo{}
	for rows.Next() {
		var name, kindCode string
		var comment sql.NullString
		var hasMembers bool
		if err := rows.Scan(&name, &comment, &kindCode, &hasMembers); err != nil {
			return nil, err
		}
		kind, ok := customTypeKindFromCode(kindCode)
		if !ok {
			continue
		}
		kindValue := string(kind)
		result = append(result, objectInfo{Name: name, ObjectType: "TYPE", Schema: schema, Comment: nullStringPtr(comment), CustomTypeKind: &kindValue, HasMembers: &hasMembers})
	}
	return result, rows.Err()
}

func isSystemSchema(schema string) bool {
	return schema == "pg_catalog" || schema == "information_schema" || strings.HasPrefix(schema, "pg_toast") || strings.HasPrefix(schema, "pg_temp")
}

type customTypeKind string

const (
	customTypeKindBase       customTypeKind = "base"
	customTypeKindComposite  customTypeKind = "composite"
	customTypeKindDomain     customTypeKind = "domain"
	customTypeKindEnum       customTypeKind = "enum"
	customTypeKindRange      customTypeKind = "range"
	customTypeKindMultirange customTypeKind = "multirange"
)

type customTypeMember struct {
	Name      string  `json:"name"`
	DataType  string  `json:"dataType"`
	Ordinal   int32   `json:"ordinal"`
	Nullable  *bool   `json:"nullable,omitempty"`
	Default   *string `json:"default,omitempty"`
	Comment   *string `json:"comment,omitempty"`
	EnumValue *string `json:"enumValue,omitempty"`
}

type customTypeDomainConstraint struct {
	Name       string `json:"name"`
	Definition string `json:"definition"`
}

type customTypeProperties struct {
	BaseType                 *string                      `json:"baseType,omitempty"`
	NotNull                  *bool                        `json:"notNull,omitempty"`
	Default                  *string                      `json:"default,omitempty"`
	Collation                *string                      `json:"collation,omitempty"`
	DomainConstraints        []customTypeDomainConstraint `json:"domainConstraints"`
	RangeSubtype             *string                      `json:"rangeSubtype,omitempty"`
	RangeMultirangeName      *string                      `json:"rangeMultirangeName,omitempty"`
	RangeCanonicalFunction   *string                      `json:"rangeCanonicalFunction,omitempty"`
	RangeSubtypeDiffFunction *string                      `json:"rangeSubtypeDiffFunction,omitempty"`
	RangeSubtypeOpclass      *string                      `json:"rangeSubtypeOpclass,omitempty"`
	InputFunction            *string                      `json:"inputFunction,omitempty"`
	OutputFunction           *string                      `json:"outputFunction,omitempty"`
	ReceiveFunction          *string                      `json:"receiveFunction,omitempty"`
	SendFunction             *string                      `json:"sendFunction,omitempty"`
	AnalyzeFunction          *string                      `json:"analyzeFunction,omitempty"`
	Internallength           *int32                       `json:"internallength,omitempty"`
	PassedByValue            *bool                        `json:"passedByValue,omitempty"`
	Alignment                *string                      `json:"alignment,omitempty"`
	Storage                  *string                      `json:"storage,omitempty"`
}

type customTypeDdl struct {
	SQL      string   `json:"sql"`
	Complete bool     `json:"complete"`
	Warnings []string `json:"warnings,omitempty"`
}

type customTypeDetails struct {
	Name       string               `json:"name"`
	Schema     string               `json:"schema"`
	Kind       customTypeKind       `json:"kind"`
	Comment    *string              `json:"comment,omitempty"`
	Members    []customTypeMember   `json:"members"`
	Properties customTypeProperties `json:"properties"`
	DDL        *customTypeDdl       `json:"ddl,omitempty"`
}

// customTypeCatalogQueries carries catalog-aware SQL fragments for type
// details. Vastbase exposes pg_get_expr/pg_get_constraintdef under the sys_
// prefix in system-catalog mode, so the function names follow the catalog.
type customTypeCatalogQueries struct {
	general                      string
	enumMembers                  string
	compositeMembers             string
	domainBaseType               string
	domainRenderedDefault        string
	domainConstraints            string
	rangeAttributes              string
	rangeAttributesForMultirange string
	rangeMultirange              string
	collationName                string
}

// qualifiedCatalogTypeExpression keeps user-defined type references usable
// outside the current search_path while retaining format_type's typmod output
// for built-in pg_catalog types.
func qualifiedCatalogTypeExpression(typeAlias, namespaceAlias, elementAlias, elementNamespaceAlias, oidExpression, typmodExpression string) string {
	return fmt.Sprintf(`CASE
  WHEN %s.typelem <> 0 AND %s.nspname <> 'pg_catalog'
    THEN quote_ident(%s.nspname) || '.' || quote_ident(%s.typname) || '[]'
  WHEN %s.nspname <> 'pg_catalog'
    THEN quote_ident(%s.nspname) || '.' || quote_ident(%s.typname)
  ELSE format_type(%s, %s)
END`, typeAlias, elementNamespaceAlias, elementNamespaceAlias, elementAlias, namespaceAlias, namespaceAlias, typeAlias, oidExpression, typmodExpression)
}

func customTypeCatalogQueriesFor(catalog, prefix, schema, name string) customTypeCatalogQueries {
	getExpr := prefix + "_get_expr"
	getConstraintDef := prefix + "_get_constraintdef"
	typeTable := catalog + "." + prefix + "_type"
	namespaceTable := catalog + "." + prefix + "_namespace"
	classTable := catalog + "." + prefix + "_class"
	descriptionTable := catalog + "." + prefix + "_description"
	procTable := catalog + "." + prefix + "_proc"
	collationTable := catalog + "." + prefix + "_collation"
	enumTable := catalog + "." + prefix + "_enum"
	attributeTable := catalog + "." + prefix + "_attribute"
	attrdefTable := catalog + "." + prefix + "_attrdef"
	constraintTable := catalog + "." + prefix + "_constraint"
	rangeTable := catalog + "." + prefix + "_range"
	opclassTable := catalog + "." + prefix + "_opclass"
	quotedSchema := quoteLiteral(schema)
	quotedName := quoteLiteral(name)
	compositeMemberType := qualifiedCatalogTypeExpression("at", "atn", "elem", "elem_n", "a.atttypid", "a.atttypmod")
	domainBaseType := qualifiedCatalogTypeExpression("t", "n", "elem", "elem_n", "t.oid", "%[2]d::int4")
	rangeSubtype := qualifiedCatalogTypeExpression("st", "stn", "elem", "elem_n", "r.rngsubtype", "NULL::integer")
	return customTypeCatalogQueries{
		general: fmt.Sprintf(`SELECT t.oid, t.typtype::text, t.typisdefined,
t.typbasetype, t.typnotnull, t.typrelid, t.typelem, t.typcollation,
t.typdefaultbin, t.typdefault, t.typlen, t.typbyval,
t.typalign::text, t.typstorage::text, t.typtypmod,
pi.proname, po.proname, pr.proname, ps.proname, pa.proname,
d.description,
CASE WHEN t.typrelid != 0 THEN (SELECT c.relkind::text FROM %s c WHERE c.oid = t.typrelid) END,
CASE WHEN cl.oid IS NULL THEN NULL ELSE quote_ident(ncl.nspname) || '.' || quote_ident(cl.collname) END
FROM %s t
JOIN %s n ON n.oid = t.typnamespace
LEFT JOIN %s d ON d.objoid = t.oid AND d.classoid = 'pg_catalog.pg_type'::regclass AND d.objsubid = 0
LEFT JOIN %s pi ON pi.oid = t.typinput
LEFT JOIN %s po ON po.oid = t.typoutput
LEFT JOIN %s pr ON pr.oid = t.typreceive
LEFT JOIN %s ps ON ps.oid = t.typsend
LEFT JOIN %s pa ON pa.oid = t.typanalyze
LEFT JOIN %s cl ON cl.oid = t.typcollation
LEFT JOIN %s ncl ON ncl.oid = cl.collnamespace
WHERE n.nspname = %s AND t.typname = %s`, classTable, typeTable, namespaceTable, descriptionTable, procTable, procTable, procTable, procTable, procTable, collationTable, namespaceTable, quotedSchema, quotedName),
		enumMembers: fmt.Sprintf(`SELECT e.enumlabel, e.enumsortorder
FROM %s e
WHERE e.enumtypid = %%d ORDER BY e.enumsortorder`, enumTable),
		compositeMembers: fmt.Sprintf(`SELECT a.attname, %s, a.attnum,
NOT a.attnotnull, a.atthasdef, %s(ad.adbin, ad.adrelid), %%s
FROM %s a
JOIN %s at ON at.oid = a.atttypid
JOIN %s atn ON atn.oid = at.typnamespace
LEFT JOIN %s elem ON elem.oid = at.typelem
LEFT JOIN %s elem_n ON elem_n.oid = elem.typnamespace
LEFT JOIN %s ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
WHERE a.attrelid = %%d AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, compositeMemberType, getExpr, attributeTable, typeTable, namespaceTable, typeTable, namespaceTable, attrdefTable),
		domainBaseType: fmt.Sprintf(`SELECT %s
FROM %s t
JOIN %s n ON n.oid = t.typnamespace
LEFT JOIN %s elem ON elem.oid = t.typelem
LEFT JOIN %s elem_n ON elem_n.oid = elem.typnamespace
WHERE t.oid = %%[1]d`, domainBaseType, typeTable, namespaceTable, typeTable, namespaceTable),
		domainRenderedDefault: fmt.Sprintf(`SELECT %s(t.typdefaultbin, 0)
FROM %s t WHERE t.oid = %%d`, getExpr, typeTable),
		domainConstraints: fmt.Sprintf(`SELECT c.conname, %s(c.oid, true) FROM %s c WHERE c.contypid = %%d ORDER BY c.conname`, getConstraintDef, constraintTable),
		rangeAttributes: fmt.Sprintf(`SELECT %s, quote_ident(ncan.nspname) || '.' || quote_ident(pcan.proname), quote_ident(ndiff.nspname) || '.' || quote_ident(pdiff.proname), quote_ident(nopc.nspname) || '.' || quote_ident(opc.opcname)
FROM %s r
JOIN %s st ON st.oid = r.rngsubtype
JOIN %s stn ON stn.oid = st.typnamespace
LEFT JOIN %s elem ON elem.oid = st.typelem
LEFT JOIN %s elem_n ON elem_n.oid = elem.typnamespace
LEFT JOIN %s pcan ON pcan.oid = r.rngcanonical
LEFT JOIN %s pdiff ON pdiff.oid = r.rngsubdiff
LEFT JOIN %s opc ON opc.oid = r.rngsubopc
LEFT JOIN %s ncan ON ncan.oid = pcan.pronamespace
LEFT JOIN %s ndiff ON ndiff.oid = pdiff.pronamespace
LEFT JOIN %s nopc ON nopc.oid = opc.opcnamespace
WHERE r.rngtypid = %%d`, rangeSubtype, rangeTable, typeTable, namespaceTable, typeTable, namespaceTable, procTable, procTable, opclassTable, namespaceTable, namespaceTable, namespaceTable),
		rangeAttributesForMultirange: fmt.Sprintf(`SELECT %s, quote_ident(ncan.nspname) || '.' || quote_ident(pcan.proname), quote_ident(ndiff.nspname) || '.' || quote_ident(pdiff.proname), quote_ident(nopc.nspname) || '.' || quote_ident(opc.opcname)
FROM %s r
JOIN %s st ON st.oid = r.rngsubtype
JOIN %s stn ON stn.oid = st.typnamespace
LEFT JOIN %s elem ON elem.oid = st.typelem
LEFT JOIN %s elem_n ON elem_n.oid = elem.typnamespace
LEFT JOIN %s pcan ON pcan.oid = r.rngcanonical
LEFT JOIN %s pdiff ON pdiff.oid = r.rngsubdiff
LEFT JOIN %s opc ON opc.oid = r.rngsubopc
LEFT JOIN %s ncan ON ncan.oid = pcan.pronamespace
LEFT JOIN %s ndiff ON ndiff.oid = pdiff.pronamespace
LEFT JOIN %s nopc ON nopc.oid = opc.opcnamespace
WHERE r.rngmultitypid = %%d`, rangeSubtype, rangeTable, typeTable, namespaceTable, typeTable, namespaceTable, procTable, procTable, opclassTable, namespaceTable, namespaceTable, namespaceTable),
		rangeMultirange: fmt.Sprintf(`SELECT mt.typname
FROM %s r
JOIN %s mt ON mt.oid = r.rngmultitypid
WHERE r.rngtypid = %%d`, rangeTable, typeTable),
		collationName: fmt.Sprintf(`SELECT quote_ident(ncl.nspname) || '.' || quote_ident(cl.collname) FROM %s cl JOIN %s ncl ON ncl.oid = cl.collnamespace WHERE cl.oid = %%d`, collationTable, namespaceTable),
	}
}

// getTypeDetails returns read-only details of a user-defined type. MySQL
// compatibility mode is explicitly unsupported instead of running PostgreSQL
// catalog SQL against a MySQL-mode server.
func (s *server) getTypeDetails(schema, name string) (*customTypeDetails, error) {
	if s.mode.mysqlCompat {
		return nil, errors.New("type details are not supported in MySQL compatibility mode")
	}
	schema = strings.TrimSpace(schema)
	name = strings.TrimSpace(name)
	if schema == "" || name == "" {
		return nil, errors.New("schema and type name are required")
	}
	if isSystemSchema(schema) {
		return nil, fmt.Errorf("system schema %s is not supported for custom type details", schema)
	}
	catalog := "sys_catalog"
	if s.mode.postgresCatalog {
		catalog = "pg_catalog"
	}
	prefix := catalogPrefix(catalog)
	queries := customTypeCatalogQueriesFor(catalog, prefix, schema, name)

	rows, err := s.metadataQuery(queries.general)
	if err != nil {
		return nil, fmt.Errorf("failed to locate custom type %s.%s: %w", schema, name, err)
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("failed to read type %s.%s: %w", schema, name, err)
		}
		return nil, fmt.Errorf("custom type %s.%s does not exist", schema, name)
	}
	var oid, typbasetype, typrelid, typelem, typcollation int64
	var typtype, typalign, typstorage string
	var typisdefined, typnotnull, typbyval bool
	var typdefaultbin, typdefault, inputFn, outputFn, receiveFn, sendFn, analyzeFn, comment, collname, relkind sql.NullString
	var typlen sql.NullInt64
	var typtypmod int64
	if err := rows.Scan(&oid, &typtype, &typisdefined, &typbasetype, &typnotnull, &typrelid, &typelem, &typcollation, &typdefaultbin, &typdefault, &typlen, &typbyval, &typalign, &typstorage, &typtypmod, &inputFn, &outputFn, &receiveFn, &sendFn, &analyzeFn, &comment, &relkind, &collname); err != nil {
		return nil, fmt.Errorf("failed to read type %s.%s: %w", schema, name, err)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if !typisdefined {
		return nil, fmt.Errorf("custom type %s.%s is not fully defined", schema, name)
	}
	if typelem != 0 {
		return nil, fmt.Errorf("custom type %s.%s is an array companion type", schema, name)
	}
	kind, ok := customTypeKindFromCode(typtype)
	if !ok {
		return nil, fmt.Errorf("custom type %s.%s is a pseudo type (typtype=%s)", schema, name, typtype)
	}
	if relkind.Valid && relkind.String != "" && relkind.String != "c" {
		return nil, fmt.Errorf("%s.%s is the auto-generated row type of a relation, not an independent custom type", schema, name)
	}

	properties := customTypeCommonProperties(inputFn, outputFn, receiveFn, sendFn, analyzeFn, typlen, typbyval, typalign, typstorage)
	properties.DomainConstraints = []customTypeDomainConstraint{}
	details := &customTypeDetails{
		Name:       name,
		Schema:     schema,
		Kind:       kind,
		Comment:    nullStringPtr(comment),
		Members:    []customTypeMember{},
		Properties: properties,
	}

	var warnings []string
	switch kind {
	case customTypeKindEnum:
		details.Members, err = s.customTypeEnumMembers(queries.enumMembers, oid)
		if err != nil {
			return nil, err
		}
	case customTypeKindComposite:
		details.Members, err = s.customTypeCompositeMembers(catalog, prefix, queries.compositeMembers, typrelid)
		if err != nil {
			return nil, err
		}
	case customTypeKindDomain:
		warnings = append(warnings, s.customTypeDomainAttributes(queries, &details.Properties, oid, typbasetype, typtypmod, typnotnull, typdefaultbin, typdefault, typcollation, collname)...)
	case customTypeKindRange:
		warnings = append(warnings, s.customTypeRangeAttributes(queries, &details.Properties, oid, false)...)
	case customTypeKindMultirange:
		warnings = append(warnings, s.customTypeRangeAttributes(queries, &details.Properties, oid, true)...)
	case customTypeKindBase:
	}
	details.DDL = buildCustomTypeDDL(schema, name, kind, inputFn, &details.Members, &details.Properties, warnings)
	return details, nil
}

func customTypeKindFromCode(code string) (customTypeKind, bool) {
	switch code {
	case "b":
		return customTypeKindBase, true
	case "c":
		return customTypeKindComposite, true
	case "d":
		return customTypeKindDomain, true
	case "e":
		return customTypeKindEnum, true
	case "r":
		return customTypeKindRange, true
	case "m":
		return customTypeKindMultirange, true
	default:
		return "", false
	}
}

func customTypeCommonProperties(inputFn, outputFn, receiveFn, sendFn, analyzeFn sql.NullString, typlen sql.NullInt64, typbyval bool, typalign, typstorage string) customTypeProperties {
	properties := customTypeProperties{}
	properties.InputFunction = nullStringPtr(inputFn)
	properties.OutputFunction = nullStringPtr(outputFn)
	properties.ReceiveFunction = nullStringPtr(receiveFn)
	properties.SendFunction = nullStringPtr(sendFn)
	properties.AnalyzeFunction = nullStringPtr(analyzeFn)
	if typlen.Valid && typlen.Int64 > 0 {
		value := int32(typlen.Int64)
		properties.Internallength = &value
	}
	properties.PassedByValue = &typbyval
	if typalign != "" {
		properties.Alignment = &typalign
	}
	if typstorage != "" {
		properties.Storage = &typstorage
	}
	return properties
}

func (s *server) customTypeEnumMembers(sqlTemplate string, oid int64) ([]customTypeMember, error) {
	rows, err := s.metadataQuery(fmt.Sprintf(sqlTemplate, oid))
	if err != nil {
		return nil, fmt.Errorf("failed to read enum values: %w", err)
	}
	defer rows.Close()
	var members []customTypeMember
	index := 0
	for rows.Next() {
		var label string
		var sortOrder float64
		if err := rows.Scan(&label, &sortOrder); err != nil {
			return nil, err
		}
		// enumsortorder is float4; ALTER TYPE ... ADD VALUE BEFORE/AFTER can
		// yield fractional values. Use the ORDER BY position for a unique key.
		index++
		members = append(members, customTypeMember{Ordinal: int32(index), EnumValue: &label})
	}
	return members, rows.Err()
}

func (s *server) customTypeCompositeMembers(catalog, prefix, sqlTemplate string, typrelid int64) ([]customTypeMember, error) {
	rows, err := s.queryColumnMetadata(catalog, prefix, func(comment string) string {
		return fmt.Sprintf(sqlTemplate, comment, typrelid)
	})
	if err != nil {
		return nil, fmt.Errorf("failed to read composite fields: %w", err)
	}
	defer rows.Close()
	var members []customTypeMember
	for rows.Next() {
		var member customTypeMember
		var hasDefault bool
		var comment sql.NullString
		if err := rows.Scan(&member.Name, &member.DataType, &member.Ordinal, &member.Nullable, &hasDefault, &member.Default, &comment); err != nil {
			return nil, err
		}
		if !hasDefault {
			member.Default = nil
		}
		member.Comment = nullStringPtr(comment)
		members = append(members, member)
	}
	return members, rows.Err()
}

func (s *server) customTypeDomainAttributes(queries customTypeCatalogQueries, properties *customTypeProperties, oid, typbasetype, typtypmod int64, typnotnull bool, typdefaultbin, typdefault sql.NullString, typcollation int64, collname sql.NullString) []string {
	var warnings []string
	if base := s.singleStringQuery(fmt.Sprintf(queries.domainBaseType, typbasetype, typtypmod)); base != "" {
		properties.BaseType = &base
	}
	properties.NotNull = &typnotnull
	defaultValue, defaultWarnings := resolveCustomTypeDomainDefault(typdefaultbin, typdefault, func() (string, error) {
		return s.singleStringQueryResult(fmt.Sprintf(queries.domainRenderedDefault, oid))
	})
	properties.Default = defaultValue
	warnings = append(warnings, defaultWarnings...)
	if typcollation != 0 {
		if collname.Valid && collname.String != "" {
			properties.Collation = &collname.String
		} else if value := s.singleStringQuery(fmt.Sprintf(queries.collationName, typcollation)); value != "" {
			properties.Collation = &value
		}
	}
	rows, err := s.metadataQuery(fmt.Sprintf(queries.domainConstraints, oid))
	if err != nil {
		warnings = append(warnings, fmt.Sprintf("domain constraints could not be read: %v", err))
		return warnings
	}
	for rows.Next() {
		var constraint customTypeDomainConstraint
		if err := rows.Scan(&constraint.Name, &constraint.Definition); err != nil {
			warnings = append(warnings, fmt.Sprintf("domain constraints could not be decoded: %v", err))
			break
		}
		if constraint.Definition != "" {
			properties.DomainConstraints = append(properties.DomainConstraints, constraint)
		}
	}
	if err := rows.Err(); err != nil {
		warnings = append(warnings, fmt.Sprintf("domain constraints could not be read: %v", err))
	}
	if err := rows.Close(); err != nil {
		warnings = append(warnings, fmt.Sprintf("domain constraints could not be closed: %v", err))
	}
	return warnings
}

func (s *server) customTypeRangeAttributes(queries customTypeCatalogQueries, properties *customTypeProperties, oid int64, isMultirange bool) []string {
	var warnings []string
	// pg_range.rngtypid stores the RANGE oid; a multirange view resolves its
	// owning range through rngmultitypid instead.
	rangeTemplate := queries.rangeAttributes
	if isMultirange {
		rangeTemplate = queries.rangeAttributesForMultirange
	}
	rows, err := s.metadataQuery(fmt.Sprintf(rangeTemplate, oid))
	if err != nil {
		return []string{fmt.Sprintf("range attributes could not be read: %v", err)}
	}
	if rows.Next() {
		var subtype, canonical, subdiff, opclass sql.NullString
		if err := rows.Scan(&subtype, &canonical, &subdiff, &opclass); err != nil {
			warnings = append(warnings, fmt.Sprintf("range attributes could not be decoded: %v", err))
		} else {
			properties.RangeSubtype = nullStringPtr(subtype)
			properties.RangeCanonicalFunction = nullStringPtr(canonical)
			properties.RangeSubtypeDiffFunction = nullStringPtr(subdiff)
			properties.RangeSubtypeOpclass = nullStringPtr(opclass)
		}
	} else if err := rows.Err(); err != nil {
		warnings = append(warnings, fmt.Sprintf("range attributes could not be read: %v", err))
	} else {
		warnings = append(warnings, "range attributes returned no rows")
	}
	if err := rows.Close(); err != nil {
		warnings = append(warnings, fmt.Sprintf("range attributes could not be closed: %v", err))
	}
	// Optional PG 13+ multirange companion; older kernels have no column.
	if multirangeRows, err := s.metadataQuery(fmt.Sprintf(queries.rangeMultirange, oid)); err == nil {
		if multirangeRows.Next() {
			var name string
			if scanErr := multirangeRows.Scan(&name); scanErr != nil {
				warnings = append(warnings, fmt.Sprintf("multirange companion could not be decoded: %v", scanErr))
			} else if name != "" {
				properties.RangeMultirangeName = &name
			}
		} else if rowsErr := multirangeRows.Err(); rowsErr != nil {
			warnings = append(warnings, fmt.Sprintf("multirange companion could not be read: %v", rowsErr))
		}
		if closeErr := multirangeRows.Close(); closeErr != nil {
			warnings = append(warnings, fmt.Sprintf("multirange companion could not be closed: %v", closeErr))
		}
	} else {
		warnings = append(warnings, fmt.Sprintf("multirange companion could not be read: %v", err))
	}
	return warnings
}

func (s *server) singleStringQuery(query string) string {
	value, _ := s.singleStringQueryResult(query)
	return value
}

func (s *server) singleStringQueryResult(query string) (string, error) {
	rows, err := s.metadataQuery(query)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	if !rows.Next() {
		return "", rows.Err()
	}
	var value sql.NullString
	if err := rows.Scan(&value); err != nil {
		return "", err
	}
	if !value.Valid {
		return "", nil
	}
	return value.String, nil
}

func resolveCustomTypeDomainDefault(typdefaultbin, typdefault sql.NullString, render func() (string, error)) (*string, []string) {
	if typdefault.Valid && typdefault.String != "" {
		value := typdefault.String
		return &value, nil
	}
	if !typdefaultbin.Valid || typdefaultbin.String == "" {
		return nil, nil
	}
	value, err := render()
	if err != nil {
		return nil, []string{fmt.Sprintf("default value could not be rendered; the generated DDL is incomplete: %v", err)}
	}
	if value == "" {
		return nil, []string{"default value could not be rendered; the generated DDL is incomplete"}
	}
	return &value, nil
}

func quoteCatalogIdentifier(value string) string {
	value = strings.TrimSpace(value)
	if strings.HasPrefix(value, `"`) && strings.HasSuffix(value, `"`) && strings.Contains(value, `"."`) {
		return value
	}
	if separator := strings.LastIndexByte(value, '.'); separator >= 0 {
		return quoteIdentifier(value[:separator]) + "." + quoteIdentifier(value[separator+1:])
	}
	return quoteIdentifier(value)
}

// buildCustomTypeDDL generates normalized CREATE TYPE text. complete is only
// true when the text can be executed standalone; multiranges and base types
// are marked incomplete with visible warnings.
func buildCustomTypeDDL(schema, name string, kind customTypeKind, inputFn sql.NullString, members *[]customTypeMember, properties *customTypeProperties, warnings []string) *customTypeDdl {
	qualified := quoteIdentifier(schema) + "." + quoteIdentifier(name)
	switch kind {
	case customTypeKindEnum:
		values := make([]string, 0, len(*members))
		for _, member := range *members {
			if member.EnumValue != nil {
				values = append(values, quoteLiteral(*member.EnumValue))
			}
		}
		return &customTypeDdl{
			SQL:      fmt.Sprintf("CREATE TYPE %s AS ENUM (%s);", qualified, strings.Join(values, ", ")),
			Complete: true,
			Warnings: warnings,
		}
	case customTypeKindComposite:
		fields := make([]string, 0, len(*members))
		comments := make([]string, 0, len(*members))
		for _, member := range *members {
			fields = append(fields, quoteIdentifier(member.Name)+" "+member.DataType)
			if member.Comment != nil {
				comments = append(comments, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS %s;", qualified, quoteIdentifier(member.Name), quoteLiteral(*member.Comment)))
			}
		}
		sql := fmt.Sprintf("CREATE TYPE %s AS (\n  %s\n);", qualified, strings.Join(fields, ",\n  "))
		if len(comments) > 0 {
			sql = sql + "\n" + strings.Join(comments, "\n")
		}
		return &customTypeDdl{SQL: sql, Complete: true, Warnings: warnings}
	case customTypeKindDomain:
		complete := true
		base := "unknown"
		if properties.BaseType != nil && *properties.BaseType != "" {
			base = *properties.BaseType
		} else {
			complete = false
			warnings = append(warnings, "base type could not be resolved; the generated DDL is incomplete")
		}
		parts := []string{fmt.Sprintf("CREATE DOMAIN %s AS %s", qualified, base)}
		if properties.Collation != nil && *properties.Collation != "" {
			parts = append(parts, "COLLATE "+quoteCatalogIdentifier(*properties.Collation))
		}
		if properties.Default != nil && *properties.Default != "" {
			parts = append(parts, "DEFAULT "+*properties.Default)
		}
		if properties.NotNull != nil && *properties.NotNull {
			parts = append(parts, "NOT NULL")
		}
		for _, constraint := range properties.DomainConstraints {
			body := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(constraint.Definition), "CHECK"))
			constraintName := constraint.Name
			if constraintName == "" {
				constraintName = name + "_check"
			}
			parts = append(parts, fmt.Sprintf("CONSTRAINT %s CHECK %s", quoteIdentifier(constraintName), body))
		}
		for _, warning := range warnings {
			if strings.Contains(warning, "domain constraints") || strings.Contains(warning, "default value could not be rendered") {
				complete = false
			}
		}
		return &customTypeDdl{SQL: strings.Join(parts, "\n  ") + ";", Complete: complete, Warnings: warnings}
	case customTypeKindRange:
		var args []string
		if properties.RangeSubtype != nil && *properties.RangeSubtype != "" {
			args = append(args, "subtype = "+*properties.RangeSubtype)
		}
		if properties.RangeSubtypeOpclass != nil && *properties.RangeSubtypeOpclass != "" {
			args = append(args, "subtype_opclass = "+quoteCatalogIdentifier(*properties.RangeSubtypeOpclass))
		}
		if properties.RangeCanonicalFunction != nil && *properties.RangeCanonicalFunction != "" {
			args = append(args, "canonical = "+quoteCatalogIdentifier(*properties.RangeCanonicalFunction))
		}
		if properties.RangeSubtypeDiffFunction != nil && *properties.RangeSubtypeDiffFunction != "" {
			args = append(args, "subtype_diff = "+quoteCatalogIdentifier(*properties.RangeSubtypeDiffFunction))
		}
		if properties.RangeMultirangeName != nil && *properties.RangeMultirangeName != "" {
			args = append(args, "multirange_type_name = "+quoteCatalogIdentifier(*properties.RangeMultirangeName))
		}
		if properties.RangeSubtype == nil || *properties.RangeSubtype == "" {
			result := &customTypeDdl{
				SQL:      fmt.Sprintf("CREATE TYPE %s AS RANGE (subtype = unknown);", qualified),
				Complete: false,
				Warnings: append(warnings, "range attributes could not be resolved"),
			}
			return result
		}
		return &customTypeDdl{
			SQL:      fmt.Sprintf("CREATE TYPE %s AS RANGE (\n  %s\n);", qualified, strings.Join(args, ",\n  ")),
			Complete: true,
			Warnings: warnings,
		}
	case customTypeKindMultirange:
		return &customTypeDdl{
			SQL:      "",
			Complete: false,
			Warnings: append(append([]string{}, warnings...), fmt.Sprintf("%s is the auto-generated multirange companion of a range type; it has no standalone CREATE statement", qualified)),
		}
	default: // customTypeKindBase
		inputName := "unknown"
		if inputFn.Valid && inputFn.String != "" {
			inputName = inputFn.String
		}
		return &customTypeDdl{
			SQL:      fmt.Sprintf("CREATE TYPE %s;  -- base type attributes require manual reconstruction", qualified),
			Complete: false,
			Warnings: append(append([]string{}, warnings...), fmt.Sprintf("%s is a base type; its input/output functions (%s) cannot be rebuilt from catalogs", qualified, inputName)),
		}
	}
}

func (s *server) listObjects(schema string, constraints metadataListConstraints) ([]objectInfo, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	result := []objectInfo{}
	if constraintsAllowsTableLike(constraints) {
		tables, err := s.listTables(effective, metadataListConstraints{})
		if err != nil {
			return nil, err
		}
		for _, table := range tables {
			result = append(result, objectInfo{Name: table.Name, ObjectType: table.TableType, Schema: effective, Comment: table.Comment})
		}
	}
	if !s.mode.mysqlCompat && constraintsAllowRoutines(constraints) {
		// Routine catalog failures stay tolerated: they must not hide the table
		// group, which is what the tree opens with.
		routines, _ := s.listRoutines(effective)
		result = append(result, routines...)
	}
	if s.mode.compatibilityMode == "oracle" && constraintsAllowPackages(constraints) {
		// A-mode packages are not routines: gs_package stores the package and
		// pg_proc only stores its members, so without this scan the package
		// itself never reaches the object tree (#15359).
		packages, packagesErr := s.listPackages(effective)
		if packagesErr != nil {
			// Packages are the whole point of asking for them here, so a real
			// catalog failure is reported instead of pretending the schema has
			// none.
			return nil, fmt.Errorf("list packages in schema %q: %w", effective, packagesErr)
		}
		result = append(result, packages...)
	}
	if constraintsAllowTypes(constraints) {
		types, typesErr := s.listCustomTypes(effective)
		if typesErr != nil {
			// A type catalog failure is a real fault: surfacing it lets the user
			// distinguish an incomplete “all objects” view from an actually
			// empty schema, instead of silently dropping the type group.
			return nil, fmt.Errorf("list custom types in schema %q: %w", effective, typesErr)
		}
		result = append(result, types...)
	}
	filtered := result[:0]
	for _, item := range result {
		if constraintsMatch(constraints, item.Name, item.ObjectType) {
			filtered = append(filtered, item)
		}
	}
	sort.SliceStable(filtered, func(i, j int) bool {
		if objectOrder(filtered[i].ObjectType) != objectOrder(filtered[j].ObjectType) {
			return objectOrder(filtered[i].ObjectType) < objectOrder(filtered[j].ObjectType)
		}
		return filtered[i].Name < filtered[j].Name
	})
	return pageObjects(filtered, constraints), nil
}

func (s *server) completionAssistantSearch(request completionAssistantRequest) (completionAssistantResponse, error) {
	limit := request.MaxResults
	if limit <= 0 || limit > 1000 {
		limit = 100
	}
	kinds := stringSet(request.ObjectKinds)
	candidates := make([]completionAssistantCandidate, 0, limit+1)
	if kinds["column"] && request.ParentName != "" {
		schema := request.ParentSchema
		if schema == "" {
			schema = request.Schema
		}
		columns, err := s.getColumns(schema, request.ParentName)
		if err != nil {
			return completionAssistantResponse{}, err
		}
		for _, column := range columns {
			if !completionNameMatches(column.Name, request) {
				continue
			}
			dataType := column.DataType
			candidates = append(candidates, completionAssistantCandidate{
				Name: column.Name, Kind: "COLUMN", Schema: stringPtr(schema), ParentSchema: stringPtr(schema),
				ParentName: stringPtr(request.ParentName), Comment: column.Comment, DataType: &dataType,
			})
		}
	} else {
		schemas := []string{request.Schema}
		if request.GlobalSearch {
			visible, err := s.listSchemas(nil, false)
			if err != nil {
				return completionAssistantResponse{}, err
			}
			schemas = visible
		}
		objectTypes := request.ObjectKinds
		for _, schema := range schemas {
			objects, err := s.listObjects(schema, metadataListConstraints{ObjectTypes: objectTypes})
			if err != nil {
				return completionAssistantResponse{}, err
			}
			for _, object := range objects {
				if !completionNameMatches(object.Name, request) {
					continue
				}
				candidates = append(candidates, completionAssistantCandidate{Name: object.Name, Kind: object.ObjectType, Schema: stringPtr(object.Schema), Comment: object.Comment})
				if len(candidates) > limit {
					return completionAssistantResponse{Candidates: candidates[:limit], Incomplete: true}, nil
				}
			}
		}
	}
	incomplete := len(candidates) > limit
	if incomplete {
		candidates = candidates[:limit]
	}
	if candidates == nil {
		candidates = []completionAssistantCandidate{}
	}
	return completionAssistantResponse{Candidates: candidates, Incomplete: incomplete}, nil
}

func completionNameMatches(name string, request completionAssistantRequest) bool {
	mask := request.Mask
	if mask == "" {
		return true
	}
	if !request.CaseSensitive {
		name = strings.ToLower(name)
		mask = strings.ToLower(mask)
	}
	if strings.EqualFold(request.MatchMode, "contains") {
		return strings.Contains(name, mask)
	}
	return strings.HasPrefix(name, mask)
}

func (s *server) getColumns(schema, table string) ([]columnInfo, error) {
	if s.mode.mysqlCompat {
		effective, err := s.effectiveSchema(schema)
		if err != nil {
			return nil, err
		}
		primary, _ := s.primaryKeys(effective, table)
		return s.informationSchemaColumns(effective, table, primary)
	}
	catalog, prefix := "sys_catalog", "sys"
	if s.mode.postgresCatalog {
		catalog, prefix = "pg_catalog", "pg"
		result, err := s.queryCatalogColumns(schema, table, catalog, prefix, "pg_get_expr")
		return s.finishCatalogColumns(schema, table, result, err)
	}
	expression := "sys_get_expr"
	if s.usePgDefaultExpression {
		expression = "pg_get_expr"
	}
	result, err := s.queryCatalogColumns(schema, table, catalog, prefix, expression)
	if err != nil && expression == "sys_get_expr" && isUndefinedFunction(err, expression) {
		// Some V8R6 PostgreSQL-mode databases keep sys_catalog while adbin is
		// pg_node_tree. Cache the compatible function after the exact failure.
		s.usePgDefaultExpression = true
		result, err = s.queryCatalogColumns(schema, table, catalog, prefix, "pg_get_expr")
	}
	return s.finishCatalogColumns(schema, table, result, err)
}

func (s *server) finishCatalogColumns(schema, table string, result []columnInfo, err error) ([]columnInfo, error) {
	if err != nil || len(result) == 0 {
		return result, err
	}
	resolvedSchema := strings.TrimSpace(schema)
	if result[0].ResolvedSchema != nil {
		resolvedSchema = *result[0].ResolvedSchema
	}
	primary, _ := s.primaryKeys(resolvedSchema, table)
	for index := range result {
		result[index].IsPrimaryKey = primary[strings.ToLower(result[index].Name)]
	}
	if s.mode.sqlServerIdentity {
		s.applyIdentityMetadata(resolvedSchema, table, result)
	}
	return result, nil
}

// sys_class can itself be a compatibility view. Its OID does not identify
// the catalog owning relation comments. Resolve only the physical pg_class
// identity, and fall back to col_description if the mapping is unavailable.
const sysColumnClassQuery = `SELECT CASE WHEN count(*) = 1 THEN min(CAST(k.oid AS bigint)) END
    FROM sys_catalog.sys_class k
    JOIN sys_catalog.sys_namespace ns ON ns.oid = k.relnamespace
    WHERE ns.nspname = 'pg_catalog' AND k.relname = 'pg_class' AND k.relkind = 'r'`

func (s *server) resolveColumnClassOID() (uint32, error) {
	if s.columnClassOID != 0 {
		return s.columnClassOID, nil
	}
	var oid sql.NullInt64
	err := s.requireDBQueryRow(sysColumnClassQuery, &oid)
	if err != nil {
		var dbErr *pq.Error
		if errors.Is(err, sql.ErrNoRows) || (errors.As(err, &dbErr) && (dbErr.Code == "42501" || dbErr.Code == "42P01" || dbErr.Code == "42704")) {
			return 0, nil
		}
		return 0, err
	}
	if !oid.Valid || oid.Int64 <= 0 || oid.Int64 > 1<<32-1 {
		return 0, nil
	}
	return uint32(oid.Int64), nil
}

// A missing comment can be NULL or an empty string. Match physical
// attribute numbers, since a dropped column can leave holes in the numbering.
func (s *server) queryColumnMetadata(catalog, prefix string, query func(string) string) (*sql.Rows, error) {
	const original = "col_description(a.attrelid, a.attnum)"
	classID := "'pg_catalog.pg_class'::regclass"
	fnMissing, catalogMissing := s.columnFunctionUnavailable, s.columnCatalogUnavailable
	var classOID uint32
	if prefix == "sys" && !catalogMissing {
		var err error
		classOID, err = s.resolveColumnClassOID()
		if err != nil {
			return nil, err
		}
		catalogMissing = classOID == 0
		classID = strconv.FormatUint(uint64(classOID), 10)
	}
	lookup := fmt.Sprintf("(SELECT d.description FROM %s.%s_description d WHERE d.classoid = %s AND d.objoid = a.attrelid AND d.objsubid = a.attnum)", catalog, prefix, classID)
	for {
		comment := "COALESCE(NULLIF(" + original + ", ''), " + lookup + ")"
		switch {
		case fnMissing && catalogMissing:
			comment = "CAST(NULL AS text)"
		case fnMissing:
			comment = lookup
		case catalogMissing:
			comment = original
		}
		rows, err := s.metadataQuery(query(comment))
		if err == nil {
			// Cache only routes that succeeded. Unrelated metadata errors
			// must never disable comments on subsequent requests.
			s.columnFunctionUnavailable, s.columnCatalogUnavailable = fnMissing, catalogMissing
			if prefix == "sys" && !catalogMissing {
				s.columnClassOID = classOID
			}
			return rows, nil
		}
		var dbErr *pq.Error
		if !errors.As(err, &dbErr) {
			return nil, err
		}
		switch string(dbErr.Code) {
		case "42883":
			if fnMissing || !strings.Contains(strings.ToLower(dbErr.Message), "col_description") {
				return nil, err
			}
			fnMissing = true
		case "42501", "42P01", "42704":
			if !fnMissing && strings.Contains(strings.ToLower(dbErr.Message), "col_description") {
				fnMissing = true
			} else if !catalogMissing {
				catalogMissing = true
			} else {
				return nil, err
			}
		default:
			return nil, err
		}
	}
}

func (s *server) queryCatalogColumns(
	schema, table string,
	catalog, prefix, expression string,
) ([]columnInfo, error) {
	identityExpression := "a.attidentity"
	if s.catalogIdentityUnsupported {
		identityExpression = "CAST(NULL AS varchar(1)) AS attidentity"
	}
	relationPredicate := fmt.Sprintf("n.nspname = %s AND c.relname = %s", quoteLiteral(schema), quoteLiteral(table))
	if strings.TrimSpace(schema) == "" {
		visibilityFunction := vastbaseCatalogFunction(catalog, "sys_table_is_visible", "pg_table_is_visible")
		relationPredicate = fmt.Sprintf("c.relname = %s AND %s(c.oid)", quoteLiteral(table), visibilityFunction)
	}
	rows, err := s.queryColumnMetadata(catalog, prefix, func(comment string) string {
		return fmt.Sprintf(`SELECT n.nspname, a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
	%s(ad.adbin, ad.adrelid), %s,
	CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 THEN ((a.atttypmod - 4) >> 16) & 65535 END,
	CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 THEN (a.atttypmod - 4) & 65535 END,
	CASE WHEN t.typname IN ('varchar','bpchar') AND a.atttypmod > 0 THEN a.atttypmod - 4 END,
	%s
	FROM %s.%s_attribute a JOIN %s.%s_type t ON t.oid = a.atttypid
	JOIN %s.%s_class c ON c.oid = a.attrelid JOIN %s.%s_namespace n ON n.oid = c.relnamespace
	LEFT JOIN %s.%s_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
WHERE %s AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, expression, comment, identityExpression, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, relationPredicate)
	})
	if err != nil && !s.catalogIdentityUnsupported && isUndefinedColumn(err, "attidentity") {
		s.catalogIdentityUnsupported = true
		return s.queryCatalogColumns(schema, table, catalog, prefix, expression)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []columnInfo{}
	for rows.Next() {
		var resolvedSchema, name, dataType string
		var nullable bool
		var defaultValue, comment, identity sql.NullString
		var precision, scale, length sql.NullInt64
		if err := rows.Scan(&resolvedSchema, &name, &dataType, &nullable, &defaultValue, &comment, &precision, &scale, &length, &identity); err != nil {
			return nil, err
		}
		result = append(result, columnInfo{Name: name, DataType: dataType, ResolvedSchema: stringPtr(resolvedSchema), IsNullable: nullable, ColumnDefault: nullStringPtr(defaultValue), Extra: vastbaseIdentityClause(identity.String), Comment: nullStringPtr(comment), NumericPrecision: nullIntPtr(precision), NumericScale: nullIntPtr(scale), CharacterMaximumLength: nullIntPtr(length)})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

func isUndefinedFunction(err error, functionName string) bool {
	var driverError *pq.Error
	undefined := errors.As(err, &driverError) && string(driverError.Code) == "42883"
	normalized := strings.ToLower(err.Error())
	undefined = undefined || strings.Contains(normalized, "does not exist") || strings.Contains(normalized, "不存在")
	return undefined && strings.Contains(normalized, strings.ToLower(functionName))
}

func isUndefinedColumn(err error, columnName string) bool {
	var driverError *pq.Error
	undefined := errors.As(err, &driverError) && string(driverError.Code) == "42703"
	normalized := strings.ToLower(err.Error())
	undefined = undefined || strings.Contains(normalized, "does not exist") || strings.Contains(normalized, "不存在")
	return undefined && strings.Contains(normalized, strings.ToLower(columnName))
}

func (s *server) informationSchemaColumns(schema, table string, primary map[string]bool) ([]columnInfo, error) {
	includeColumnType := !s.infoColumnTypeUnsupported
	includeUdtName := !s.infoUdtNameUnsupported
	for {
		result, err := s.queryInformationSchemaColumns(schema, table, primary, includeColumnType, includeUdtName)
		if err == nil {
			return result, nil
		}
		switch {
		case includeColumnType && isUndefinedColumn(err, "column_type"):
			includeColumnType = false
			s.infoColumnTypeUnsupported = true
		case includeUdtName && isUndefinedColumn(err, "udt_name"):
			includeUdtName = false
			s.infoUdtNameUnsupported = true
		default:
			return nil, err
		}
	}
}

func (s *server) queryInformationSchemaColumns(schema, table string, primary map[string]bool, includeColumnType, includeUdtName bool) ([]columnInfo, error) {
	var fullDataTypeExpression string
	switch {
	case includeColumnType && includeUdtName:
		fullDataTypeExpression = `CASE
	WHEN UPPER(TRIM(c.data_type)) IN ('USER-DEFINED', 'USER_DEFINED')
		AND UPPER(COALESCE(NULLIF(TRIM(c.column_type), ''), 'USER-DEFINED')) IN ('USER-DEFINED', 'USER_DEFINED')
	THEN c.udt_name
	ELSE c.column_type
	END`
	case includeColumnType:
		fullDataTypeExpression = "c.column_type"
	case includeUdtName:
		fullDataTypeExpression = `CASE
		WHEN UPPER(TRIM(c.data_type)) IN ('USER-DEFINED', 'USER_DEFINED') THEN c.udt_name
		END AS column_type`
	default:
		fullDataTypeExpression = "NULL AS column_type"
	}
	catalog, prefix := "sys_catalog", "sys"
	if s.mode.postgresCatalog {
		catalog, prefix = "pg_catalog", "pg"
	}
	rows, err := s.queryColumnMetadata(catalog, prefix, func(comment string) string {
		return fmt.Sprintf(`SELECT c.column_name, c.data_type, %s, c.is_nullable, c.column_default,
	%s, c.numeric_precision, c.numeric_scale, c.character_maximum_length
	FROM information_schema.columns c
	LEFT JOIN %s.%s_namespace n ON n.nspname = c.table_schema
	LEFT JOIN %s.%s_class rel ON rel.relnamespace = n.oid AND rel.relname = c.table_name
	LEFT JOIN %s.%s_attribute a ON a.attrelid = rel.oid AND a.attname = c.column_name AND a.attnum > 0 AND NOT a.attisdropped
	WHERE c.table_schema = %s AND c.table_name = %s ORDER BY c.ordinal_position`, fullDataTypeExpression, comment, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(schema), quoteLiteral(table))
	})
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []columnInfo{}
	for rows.Next() {
		var name, dataType, nullable string
		var fullDataType, defaultValue, comment sql.NullString
		var precision, scale, length sql.NullInt64
		if err := rows.Scan(&name, &dataType, &fullDataType, &nullable, &defaultValue, &comment, &precision, &scale, &length); err != nil {
			return nil, err
		}
		if parsed := boundedVarcharLength(dataType); parsed != nil && !length.Valid {
			length = sql.NullInt64{Int64: int64(*parsed), Valid: true}
		}
		result = append(result, columnInfo{Name: name, DataType: dataType, FullDataType: fullDataType.String, IsNullable: strings.EqualFold(nullable, "YES"), ColumnDefault: nullStringPtr(defaultValue), IsPrimaryKey: primary[strings.ToLower(name)], Comment: nullStringPtr(comment), NumericPrecision: nullIntPtr(precision), NumericScale: nullIntPtr(scale), CharacterMaximumLength: nullIntPtr(length)})
	}
	return result, rows.Err()
}

func (s *server) listIndexes(schema, table string) ([]indexInfo, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	catalog, prefix := "sys_catalog", "sys"
	if s.mode.postgresCatalog {
		catalog, prefix = "pg_catalog", "pg"
	}
	query := vastbaseListIndexesQuery(catalog, prefix, effective, table)
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	catalogIndexes := []vastbaseCatalogIndex{}
	attributes := map[int]string{}
	// UNION ALL 双分支各列可空性无法保证（Vastbase G100 在某些表/索引形态下会返回 NULL），
	// 统一用可空类型扫描以容错 NULL，避免 convertAssign 崩溃（#5602）。
	for rows.Next() {
		var rowKind, attributeNumber sql.NullInt64
		var name, kind, columnNumbers, column sql.NullString
		var unique, primary bool
		if err := rows.Scan(&rowKind, &name, &kind, &unique, &primary, &columnNumbers, &attributeNumber, &column); err != nil {
			return nil, err
		}
		if rowKind.Int64 == 0 {
			catalogIndexes = append(catalogIndexes, vastbaseCatalogIndex{name: name.String, indexType: kind.String, unique: unique, primary: primary, columnNumbers: columnNumbers.String})
		} else if attributeNumber.Int64 > 0 && column.String != "" {
			attributes[int(attributeNumber.Int64)] = column.String
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return buildVastbaseIndexInfos(catalogIndexes, attributes), nil
}

func vastbaseListIndexesQuery(catalog, prefix, schema, table string) string {
	return fmt.Sprintf(`SELECT 0 AS row_kind, i.relname AS index_name, am.amname AS index_type,
ix.indisunique AS is_unique, ix.indisprimary AS is_primary,
CAST(ix.indkey AS VARCHAR) AS column_numbers, 0 AS attribute_number, '' AS column_name
FROM %s.%s_index ix JOIN %s.%s_class t ON t.oid = ix.indrelid
JOIN %s.%s_class i ON i.oid = ix.indexrelid JOIN %s.%s_namespace n ON n.oid = t.relnamespace
JOIN %s.%s_am am ON am.oid = i.relam
WHERE n.nspname = %s AND t.relname = %s
UNION ALL
SELECT 1 AS row_kind, '' AS index_name, '' AS index_type,
false AS is_unique, false AS is_primary, '' AS column_numbers,
a.attnum AS attribute_number, a.attname AS column_name
FROM %s.%s_attribute a JOIN %s.%s_class t ON t.oid = a.attrelid
JOIN %s.%s_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = %s AND t.relname = %s AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY row_kind, index_name, attribute_number`, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(schema), quoteLiteral(table), catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(schema), quoteLiteral(table))
}

func buildVastbaseIndexInfos(catalogIndexes []vastbaseCatalogIndex, attributes map[int]string) []indexInfo {
	result := make([]indexInfo, 0, len(catalogIndexes))
	for _, catalogIndex := range catalogIndexes {
		columns := mapVastbaseIndexColumns(catalogIndex.columnNumbers, attributes)
		if len(columns) == 0 {
			continue
		}
		result = append(result, indexInfo{
			Name:            catalogIndex.name,
			Columns:         columns,
			IsUnique:        catalogIndex.unique,
			IsPrimary:       catalogIndex.primary,
			IndexType:       stringPtr(catalogIndex.indexType),
			IncludedColumns: []string{},
		})
	}
	return result
}

func mapVastbaseIndexColumns(rawColumnNumbers string, attributes map[int]string) []string {
	columnNumbers := parseVastbaseAttributeNumbers(rawColumnNumbers)
	if len(columnNumbers) == 0 {
		return nil
	}
	columns := make([]string, 0, len(columnNumbers))
	for _, columnNumber := range columnNumbers {
		column, ok := attributes[columnNumber]
		if columnNumber <= 0 || !ok {
			return nil
		}
		columns = append(columns, column)
	}
	return columns
}

func parseVastbaseAttributeNumbers(raw string) []int {
	fields := strings.FieldsFunc(raw, func(char rune) bool {
		return char != '-' && (char < '0' || char > '9')
	})
	result := make([]int, 0, len(fields))
	for _, field := range fields {
		value, err := strconv.Atoi(field)
		if err == nil {
			result = append(result, value)
		}
	}
	return result
}

func vastbaseCatalogFunction(catalog, sysFunction, postgresFunction string) string {
	// Vastbase compatibility modes expose different catalog-qualified deparser names.
	if catalog == "pg_catalog" {
		return "pg_catalog." + postgresFunction
	}
	return "sys_catalog." + sysFunction
}

func (s *server) listForeignKeys(schema, table string) ([]foreignKeyInfo, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	query := `SELECT fk.constraint_name, fk.column_name, pk.table_name, pk.column_name
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage fk ON fk.constraint_schema = tc.constraint_schema AND fk.constraint_name = tc.constraint_name AND fk.table_schema = tc.table_schema AND fk.table_name = tc.table_name
JOIN information_schema.referential_constraints rc ON rc.constraint_schema = tc.constraint_schema AND rc.constraint_name = tc.constraint_name
JOIN information_schema.key_column_usage pk ON pk.constraint_schema = rc.unique_constraint_schema AND pk.constraint_name = rc.unique_constraint_name AND pk.ordinal_position = fk.position_in_unique_constraint
WHERE tc.table_schema = ` + quoteLiteral(effective) + ` AND tc.table_name = ` + quoteLiteral(table) + ` AND tc.constraint_type = 'FOREIGN KEY' ORDER BY fk.constraint_name, fk.ordinal_position`
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []foreignKeyInfo{}
	for rows.Next() {
		var item foreignKeyInfo
		if err := rows.Scan(&item.Name, &item.Column, &item.RefTable, &item.RefColumn); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func vastbaseConstraintFunctionName(catalog string) string {
	if catalog == "pg_catalog" {
		return "pg_get_constraintdef"
	}
	return "sys_get_constraintdef"
}

func vastbaseConstraintsQuery(catalog, prefix, schema, table string, definitionUnsupported, validatedUnsupported, enabledUnsupported bool) string {
	definitionExpression := fmt.Sprintf("COALESCE(%s(c.oid, true), '')", vastbaseCatalogFunction(catalog, "sys_get_constraintdef", "pg_get_constraintdef"))
	validExpression := "COALESCE(CAST(c.convalidated AS text), 'T')"
	enabledExpression := "COALESCE(CAST(c.conenable AS text), 'T')"
	if definitionUnsupported {
		definitionExpression = "''"
	}
	if validatedUnsupported {
		validExpression = "'T'"
	}
	if enabledUnsupported {
		enabledExpression = "'T'"
	}
	return fmt.Sprintf(`SELECT COALESCE(c.conname, ''), CAST(c.contype AS text), %s,
CAST(c.conkey AS text), rn.nspname, rt.relname, CAST(c.confkey AS text),
CAST(c.confmatchtype AS text), CAST(c.confupdtype AS text), CAST(c.confdeltype AS text),
c.condeferrable, c.condeferred, %s, %s
FROM %s.%s_constraint c
JOIN %s.%s_class t ON t.oid = c.conrelid
JOIN %s.%s_namespace n ON n.oid = t.relnamespace
LEFT JOIN %s.%s_class rt ON rt.oid = c.confrelid
LEFT JOIN %s.%s_namespace rn ON rn.oid = rt.relnamespace
WHERE n.nspname = %s AND t.relname = %s AND t.relkind IN ('r', 'p', 'f')
ORDER BY COALESCE(c.conname, '')`, definitionExpression, validExpression, enabledExpression, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(schema), quoteLiteral(table))
}

func (s *server) listConstraints(schema, table string) ([]constraintInfo, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	catalog, prefix := "sys_catalog", "sys"
	if s.mode.postgresCatalog {
		catalog, prefix = "pg_catalog", "pg"
	}
	effective, table, err = s.resolveConstraintRelation(catalog, prefix, effective, table)
	if err != nil {
		return nil, err
	}
	definitionUnsupported := s.constraintDefinitionUnsupported
	validatedUnsupported := s.constraintValidatedUnsupported
	enabledUnsupported := s.constraintEnabledUnsupported
	var rows *sql.Rows
	for {
		rows, err = s.metadataQuery(vastbaseConstraintsQuery(catalog, prefix, effective, table, definitionUnsupported, validatedUnsupported, enabledUnsupported))
		if err == nil {
			break
		}
		changed := false
		if !definitionUnsupported && isUndefinedFunction(err, vastbaseConstraintFunctionName(catalog)) {
			definitionUnsupported = true
			s.constraintDefinitionUnsupported = true
			changed = true
		}
		if !validatedUnsupported && isUndefinedColumn(err, "convalidated") {
			validatedUnsupported = true
			s.constraintValidatedUnsupported = true
			changed = true
		}
		if !enabledUnsupported && isUndefinedColumn(err, "conenable") {
			enabledUnsupported = true
			s.constraintEnabledUnsupported = true
			changed = true
		}
		if !changed {
			return nil, err
		}
	}
	defer rows.Close()

	type rawConstraint struct {
		name, kind, definition                        string
		columnNumbers, refColumnNumbers               []int
		refSchema, refTable                           sql.NullString
		matchType, onUpdate, onDelete                 sql.NullString
		deferrable, initiallyDeferred, valid, enabled bool
	}
	raw := []rawConstraint{}
	for rows.Next() {
		var item rawConstraint
		var columnsRaw, refColumnsRaw sql.NullString
		var validRaw, enabledRaw any
		if err := rows.Scan(&item.name, &item.kind, &item.definition, &columnsRaw, &item.refSchema, &item.refTable, &refColumnsRaw, &item.matchType, &item.onUpdate, &item.onDelete, &item.deferrable, &item.initiallyDeferred, &validRaw, &enabledRaw); err != nil {
			return nil, err
		}
		item.columnNumbers, err = parseVastbaseConstraintAttributeNumbers(columnsRaw.String)
		if err != nil {
			return nil, fmt.Errorf("failed to parse constraint %s columns: %w", item.name, err)
		}
		item.refColumnNumbers, err = parseVastbaseConstraintAttributeNumbers(refColumnsRaw.String)
		if err != nil {
			return nil, fmt.Errorf("failed to parse constraint %s referenced columns: %w", item.name, err)
		}
		item.valid = parseVastbaseConstraintValid(validRaw)
		item.enabled = parseVastbaseConstraintEnabled(enabledRaw)
		raw = append(raw, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	attributes, err := s.relationAttributesByNumber(catalog, prefix, effective, table)
	if err != nil {
		return nil, err
	}
	refAttributes := map[string]map[int]string{}
	result := make([]constraintInfo, 0, len(raw))
	for _, item := range raw {
		constraint := constraintInfo{
			Name: item.name, ConstraintType: vastbaseConstraintTypeName(item.kind), Definition: item.definition,
			Columns: []string{}, RefColumns: []string{}, Deferrable: item.deferrable,
			InitiallyDeferred: item.initiallyDeferred, Enabled: item.enabled, Valid: item.valid,
		}
		for _, number := range item.columnNumbers {
			if name := attributes[number]; name != "" {
				constraint.Columns = append(constraint.Columns, name)
			}
		}
		if item.refSchema.Valid {
			constraint.RefSchema = stringPtr(item.refSchema.String)
		}
		if item.refTable.Valid {
			constraint.RefTable = stringPtr(item.refTable.String)
		}
		if strings.EqualFold(strings.TrimSpace(item.kind), "f") && item.refSchema.Valid && item.refTable.Valid {
			key := item.refSchema.String + "\x00" + item.refTable.String
			ref := refAttributes[key]
			if ref == nil {
				ref, err = s.relationAttributesByNumber(catalog, prefix, item.refSchema.String, item.refTable.String)
				if err != nil {
					return nil, err
				}
				refAttributes[key] = ref
			}
			for _, number := range item.refColumnNumbers {
				if name := ref[number]; name != "" {
					constraint.RefColumns = append(constraint.RefColumns, name)
				}
			}
			constraint.MatchType = vastbaseConstraintMatchType(item.matchType)
			constraint.OnUpdate = vastbaseConstraintAction(item.onUpdate)
			constraint.OnDelete = vastbaseConstraintAction(item.onDelete)
		}
		result = append(result, constraint)
	}
	return result, nil
}

func (s *server) resolveConstraintRelation(catalog, prefix, schema, table string) (string, string, error) {
	query := fmt.Sprintf(`SELECT n.nspname, c.relname
FROM %s.%s_class c JOIN %s.%s_namespace n ON n.oid = c.relnamespace
WHERE LOWER(n.nspname) = LOWER(%s) AND LOWER(c.relname) = LOWER(%s)
AND c.relkind IN ('r', 'p', 'f')
ORDER BY CASE WHEN n.nspname = %s AND c.relname = %s THEN 0 ELSE 1 END`, catalog, prefix, catalog, prefix, quoteLiteral(schema), quoteLiteral(table), quoteLiteral(schema), quoteLiteral(table))
	rows, err := s.metadataQuery(query)
	if err != nil {
		return "", "", err
	}
	defer rows.Close()
	type relationName struct{ schema, table string }
	matches := []relationName{}
	for rows.Next() {
		var match relationName
		if err := rows.Scan(&match.schema, &match.table); err != nil {
			return "", "", err
		}
		matches = append(matches, match)
	}
	if err := rows.Err(); err != nil {
		return "", "", err
	}
	if len(matches) == 0 {
		return "", "", fmt.Errorf("Vastbase relation not found: %s.%s", schema, table)
	}
	if matches[0].schema == schema && matches[0].table == table {
		return schema, table, nil
	}
	if len(matches) > 1 {
		return "", "", fmt.Errorf("ambiguous Vastbase relation name %s.%s under case-insensitive matching", schema, table)
	}
	return matches[0].schema, matches[0].table, nil
}

func (s *server) relationAttributesByNumber(catalog, prefix, schema, table string) (map[int]string, error) {
	query := fmt.Sprintf(`SELECT a.attnum, a.attname
FROM %s.%s_attribute a JOIN %s.%s_class c ON c.oid = a.attrelid
JOIN %s.%s_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = %s AND c.relname = %s AND a.attnum > 0 AND NOT a.attisdropped`, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(schema), quoteLiteral(table))
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[int]string{}
	for rows.Next() {
		var number int
		var name string
		if err := rows.Scan(&number, &name); err != nil {
			return nil, err
		}
		result[number] = name
	}
	return result, rows.Err()
}

func parseVastbaseConstraintAttributeNumbers(raw string) ([]int, error) {
	value := strings.TrimSpace(strings.Trim(raw, "{}[]"))
	if value == "" {
		return []int{}, nil
	}
	parts := strings.FieldsFunc(value, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' })
	result := make([]int, 0, len(parts))
	for _, part := range parts {
		number, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil {
			return nil, fmt.Errorf("invalid attribute number %q", part)
		}
		result = append(result, number)
	}
	return result, nil
}

func parseVastbaseConstraintValue(raw any) string {
	if raw == nil {
		return ""
	}
	if bytes, ok := raw.([]byte); ok {
		return strings.ToLower(strings.TrimSpace(string(bytes)))
	}
	return strings.ToLower(strings.TrimSpace(fmt.Sprint(raw)))
}

func parseVastbaseConstraintValid(raw any) bool {
	if value, ok := raw.(bool); ok {
		return value
	}
	switch parseVastbaseConstraintValue(raw) {
	case "0", "f", "false", "n", "no", "not validated", "not_validated", "invalid":
		return false
	default:
		return true
	}
}

func parseVastbaseConstraintEnabled(raw any) bool {
	if value, ok := raw.(bool); ok {
		return value
	}
	switch parseVastbaseConstraintValue(raw) {
	case "0", "f", "false", "d", "disabled", "disable", "off":
		return false
	default:
		return true
	}
}

func vastbaseConstraintTypeName(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "p":
		return "PRIMARY KEY"
	case "f":
		return "FOREIGN KEY"
	case "u":
		return "UNIQUE"
	case "c":
		return "CHECK"
	case "t":
		return "CONSTRAINT TRIGGER"
	case "x":
		return "EXCLUDE"
	case "n":
		return "NOT NULL"
	default:
		return strings.TrimSpace(value)
	}
}

func vastbaseConstraintMatchType(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	labels := map[string]string{"f": "FULL", "p": "PARTIAL", "s": "SIMPLE"}
	result, ok := labels[strings.ToLower(strings.TrimSpace(value.String))]
	if !ok {
		return nil
	}
	return &result
}

func vastbaseConstraintAction(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	labels := map[string]string{"a": "NO ACTION", "r": "RESTRICT", "c": "CASCADE", "n": "SET NULL", "d": "SET DEFAULT"}
	result, ok := labels[strings.ToLower(strings.TrimSpace(value.String))]
	if !ok {
		return nil
	}
	return &result
}

func (s *server) listTriggers(schema, table string) ([]triggerInfo, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	catalog, prefix := "sys_catalog", "sys"
	if s.mode.postgresCatalog {
		catalog, prefix = "pg_catalog", "pg"
	}
	query := fmt.Sprintf(`SELECT tg.tgname,
trim(trailing ',' FROM (CASE WHEN (tg.tgtype & 4) <> 0 THEN 'INSERT,' ELSE '' END || CASE WHEN (tg.tgtype & 8) <> 0 THEN 'DELETE,' ELSE '' END || CASE WHEN (tg.tgtype & 16) <> 0 THEN 'UPDATE,' ELSE '' END || CASE WHEN (tg.tgtype & 32) <> 0 THEN 'TRUNCATE,' ELSE '' END)), tg.tgtype
FROM %s.%s_trigger tg JOIN %s.%s_class c ON c.oid = tg.tgrelid JOIN %s.%s_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = %s AND c.relname = %s AND NOT tg.tgisinternal ORDER BY tg.tgname`, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(effective), quoteLiteral(table))
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []triggerInfo{}
	for rows.Next() {
		var name, event string
		var triggerType int
		if err := rows.Scan(&name, &event, &triggerType); err != nil {
			return nil, err
		}
		result = append(result, triggerInfo{Name: name, Event: event, Timing: decodeTriggerTiming(triggerType)})
	}
	return result, rows.Err()
}

func (s *server) getObjectSource(schema, name, objectType string) (map[string]any, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	source := ""
	kind := strings.ToUpper(objectType)
	if kind == "VIEW" || kind == "MATERIALIZED_VIEW" {
		if s.mode.mysqlCompat {
			err = s.requireDBQueryRow("SELECT view_definition FROM information_schema.views WHERE table_schema = "+quoteLiteral(effective)+" AND table_name = "+quoteLiteral(name), &source)
		} else {
			catalog, prefix, function := "sys_catalog", "sys", "sys_get_viewdef"
			if s.mode.postgresCatalog {
				catalog, prefix, function = "pg_catalog", "pg", "pg_get_viewdef"
			}
			query := fmt.Sprintf("SELECT %s(c.oid) FROM %s.%s_class c JOIN %s.%s_namespace n ON n.oid=c.relnamespace WHERE n.nspname=%s AND c.relname=%s LIMIT 1", function, catalog, prefix, catalog, prefix, quoteLiteral(effective), quoteLiteral(name))
			err = s.requireDBQueryRow(query, &source)
		}
	} else if kind == "FUNCTION" || kind == "PROCEDURE" {
		catalog, prefix, function := "sys_catalog", "sys", "sys_get_functiondef"
		if s.mode.postgresCatalog {
			catalog, prefix, function = "pg_catalog", "pg", "pg_get_functiondef"
		}
		source, err = s.routineSource(function, catalog, prefix, effective, name, kind)
	} else if kind == "PACKAGE" || kind == "PACKAGE_BODY" {
		source, err = s.packageSource(effective, name, kind)
	}
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	source = normalizeAgentObjectSource(source)
	return map[string]any{"name": name, "object_type": objectType, "schema": effective, "source": source}, nil
}

// routineSource reads the definition of the routine matching the requested
// object type. Selecting by prokind keeps a procedure and a same-named function
// apart even when the procedure returns a row type instead of void; catalogs
// without prokind fall back to the legacy prorettype ordering.
func (s *server) routineSource(function, catalog, prefix, schema, name, kind string) (string, error) {
	for {
		useProkind := !s.routineKindUnsupported
		kindFilter := ""
		order := "ORDER BY CASE WHEN p.prorettype=2278 THEN 0 ELSE 1 END, p.oid"
		if useProkind {
			prokind := "f"
			if kind == "PROCEDURE" {
				prokind = "p"
			}
			kindFilter = " AND p.prokind = " + quoteLiteral(prokind)
			order = "ORDER BY p.oid"
		}
		query := fmt.Sprintf("SELECT %s(p.oid) FROM %s.%s_proc p JOIN %s.%s_namespace n ON n.oid=p.pronamespace WHERE n.nspname=%s AND p.proname=%s%s %s LIMIT 1", function, catalog, prefix, catalog, prefix, quoteLiteral(schema), quoteLiteral(name), kindFilter+s.routinePackageFilter(), order)
		var source string
		err := s.requireDBQueryRow(query, &source)
		if s.retryRoutineQuery(err) {
			continue
		}
		return source, err
	}
}

func (s *server) getTableDDL(schema, table string) (string, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return "", err
	}
	columns, err := s.getColumns(effective, table)
	if err != nil {
		return "", err
	}
	if len(columns) == 0 {
		if visibleColumns, fallbackErr := s.getColumns("", table); fallbackErr == nil && len(visibleColumns) > 0 {
			columns = visibleColumns
			if columns[0].ResolvedSchema != nil && *columns[0].ResolvedSchema != "" {
				effective = *columns[0].ResolvedSchema
			}
		}
	}
	tableComment, _ := s.getTableComment(effective, table)
	ddl := renderTableDDL(effective, table, columns, tableComment)
	ddl, err = s.appendTableIndexDDL(effective, table, ddl)
	if err != nil {
		return "", err
	}
	ddl, err = s.appendTableTriggerDDL(effective, table, ddl)
	if err != nil {
		return "", err
	}
	return ddl, nil
}

func renderTableDDL(schema, table string, columns []columnInfo, tableComment *string) string {
	definitions := make([]string, 0, len(columns)+1)
	primary := []string{}
	for _, column := range columns {
		definitions = append(definitions, columnDDLDefinition(column))
		if column.IsPrimaryKey {
			primary = append(primary, quoteIdentifier(column.Name))
		}
	}
	if len(primary) > 0 {
		definitions = append(definitions, "PRIMARY KEY ("+strings.Join(primary, ", ")+")")
	}
	qualifiedTable := quoteIdentifier(schema) + "." + quoteIdentifier(table)
	ddl := "CREATE TABLE " + qualifiedTable + " (\n  " + strings.Join(definitions, ",\n  ") + "\n);"
	if tableComment != nil && strings.TrimSpace(*tableComment) != "" {
		ddl += "\nCOMMENT ON TABLE " + qualifiedTable + " IS " + quoteLiteral(*tableComment) + ";"
	}
	for _, column := range columns {
		if column.Comment == nil || strings.TrimSpace(*column.Comment) == "" {
			continue
		}
		ddl += "\nCOMMENT ON COLUMN " + qualifiedTable + "." + quoteIdentifier(column.Name) + " IS " + quoteLiteral(*column.Comment) + ";"
	}
	return ddl
}

func (s *server) appendTableIndexDDL(schema, table, ddl string) (string, error) {
	definitions, err := s.listIndexDefinitions(schema, table)
	if err != nil {
		return "", err
	}
	return appendDDLStatements(ddl, definitions), nil
}

func (s *server) appendTableTriggerDDL(schema, table, ddl string) (string, error) {
	definitions, err := s.listTriggerDefinitions(schema, table)
	if err != nil {
		return "", err
	}
	return appendDDLStatements(ddl, definitions), nil
}

func (s *server) listIndexDefinitions(schema, table string) ([]string, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	catalog, prefix := "sys_catalog", "sys"
	if s.mode.postgresCatalog {
		catalog, prefix = "pg_catalog", "pg"
	}
	indexDefinitionFunction := vastbaseCatalogFunction(catalog, "sys_get_indexdef", "pg_get_indexdef")
	query := fmt.Sprintf(`SELECT i.relname, %s(ix.indexrelid, 0, true), obj_description(i.oid)
FROM %s.%s_index ix JOIN %s.%s_class t ON t.oid = ix.indrelid
JOIN %s.%s_class i ON i.oid = ix.indexrelid JOIN %s.%s_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = %s AND t.relname = %s AND NOT ix.indisprimary ORDER BY i.relname`, indexDefinitionFunction, catalog, prefix, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(effective), quoteLiteral(table))
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []string{}
	for rows.Next() {
		var name string
		var definition string
		var comment sql.NullString
		if err := rows.Scan(&name, &definition, &comment); err != nil {
			return nil, err
		}
		if strings.TrimSpace(definition) != "" {
			result = append(result, definition)
		}
		if comment.Valid && strings.TrimSpace(comment.String) != "" {
			result = append(result, "COMMENT ON INDEX "+quoteIdentifier(effective)+"."+quoteIdentifier(name)+" IS "+quoteLiteral(comment.String))
		}
	}
	return result, rows.Err()
}

func (s *server) listTriggerDefinitions(schema, table string) ([]string, error) {
	effective, err := s.effectiveSchema(schema)
	if err != nil {
		return nil, err
	}
	catalog, prefix := "sys_catalog", "sys"
	if s.mode.postgresCatalog {
		catalog, prefix = "pg_catalog", "pg"
	}
	triggerDefinitionFunction := vastbaseCatalogFunction(catalog, "sys_get_triggerdef", "pg_get_triggerdef")
	query := fmt.Sprintf(`SELECT %s(tg.oid, true)
FROM %s.%s_trigger tg JOIN %s.%s_class c ON c.oid = tg.tgrelid JOIN %s.%s_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = %s AND c.relname = %s AND NOT tg.tgisinternal ORDER BY tg.tgname`, triggerDefinitionFunction, catalog, prefix, catalog, prefix, catalog, prefix, quoteLiteral(effective), quoteLiteral(table))
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []string{}
	for rows.Next() {
		var definition string
		if err := rows.Scan(&definition); err != nil {
			return nil, err
		}
		if strings.TrimSpace(definition) != "" {
			result = append(result, definition)
		}
	}
	return result, rows.Err()
}

func appendDDLStatements(ddl string, statements []string) string {
	for _, statement := range statements {
		ddl = appendDDLStatement(ddl, statement)
	}
	return ddl
}

func appendDDLStatement(ddl, statement string) string {
	ddl = strings.TrimRight(ddl, "\r\n\t ")
	statement = ensureStatementTerminator(statement)
	if statement == "" {
		return ddl
	}
	if ddl == "" {
		return statement
	}
	if !strings.HasSuffix(ddl, ";") {
		ddl += ";"
	}
	return ddl + "\n\n" + statement
}

func ensureStatementTerminator(statement string) string {
	trimmed := strings.TrimSpace(statement)
	if trimmed == "" || strings.HasSuffix(trimmed, ";") {
		return trimmed
	}
	return trimmed + ";"
}

func columnDDLDefinition(column columnInfo) string {
	definition := quoteIdentifier(column.Name) + " " + columnDDLDataType(column)
	if column.Extra != nil && *column.Extra != "" {
		// Identity clauses belong immediately after the data type in both
		// PostgreSQL-compatible and SQL Server-compatible Vastbase modes.
		definition += " " + *column.Extra
	}
	if !column.IsNullable {
		definition += " NOT NULL"
	}
	if column.ColumnDefault != nil && *column.ColumnDefault != "" {
		definition += " DEFAULT " + *column.ColumnDefault
	}
	return definition
}

func columnDDLDataType(column columnInfo) string {
	if fullDataType := strings.TrimSpace(column.FullDataType); fullDataType != "" {
		return fullDataType
	}
	dataType := strings.TrimSpace(column.DataType)
	if strings.Contains(dataType, "(") {
		return dataType
	}
	normalized := strings.Join(strings.Fields(strings.ToLower(dataType)), " ")
	switch normalized {
	case "varchar", "character varying", "char", "character":
		if column.CharacterMaximumLength != nil && *column.CharacterMaximumLength > 0 {
			return fmt.Sprintf("%s(%d)", dataType, *column.CharacterMaximumLength)
		}
	case "numeric", "decimal":
		if column.NumericPrecision != nil && *column.NumericPrecision > 0 {
			if column.NumericScale != nil {
				return fmt.Sprintf("%s(%d,%d)", dataType, *column.NumericPrecision, *column.NumericScale)
			}
			return fmt.Sprintf("%s(%d)", dataType, *column.NumericPrecision)
		}
	}
	return dataType
}

func vastbaseIdentityClause(code string) *string {
	var clause string
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "a":
		clause = "GENERATED ALWAYS AS IDENTITY"
	case "d":
		clause = "GENERATED BY DEFAULT AS IDENTITY"
	case "m":
		clause = "IDENTITY"
	default:
		return nil
	}
	return &clause
}

func (s *server) getExplainInfo(sqlText string) (string, error) {
	rows, err := s.metadataQuery("EXPLAIN " + trimStatementSQL(sqlText))
	if err != nil {
		return "", err
	}
	defer rows.Close()
	lines := []string{}
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			return "", err
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n"), rows.Err()
}

func (s *server) metadataQuery(query string) (*sql.Rows, error) {
	db, err := s.metadataDatabase()
	if err != nil {
		return nil, err
	}
	// These are bounded, internally generated statements. Calling Query without
	// arguments keeps pq on its single-round-trip simple-query path.
	return db.Query(query)
}

func (s *server) requireDBQueryRow(query string, destination ...any) error {
	db, err := s.metadataDatabase()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), metadataTimeout)
	defer cancel()
	return db.QueryRowContext(ctx, query).Scan(destination...)
}

func (s *server) effectiveSchema(schema string) (string, error) {
	if strings.TrimSpace(schema) != "" {
		return strings.TrimSpace(schema), nil
	}
	var current sql.NullString
	if err := s.requireDBQueryRow("SELECT current_schema()", &current); err == nil && current.Valid && current.String != "" {
		return current.String, nil
	}
	if s.params.Username != "" {
		return s.params.Username, nil
	}
	return "public", nil
}

func (s *server) primaryKeys(schema, table string) (map[string]bool, error) {
	query := `SELECT kcu.column_name FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu ON kcu.constraint_schema=tc.constraint_schema AND kcu.constraint_name=tc.constraint_name AND kcu.table_schema=tc.table_schema AND kcu.table_name=tc.table_name
WHERE tc.table_schema=` + quoteLiteral(schema) + ` AND tc.table_name=` + quoteLiteral(table) + ` AND tc.constraint_type='PRIMARY KEY' ORDER BY kcu.ordinal_position`
	rows, err := s.metadataQuery(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		result[strings.ToLower(name)] = true
	}
	return result, rows.Err()
}

func (s *server) applyIdentityMetadata(schema, table string, columns []columnInfo) {
	if s.mode.postgresCatalog {
		s.applyPostgresIdentityMetadata(schema, table, columns)
		return
	}
	query := `SELECT a.attname, ic.seed_value, ic.increment_value FROM sys.identity_columns ic
JOIN sys_catalog.sys_class c ON c.oid=ic.object_id JOIN sys_catalog.sys_namespace n ON n.oid=c.relnamespace
JOIN sys_catalog.sys_attribute a ON a.attrelid=c.oid AND a.attnum=ic.column_id
WHERE n.nspname=` + quoteLiteral(schema) + ` AND c.relname=` + quoteLiteral(table)
	rows, err := s.metadataQuery(query)
	if err != nil {
		s.mode.sqlServerIdentity = false
		return
	}
	defer rows.Close()
	byName := map[string]*columnInfo{}
	for i := range columns {
		byName[strings.ToLower(columns[i].Name)] = &columns[i]
	}
	for rows.Next() {
		var name string
		var seed, increment sql.NullString
		if rows.Scan(&name, &seed, &increment) == nil {
			if column := byName[strings.ToLower(name)]; column != nil {
				extra := "IDENTITY"
				if seed.Valid && increment.Valid {
					extra = "IDENTITY(" + seed.String + "," + increment.String + ")"
				}
				column.Extra = &extra
			}
		}
	}
}

func (s *server) applyPostgresIdentityMetadata(schema, table string, columns []columnInfo) {
	query := `SELECT a.attname, pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(c.relname), a.attname), a.attidentity
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ` + quoteLiteral(schema) + ` AND c.relname = ` + quoteLiteral(table) + ` AND a.attidentity <> ''`
	rows, err := s.metadataQuery(query)
	if err != nil {
		return
	}
	type identityColumn struct {
		name, sequence, identity string
	}
	identityColumns := []identityColumn{}
	for rows.Next() {
		var item identityColumn
		if rows.Scan(&item.name, &item.sequence, &item.identity) == nil {
			identityColumns = append(identityColumns, item)
		}
	}
	_ = rows.Close()
	byName := map[string]*columnInfo{}
	for i := range columns {
		byName[strings.ToLower(columns[i].Name)] = &columns[i]
	}
	for _, item := range identityColumns {
		column := byName[strings.ToLower(item.name)]
		if column == nil {
			continue
		}
		extra := vastbaseIdentityClause(item.identity)
		if extra == nil {
			extra = stringPtr("IDENTITY")
		}
		if item.sequence != "" {
			var start, increment sql.NullInt64
			sequenceQuery := "SELECT start_value, increment_by FROM " + quoteCatalogIdentifier(item.sequence)
			if err := s.requireDBQueryRow(sequenceQuery, &start, &increment); err == nil && start.Valid && increment.Valid {
				value := fmt.Sprintf("IDENTITY(%d,%d)", start.Int64, increment.Int64)
				extra = &value
			}
		}
		column.Extra = extra
	}
}

func catalogPrefix(catalog string) string {
	if catalog == "pg_catalog" {
		return "pg"
	}
	return "sys"
}

func normalizeTableType(value string) string {
	normalized := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(value), " ", "_"))
	switch normalized {
	case "BASE_TABLE", "PARTITIONED_TABLE":
		return "TABLE"
	case "MATERIALIZED_VIEW", "FOREIGN_TABLE", "VIEW", "TABLE", "TYPE", "TYPE_BODY":
		return normalized
	case "PACKAGE", "PACKAGE_BODY":
		return normalized
	default:
		return "TABLE"
	}
}

func decodeTriggerTiming(triggerType int) string {
	if triggerType&(1<<6) != 0 {
		return "INSTEAD OF"
	}
	if triggerType&(1<<1) != 0 {
		return "BEFORE"
	}
	return "AFTER"
}

func boundedVarcharLength(dataType string) *int {
	lower := strings.ToLower(strings.TrimSpace(dataType))
	for _, prefix := range []string{"varchar", "character varying"} {
		if strings.HasPrefix(lower, prefix) {
			value := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(lower, prefix), ")"))
			value = strings.TrimPrefix(value, "(")
			if number, err := strconv.Atoi(strings.TrimSpace(value)); err == nil && number >= 0 {
				return &number
			}
		}
	}
	return nil
}

func constraintsAllowsTableLike(constraints metadataListConstraints) bool {
	if len(constraints.ObjectTypes) == 0 {
		return true
	}
	for _, kind := range constraints.ObjectTypes {
		switch normalizeTableType(kind) {
		case "TABLE", "VIEW", "MATERIALIZED_VIEW", "FOREIGN_TABLE":
			return true
		}
	}
	return false
}

// constraintsAllowTypes reports whether the object-type filter asks for
// user-defined types (or leaves the filter open). normalizeTableType treats
// "TYPE" and "TYPE_BODY" as first-class kinds, so table-like constraints never
// match them and a dedicated type request does not scan relations.
func constraintsAllowTypes(constraints metadataListConstraints) bool {
	if len(constraints.ObjectTypes) == 0 {
		return true
	}
	for _, kind := range constraints.ObjectTypes {
		switch normalizeTableType(kind) {
		case "TYPE", "TYPE_BODY":
			return true
		}
	}
	return false
}

// constraintsAllowRoutines reports whether the object-type filter asks for
// procedures or functions (or leaves the filter open).
func constraintsAllowRoutines(constraints metadataListConstraints) bool {
	if len(constraints.ObjectTypes) == 0 {
		return true
	}
	for _, kind := range constraints.ObjectTypes {
		upper := strings.ToUpper(strings.TrimSpace(kind))
		if strings.Contains(upper, "PROCEDURE") || strings.Contains(upper, "FUNCTION") {
			return true
		}
	}
	return false
}

func constraintsAllowPackages(constraints metadataListConstraints) bool {
	if len(constraints.ObjectTypes) == 0 {
		return true
	}
	for _, kind := range constraints.ObjectTypes {
		switch normalizeTableType(kind) {
		case "PACKAGE", "PACKAGE_BODY":
			return true
		}
	}
	return false
}

// vastbaseRoutineKind returns the SELECT expression that labels a routine and
// the optional WHERE predicate that keeps only procedures and functions.
// openGauss kernels, including Vastbase G100, expose pg_proc.prokind ('p'
// procedure, 'f' function); older catalogs without the column fall back to the
// historical void-return check on prorettype.
func vastbaseRoutineKind(useProkind bool) (string, string) {
	if useProkind {
		return "CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'f' THEN 'FUNCTION' END", "p.prokind IN ('p', 'f')"
	}
	return "CASE WHEN p.prorettype = 2278 THEN 'PROCEDURE' ELSE 'FUNCTION' END", ""
}

// List and source lookups must use the same scope. Otherwise a package
// member with a smaller oid can shadow the standalone routine in the tree.
func (s *server) routinePackageFilter() string {
	if s.mode.compatibilityMode == "oracle" && !s.routinePackageUnsupported {
		return " AND COALESCE(p.propackage, false) = false"
	}
	return ""
}

// Each retry disables one missing column for this connection. Permission
// and other catalog errors must not broaden the set of matching routines.
func (s *server) retryRoutineQuery(err error) bool {
	if err == nil {
		return false
	}
	switch {
	case !s.routineKindUnsupported && isUndefinedColumn(err, "prokind"):
		s.routineKindUnsupported = true
	case s.routinePackageFilter() != "" && isUndefinedColumn(err, "propackage"):
		s.routinePackageUnsupported = true
	default:
		return false
	}
	return true
}

func (s *server) routineListQuery(schema string) string {
	catalog := "sys_catalog"
	function := "sys"
	if s.mode.postgresCatalog {
		catalog, function = "pg_catalog", "pg"
	}
	kindExpression, kindFilter := vastbaseRoutineKind(!s.routineKindUnsupported)
	filters := ""
	if kindFilter != "" {
		filters += " AND " + kindFilter
	}
	filters += s.routinePackageFilter()
	return fmt.Sprintf(`SELECT p.proname, %s, d.description
FROM %s.%s_proc p JOIN %s.%s_namespace n ON n.oid = p.pronamespace
LEFT JOIN %s.%s_description d ON d.objoid = p.oid AND d.objsubid = 0
WHERE n.nspname = %s%s ORDER BY p.proname`, kindExpression, catalog, function, catalog, function, catalog, function, quoteLiteral(schema), filters)
}

func (s *server) listRoutines(schema string) ([]objectInfo, error) {
	for {
		rows, err := s.metadataQuery(s.routineListQuery(schema))
		if s.retryRoutineQuery(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		routines := []objectInfo{}
		for rows.Next() {
			var name, kind string
			var comment sql.NullString
			if rows.Scan(&name, &kind, &comment) == nil {
				routines = append(routines, objectInfo{Name: name, ObjectType: kind, Schema: schema, Comment: nullStringPtr(comment)})
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		return routines, nil
	}
}

// listPackages reads the A-mode packages of a schema. Package members are
// ordinary routines, so the routine catalog lists them; the package itself is
// only recorded in gs_package, which is why it never appeared in the object
// tree before (#15359).
func (s *server) listPackages(schema string) ([]objectInfo, error) {
	var firstErr error
	for _, query := range vastbasePackageListQueries(schema) {
		rows, queryErr := s.metadataQuery(query)
		if queryErr != nil {
			if firstErr == nil {
				firstErr = queryErr
			}
			continue
		}
		packages, readErr := readVastbasePackages(rows, schema)
		if readErr != nil {
			if firstErr == nil {
				firstErr = readErr
			}
			continue
		}
		return packages, nil
	}
	return nil, firstErr
}

// vastbasePackageListQueries prefers pg_catalog, which every openGauss-derived
// kernel exposes directly, and falls back to the sys_catalog mirror used by
// instances that only publish the system catalogs there. The mirror renames the
// package table (sys_package) together with the namespace and description
// tables, so each candidate keeps its own catalog family.
//
// A-compatibility kernels treat the empty SQL string as NULL, so the
// following predicate breaks the boolean scan. Use length() instead.
//
//	COALESCE(col, '') <> ''
func vastbasePackageListQueries(schema string) []string {
	queries := make([]string, 0, 2)
	for _, catalogs := range [][3]string{
		{"pg_catalog.gs_package", "pg_catalog.pg_namespace", "pg_catalog.pg_description"},
		{"sys_catalog.sys_package", "sys_catalog.sys_namespace", "sys_catalog.sys_description"},
	} {
		queries = append(queries, fmt.Sprintf(
			"SELECT p.pkgname, d.description, (COALESCE(length(p.pkgbodydeclsrc), 0) > 0 OR COALESCE(length(p.pkgbodyinitsrc), 0) > 0) FROM %s p JOIN %s n ON n.oid = p.pkgnamespace LEFT JOIN %s d ON d.objoid = p.oid AND d.objsubid = 0 WHERE n.nspname = %s ORDER BY p.pkgname",
			catalogs[0], catalogs[1], catalogs[2], quoteLiteral(schema)))
	}
	return queries
}

// readVastbasePackages turns gs_package rows into tree nodes. A package and its
// body are separate objects everywhere else in the object browser (openGauss,
// Oracle, Dameng), so a package that has a body reports both; one without a body
// would otherwise get an empty body group of its own.
func readVastbasePackages(rows *sql.Rows, schema string) ([]objectInfo, error) {
	defer func() { _ = rows.Close() }()
	packages := []objectInfo{}
	for rows.Next() {
		var name string
		var comment sql.NullString
		var hasBody bool
		if err := rows.Scan(&name, &comment, &hasBody); err != nil {
			return nil, err
		}
		packages = append(packages, objectInfo{Name: name, ObjectType: "PACKAGE", Schema: schema, Comment: nullStringPtr(comment)})
		if hasBody {
			packages = append(packages, objectInfo{Name: name, ObjectType: "PACKAGE_BODY", Schema: schema, Comment: nullStringPtr(comment)})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return packages, nil
}

// packageSource returns the full DDL of a package spec or body. gs_package keeps
// both halves on one row, so a single lookup serves either kind.
func (s *server) packageSource(schema, name, kind string) (string, error) {
	var firstErr error
	for _, query := range vastbasePackageSourceQueries(schema, name) {
		var spec, bodyDecl, bodyInit sql.NullString
		var secdef sql.NullBool
		err := s.requireDBQueryRow(query, &spec, &bodyDecl, &bodyInit, &secdef)
		if err == sql.ErrNoRows {
			return "", nil
		}
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if kind == "PACKAGE_BODY" {
			return vastbasePackageBodySource(schema, name, bodyDecl.String, bodyInit.String), nil
		}
		return vastbasePackageSpecSource(schema, name, spec.String, secdef.Valid && secdef.Bool), nil
	}
	return "", firstErr
}

// vastbasePackageSourceQueries mirrors the catalog pairing of the list queries:
// pg_catalog.gs_package lives next to pg_namespace/pg_description (there is no
// gs_namespace on a real G100 kernel), while the sys_catalog mirror keeps the
// sys_* spellings for every table.
func vastbasePackageSourceQueries(schema, name string) []string {
	queries := make([]string, 0, 2)
	for _, catalogs := range [][2]string{
		{"pg_catalog.gs_package", "pg_catalog.pg_namespace"},
		{"sys_catalog.sys_package", "sys_catalog.sys_namespace"},
	} {
		queries = append(queries, fmt.Sprintf(
			"SELECT p.pkgspecsrc, p.pkgbodydeclsrc, p.pkgbodyinitsrc, p.pkgsecdef FROM %s p JOIN %s n ON n.oid = p.pkgnamespace WHERE n.nspname = %s AND p.pkgname = %s LIMIT 1",
			catalogs[0], catalogs[1], quoteLiteral(schema), quoteLiteral(name)))
	}
	return queries
}

// gs_package stores kernel-rewritten fragments, not the DDL the user typed:
// the declaration starts with "PACKAGE  DECLARE" (the AS keyword is rewritten)
// and the initialization section is wrapped in "INSTANTIATION".
const (
	vastbasePackageDeclMarker = "PACKAGE  DECLARE"
	vastbasePackageInitMarker = "INSTANTIATION"
)

// trimVastbasePackageFragment strips the stored wrapper together with the bare
// trailing END that closes the fragment. Member terminators are always "END;",
// so they survive the trim.
func trimVastbasePackageFragment(fragment, marker string) (string, bool) {
	body, ok := strings.CutPrefix(strings.TrimSpace(fragment), marker)
	if !ok {
		return "", false
	}
	// Drop the wrapper's own line break but keep the indentation of the first
	// member so the rebuilt DDL stays readable.
	body = strings.TrimPrefix(strings.TrimLeft(body, " \t"), "\n")
	body = strings.TrimRight(body, " \t")
	body = strings.TrimSuffix(body, "END")
	return strings.TrimRight(body, " \t\n"), true
}

// vastbasePackageSpecSource rebuilds a complete CREATE OR REPLACE PACKAGE from
// the declaration fragment so the source panel and the export path emit SQL the
// user can run. Kernels that already store complete DDL (no fragment marker) are
// returned verbatim instead of being rewritten into an invalid statement.
func vastbasePackageSpecSource(schema, name, spec string, secdef bool) string {
	decl, ok := trimVastbasePackageFragment(spec, vastbasePackageDeclMarker)
	if !ok {
		return strings.TrimSpace(spec)
	}
	authid := " AUTHID CURRENT_USER"
	if secdef {
		authid = " AUTHID DEFINER"
	}
	return fmt.Sprintf("CREATE OR REPLACE PACKAGE %s.%s%s AS\n%s\nEND %s;",
		packageDDLIdentifier(schema), packageDDLIdentifier(name), authid, decl, packageDDLIdentifier(name))
}

// vastbasePackageBodySource rebuilds a complete CREATE OR REPLACE PACKAGE BODY.
// The declaration fragment carries the member declarations and the
// initialization fragment carries the BEGIN...END block, which openGauss keeps
// in a separate column.
func vastbasePackageBodySource(schema, name, declFragment, initFragment string) string {
	decl, hasDecl := trimVastbasePackageFragment(declFragment, vastbasePackageDeclMarker)
	init, hasInit := trimVastbasePackageFragment(initFragment, vastbasePackageInitMarker)
	if !hasDecl && !hasInit {
		return strings.TrimSpace(strings.Join([]string{declFragment, initFragment}, "\n"))
	}
	var source strings.Builder
	fmt.Fprintf(&source, "CREATE OR REPLACE PACKAGE BODY %s.%s AS\n", packageDDLIdentifier(schema), packageDDLIdentifier(name))
	if decl != "" {
		source.WriteString(decl)
		source.WriteString("\n")
	}
	if hasInit && init != "" {
		source.WriteString(init)
		source.WriteString("\n")
	}
	fmt.Fprintf(&source, "END %s;", packageDDLIdentifier(name))
	return source.String()
}

// packageDDLIdentifier renders an identifier for a CREATE PACKAGE [BODY]
// header. A-compatibility kernels reject quoted package names — the parser
// reads the quoted token as the start of the member list and the statement
// fails with "package ... not terminated" — so plain identifiers must stay
// unquoted to keep the rebuilt DDL runnable. Names that genuinely need quoting
// (mixed case, spaces, reserved words) have no runnable spelling and keep the
// quoted form.
func packageDDLIdentifier(value string) string {
	if isPlainVastbaseIdentifier(value) {
		return value
	}
	return quoteIdentifier(value)
}

// isPlainVastbaseIdentifier reports whether the value round-trips unquoted:
// starts with a lowercase letter or underscore, continues with lowercase
// letters, digits or underscores, and stays within the 63-byte name limit.
func isPlainVastbaseIdentifier(value string) bool {
	if value == "" || len(value) > 63 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '_':
		default:
			return false
		}
	}
	first := value[0]
	return first == '_' || (first >= 'a' && first <= 'z')
}

func constraintsMatch(constraints metadataListConstraints, name, kind string) bool {
	if filter := strings.TrimSpace(constraints.Filter); filter != "" && !strings.Contains(strings.ToLower(name), strings.ToLower(filter)) {
		return false
	}
	if len(constraints.ObjectTypes) == 0 {
		return true
	}
	for _, allowed := range constraints.ObjectTypes {
		if strings.EqualFold(normalizeTableType(allowed), normalizeTableType(kind)) || strings.EqualFold(allowed, kind) {
			return true
		}
	}
	return false
}

func pageTables(items []tableInfo, constraints metadataListConstraints) []tableInfo {
	start, end := pageBounds(len(items), constraints.Offset, constraints.Limit)
	return items[start:end]
}

func pageObjects(items []objectInfo, constraints metadataListConstraints) []objectInfo {
	start, end := pageBounds(len(items), constraints.Offset, constraints.Limit)
	return items[start:end]
}

func pageBounds(length, offset, limit int) (int, int) {
	if offset < 0 {
		offset = 0
	}
	if offset > length {
		offset = length
	}
	end := length
	if limit > 0 && offset+limit < end {
		end = offset + limit
	}
	return offset, end
}

func objectOrder(kind string) int {
	switch strings.ToUpper(kind) {
	case "TABLE":
		return 0
	case "VIEW":
		return 1
	case "MATERIALIZED_VIEW":
		return 2
	case "FOREIGN_TABLE":
		return 3
	case "PROCEDURE":
		return 4
	case "FUNCTION":
		return 5
	case "TYPE":
		return 6
	case "PACKAGE":
		return 7
	case "PACKAGE_BODY":
		return 8
	default:
		return 9
	}
}

func stringSet(values []string) map[string]bool {
	result := map[string]bool{}
	for _, value := range values {
		result[strings.ToLower(value)] = true
	}
	return result
}

func nullStringPtr(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	return &value.String
}

func nullIntPtr(value sql.NullInt64) *int {
	if !value.Valid {
		return nil
	}
	converted := int(value.Int64)
	return &converted
}
