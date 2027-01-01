package main

import (
	"regexp"
	"strconv"
	"strings"
)

// typeKind is the family of a column's type: what colors its label and how an empty
// input is read. The names follow dataGridColumnType.ts of the web grid.
type typeKind uint8

const (
	unknownType typeKind = iota
	integerType
	numericType
	stringType
	booleanType
	temporalType
	structuredType
	identifierType
	binaryType
	spatialType
)

var typeKinds = func() map[string]typeKind {
	kinds := map[string]typeKind{}
	// Later families win: a name in two of them is an integer before a number.
	for _, family := range []struct {
		kind  typeKind
		names string
	}{
		{stringType, "varchar varchar2 nvarchar nvarchar2 text char bpchar nchar ntext string fixedstring tinytext mediumtext longtext clob nclob long enum enum8 enum16 set character keyword constant_keyword wildcard match_only_text search_as_you_type completion ip version"},
		{spatialType, "geometry geography sdo_geometry point linestring polygon multipoint multilinestring multipolygon geometrycollection"},
		{binaryType, "bytea blob tinyblob mediumblob longblob binary varbinary image raw bfile varbit"},
		{identifierType, "uuid uniqueidentifier rowid urowid"},
		{structuredType, "json jsonb jsonpath xml xmltype array map tuple struct row object nested flattened document variant"},
		{temporalType, "date date_nanos date32 daten time time64 timen timetz datetime datetime2 datetime4 datetime64 datetimen datetimeoffset datetimeoffsetn smalldatetime timestamp timestampdty timestamptz interval"},
		{booleanType, "bool boolean bit"},
		{numericType, "float float4 float8 float16 float32 float64 floatn real double decimal decimal32 decimal64 decimal128 decimal256 decimaln numeric numericn number dec fixed money money4 moneyn smallmoney smallmoneyn binary_float binary_double half_float scaled_float"},
		{integerType, "tinyint smallint mediumint int integer bigint hugeint uhugeint utinyint usmallint uinteger ubigint bignum serial smallserial bigserial int1 int2 int4 int8 int16 int32 int64 int128 int256 intn uint uint8 uint16 uint32 uint64 uint128 uint256 year unsigned_long token_count"},
	} {
		for name := range strings.FieldsSeq(family.names) {
			kinds[name] = family.kind
		}
	}
	return kinds
}()

// plainType is a type in lower case, without what ClickHouse says of its storage:
// "LowCardinality(Nullable(String))" is a string.
func plainType(typeName string) string {
	name := strings.ToLower(strings.TrimSpace(typeName))
	for _, wrapper := range []string{"lowcardinality(", "nullable("} { // in the order they can be in
		if inner, ok := strings.CutPrefix(name, wrapper); ok {
			name = strings.TrimSpace(strings.TrimSuffix(inner, ")"))
		}
	}
	return name
}

func typeBase(typeName string) string {
	base := plainType(typeName)
	if at := strings.IndexByte(base, '('); at >= 0 {
		base = strings.TrimSpace(base[:at]) + base[strings.LastIndexByte(base, ')')+1:]
	}
	switch {
	case strings.HasPrefix(base, "timestamp with "):
		return "timestamptz"
	case strings.HasPrefix(base, "timestamp without "):
		return "timestamp"
	case strings.HasPrefix(base, "time with "):
		return "timetz"
	case strings.HasPrefix(base, "time without "):
		return "time"
	case base == "double precision":
		return "double"
	case base == "bit varying":
		return "varbit"
	case strings.HasPrefix(base, "character varying"), strings.HasPrefix(base, "national character"):
		return "varchar"
	}
	return strings.TrimSpace(strings.TrimSuffix(base, " unsigned"))
}

func isArray(typeName string) bool {
	name := plainType(typeName)
	return name == "array" || strings.HasSuffix(name, "[]") || len(name) > 1 && name[0] == '_'
}

func typeKindOf(typeName string) typeKind {
	if isArray(typeName) {
		return structuredType
	}
	return typeKinds[typeBase(typeName)]
}

// shownKind is the family a heading is colored for. Elasticsearch has whole numbers by
// names that are texts or bytes in other databases.
func shownKind(typeName, databaseType string) typeKind {
	if speaksElastic(databaseType) {
		switch typeBase(typeName) {
		case "byte", "short", "long":
			return integerType
		}
	}
	return typeKindOf(typeName)
}

func isUUID(typeName string) bool {
	return typeKindOf(typeName) == identifierType && !strings.Contains(strings.ToLower(typeName), "row")
}

// isNumeric reports whether a column's values are numbers, which are right-aligned
// and read as numbers.
func isNumeric(typeName string) bool {
	kind := typeKindOf(typeName)
	return (kind == integerType || kind == numericType) && typeBase(typeName) != "year"
}

// postgresNames are the short names PostgreSQL users write for the types whose
// format_type spelling is another.
var postgresNames = map[string]string{
	"bigint": "int8", "integer": "int4", "smallint": "int2", "character varying": "varchar", "character": "bpchar",
	"boolean": "bool", "double precision": "float8", "real": "float4", "bit varying": "varbit",
}

// headingNames are the names a heading shortens to in any database.
var headingNames = map[string]string{
	"integer": "int", "smallint": "int2", "character varying": "varchar", "character": "char",
	"boolean": "bool", "double precision": "double", "real": "float4",
	"timestamp without time zone": "timestamp", "timestamp with time zone": "timestamptz",
	"time without time zone": "time", "time with time zone": "timetz",
}

var (
	zonedType    = regexp.MustCompile(`(?i)^(timestamp|time)(\(\s*\d+\s*\))?\s+(with|without)\s+time\s+zone$`)
	modifiedType = regexp.MustCompile(`^(.*?)(\([^)]*\))?$`)
	lengthType   = regexp.MustCompile(`(?i)^(?:char|bpchar|varchar|nchar|nvarchar|varchar2|nvarchar2)$`)
	decimalType  = regexp.MustCompile(`(?i)^(?:numeric|decimal)$`)
)

func postgresTypeName(typeName string) string {
	typeName = strings.TrimSpace(typeName)
	if element, ok := strings.CutSuffix(typeName, "[]"); ok {
		return postgresTypeName(element) + "[]"
	}
	if zoned := zonedType.FindStringSubmatch(typeName); zoned != nil {
		name := strings.ToLower(zoned[1])
		if strings.EqualFold(zoned[3], "with") {
			name += "tz"
		}
		return name + strings.ReplaceAll(zoned[2], " ", "")
	}
	return shortTypeName(typeName, postgresNames)
}

// shortTypeName is a type by its name in names, whose length stays where it was.
func shortTypeName(typeName string, names map[string]string) string {
	parts := modifiedType.FindStringSubmatch(typeName)
	if short, ok := names[strings.ToLower(strings.TrimSpace(parts[1]))]; ok {
		return short + parts[2]
	}
	return typeName
}

// typeLabel is the type shown under a column's name, with the length or precision its
// metadata carries.
func (column tableColumn) typeLabel(databaseType string) string {
	name := column.DataType
	if databaseType == "postgres" {
		name = postgresTypeName(name)
	}
	switch {
	case strings.HasSuffix(name, ")"):
	case column.CharacterLength > 0 && lengthType.MatchString(name):
		return name + "(" + strconv.Itoa(column.CharacterLength) + ")"
	case column.Precision > 0 && decimalType.MatchString(name):
		return name + "(" + strconv.Itoa(column.Precision) + "," + strconv.Itoa(column.Scale) + ")"
	}
	return name
}

// headingLabel is the type as it stands in the heading of a column, which long names
// and the values of an enum would widen.
func (column tableColumn) headingLabel(databaseType string) string {
	label := column.typeLabel(databaseType)
	if strings.HasPrefix(strings.ToLower(label), "enum(") {
		return "enum"
	}
	return shortTypeName(label, headingNames)
}

var generatedColumn = regexp.MustCompile(`^computed(?: |$)|^as\s*\(|\b(?:virtual|stored|persistent)\s+generated\b`)

// generated reports whether the database computes the column, which then takes no
// input.
func (column tableColumn) generated() bool {
	extra := strings.ToLower(strings.TrimSpace(column.Extra))
	return generatedColumn.MatchString(extra) ||
		strings.Contains(extra, "generated always as") && !strings.Contains(extra, "identity")
}
