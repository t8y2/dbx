import type { ColumnInfo, DatabaseConnectionInfo, DatabaseType, ForeignKeyInfo, IndexInfo, TriggerInfo } from "@/types/database.ts";
import { originalMysqlDirections } from "./mysqlIndexOrder";
import type { ColumnExtra, EditableStructureColumn, EditableStructureForeignKey, EditableStructureIndex, EditableStructureTrigger } from "@/lib/table/tableStructureEditorSql.ts";
import { getStarRocksCapabilities, STARROCKS_DATA_TYPES } from "@/lib/table/starrocksCapabilities";
import { exactOracleTriggerMetadata, oracleTriggerIdentityKey } from "@/lib/database/oracleTriggerIdentity";

export interface CopySourceColumnDetails {
  /** Column default as shown in the copy-fields dialog, or null when there is none. */
  defaultValue: string | null;
  /** Column comment as shown in the copy-fields dialog, or null when there is none. */
  comment: string | null;
}

/**
 * Read-only summary rendered under a column name in the "copy fields from another
 * table" dialog. The source table is not open while copying, so the comment and
 * default value are the only hint about what an unfamiliar field means.
 */
export function copySourceColumnDetails(column: Pick<ColumnInfo, "column_default" | "comment" | "data_type">, databaseType?: DatabaseType): CopySourceColumnDetails {
  // Match the main grid and the editor drafts so the dialog, the grid, and the
  // copied result render the same normalized default for every database.
  const defaultValue = column.column_default == null ? "" : columnDefaultForEditor(column, databaseType);
  const rawComment = column.comment ?? "";
  return {
    defaultValue: defaultValue.trim() ? defaultValue.trim() : null,
    comment: rawComment.trim() ? rawComment.trim() : null,
  };
}

/** Copy-dialog search matches comments and default values on top of name and type. */
export function matchesCopySourceColumnSearch(column: Pick<ColumnInfo, "name" | "data_type" | "column_default" | "comment">, search: string, databaseType?: DatabaseType): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  const details = copySourceColumnDetails(column, databaseType);
  return [column.name, column.data_type, details.defaultValue ?? "", details.comment ?? ""].some((value) => value.toLowerCase().includes(query));
}

/**
 * Column names offered by the structure editor's "copy all column names" action.
 * Fields marked for drop disappear on save, so they are not offered.
 */
export function structureColumnNamesForCopy(columns: readonly Pick<EditableStructureColumn, "name" | "markedForDrop">[]): string[] {
  return columns.filter((column) => !column.markedForDrop && column.name.trim()).map((column) => column.name.trim());
}

/** Comment lookup for the same action, keyed by the trimmed column name. */
export function structureColumnCommentsForCopy(columns: readonly Pick<EditableStructureColumn, "name" | "comment" | "markedForDrop">[]): Map<string, string> {
  const comments = new Map<string, string>();
  for (const column of columns) {
    if (column.markedForDrop) continue;
    const name = column.name.trim();
    const comment = column.comment?.trim();
    if (name && comment) comments.set(name, comment);
  }
  return comments;
}

/**
 * Column name handed to the DDL builder for a draft column.
 *
 * MySQL rejects identifiers that end with a space (ERROR 1166 "Incorrect column
 * name"), so a pasted name carrying a stray trailing space produced an
 * unexecutable `ALTER TABLE ... CHANGE COLUMN ...` statement that the editor
 * still previewed as executable. Only the trailing whitespace is dropped:
 * leading spaces are legal in a backtick-quoted identifier and are kept, both
 * for a name the user typed (`#9654`) and for a metadata name, which is passed
 * through byte-exact so that an unrelated edit never turns into a bogus rename.
 */
/**
 * Characters that are invisible or confusable inside a column name. Cc covers
 * control characters (tabs, newlines, DEL), Cf covers format characters (zero
 * width, bidi, soft hyphen, BOM) and Zs covers every Unicode space; U+0020 is
 * excluded because a normal space is visible and only matters at the edges.
 */
const INVISIBLE_COLUMN_NAME_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zs}]+/gu;

/** Leading or trailing ASCII space: preserved byte-for-byte by SQL, but invisible in the input. */
const EDGE_SPACE_COLUMN_NAME = /^ +| +$/g;

function escapeColumnNameCharacters(characters: string): string {
  return Array.from(characters)
    .map((character) => "\\u" + character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0"))
    .join("");
}

/**
 * `name` with invisible characters spelled out as `\\uXXXX`, e.g. `id\\u200B`.
 * Inner ASCII spaces stay readable; only leading/trailing ones are spelled out
 * because they are invisible in the input yet preserved byte-for-byte by SQL.
 * Equal to `name` when nothing is hidden.
 */
export function displayColumnNameWithInvisibleCharacters(name: string): string {
  const escaped = name.replace(INVISIBLE_COLUMN_NAME_CHARACTERS, (characters) => (/^[ ]+$/u.test(characters) ? characters : escapeColumnNameCharacters(characters)));
  return escaped.replace(EDGE_SPACE_COLUMN_NAME, escapeColumnNameCharacters);
}

export function draftColumnNameForSql(name: string, originalName?: string | null): string {
  return originalName === name ? name : name.trimEnd();
}

export function hasExistingColumnTypeChange(columns: readonly EditableStructureColumn[]): boolean {
  return columns.some((column) => !!column.original && !column.markedForDrop && column.dataType !== column.original.data_type);
}

export function resolveColumnSelectionActiveId(columns: readonly Pick<EditableStructureColumn, "id" | "markedForDrop">[], selectedIds: ReadonlySet<string>, preferredId: string): string | null {
  if (selectedIds.has(preferredId)) return preferredId;
  for (let index = columns.length - 1; index >= 0; index -= 1) {
    const column = columns[index];
    if (column && !column.markedForDrop && selectedIds.has(column.id)) return column.id;
  }
  return null;
}

export function isSyntheticContextMenuClick(contextMenuButton: number | null, contextMenuCtrlKey: boolean, clickButton: number): boolean {
  return contextMenuButton === 2 && contextMenuCtrlKey && clickButton === 0;
}

type TableStructureIdentifierCaseInfo = Pick<DatabaseConnectionInfo, "unquotedIdentifierCase" | "quotedIdentifierCase">;

const LOWER_UNQUOTED_MIXED_QUOTED_DATABASES = new Set<DatabaseType>(["postgres", "redshift", "opengauss", "gaussdb", "highgo", "uxdb"]);
const UPPER_UNQUOTED_MIXED_QUOTED_DATABASES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "dameng", "kingbase", "vastbase", "goldendb", "yashandb"]);

function defaultTableStructureIdentifierCaseInfo(databaseType?: DatabaseType): Required<TableStructureIdentifierCaseInfo> {
  if (databaseType && LOWER_UNQUOTED_MIXED_QUOTED_DATABASES.has(databaseType)) {
    return { unquotedIdentifierCase: "lower", quotedIdentifierCase: "mixed" };
  }
  if (databaseType && UPPER_UNQUOTED_MIXED_QUOTED_DATABASES.has(databaseType)) {
    return { unquotedIdentifierCase: "upper", quotedIdentifierCase: "mixed" };
  }
  if (databaseType === "clickhouse") {
    return { unquotedIdentifierCase: "mixed", quotedIdentifierCase: "mixed" };
  }
  return { unquotedIdentifierCase: "lower", quotedIdentifierCase: "lower" };
}

function applyIdentifierCase(value: string, identifierCase: NonNullable<DatabaseConnectionInfo["unquotedIdentifierCase"]>): string {
  if (identifierCase === "lower") return value.toLowerCase();
  if (identifierCase === "upper") return value.toUpperCase();
  return value;
}

export function foldUnquotedTableIdentifier(name: string, databaseType?: DatabaseType, databaseInfo?: TableStructureIdentifierCaseInfo): string {
  return applyIdentifierCase(name, databaseInfo?.unquotedIdentifierCase ?? defaultTableStructureIdentifierCaseInfo(databaseType).unquotedIdentifierCase);
}

export function tableStructureIdentifierComparisonKey(name: string, databaseType?: DatabaseType, databaseInfo?: TableStructureIdentifierCaseInfo): string {
  const value = name.trim();
  const defaults = defaultTableStructureIdentifierCaseInfo(databaseType);
  const unquotedIdentifierCase = databaseInfo?.unquotedIdentifierCase ?? defaults.unquotedIdentifierCase;
  const quotedIdentifierCase = databaseInfo?.quotedIdentifierCase ?? defaults.quotedIdentifierCase;
  const normalizedUnquoted = applyIdentifierCase(value, unquotedIdentifierCase);

  if (unquotedIdentifierCase === "mixed") return `exact:${value}`;
  if (quotedIdentifierCase === "mixed" && value !== normalizedUnquoted) return `quoted:${value}`;
  return `unquoted:${normalizedUnquoted}`;
}

/** Plain-identifier rule for newly created Oracle names: an ASCII letter first,
 * then letters/digits/`_`/`$`/`#`. Anything else is emitted quoted by the DDL
 * generator and keeps its exact spelling. */
function isPlainOracleCreateIdentifier(name: string): boolean {
  if (!/^[A-Za-z]/.test(name)) return false;
  return /^[A-Za-z0-9_$#]*$/.test(name.slice(1));
}

/** Plain-identifier rule for newly created Informix-family names: an ASCII
 * letter or `_` first, then letters/digits/`_`/`$`. */
function isPlainInformixCreateIdentifier(name: string): boolean {
  if (!/^[A-Za-z_]/.test(name)) return false;
  return /^[A-Za-z0-9_$]*$/.test(name.slice(1));
}

/**
 * Storage name of a newly created table, mirroring how the CREATE DDL
 * generator quotes new identifiers. Plain (unquoted) Oracle names fold to
 * upper case on the server; plain Informix-family names fold to lower case.
 * Every other dialect quotes new names — or does not fold them — so the
 * as-typed spelling is preserved exactly. Names the DDL would have to quote
 * (leading digit, special characters, spaces) keep their exact spelling on
 * the folding dialects too. Boundary: a reserved-word name typed in mixed
 * case is quoted by the generator and keeps its spelling, while this helper
 * still folds it — accepted because the reserved-word vocabulary lives with
 * the SQL builder, not the frontend.
 */
export function foldCreatedTableName(name: string, databaseType?: DatabaseType): string {
  const value = name.trim();
  if (databaseType === "oracle") {
    return isPlainOracleCreateIdentifier(value) ? value.toUpperCase() : value;
  }
  if (databaseType === "informix") {
    return isPlainInformixCreateIdentifier(value) ? value.toLowerCase() : value;
  }
  return value;
}

const POSTGRES_SERIAL_PSEUDO_TYPES = new Set(["smallserial", "serial", "bigserial"]);

function withPostgresArrayTypes(types: readonly string[]): string[] {
  return [...types, ...types.filter((type) => !POSTGRES_SERIAL_PSEUDO_TYPES.has(type)).map((type) => `${type}[]`)];
}

export const DATA_TYPE_OPTIONS: Record<string, string[]> = {
  spark: ["STRING", "BOOLEAN", "TINYINT", "SMALLINT", "INT", "BIGINT", "FLOAT", "DOUBLE", "DECIMAL(10,2)", "DATE", "TIMESTAMP", "TIMESTAMP_NTZ", "BINARY"],
  // Use complete nested declarations so selecting a complex type produces valid SQL.
  starrocks: STARROCKS_DATA_TYPES,
  mysql: [
    "tinyint",
    "tinyint unsigned",
    "smallint",
    "smallint unsigned",
    "mediumint",
    "mediumint unsigned",
    "int",
    "int unsigned",
    "integer",
    "integer unsigned",
    "bigint",
    "bigint unsigned",
    "float",
    "double",
    "double precision",
    "real",
    "decimal",
    "numeric",
    "bit",
    "boolean",
    "bool",
    "serial",
    "char",
    "varchar",
    "tinytext",
    "text",
    "mediumtext",
    "longtext",
    "binary",
    "varbinary",
    "tinyblob",
    "blob",
    "mediumblob",
    "longblob",
    "enum",
    "set",
    "date",
    "datetime",
    "timestamp",
    "time",
    "year",
    "json",
    "geometry",
    "point",
    "linestring",
    "polygon",
    "multipoint",
    "multilinestring",
    "multipolygon",
    "geometrycollection",
  ],
  postgres: withPostgresArrayTypes([
    "smallint",
    "int2",
    "integer",
    "int",
    "int4",
    "bigint",
    "int8",
    "smallserial",
    "serial",
    "bigserial",
    "decimal",
    "numeric",
    "real",
    "float",
    "float4",
    "double precision",
    "float8",
    "money",
    "boolean",
    "bool",
    "char",
    "character",
    "varchar",
    "character varying",
    "text",
    "bytea",
    "date",
    "time",
    "time without time zone",
    "time with time zone",
    "timetz",
    "timestamp",
    "timestamp without time zone",
    "timestamp with time zone",
    "timestamptz",
    "interval",
    "uuid",
    "json",
    "jsonb",
    "xml",
    "bit",
    "bit varying",
    "varbit",
    "tsvector",
    "tsquery",
    "cidr",
    "inet",
    "macaddr",
    "macaddr8",
    "point",
    "line",
    "lseg",
    "box",
    "path",
    "polygon",
    "circle",
    "int4range",
    "int8range",
    "numrange",
    "tsrange",
    "tstzrange",
    "daterange",
    "oid",
  ]),
  sqlite: ["integer", "real", "text", "blob", "numeric"],
  rqlite: ["integer", "real", "text", "blob", "numeric"],
  turso: ["integer", "real", "text", "blob", "numeric"],
  sqlserver: [
    "bit",
    "tinyint",
    "smallint",
    "int",
    "integer",
    "bigint",
    "decimal",
    "numeric",
    "float",
    "real",
    "money",
    "smallmoney",
    "char",
    "nchar",
    "varchar",
    "nvarchar",
    "text",
    "ntext",
    "date",
    "time",
    "datetime",
    "datetime2",
    "smalldatetime",
    "datetimeoffset",
    "timestamp",
    "binary",
    "varbinary",
    "image",
    "uniqueidentifier",
    "xml",
    "sql_variant",
    "hierarchyid",
    "geography",
    "geometry",
  ],
  oracle: [
    "number",
    "integer",
    "float",
    "binary_float",
    "binary_double",
    "char",
    "nchar",
    "varchar2",
    "nvarchar2",
    "clob",
    "nclob",
    "long",
    "date",
    "timestamp",
    "timestamp with time zone",
    "timestamp with local time zone",
    "interval year to month",
    "interval day to second",
    "raw",
    "long raw",
    "blob",
    "bfile",
    "boolean",
    "json",
    "vector",
    "rowid",
    "urowid",
    "xmltype",
    "sdo_geometry",
  ],
  "oceanbase-oracle": [
    "number",
    "integer",
    "float",
    "binary_float",
    "binary_double",
    "char",
    "nchar",
    "varchar2",
    "nvarchar2",
    "clob",
    "date",
    "timestamp",
    "timestamp with time zone",
    "timestamp with local time zone",
    "interval year to month",
    "interval day to second",
    "raw",
    "blob",
    "json",
    "rowid",
    "urowid",
    "xmltype",
    "sdo_geometry",
  ],
  dameng: [
    "number",
    "numeric",
    "decimal",
    "dec",
    "integer",
    "int",
    "bigint",
    "smallint",
    "tinyint",
    "byte",
    "float",
    "double",
    "real",
    "double precision",
    "bit",
    "binary",
    "varbinary",
    "raw",
    "char",
    "character",
    "varchar2",
    "varchar",
    "rowid",
    "bool",
    "boolean",
    "date",
    "time",
    "timestamp",
    "datetime",
    "time with time zone",
    "timestamp with time zone",
    "timestamp with local time zone",
    "interval year",
    "interval month",
    "interval year to month",
    "interval day",
    "interval hour",
    "interval minute",
    "interval second",
    "interval day to hour",
    "interval day to minute",
    "interval day to second",
    "interval hour to minute",
    "interval hour to second",
    "interval minute to second",
    "text",
    "long",
    "longvarchar",
    "image",
    "longvarbinary",
    "blob",
    "clob",
    "bfile",
    "json",
    "jsonb",
  ],
  clickhouse: [
    "Int8",
    "Int16",
    "Int32",
    "Int64",
    "Int128",
    "Int256",
    "UInt8",
    "UInt16",
    "UInt32",
    "UInt64",
    "UInt128",
    "UInt256",
    "Float16",
    "Float32",
    "Float64",
    "Decimal",
    "Decimal32",
    "Decimal64",
    "Decimal128",
    "Decimal256",
    "Bool",
    "String",
    "FixedString",
    "Date",
    "Date32",
    "DateTime",
    "DateTime64",
    "UUID",
    "IPv4",
    "IPv6",
    "Enum8",
    "Enum16",
    "Array",
    "Map",
    "Tuple",
    "Nested",
    "Nullable",
    "LowCardinality",
    "SimpleAggregateFunction",
    "AggregateFunction",
    "Point",
    "Ring",
    "Polygon",
    "MultiPolygon",
    "JSON",
  ],
  manticoresearch: ["text", "string", "int", "bit", "bigint", "bool", "timestamp", "float", "json", "float_vector", "multi", "mva"],
  informix: [
    "smallint",
    "integer",
    "int",
    "bigint",
    "int8",
    "serial",
    "serial8",
    "bigserial",
    "decimal",
    "numeric",
    "money",
    "smallfloat",
    "float",
    "real",
    "char",
    "varchar",
    "lvarchar",
    "nchar",
    "nvarchar",
    "text",
    "clob",
    "byte",
    "blob",
    "boolean",
    "date",
    "datetime year to second",
    "datetime year to fraction",
    "interval day to second",
  ],
  questdb: ["boolean", "ipv4", "byte", "short", "char", "int", "float", "symbol", "varchar", "string", "long", "date", "timestamp", "timestamp_ns", "double", "uuid", "binary", "long256", "geohash", "array", "interval", "decimal"],
  xugu: [
    "BIGINT",
    "BINARY",
    "BIT",
    "BLOB",
    "BOOL",
    "BOOLEAN",
    "CHAR",
    "CHAR[]",
    "CLOB",
    "CLOB[]",
    "DATE",
    "DATETIME",
    "DATETIME WITH TIME ZONE",
    "DECIMAL",
    "DOUBLE",
    "DOUBLE[]",
    "FLOAT",
    "GUID",
    "INT",
    "INTEGER",
    "INTEGER[]",
    "INTERVAL DAY",
    "INTERVAL DAY TO HOUR",
    "INTERVAL DAY TO MINUTE",
    "INTERVAL DAY TO SECOND",
    "INTERVAL HOUR",
    "INTERVAL HOUR TO MINUTE",
    "INTERVAL HOUR TO SECOND",
    "INTERVAL MINUTE",
    "INTERVAL MINUTE TO SECOND",
    "INTERVAL MONTH",
    "INTERVAL SECOND",
    "INTERVAL YEAR",
    "INTERVAL YEAR TO MONTH",
    "JSON",
    "LONG",
    "LONGINT",
    "NCHAR",
    "NUMERIC",
    "NVARCHAR",
    "NVARCHAR2",
    "REAL",
    "ROWID",
    "SHORT",
    "SMALLINT",
    "TEXT",
    "TIME",
    "TIME WITH TIME ZONE",
    "TIMESTAMP",
    "TIMESTAMP WITH TIME ZONE",
    "TINYINT",
    "VARBINARY",
    "VARBIT",
    "VARCHAR",
    "XML",
  ],
  duckdb: ["BOOLEAN", "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT", "FLOAT", "DOUBLE", "DECIMAL", "VARCHAR", "TEXT", "BLOB", "DATE", "TIME", "TIMESTAMP", "TIMESTAMPTZ", "INTERVAL", "UUID", "JSON"],
  h2: ["BOOLEAN", "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "IDENTITY", "DECIMAL", "NUMERIC", "REAL", "DOUBLE", "FLOAT", "CHAR", "CHARACTER", "VARCHAR", "VARCHAR_IGNORECASE", "CLOB", "BINARY", "VARBINARY", "BLOB", "DATE", "TIME", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE", "UUID", "ARRAY", "JSON"],
  cnosdb: ["BOOLEAN", "BIGINT", "BIGINT UNSIGNED", "DOUBLE", "STRING", "BINARY", "TIMESTAMP"],
};

const DATA_TYPE_OPTION_ALIASES: Partial<Record<DatabaseType, string>> = {
  doris: "mysql",
  goldendb: "mysql",
  sundb: "mysql",
  oscar: "oracle",
  gbase: "mysql",
  gaussdb: "postgres",
  kwdb: "postgres",
  opengauss: "postgres",
  questdb: "questdb",
  redshift: "postgres",
  vertica: "postgres",
  highgo: "postgres",
  uxdb: "postgres",
  vastbase: "postgres",
  kingbase: "postgres",
  firebird: "postgres",
  iris: "oracle",
  yashandb: "oracle",
  rqlite: "sqlite",
  turso: "sqlite",
  "cloudflare-d1": "sqlite",
  access: "h2",
};

export function getDataTypeOptions(dbType: DatabaseType | undefined, dynamicOptions: readonly string[] = [], productVersion?: string): string[] {
  const key = dbType ? (DATA_TYPE_OPTION_ALIASES[dbType] ?? dbType) : "";
  const baseTypes = DATA_TYPE_OPTIONS[key] ?? [];
  // VERSION() reports TiDB's release after the MySQL compatibility version.
  const tidbVersion = dbType === "mysql" ? /(?:^|-)tidb-v(\d+)\.(\d+)\b/i.exec(productVersion?.trim() ?? "") : null;
  const supportsTiDbVector = tidbVersion && (Number(tidbVersion[1]) > 8 || (tidbVersion[1] === "8" && Number(tidbVersion[2]) >= 4));
  const fallback = supportsTiDbVector ? [...baseTypes, "vector"] : baseTypes;
  // MySQL-protocol/JDBC metadata may advertise MySQL types for StarRocks.
  // Keep its editor choices native instead of reintroducing UNSIGNED/TIMESTAMP.
  if (dbType === "starrocks") return getStarRocksCapabilities(productVersion).dataTypes;
  if (dynamicOptions.length === 0) return fallback;
  const seen = new Set<string>();
  return [...dynamicOptions, ...fallback]
    .map((type) => type.trim())
    .filter((type) => {
      const normalized = type.toLowerCase();
      if (!type || seen.has(normalized)) return false;
      seen.add(normalized);
      return true;
    });
}

export function isMysqlEnumDataType(dbType: DatabaseType | undefined, dataType: string): boolean {
  return dbType === "mysql" && splitDataType(dataType).baseType.trim().toLowerCase() === "enum";
}

export function mysqlEnumDataType(values: readonly string[]): string {
  // Match MySQL's canonical ENUM literal escaping, including values returned by SHOW CREATE TABLE.
  const literals = values.map((value) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`);
  return `enum(${literals.join(",")})`;
}

export interface ColumnEditorControls {
  length: boolean;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue: boolean;
  comment: boolean;
}

const DEFAULT_COLUMN_EDITOR_CONTROLS: ColumnEditorControls = {
  length: true,
  nullable: true,
  primaryKey: true,
  defaultValue: true,
  comment: true,
};

export function getColumnEditorControls(dbType: DatabaseType | undefined): ColumnEditorControls {
  if (dbType === "manticoresearch") {
    return {
      length: true,
      nullable: false,
      primaryKey: false,
      defaultValue: false,
      comment: false,
    };
  }
  return DEFAULT_COLUMN_EDITOR_CONTROLS;
}

export function isProtectedManticoreIdColumn(dbType: DatabaseType | undefined, columnName: string): boolean {
  return dbType === "manticoresearch" && columnName.trim().toLowerCase() === "id";
}

export function canEditManticoreColumnProperties(dbType: DatabaseType | undefined, hasOriginalColumn: boolean): boolean {
  return dbType === "manticoresearch" && !hasOriginalColumn;
}

export const DEFAULT_TYPE_LENGTHS: Record<string, string> = {
  tinyint: "4",
  "tinyint unsigned": "4",
  smallint: "6",
  "smallint unsigned": "6",
  mediumint: "9",
  "mediumint unsigned": "9",
  int: "11",
  "int unsigned": "11",
  integer: "11",
  "integer unsigned": "11",
  int4: "11",
  bigint: "20",
  "bigint unsigned": "20",
  int8: "20",
  float: "10,2",
  real: "10,2",
  "double precision": "10,2",
  double: "10,2",
  decimal: "10,0",
  numeric: "10,0",
  number: "10,0",
  char: "1",
  character: "1",
  varchar: "255",
  "character varying": "255",
  varchar2: "255",
  nvarchar2: "255",
  nvarchar: "255",
  nchar: "1",
  varbinary: "255",
  binary: "1",
  bit: "1",
  year: "4",
};

export const QUESTDB_TYPE_LENGTHS: Record<string, string> = {
  geohash: "8c",
  decimal: "10,2",
};

export const SQLSERVER_TYPE_LENGTHS: Record<string, string> = {
  decimal: "10,0",
  numeric: "10,0",
  float: "53",
  char: "1",
  nchar: "1",
  varchar: "255",
  nvarchar: "255",
  binary: "1",
  varbinary: "255",
};

export const DEFAULT_TYPE_LENGTH_DISABLES: string[] = [];

const DUCKDB_TYPE_LENGTH_DISABLES = new Set([
  "tinyint",
  "int1",
  "smallint",
  "int2",
  "short",
  "int16",
  "integer",
  "int",
  "int4",
  "signed",
  "integral",
  "int32",
  "bigint",
  "int8",
  "long",
  "oid",
  "int64",
  "hugeint",
  "int128",
  "utinyint",
  "uint8",
  "usmallint",
  "uint16",
  "uinteger",
  "uint32",
  "ubigint",
  "uint64",
  "uhugeint",
  "uint128",
  "real",
  "float4",
  "double",
  "double precision",
  "float8",
  "boolean",
  "bool",
  "logical",
  "blob",
  "bytea",
  "binary",
  "varbinary",
  "bit",
  "bitstring",
  "varint",
  "bignum",
  "date",
  "time",
  "time without time zone",
  "time with time zone",
  "timetz",
  "timestamptz",
  "timestamp with time zone",
  "timestamp_s",
  "timestamp_ms",
  "timestamp_ns",
  "uuid",
  "guid",
  "json",
  "interval",
]);

export const POSTGRES_TYPE_LENGTH_DISABLES: string[] = [
  "bigint",
  "int8",
  "bigserial",
  "serial8",
  "boolean",
  "bool",
  "box",
  "bytea",
  "cidr",
  "circle",
  "date",
  "double precision",
  "float",
  "float8",
  "inet",
  "integer",
  "int",
  "int4",
  "json",
  "jsonb",
  "line",
  "lseg",
  "macaddr",
  "macaddr8",
  "money",
  "path",
  "pg_lsn",
  "pg_snapshot",
  "point",
  "polygon",
  "real",
  "float4",
  "smallint",
  "int2",
  "smallserial",
  "serial2",
  "serial",
  "serial4",
  "text",
  "tsquery",
  "tsvector",
  "txid_snapshot",
  "uuid",
  "xml",
];

export const ORACLE_LIKE_TYPE_LENGTH_DISABLES: string[] = ["binary_double", "binary_float", "bigint", "boolean", "bool", "byte", "date", "double", "double precision", "float", "integer", "int", "long", "long raw", "nclob", "real", "smallint", "text", "tinyint"];

const XUGU_TYPE_LENGTH_DISABLES = new Set([...ORACLE_LIKE_TYPE_LENGTH_DISABLES, "blob", "clob", "datetime", "datetime with time zone", "guid", "json", "longint", "rowid", "short", "xml"]);

export const SQLSERVER_TYPE_LENGTH_DISABLES: string[] = ["bigint", "bit", "date", "datetime", "image", "int", "integer", "money", "ntext", "real", "smalldatetime", "smallint", "smallmoney", "sql_variant", "text", "timestamp", "tinyint", "uniqueidentifier", "xml"];

export function supportsTableStructureExtendedProperties(databaseType?: DatabaseType): boolean {
  return (
    databaseType === "mysql" ||
    databaseType === "sqlite" ||
    databaseType === "dameng" ||
    databaseType === "manticoresearch" ||
    databaseType === "sqlserver" ||
    databaseType === "postgres" ||
    databaseType === "gaussdb" ||
    databaseType === "kwdb" ||
    databaseType === "highgo" ||
    databaseType === "uxdb" ||
    databaseType === "vastbase" ||
    databaseType === "kingbase"
  );
}

/**
 * Extracts a MySQL generated-column definition from a raw `extra` string such
 * as `GENERATED ALWAYS AS (`price` * `quantity`) STORED`. Returns undefined
 * for plain columns and identity columns (`GENERATED ... AS IDENTITY`, no
 * parenthesized expression). MariaDB `PERSISTENT` is normalized to `STORED`,
 * matching the MySQL driver's introspection output.
 */
export function parseMysqlGeneratedColumnExtra(extra: string): { expression: string; storage: "VIRTUAL" | "STORED" } | undefined {
  const marker = "generated always as";
  const lower = extra.toLowerCase();
  const index = lower.indexOf(marker);
  if (index < 0) return undefined;
  const rest = extra.slice(index + marker.length).trimStart();
  if (!rest.startsWith("(")) return undefined;
  const close = rest.lastIndexOf(")");
  if (close <= 0) return undefined;
  const expression = rest.slice(1, close).trim();
  if (!expression) return undefined;
  const tail = rest
    .slice(close + 1)
    .trim()
    .toUpperCase();
  const storage = tail.startsWith("STORED") || tail.startsWith("PERSISTENT") ? "STORED" : "VIRTUAL";
  return { expression, storage };
}

export function canEditKingbaseAutoIncrement(column: EditableStructureColumn, columns: readonly EditableStructureColumn[], firstKey = columns.find((item) => !item.markedForDrop && item.isPrimaryKey)): boolean {
  if (column.extra.autoIncrement) return true;
  if (!column.isPrimaryKey || column.markedForDrop) return false;
  return (
    firstKey?.id === column.id &&
    /^(?:tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8)(?:\s*\(\d+\))?(?:\s+unsigned)?$/i.test(column.dataType.trim()) &&
    !column.defaultValue.trim() &&
    !column.extra.identity &&
    (!column.original?.extra?.trim() || column.original.extra.trim().toLowerCase() === "auto_increment") &&
    !columns.some((other) => !other.markedForDrop && other.extra.autoIncrement)
  );
}

/** Whether a SQL Server `ColumnInfo.extra` marks a computed column (with or without its definition). */
export function isSqlServerComputedColumnExtra(extra: string | null | undefined): boolean {
  const lower = (extra ?? "").trim().toLowerCase();
  return lower === "computed" || lower.startsWith("computed ") || /^as\s*\(/.test(lower);
}

function findMatchingClosingParenIndex(value: string): number {
  if (!value.startsWith("(")) return -1;
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBracket = false;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (inSingleQuote) {
      if (ch === "'") {
        if (value[index + 1] === "'") index += 1;
        else inSingleQuote = false;
      }
      continue;
    }
    if (inDoubleQuote) {
      if (ch === '"') {
        if (value[index + 1] === '"') index += 1;
        else inDoubleQuote = false;
      }
      continue;
    }
    if (inBracket) {
      if (ch === "]") {
        if (value[index + 1] === "]") index += 1;
        else inBracket = false;
      }
      continue;
    }
    if (ch === "'") inSingleQuote = true;
    else if (ch === '"') inDoubleQuote = true;
    else if (ch === "[") inBracket = true;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function stripSingleOuterParens(expression: string): string {
  const trimmed = expression.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return trimmed;
  return findMatchingClosingParenIndex(trimmed) === trimmed.length - 1 ? trimmed.slice(1, -1).trim() : trimmed;
}

// SQL Server identifiers can be case-sensitive. Only collapse whitespace outside quoted tokens.
function normalizeSqlServerComputedExpression(expression: string): string {
  const unwrapped = stripSingleOuterParens(expression);
  let normalized = "";
  let pendingSpace = false;
  for (let index = 0; index < unwrapped.length; index += 1) {
    const ch = unwrapped[index]!;
    if (ch === "'" || ch === '"' || ch === "[") {
      const closing = ch === "[" ? "]" : ch;
      if (pendingSpace && normalized.length > 0) normalized += " ";
      pendingSpace = false;
      normalized += ch;
      index += 1;
      while (index < unwrapped.length) {
        const quoted = unwrapped[index]!;
        normalized += quoted;
        if (quoted === closing) {
          if (unwrapped[index + 1] === closing) {
            normalized += unwrapped[index + 1]!;
            index += 1;
          } else {
            break;
          }
        }
        index += 1;
      }
    } else if (/\s/.test(ch)) {
      pendingSpace = normalized.length > 0;
    } else {
      if (pendingSpace && normalized.length > 0) normalized += " ";
      pendingSpace = false;
      normalized += ch;
    }
  }
  return normalized;
}

/**
 * Extracts a SQL Server computed-column definition from a raw `extra` string
 * such as `computed AS ([QTY]*[PRICE]) PERSISTED` or `AS (QTY * PRICE)`.
 * Returns undefined for bare `"computed"` (definition unavailable) and plain/identity columns.
 */
export function parseSqlServerComputedColumnExtra(extra: string): { expression: string; storage: "VIRTUAL" | "PERSISTED" } | undefined {
  let rest = extra.trim();
  if (/^computed\s+/i.test(rest)) {
    rest = rest.replace(/^computed\s+/i, "");
  }
  if (!/^as(?:\s+|\()/i.test(rest)) return undefined;
  const body = rest.replace(/^as\s*/i, "");
  const close = findMatchingClosingParenIndex(body);
  if (close <= 0) return undefined;
  const expression = stripSingleOuterParens(body.slice(1, close).trim());
  if (!expression) return undefined;
  const tail = body
    .slice(close + 1)
    .trim()
    .toUpperCase();
  const storage = tail.startsWith("PERSISTED") || tail.startsWith("STORED") ? "PERSISTED" : "VIRTUAL";
  return { expression, storage };
}

/** Whether editing an existing SQL Server column requires `DROP COLUMN` + `ADD` rebuild. */
export function sqlServerComputedColumnNeedsRebuild(column: Pick<EditableStructureColumn, "extra" | "original" | "isNullable" | "markedForDrop">): boolean {
  if (column.markedForDrop || !column.original) return false;
  const origExtra = column.original.extra ?? "";
  const origIsComputed = isSqlServerComputedColumnExtra(origExtra);
  const generated = column.extra.generated;
  if (generated && generated.expression.trim() === "" && generated.storage === undefined) {
    return origIsComputed;
  }
  const currExpr = generated?.expression.trim() ?? "";
  const currHasActive = currExpr !== "";
  if (!origIsComputed) {
    return currHasActive;
  }
  if (!generated) {
    // Inherited legacy/unloaded computed column: only rebuild if user explicitly changes it.
    return false;
  }
  if (!currHasActive) {
    // Active toggle with blank expression fails validation instead of emitting rebuild DDL.
    return false;
  }
  const origParsed = parseSqlServerComputedColumnExtra(origExtra);
  if (!origParsed) return true;
  const currPersisted = generated.storage === "PERSISTED" || generated.storage === "STORED";
  const origPersisted = origParsed.storage === "PERSISTED";
  if (normalizeSqlServerComputedExpression(currExpr) !== normalizeSqlServerComputedExpression(origParsed.expression) || currPersisted !== origPersisted) {
    return true;
  }
  return column.isNullable !== column.original.is_nullable;
}

export function parseExtraToColumnExtra(extra: string | null | undefined, databaseType?: DatabaseType, metadata?: Pick<ColumnInfo, "identity_seed" | "identity_increment" | "identity_current">): ColumnExtra {
  const result: ColumnExtra = {};
  const lower = (extra ?? "").toLowerCase().trim();

  if (databaseType === "sqlserver") {
    const computed = extra && parseSqlServerComputedColumnExtra(extra);
    if (computed) return { generated: computed };
    const structuredSeed = metadata?.identity_seed?.trim() || undefined;
    const structuredIncrement = metadata?.identity_increment?.trim() || undefined;
    const structuredCurrent = metadata?.identity_current?.trim() || undefined;
    const hasStructuredIdentity = structuredSeed !== undefined || structuredIncrement !== undefined || structuredCurrent !== undefined;
    if (!hasStructuredIdentity && !lower.includes("identity")) return result;
    result.autoIncrement = true;
    const identityMatch = lower.match(/identity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/i);
    const seedSource = structuredSeed ?? identityMatch?.[1];
    const incrementSource = structuredIncrement ?? identityMatch?.[2];
    const parsedSeed = seedSource !== undefined && /^-?\d+$/.test(seedSource) && Number.isSafeInteger(Number(seedSource)) ? Number(seedSource) : undefined;
    const parsedIncrement = incrementSource !== undefined && /^-?\d+$/.test(incrementSource) && Number.isSafeInteger(Number(incrementSource)) ? Number(incrementSource) : undefined;
    if (parsedSeed !== undefined || parsedIncrement !== undefined || structuredCurrent !== undefined) {
      result.identity = {
        ...(parsedSeed !== undefined ? { seed: parsedSeed } : {}),
        ...(parsedIncrement !== undefined ? { increment: parsedIncrement } : {}),
        ...(structuredCurrent !== undefined ? { currentValue: structuredCurrent } : {}),
      };
    }
    return result;
  }

  if (!lower) return result;

  if (databaseType === "mysql" || databaseType === "sqlite") {
    if (lower.includes("auto_increment") || lower.includes("autoincrement")) {
      result.autoIncrement = true;
    }
    if (databaseType === "mysql" && lower.includes("on update current_timestamp")) {
      result.onUpdateCurrentTimestamp = true;
    }
    if (databaseType === "mysql") {
      const generated = parseMysqlGeneratedColumnExtra(extra ?? "");
      if (generated) result.generated = generated;
    }
  } else if (databaseType === "postgres" || databaseType === "gaussdb" || databaseType === "kwdb" || databaseType === "questdb" || databaseType === "highgo" || databaseType === "uxdb" || databaseType === "vastbase" || databaseType === "kingbase") {
    const identityMatch = lower.match(/generated\s+(by\s+default|always)\s+as\s+identity/i);
    if (identityMatch) {
      const sequenceMatch = lower.match(/start\s+with\s*(-?\d+)\s+increment\s+by\s*(-?\d+)/i);
      result.identity = {
        generation: identityMatch[1].toUpperCase() === "BY DEFAULT" ? "BY DEFAULT" : "ALWAYS",
      };
      if (sequenceMatch) {
        result.identity.seed = Number(sequenceMatch[1]);
        result.identity.increment = Number(sequenceMatch[2]);
      }
    } else if (databaseType === "kingbase") {
      if (lower === "auto_increment") result.autoIncrement = true;
      // SQLServer compatibility reports IDENTITY(seed, increment) instead of PostgreSQL identity syntax.
      const sqlServerIdentityMatch = lower.match(/identity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/i);
      if (sqlServerIdentityMatch) {
        result.autoIncrement = true;
        result.identity = {
          seed: Number(sqlServerIdentityMatch[1]),
          increment: Number(sqlServerIdentityMatch[2]),
        };
      }
    }
  } else if (databaseType === "dameng") {
    if (lower.includes("identity")) {
      result.autoIncrement = true;
      const identityMatch = lower.match(/identity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/i);
      if (identityMatch) {
        result.identity = {
          seed: Number(identityMatch[1]),
          increment: Number(identityMatch[2]),
        };
      }
    }
  } else if (databaseType === "manticoresearch") {
    const tokens = new Set(lower.split(/\s+/).filter(Boolean));
    if (tokens.has("indexed")) result.manticoreIndexed = true;
    if (tokens.has("stored")) result.manticoreStored = true;
    if (tokens.has("attribute")) result.manticoreAttribute = true;
    if (/secondary_index\s*=\s*['"]?1['"]?/.test(lower)) result.manticoreSecondaryIndex = true;
  }

  return result;
}

const MANTICORE_COLUMN_PROPERTY_TOKENS = new Set(["indexed", "stored", "attribute"]);

function splitManticoreDdlColumnLine(line: string): { name: string; dataType: string; extra: string } | null {
  const trimmed = line.trim().replace(/,$/, "").trim();
  if (!trimmed || trimmed.startsWith(")") || trimmed.startsWith("(")) return null;

  let name = "";
  let rest = "";
  const quoted = trimmed.match(/^`((?:``|[^`])+)`\s+(.+)$/);
  if (quoted) {
    name = quoted[1]!.replace(/``/g, "`");
    rest = quoted[2]!.trim();
  } else {
    const plain = trimmed.match(/^([A-Za-z_][\w$]*)\s+(.+)$/);
    if (!plain) return null;
    name = plain[1]!;
    rest = plain[2]!.trim();
  }

  const parts = rest.split(/\s+/).filter(Boolean);
  const dataType = parts.shift() ?? "";
  const properties = parts.filter((part) => {
    const normalized = part.toLowerCase();
    return MANTICORE_COLUMN_PROPERTY_TOKENS.has(normalized) || /^secondary_index\s*=/.test(normalized);
  });
  if (!name || !dataType || properties.length === 0) return null;

  return { name, dataType, extra: properties.join(" ") };
}

export function applyManticoreDdlColumnExtras(columns: ColumnInfo[], ddl: string): ColumnInfo[] {
  if (!ddl.trim()) return columns;
  const extrasByColumn = new Map<string, { dataType: string; extra: string }>();
  for (const line of ddl.split(/\r?\n/)) {
    const parsed = splitManticoreDdlColumnLine(line);
    if (parsed) extrasByColumn.set(parsed.name.toLowerCase(), { dataType: parsed.dataType, extra: parsed.extra });
  }
  if (extrasByColumn.size === 0) return columns;

  return columns.map((column) => {
    const ddlColumn = extrasByColumn.get(column.name.toLowerCase());
    if (!ddlColumn) return column;
    const existingExtra = column.extra?.trim();
    return {
      ...column,
      data_type: ddlColumn.dataType || column.data_type,
      extra: existingExtra ? `${existingExtra} ${ddlColumn.extra}` : ddlColumn.extra,
    };
  });
}

function isPostgresTextualType(dataType: string): boolean {
  const baseType = dataType.split("(")[0]?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
  return ["char", "character", "varchar", "character varying", "text", "bpchar", "name", "json", "jsonb", "xml", "bytea", "uuid"].includes(baseType);
}

function stripPostgresStringDefaultCast(defaultValue: string, dataType: string): string {
  if (!isPostgresTextualType(dataType)) return defaultValue;
  const trimmed = defaultValue.trim();
  const match = trimmed.match(/^('(?:''|[^'])*')::\s*((?:character\s+varying)|character|varchar|char|text|bpchar|name|jsonb?|xml|bytea|uuid)(?:\s*\(\s*\d+\s*\))?$/i);
  return match?.[1] ?? defaultValue;
}

function isWrappedByOuterParens(value: string): boolean {
  if (value.length < 2 || value[0] !== "(" || value[value.length - 1] !== ")") return false;

  let depth = 0;
  let inString = false;
  let inBracketIdentifier = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (char === "'" && value[index + 1] === "'") {
        index += 1;
      } else if (char === "'") {
        inString = false;
      }
      continue;
    }
    if (inBracketIdentifier) {
      if (char === "]") inBracketIdentifier = false;
      continue;
    }
    if (char === "'") {
      inString = true;
      continue;
    }
    if (char === "[") {
      inBracketIdentifier = true;
      continue;
    }
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth < 0) return false;
      if (depth === 0 && index < value.length - 1) return false;
    }
  }
  return depth === 0;
}

function stripSqlServerDefaultOuterParens(defaultValue: string): string {
  let value = defaultValue.trim();
  while (isWrappedByOuterParens(value)) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

function columnDefaultForEditor(column: Pick<ColumnInfo, "column_default" | "data_type">, databaseType?: DatabaseType): string {
  if (column.column_default === null) return "";
  const defaultValue = column.column_default;
  if (databaseType === "mysql" && defaultValue === "" && isMysqlCharacterDataType(column.data_type)) {
    // MySQL metadata uses an empty string for DEFAULT '', so keep it distinct from no default.
    return "''";
  }
  if (databaseType === "postgres") return stripPostgresStringDefaultCast(defaultValue, column.data_type);
  if (databaseType === "sqlserver") return stripSqlServerDefaultOuterParens(defaultValue);
  return defaultValue;
}

const CHARACTER_LENGTH_METADATA_TYPES = new Set(["binary", "bpchar", "char", "character", "character varying", "lvarchar", "nchar", "nvarchar", "nvarchar2", "varbinary", "varchar", "varchar2"]);
const NUMERIC_PRECISION_METADATA_TYPES = new Set(["decimal", "number", "numeric"]);
const XUGU_SINGLE_PRECISION_METADATA_TYPES = new Set(["bit", "time", "time with time zone", "timestamp", "timestamp with time zone", "varbit"]);

function columnDataTypeForEditor(column: ColumnInfo, databaseType?: DatabaseType): string {
  if (databaseType === "duckdb") {
    const normalized = normalizeDuckdbDataType(column.data_type);
    if (normalized !== column.data_type) return normalized;
  }
  const parsed = splitDataTypeForDatabase(databaseType, column.data_type);
  if (parsed.params) return column.data_type;

  const baseType = parsed.baseType.trim().replace(/\s+/g, " ");
  const normalized = baseType.toLowerCase();
  if (databaseType === "oracle" || databaseType === "oceanbase-oracle") {
    const precision = Number.isInteger(column.numeric_precision) && Number(column.numeric_precision) > 0 ? String(column.numeric_precision) : undefined;
    if (normalized === "float" && precision) return combineDataTypeForDatabase(databaseType, baseType, precision);
    if (normalized === "number") {
      const scale = Number.isInteger(column.numeric_scale) ? String(column.numeric_scale) : undefined;
      if (scale !== undefined && (precision || column.numeric_precision == null)) return combineDataTypeForDatabase(databaseType, baseType, `${precision ?? "*"},${scale}`);
      if (precision) return combineDataTypeForDatabase(databaseType, baseType, precision);
    }
  }
  if (CHARACTER_LENGTH_METADATA_TYPES.has(normalized) && Number.isInteger(column.character_maximum_length) && Number(column.character_maximum_length) > 0) {
    return combineDataTypeForDatabase(databaseType, baseType, String(column.character_maximum_length));
  }
  if (databaseType === "xugu" && XUGU_SINGLE_PRECISION_METADATA_TYPES.has(normalized) && Number.isInteger(column.numeric_precision)) {
    const precision = Number(column.numeric_precision);
    const minimum = normalized === "bit" || normalized === "varbit" ? 1 : 0;
    if (precision >= minimum) return combineDataTypeForDatabase(databaseType, baseType, String(precision));
  }
  // Dameng reports TIMESTAMP(6)/TIME(6) precision in DATA_SCALE while keeping
  // DATA_PRECISION null. Without this the structure editor opens a column
  // declared as TIMESTAMP(6) as a bare TIMESTAMP and a later save loses the
  // fractional-second precision (#12444).
  if (databaseType === "dameng" && (normalized === "timestamp" || normalized === "time") && Number.isInteger(column.numeric_scale)) {
    return combineDataTypeForDatabase(databaseType, baseType, String(column.numeric_scale));
  }
  // MONEY takes a precision and scale only in Informix and GBase 8s.
  const hasPrecision = NUMERIC_PRECISION_METADATA_TYPES.has(normalized) || ((databaseType === "informix" || databaseType === "gbase8s") && normalized === "money");
  if (hasPrecision && Number.isInteger(column.numeric_precision) && Number(column.numeric_precision) > 0) {
    const scale = Number.isInteger(column.numeric_scale) && Number(column.numeric_scale) >= 0 ? `,${column.numeric_scale}` : "";
    return combineDataTypeForDatabase(databaseType, baseType, `${column.numeric_precision}${scale}`);
  }
  return column.data_type;
}

export function createColumnDrafts(columns: ColumnInfo[], databaseType?: DatabaseType): EditableStructureColumn[] {
  return columns.map((column, index) => {
    const defaultValue = columnDefaultForEditor(column, databaseType);
    const enumValues = columnEnumValuesForMetadata(column, databaseType);
    const dataType = columnDataTypeWithEnumValues(column, databaseType, enumValues);
    return {
      id: `existing:${column.name}`,
      name: column.name,
      dataType,
      enumValues,
      isNullable: column.is_nullable,
      defaultValue,
      comment: column.comment ?? "",
      isPrimaryKey: column.is_primary_key,
      characterSet: column.character_set ?? "",
      collation: column.collation ?? "",
      extra: parseExtraToColumnExtra(column.extra, databaseType, column),
      original: { ...column, data_type: dataType, column_default: column.column_default === null ? null : defaultValue },
      originalPosition: index,
      markedForDrop: false,
    };
  });
}

/**
 * Effective column type for a metadata column, including MySQL enum literals.
 * The object-browser advanced copy and the structure editor drafts share this
 * value so both tabs describe the same table identically.
 */
export function columnDataTypeWithMetadata(column: ColumnInfo, databaseType?: DatabaseType): string {
  return columnDataTypeWithEnumValues(column, databaseType, columnEnumValuesForMetadata(column, databaseType));
}

function columnEnumValuesForMetadata(column: ColumnInfo, databaseType: DatabaseType | undefined): string[] | undefined {
  return isMysqlEnumDataType(databaseType, column.data_type) ? [...(column.enum_values ?? [])] : undefined;
}

function columnDataTypeWithEnumValues(column: ColumnInfo, databaseType: DatabaseType | undefined, enumValues: string[] | undefined): string {
  return enumValues?.length ? mysqlEnumDataType(enumValues) : columnDataTypeForEditor(column, databaseType);
}

const ARRAY_SUFFIX_PATTERN = /(?:\s*\[\s*\])+\s*$/;
const LENGTH_PRECISION_PARAMS_PATTERN = /^(?:(?:\*|-?\d+)(?:\s*,\s*(?:\*|-?\d+))?|max)(?:\s+(?:BYTE|CHAR))?$/i;
const QUESTDB_GEOHASH_PRECISION_PATTERN = /^\d+[bc]$/i;
const INTERVAL_TYPE_PATTERN = /^interval(?:\s*\(\s*(\d+)\s*\))?(?:\s+(?:year|month|day|hour|minute|second))?(?:\s*\(\s*(\d+)\s*\))?(?:\s+to\s+(?:year|month|day|hour|minute|second))?(?:\s*\(\s*(\d+)\s*\))?(?:\s+(?:with|without)\s+time\s+zone)?(?:\s*\[\s*\])*$/i;

/**
 * Length/precision cell for advanced column info copy. Keeps the dialect's
 * length unit and precision/scale: Oracle `VARCHAR2(30 BYTE)` → `30 BYTE`,
 * `NUMBER(10,2)` → `10,2`; types without length/precision parameters return an
 * empty string. Oracle interval precision keeps both endpoints
 * (`INTERVAL DAY(2) TO SECOND(6)` → `2,6`), PostgreSQL array columns keep
 * their explicit typmod precision (`timestamp(3) with time zone[]` → `3`)
 * even though array length editing is disabled, and enum/set member lists are
 * never reported as lengths. Parameters that are not pure length/precision
 * values (nested type declarations, geometry subtypes, enum members, SQL
 * fragments) are rejected instead of being exported.
 *
 * `rawDataType` must be the effective type string for the tab
 * (metadata-enriched via `columnDataTypeWithMetadata`, or a draft's
 * `dataType`), not a bare base name without its length metadata. For metadata
 * columns prefer `columnLengthPrecisionForColumn()`, which accepts the
 * `ColumnInfo` directly.
 */
export function columnLengthPrecisionForCopy(databaseType: DatabaseType | undefined, rawDataType: string): string {
  const intervalPrecision = intervalLengthPrecisionForCopy(rawDataType);
  if (intervalPrecision !== undefined) return intervalPrecision;
  let dataType = rawDataType.trim();
  let parsed = splitDataTypeForDatabase(databaseType, dataType);
  if (databaseType === "clickhouse") {
    // These wrappers preserve the scalar's parameters. Containers keep their own type.
    while (parsed.params && dataType.endsWith(")") && /^(?:nullable|lowcardinality)$/i.test(parsed.baseType)) {
      dataType = parsed.params;
      parsed = splitDataType(parsed.params);
    }
  }
  const parsedBaseType = parsed.baseType.trim().replace(/\s+/g, " ").toLowerCase();
  const hasArraySuffix = ARRAY_SUFFIX_PATTERN.test(dataType) || ARRAY_SUFFIX_PATTERN.test(parsed.baseType);
  const baseType = (hasArraySuffix ? parsedBaseType.replace(ARRAY_SUFFIX_PATTERN, "").trim() : parsedBaseType).trim();
  // enum/set parentheses hold member lists, not lengths. Keep this explicit
  // even for MySQL-compatible profiles that isDataTypeLengthDisabled does not
  // classify as length-disabled (for example gbase).
  if (baseType === "enum" || baseType === "set") return "";
  if (!parsed.params) return "";
  const trimmedParams = parsed.params.trim();
  if (databaseType === "clickhouse" && baseType === "datetime64") {
    return /^(\d+)(?:\s*,|$)/.exec(trimmedParams)?.[1] ?? "";
  }
  if (!isCopyLengthPrecisionParams(trimmedParams, databaseType, baseType)) return "";
  if (isDataTypeLengthDisabled(databaseType, baseType)) return "";
  if (hasArraySuffix) return normalizeDataTypeParams(databaseType, baseType, trimmedParams);
  const combined = [dataTypeLengthInputValue(databaseType, dataType), dataTypeLengthUnitValue(databaseType, dataType)].filter(Boolean).join(" ");
  return isCopyLengthPrecisionParams(combined, databaseType, baseType) ? combined : "";
}

function isCopyLengthPrecisionParams(value: string, databaseType: DatabaseType | undefined, baseType: string): boolean {
  if (LENGTH_PRECISION_PARAMS_PATTERN.test(value)) return true;
  return databaseType === "questdb" && baseType === "geohash" && QUESTDB_GEOHASH_PRECISION_PATTERN.test(value);
}

/**
 * Metadata-column entry point for advanced copy. Enriches bare metadata types
 * with length/enum information before extracting length/precision. It keeps
 * the canonical metadata-enriched type rather than the display-normalized
 * label so dialect mappings (for example GaussDB M) cannot drop parameters.
 * MySQL enum literals produced here are handled by the shared enum/set guard
 * inside `columnLengthPrecisionForCopy` (and gbase-like profiles likewise).
 */
export function columnLengthPrecisionForColumn(column: ColumnInfo, databaseType?: DatabaseType): string {
  return columnLengthPrecisionForCopy(databaseType, columnDataTypeWithMetadata(column, databaseType));
}

/**
 * Return the interval's leading-field and fractional-second precisions.
 * `undefined` means the declaration is not a recognized interval form, so the
 * generic parser can still handle it; an empty string means a valid interval
 * declaration without explicit precision. When only one endpoint is explicit
 * (for example `INTERVAL DAY TO SECOND(6)` → `6` or `INTERVAL DAY(2) TO HOUR`
 * → `2`) only that numeric precision is returned; when both are explicit the
 * cell is `leading,fractional` (for example `2,6`).
 */
function intervalLengthPrecisionForCopy(rawDataType: string): string | undefined {
  const trimmed = rawDataType.trim();
  if (!/^interval\b/i.test(trimmed)) return undefined;
  // Do not let the generic "first parenthesis to last parenthesis" parser turn
  // `DAY(2) TO SECOND(6)` into a SQL fragment.
  const match = trimmed.match(INTERVAL_TYPE_PATTERN);
  if (!match) return undefined;
  return [match[1], match[2], match[3]].filter(Boolean).join(",");
}

/**
 * Turns another table's metadata into columns that will be added to the table
 * currently being edited. Unlike createColumnDrafts(), these must not retain
 * original metadata: the SQL builder uses that metadata to identify existing
 * columns that should be altered.
 */
export function createCopiedColumnDrafts(columns: ColumnInfo[], databaseType: DatabaseType | undefined, createId: () => string): EditableStructureColumn[] {
  return createColumnDrafts(columns, databaseType).map(({ original: _original, originalPosition: _originalPosition, isPrimaryKey: _isPrimaryKey, extra, ...column }) => ({
    ...column,
    id: `new:${createId()}`,
    isPrimaryKey: false,
    extra: copyableColumnExtra(extra),
  }));
}

/** Copy only field-local extras; keys and generated-value state are table-level concerns. */
function copyableColumnExtra(extra: ColumnExtra): ColumnExtra {
  const { autoIncrement: _autoIncrement, identity: _identity, generated, ...copyableExtra } = extra;
  return generated ? { ...copyableExtra, generated: { ...generated } } : copyableExtra;
}

/** Clone an editable field as a new column, without linking it to persisted metadata or key state. */
export function cloneColumnDraftAsNew(column: EditableStructureColumn, createId: () => string): EditableStructureColumn {
  return {
    id: `new:${createId()}`,
    name: column.name,
    dataType: column.dataType,
    enumValues: column.enumValues ? [...column.enumValues] : undefined,
    isNullable: column.isNullable,
    defaultValue: column.defaultValue,
    comment: column.comment,
    isPrimaryKey: false,
    characterSet: column.characterSet,
    collation: column.collation,
    extra: copyableColumnExtra(column.extra),
    markedForDrop: false,
  };
}

function existingColumnIdName(id: string): string | undefined {
  const prefix = "existing:";
  return id.startsWith(prefix) ? id.slice(prefix.length) : undefined;
}

function isNewColumnDraftId(id: string): boolean {
  return id.startsWith("new:");
}

function uniqueNames(names: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of names) {
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

function findColumnDraftByName(columns: EditableStructureColumn[], names: string[], usedIndexes: Set<number>): number | undefined {
  for (const name of names) {
    const exactIndex = columns.findIndex((column, index) => !usedIndexes.has(index) && column.name === name);
    if (exactIndex >= 0) return exactIndex;
  }

  for (const name of names) {
    const lowerName = name.toLowerCase();
    const matches = columns.map((column, index) => ({ column, index })).filter(({ column, index }) => !usedIndexes.has(index) && column.name.toLowerCase() === lowerName);
    if (matches.length === 1) return matches[0]!.index;
  }

  return undefined;
}

export function rehydrateColumnDraftsFromMetadata(draftColumns: EditableStructureColumn[], columns: ColumnInfo[], databaseType?: DatabaseType): EditableStructureColumn[] {
  const metadataDrafts = createColumnDrafts(columns, databaseType);
  if (!metadataDrafts.length) return draftColumns;
  if (!draftColumns.length) return metadataDrafts;

  const usedMetadataIndexes = new Set<number>();
  const nextColumns = draftColumns.map((column) => {
    if (!column.original && isNewColumnDraftId(column.id)) return column;

    const needsHydration = !column.original || column.originalPosition === undefined;
    const candidates = uniqueNames([column.original?.name, existingColumnIdName(column.id), column.name]);
    const metadataIndex = findColumnDraftByName(metadataDrafts, candidates, usedMetadataIndexes);
    if (metadataIndex === undefined) return column;
    usedMetadataIndexes.add(metadataIndex);
    const metadataDraft = metadataDrafts[metadataIndex]!;
    const shouldHydrateEnum = isMysqlEnumDataType(databaseType, column.dataType) && column.enumValues === undefined && metadataDraft.enumValues !== undefined;
    if (!needsHydration && !shouldHydrateEnum) return column;

    return {
      ...column,
      dataType: shouldHydrateEnum ? metadataDraft.dataType : column.dataType,
      enumValues: column.enumValues ?? metadataDraft.enumValues,
      original: shouldHydrateEnum ? metadataDraft.original : (column.original ?? metadataDraft.original),
      originalPosition: column.originalPosition ?? metadataDraft.originalPosition,
    };
  });

  if (usedMetadataIndexes.size === 0) {
    return [...metadataDrafts, ...draftColumns];
  }

  const missingMetadataDrafts = metadataDrafts.filter((_, index) => !usedMetadataIndexes.has(index));
  return [...nextColumns, ...missingMetadataDrafts];
}

/** Canonicalize index method for structure editor options (e.g. Postgres `btree` → `BTREE`). */
export function normalizeStructureIndexType(indexType: string | null | undefined): string {
  return (indexType ?? "").trim().toUpperCase();
}

/** Case-insensitive index-type equality (draft is uppercased; API may still return lowercase amname). */
export function sameStructureIndexType(left: string | null | undefined, right: string | null | undefined): boolean {
  return normalizeStructureIndexType(left) === normalizeStructureIndexType(right);
}

/** Keep selected fields removable even after they are no longer available on the table. */
export function filterStructureIndexColumnOptions(availableColumns: readonly string[], selectedColumns: readonly string[], search = ""): string[] {
  const availableSet = new Set(availableColumns);
  const unavailableSelected = selectedColumns.filter((column) => column.trim() && !availableSet.has(column));
  const options = [...new Set([...unavailableSelected, ...availableColumns])];
  const query = search.trim().toLowerCase();
  return query ? options.filter((column) => column.toLowerCase().includes(query)) : options;
}

const indexColumnNameCollator = typeof Intl !== "undefined" && typeof Intl.Collator === "function" ? new Intl.Collator(undefined, { sensitivity: "base", numeric: true }) : null;

/**
 * Order index-column picker rows: picked columns first in their index order,
 * then unpicked columns alphabetically (case-insensitive, numeric-aware) so a
 * long field list is scannable (#11747).
 */
export function sortStructureIndexColumnOptions<T extends { name: string }>(options: readonly T[], selectedPositions: ReadonlyMap<string, number>): T[] {
  if (options.length <= 1) return [...options];
  const picked: T[] = [];
  const unpicked: T[] = [];
  for (const option of options) {
    if (selectedPositions.has(option.name)) {
      picked.push(option);
    } else {
      unpicked.push(option);
    }
  }
  picked.sort((left, right) => (selectedPositions.get(left.name) ?? 0) - (selectedPositions.get(right.name) ?? 0));
  unpicked.sort((left, right) => (indexColumnNameCollator ? indexColumnNameCollator.compare(left.name, right.name) : left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true })));
  return [...picked, ...unpicked];
}

export function createIndexDrafts(indexes: IndexInfo[], mysql = false): EditableStructureIndex[] {
  return indexes.map((index) => ({
    id: index.owner == null ? `existing:${index.name}` : `existing-owned-index:${JSON.stringify([index.owner, index.name])}`,
    name: index.name,
    columns: [...index.columns],
    nameEdited: true,
    isUnique: index.is_unique,
    isPrimary: index.is_primary,
    filter: index.filter ?? "",
    // Match Select options (BTREE/GIN/…); Postgres pg_am.amname is lowercase.
    indexType: normalizeStructureIndexType(index.index_type),
    includedColumns: index.included_columns ? [...index.included_columns] : [],
    comment: index.comment ?? "",
    columnOpclasses: index.column_opclasses ? [...index.column_opclasses] : [],
    ...(mysql ? { keyDirections: originalMysqlDirections(index) } : {}),
    original: index,
    markedForDrop: false,
  }));
}

export function createForeignKeyDrafts(foreignKeys: ForeignKeyInfo[], databaseType?: DatabaseType): EditableStructureForeignKey[] {
  const oracle = databaseType === "oracle" || databaseType === "oceanbase-oracle";
  if (oracle) {
    const definitions = new Map<string, ForeignKeyInfo>();
    for (const row of foreignKeys) {
      const previous = definitions.get(row.name);
      if (previous && (previous.ref_schema !== row.ref_schema || previous.ref_table !== row.ref_table || previous.on_delete !== row.on_delete || previous.on_update !== row.on_update)) {
        throw new Error("Inconsistent foreign key metadata. Refresh the table definition.");
      }
      definitions.set(row.name, row);
    }
  }
  const groups = new Map<string, ForeignKeyInfo[]>();
  for (const foreignKey of foreignKeys) {
    const key = [foreignKey.name, foreignKey.ref_schema ?? "", foreignKey.ref_table, foreignKey.on_update ?? "", foreignKey.on_delete ?? ""].join("\u0000");
    groups.set(key, [...(groups.get(key) ?? []), foreignKey]);
  }

  return [...groups.values()].map((group, index) => {
    const first = group[0]!;
    const original = {
      ...first,
      column: group.map((foreignKey) => foreignKey.column).join(", "),
      ref_column: group.map((foreignKey) => foreignKey.ref_column).join(", "),
    };
    return {
      id: `existing:${first.name}:${index}`,
      name: first.name,
      column: original.column,
      refSchema: first.ref_schema ?? "",
      refTable: first.ref_table,
      refColumn: original.ref_column,
      ...(oracle ? { columns: group.map((row) => row.column), refColumns: group.map((row) => row.ref_column) } : {}),
      onUpdate: first.on_update ?? "",
      onDelete: first.on_delete ?? "",
      original,
      markedForDrop: false,
    };
  });
}

export function createTriggerDrafts(triggers: TriggerInfo[]): EditableStructureTrigger[] {
  return triggers.map((trigger) => ({
    id: exactOracleTriggerMetadata(trigger) ? `existing:exact:${oracleTriggerIdentityKey(exactOracleTriggerMetadata(trigger)!)}` : `existing:${trigger.name}`,
    name: trigger.name,
    timing: trigger.timing,
    event: trigger.event,
    statement: trigger.statement ?? "",
    enabled: trigger.enabled ?? undefined,
    original: trigger,
    markedForDrop: false,
  }));
}

export function canEditStructuredTriggerDraft(databaseType: DatabaseType | undefined, trigger: EditableStructureTrigger): boolean {
  if (!trigger.original) return true;
  if (databaseType === undefined) return false;
  // The Oracle driver keeps the `TRIGGER ...` declaration when the source has clauses (WHEN,
  // REFERENCING, FOLLOWS, ...) that the timing/event/body form would drop on CREATE OR REPLACE.
  // Dameng reports a plain body plus a separate `WHEN` clause, so the same guard applies: the
  // structured form can only rebuild triggers that have neither of those extra clauses.
  if (databaseType !== "oracle" && databaseType !== "oceanbase-oracle" && databaseType !== "dameng") return true;
  if (exactOracleTriggerMetadata(trigger.original) && trigger.loadedOracleStructured !== true) return false;
  return isStructuredOracleTriggerSource(trigger.original.statement) && !trigger.original.condition?.trim();
}

function isStructuredOracleTriggerSource(statement: string | null | undefined): boolean {
  const source = statement?.trim() ?? "";
  return source !== "" && !/^(?:CREATE\s+(?:OR\s+REPLACE\s+)?)?(?:(?:EDITIONABLE|NONEDITIONABLE)\s+)?TRIGGER\b/i.test(source);
}

export function toColumnNames(columns: string[]): string {
  return columns.join(", ");
}

const AUTO_INDEX_NAME_MAX_LENGTH = 63;

export type StructureIndexKind = "primary" | "unique" | "index" | "fulltext" | "spatial";
type IndexNamingOptions = Partial<Pick<EditableStructureIndex, "isPrimary" | "isUnique" | "indexType">> & { maxLength?: number };

export function structureIndexKind(index: IndexNamingOptions): StructureIndexKind {
  if (index.isPrimary) return "primary";
  if (index.indexType?.trim().toUpperCase() === "FULLTEXT") return "fulltext";
  if (index.indexType?.trim().toUpperCase() === "SPATIAL") return "spatial";
  return index.isUnique ? "unique" : "index";
}

export type SpecialIndexColumnIssue = "specialIndexUnique" | "fulltextIndexColumns" | "spatialIndexColumn" | "spatialIndexNullable";

export function canIndexTypeHaveSpecialIssue(dialect: string, indexType?: string | null): boolean {
  if (!indexType) return false;
  const type = indexType.trim().toUpperCase();
  return (dialect === "mysql" && type === "FULLTEXT") || ((dialect === "mysql" || dialect === "sqlserver") && type === "SPATIAL");
}

export function specialIndexColumnIssue(dialect: string, indexType: string, columns: readonly Pick<EditableStructureColumn, "dataType" | "isNullable">[], isUnique = false): SpecialIndexColumnIssue | null {
  const type = indexType.trim().toUpperCase();
  const fulltext = dialect === "mysql" && type === "FULLTEXT";
  const spatial = (dialect === "mysql" || dialect === "sqlserver") && type === "SPATIAL";
  if (!fulltext && !spatial) return null;
  if (isUnique) return "specialIndexUnique";
  if (!columns.length) return null;
  const types = columns.map((column) => splitDataType(column.dataType).baseType.toLowerCase());
  if (fulltext && types.some((value) => !/^(?:char|varchar|tinytext|text|mediumtext|longtext)$/.test(value))) return "fulltextIndexColumns";
  if (spatial) {
    const validType = dialect === "mysql" ? /^(?:geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection|geomcollection)$/ : /^(?:geometry|geography)$/;
    if (columns.length !== 1 || !validType.test(types[0])) return "spatialIndexColumn";
    if (dialect === "mysql" && columns[0].isNullable) return "spatialIndexNullable";
  }
  return null;
}

function normalizeIndexNamePart(value: string): string {
  const trimmed = value.trim();
  const unquoted = (trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("`") && trimmed.endsWith("`")) || (trimmed.startsWith('"') && trimmed.endsWith('"')) ? trimmed.slice(1, -1) : trimmed;
  return unquoted
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

function truncateIndexName(value: string, maxLength = AUTO_INDEX_NAME_MAX_LENGTH): string {
  if (value.length <= maxLength) return value;
  const suffix = "_IDX";
  if (!value.endsWith(suffix)) return value.slice(0, maxLength).replace(/_+$/g, "");
  return `${value.slice(0, maxLength - suffix.length).replace(/_+$/g, "")}${suffix}`;
}

// Keep the original API and table-qualified naming for existing callers and dialects.
export function generateIndexName(tableName: string, columns: string[], maxLength = AUTO_INDEX_NAME_MAX_LENGTH): string {
  const parts = [tableName, ...columns].map(normalizeIndexNamePart).filter(Boolean);
  if (parts.length === 0) return "";
  return truncateIndexName(`${parts.join("_")}_IDX`, maxLength);
}

export function generateUniqueIndexName(tableName: string, columns: string[], existingNames: Iterable<string>, maxLength = AUTO_INDEX_NAME_MAX_LENGTH): string {
  const base = generateIndexName(tableName, columns, maxLength);
  if (!base) return "";

  const taken = new Set([...existingNames].map((name) => name.trim().toLowerCase()).filter(Boolean));
  if (!taken.has(base.toLowerCase())) return base;

  for (let counter = 2; counter < 10_000; counter++) {
    const suffix = `_${counter}`;
    const stem = base.length + suffix.length <= maxLength ? base : base.slice(0, maxLength - suffix.length).replace(/_+$/g, "");
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

function indexNameHash(value: string): string {
  // Keep long names deterministic and distinguish columns beyond the cutoff.
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function truncateShortIndexName(value: string, maxLength = AUTO_INDEX_NAME_MAX_LENGTH): string {
  if (value.length <= maxLength) return value;
  const suffix = `_${indexNameHash(value)}`;
  if (maxLength <= suffix.length) return value.slice(0, maxLength);
  return `${value.slice(0, maxLength - suffix.length).replace(/_+$/g, "")}${suffix}`;
}

export function generateShortIndexName(columnName: string, options: IndexNamingOptions = {}): string {
  if (options.isPrimary) return "PRIMARY";
  if (!columnName.trim()) return "";
  // MySQL permits BMP Unicode identifiers, but not supplementary characters.
  const normalized = columnName
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/[\uD800-\uDFFF]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const name = normalized || `column_${indexNameHash(columnName)}`;
  const prefix = { primary: "pk", unique: "uk", index: "idx", fulltext: "ft", spatial: "sp" }[structureIndexKind(options)];
  return truncateShortIndexName(`${prefix}_${name}`, options.maxLength);
}

export function generateUniqueShortIndexName(columnName: string, existingNames: Iterable<string>, options: IndexNamingOptions = {}): string {
  const maxLength = options.maxLength ?? AUTO_INDEX_NAME_MAX_LENGTH;
  const base = generateShortIndexName(columnName, options);
  if (!base) return "";
  if (options.isPrimary) return base;

  const taken = new Set([...existingNames].map((name) => name.trim().toLowerCase()).filter(Boolean));
  if (!taken.has(base.toLowerCase())) return base;

  for (let counter = 2; ; counter++) {
    const suffix = `_${counter}`;
    const stem = generateShortIndexName(columnName, { ...options, maxLength: Math.max(1, maxLength - suffix.length) });
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function splitDataType(raw: string): { baseType: string; params: string } {
  const trimmed = raw.trim();
  const parenIdx = trimmed.indexOf("(");
  if (parenIdx === -1) return { baseType: trimmed, params: "" };
  const closeIdx = trimmed.lastIndexOf(")");
  const baseTypePrefix = trimmed.slice(0, parenIdx).trim();
  const params = trimmed.slice(parenIdx + 1, closeIdx).trim();
  const suffix = trimmed
    .slice(closeIdx + 1)
    .trim()
    .replace(/\s+/g, " ");
  const baseType = /^(?:signed|unsigned|zerofill)(?:\s+(?:signed|unsigned|zerofill))*$/i.test(suffix) ? `${baseTypePrefix} ${suffix}`.trim() : baseTypePrefix;
  return { baseType, params };
}

function parsePostgresTemporalDataType(raw: string, dbType: DatabaseType) {
  // format_type() places precision before the qualifier. Match built-in type
  // names only, so domains and schema-qualified custom types stay untouched.
  const match = raw.trim().match(/^(TIME|TIMESTAMP|TIMETZ|TIMESTAMPTZ)(?:\s*\(([^()]*)\))?(?:\s+((?:WITH(?:\s+LOCAL)?|WITHOUT)\s+TIME\s+ZONE))?((?:\s*\[\])*)$/i);
  if (!match) return null;
  const typeName = match[1]!;
  const qualifier = match[3]?.replace(/\s+/g, " ");
  if (qualifier && !/^(?:TIME|TIMESTAMP)$/i.test(typeName)) return null;
  if (qualifier?.toUpperCase() === "WITH LOCAL TIME ZONE" && (dbType !== "kingbase" || typeName.toUpperCase() !== "TIMESTAMP")) return null;
  return { typeName, qualifier, params: match[2]?.trim(), arraySuffix: (match[4] ?? "").replace(/\s+/g, "") };
}

function splitDataTypeForDatabase(dbType: DatabaseType | undefined, raw: string): { baseType: string; params: string } {
  // Parentheses inside nested types belong to the element/field, not the column.
  if (dbType === "starrocks" && /^(array|map|struct)\s*</i.test(raw.trim())) {
    return { baseType: raw.trim(), params: "" };
  }
  if (dbType === "duckdb") {
    const parsed = splitDuckdbScalarDataType(raw);
    if (parsed) return parsed;
  }
  if (dbType === "postgres" || dbType === "kingbase") {
    const parsed = parsePostgresTemporalDataType(raw, dbType);
    if (parsed?.params !== undefined) {
      const qualifier = parsed.qualifier ? ` ${parsed.qualifier}` : "";
      return { baseType: `${parsed.typeName}${qualifier}${parsed.arraySuffix}`, params: parsed.params };
    }
  }
  if (dbType === "xugu") {
    const match = raw.trim().match(/^(TIME|TIMESTAMP)\s*\(([^()]*)\)\s+WITH\s+TIME\s+ZONE$/i);
    if (match) {
      return {
        baseType: `${match[1]} WITH TIME ZONE`,
        params: match[2]!.trim(),
      };
    }
  }
  return splitDataType(raw);
}

export function dataTypeBaseInputValue(dbType: DatabaseType | undefined, rawDataType: string): string {
  return splitDataTypeForDatabase(dbType, rawDataType).baseType;
}

export type DataTypeLengthUnit = "BYTE" | "CHAR";

const CHARACTER_LENGTH_UNIT_TYPES = new Set(["char", "varchar", "varchar2"]);
const CHARACTER_LENGTH_UNITS: readonly DataTypeLengthUnit[] = ["BYTE", "CHAR"];

function normalizedDataTypeName(rawDataType: string): string {
  return splitDataType(rawDataType).baseType.trim().replace(/\s+/g, " ").toLowerCase();
}

export function getDataTypeLengthUnitOptions(dbType: DatabaseType | undefined, rawDataType: string): readonly DataTypeLengthUnit[] {
  if (dbType !== "dameng" && dbType !== "oracle" && dbType !== "oceanbase-oracle") return [];
  return CHARACTER_LENGTH_UNIT_TYPES.has(normalizedDataTypeName(rawDataType)) ? CHARACTER_LENGTH_UNITS : [];
}

function splitDataTypeLengthParams(dbType: DatabaseType | undefined, rawDataType: string): { length: string; unit: DataTypeLengthUnit | "" } {
  const { params } = splitDataTypeForDatabase(dbType, rawDataType);
  if (!params || getDataTypeLengthUnitOptions(dbType, rawDataType).length === 0) {
    return { length: params, unit: "" };
  }

  const match = params.match(/^(.*\S)\s+(BYTE|CHAR)$/i);
  if (!match) return { length: params, unit: "" };
  return {
    length: match[1]!.trim(),
    unit: match[2]!.toUpperCase() as DataTypeLengthUnit,
  };
}

export function dataTypeLengthUnitValue(dbType: DatabaseType | undefined, rawDataType: string): DataTypeLengthUnit | "" {
  return splitDataTypeLengthParams(dbType, rawDataType).unit;
}

export function combineDataTypeForDatabaseWithLengthUnit(dbType: DatabaseType | undefined, baseType: string, length: string, unit: string | undefined): string {
  const normalizedLength = length.trim();
  if (!normalizedLength) return combineDataTypeForDatabase(dbType, baseType, "");

  const normalizedUnit = unit?.trim().toUpperCase();
  const validUnit = normalizedUnit === "BYTE" || normalizedUnit === "CHAR" ? normalizedUnit : "";
  const allowedUnits = getDataTypeLengthUnitOptions(dbType, baseType);
  const params = validUnit && allowedUnits.includes(validUnit) ? `${normalizedLength} ${validUnit}` : normalizedLength;
  return combineDataTypeForDatabase(dbType, baseType, params);
}

export function restoreCharacterLengthUnitsAfterSave(dbType: DatabaseType | undefined, columns: EditableStructureColumn[], savedDataTypesByColumn: ReadonlyMap<string, string>): EditableStructureColumn[] {
  if (savedDataTypesByColumn.size === 0) return columns;

  return columns.map((column) => {
    if (dataTypeLengthUnitValue(dbType, column.dataType)) return column;
    const savedDataType = savedDataTypesByColumn.get(column.name.trim().toLowerCase());
    if (!savedDataType || !dataTypeLengthUnitValue(dbType, savedDataType)) return column;
    if (normalizedDataTypeName(savedDataType) !== normalizedDataTypeName(column.dataType)) return column;

    return {
      ...column,
      dataType: savedDataType,
      original: column.original ? { ...column.original, data_type: savedDataType } : column.original,
    };
  });
}

/** MySQL character/text types that accept `CHARACTER SET` and `COLLATE`. */
const MYSQL_CHARACTER_DATA_TYPES = new Set(["char", "varchar", "tinytext", "text", "mediumtext", "longtext", "enum", "set"]);

export function isMysqlCharacterDataType(dataType: string): boolean {
  const { baseType } = splitDataType(dataType);
  return MYSQL_CHARACTER_DATA_TYPES.has(baseType.trim().replace(/\s+/g, " ").toLowerCase());
}

export function isSqlServerIdentityCompatibleDataType(rawDataType: string): boolean {
  const { baseType, params } = splitDataType(rawDataType);
  const normalized = baseType.trim().replace(/\s+/g, " ").toLowerCase();
  if (["tinyint", "smallint", "int", "integer", "bigint"].includes(normalized)) return true;
  if (normalized !== "decimal" && normalized !== "numeric") return false;
  const normalizedParams = params.replace(/\s+/g, "");
  if (!normalizedParams) return true;
  const parts = normalizedParams.split(",");
  if (parts.length === 1) return /^\d+$/.test(parts[0] ?? "");
  if (parts.length !== 2) return false;
  const [precision, scale] = parts;
  return /^\d+$/.test(precision ?? "") && scale === "0";
}

export function isDamengIdentityCompatibleDataType(rawDataType: string): boolean {
  const { baseType, params } = splitDataType(rawDataType);
  const normalized = baseType.trim().replace(/\s+/g, " ").toLowerCase();
  if (["tinyint", "smallint", "int", "integer", "bigint"].includes(normalized)) return true;
  if (!["number", "numeric", "decimal", "dec"].includes(normalized)) return false;
  const normalizedParams = params.replace(/\s+/g, "");
  if (!normalizedParams) return true;
  const parts = normalizedParams.split(",");
  if (parts.length === 1) return /^\d+$/.test(parts[0] ?? "");
  if (parts.length !== 2) return false;
  const [precision, scale] = parts;
  return /^\d+$/.test(precision ?? "") && scale === "0";
}

export function combineDataType(baseType: string, params: string): string {
  const type = baseType.trim();
  const p = params.trim();
  if (!type) return "";
  if (!p) return type;
  return `${type}(${p})`;
}

export function combineDataTypeForDatabase(dbType: DatabaseType | undefined, baseType: string, params: string): string {
  if (dbType === "duckdb") baseType = normalizeDuckdbDataType(baseType);
  if (isDataTypeLengthDisabled(dbType, baseType)) {
    return baseType;
  }
  const normalizedParams = normalizeDataTypeParams(dbType, baseType, params);
  const mysqlType = combineMysqlNumericAttributeType(dbType, baseType, normalizedParams);
  if (mysqlType) return mysqlType;
  const qualifiedTemporalType = combineQualifiedTemporalType(baseType, normalizedParams, dbType);
  if (qualifiedTemporalType) return qualifiedTemporalType;
  return combineDataType(baseType, normalizedParams);
}

export function dataTypeLengthInputValue(dbType: DatabaseType | undefined, rawDataType: string): string {
  const parsed = splitDataTypeForDatabase(dbType, rawDataType);
  if (dbType === "duckdb") {
    return isDataTypeLengthDisabled(dbType, parsed.baseType) ? "" : normalizeDataTypeParams(dbType, parsed.baseType, parsed.params);
  }
  return isDataTypeLengthDisabled(dbType, parsed.baseType) ? "" : splitDataTypeLengthParams(dbType, rawDataType).length;
}

function splitDuckdbScalarDataType(raw: string): { baseType: string; params: string } | null {
  const match = raw.trim().match(/^([a-z][a-z0-9_\s]*?)\s*\(([^()]*)\)(?:\s+(WITH(?:OUT)?\s+TIME\s+ZONE))?$/i);
  if (!match) return null;
  const baseType = match[1]!.trim();
  if (match[3] && !/^(time|timestamp)$/i.test(baseType)) return null;
  return { baseType: match[3] ? `${baseType} ${match[3]}` : baseType, params: match[2]!.trim() };
}

function normalizeDuckdbDataType(raw: string): string {
  const parsed = splitDuckdbScalarDataType(raw);
  if (!parsed?.params) return raw;
  if (isDataTypeLengthDisabled("duckdb", parsed.baseType)) return parsed.baseType;
  if (parsed.baseType.toLowerCase() === "float") {
    return combineDataType(parsed.baseType, normalizeDataTypeParams("duckdb", parsed.baseType, parsed.params));
  }
  return raw;
}

function combineQualifiedTemporalType(baseType: string, params: string, dbType: DatabaseType | undefined): string | null {
  if (dbType === "duckdb") {
    const match = baseType.trim().match(/^(TIMESTAMP)\s+WITHOUT\s+TIME\s+ZONE$/i);
    return match ? (params ? `${match[1]}(${params}) WITHOUT TIME ZONE` : baseType.trim()) : null;
  }
  if (dbType === "postgres" || dbType === "kingbase") {
    const parsed = parsePostgresTemporalDataType(baseType, dbType);
    if (!parsed?.qualifier || parsed.arraySuffix || parsed.params !== undefined) return null;
    return params ? `${parsed.typeName}(${params}) ${parsed.qualifier}` : baseType.trim();
  }
  if (dbType !== "xugu") return null;
  const match = baseType.trim().match(/^(TIME|TIMESTAMP)\s+WITH\s+TIME\s+ZONE$/i);
  if (!match) return null;
  return params ? `${match[1]}(${params}) WITH TIME ZONE` : baseType.trim();
}

export function normalizeDataTypeParams(dbType: DatabaseType | undefined, baseType: string, params: string): string {
  const p = params.trim();
  if (!p) return "";
  if (dbType === "duckdb" && baseType.trim().toLowerCase() === "float") {
    return /^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= 53 ? p : "";
  }
  if (!isTemporalPrecisionType(dbType, baseType)) return p;
  return isValidTemporalPrecision(dbType, baseType, p) ? p : "";
}

function isTemporalPrecisionType(dbType: DatabaseType | undefined, baseType: string): boolean {
  const normalized = baseType.trim().replace(/\s+/g, " ").toLowerCase();
  switch (dbType) {
    case "mysql":
    case "doris":
    case "starrocks":
    case "goldendb":
    case "sundb":
      return ["time", "datetime", "timestamp"].includes(normalized);
    case "postgres":
    case "gaussdb":
    case "kwdb":
    case "opengauss":
    case "highgo":
    case "uxdb":
    case "vastbase":
    case "kingbase":
    case "redshift":
      return ["time", "time without time zone", "time with time zone", "timestamp", "timestamp without time zone", "timestamp with time zone"].includes(normalized) || (dbType === "kingbase" && normalized === "timestamp with local time zone");
    case "sqlserver":
      return ["time", "datetime2", "datetimeoffset"].includes(normalized);
    case "oracle":
    case "dameng":
    case "oceanbase-oracle":
      return ["timestamp", "timestamp with time zone", "timestamp with local time zone"].includes(normalized);
    case "questdb":
      return ["timestamp"].includes(normalized);
    case "xugu":
      return ["time", "time with time zone", "timestamp", "timestamp with time zone"].includes(normalized);
    default:
      return false;
  }
}

function combineMysqlNumericAttributeType(dbType: DatabaseType | undefined, baseType: string, params: string): string | null {
  if (!params || !isMysqlLikeStructureType(dbType)) return null;
  const parts = baseType.trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  const typeName = parts[0]?.toLowerCase();
  if (!typeName || !["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "real", "double", "float", "decimal", "numeric"].includes(typeName)) return null;
  const attrIndex = parts.findIndex((part) => ["signed", "unsigned", "zerofill"].includes(part.toLowerCase()));
  if (attrIndex === -1) return null;
  if (!parts.slice(attrIndex).every((part) => ["signed", "unsigned", "zerofill"].includes(part.toLowerCase()))) return null;
  return `${parts.slice(0, attrIndex).join(" ")}(${params}) ${parts.slice(attrIndex).join(" ")}`;
}

function isMysqlLikeStructureType(dbType: DatabaseType | undefined): boolean {
  return dbType === "mysql" || dbType === "doris" || dbType === "starrocks" || dbType === "goldendb" || dbType === "sundb" || dbType === "databend";
}

function isOracleLikeStructureType(dbType: DatabaseType | undefined): boolean {
  return dbType === "oracle" || dbType === "dameng" || dbType === "oceanbase-oracle" || dbType === "iris" || dbType === "yashandb" || dbType === "xugu";
}

function isValidTemporalPrecision(dbType: DatabaseType | undefined, baseType: string, params: string): boolean {
  if (!/^\d+$/.test(params)) return false;
  const value = Number(params);
  const normalizedBaseType = baseType.trim().replace(/\s+/g, " ").toLowerCase();
  const max = dbType === "xugu" && ["time", "time with time zone"].includes(normalizedBaseType) ? 3 : dbType === "oracle" || dbType === "dameng" || dbType === "oceanbase-oracle" ? 9 : 6;
  return Number.isInteger(value) && value >= 0 && value <= max && String(value) === params;
}

export interface DataTypeDefaultOptions {
  /**
   * Native MySQL profiles use MySQL 8-safe defaults. Compatibility profiles
   * retain their existing DDL defaults because their server/version is unknown.
   */
  omitMysqlDeprecatedDefaults?: boolean;
}

export function getDefaultLengthForType(_dbType: DatabaseType | undefined, baseType: string, options: DataTypeDefaultOptions = {}): string {
  const key = baseType.trim().toLowerCase();
  if (_dbType === "spark" && isDataTypeLengthDisabled(_dbType, baseType)) return "";
  if (_dbType === "starrocks" && isDataTypeLengthDisabled(_dbType, baseType)) return "";
  if ((_dbType === "oracle" || _dbType === "oceanbase-oracle") && key === "float") return "";
  if (_dbType === "duckdb" && (key === "float" || isDataTypeLengthDisabled(_dbType, baseType))) return "";
  if (_dbType === "mysql" && options.omitMysqlDeprecatedDefaults && isMysqlDeprecatedDefaultParameterType(key)) return "";
  if (_dbType === "sqlite" || _dbType === "rqlite" || _dbType === "turso") {
    return "";
  } else if (_dbType === "questdb") {
    return QUESTDB_TYPE_LENGTHS[key] ?? "";
  } else if (_dbType === "sqlserver") {
    return SQLSERVER_TYPE_LENGTHS[key] ?? "";
  } else {
    return DEFAULT_TYPE_LENGTHS[key] ?? "";
  }
}

/** Default data type for a newly added structure-editor column. */
export function defaultNewColumnDataType(dbType: DatabaseType | undefined, dataTypeOptions: readonly string[] = []): string {
  if (dbType === "manticoresearch") {
    const baseType = dataTypeOptions[0] ?? "text";
    return combineDataTypeForDatabase(dbType, baseType, getDefaultLengthForType(dbType, baseType));
  }

  const options = dataTypeOptions.length > 0 ? dataTypeOptions : getDataTypeOptions(dbType);
  const dialectKey = dbType ? (DATA_TYPE_OPTION_ALIASES[dbType] ?? dbType) : "";

  if (dialectKey === "sqlite" || dialectKey === "duckdb") {
    const textType = options.find((type) => /^text$/i.test(type.trim()));
    return textType ?? "text";
  }

  if (options.length > 0) {
    const preferred =
      (dbType === "dameng" ? options.find((type) => /^varchar2$/i.test(type.trim())) : undefined) ??
      options.find((type) => /^(varchar|character varying|nvarchar)$/i.test(type.trim())) ??
      options.find((type) => /^(string|clob|lvarchar|text)$/i.test(type.trim())) ??
      options.find((type) => /^varchar/i.test(type.trim()));
    if (preferred) {
      return combineDataTypeForDatabase(dbType, preferred, getDefaultLengthForType(dbType, preferred));
    }
  }

  return dbType === "sqlite" ? "text" : "varchar(255)";
}

/** Index at which to insert a new column (after the selected row, or append when none). */
export function resolveInsertColumnIndex(columns: readonly { id: string; markedForDrop?: boolean }[], selectedColumnId: string | null | undefined): number {
  if (!selectedColumnId) return columns.length;
  // Dropped rows are not valid insertion anchors.
  const index = columns.findIndex((column) => column.id === selectedColumnId && !column.markedForDrop);
  return index >= 0 ? index + 1 : columns.length;
}

/**
 * Compute the contiguous column-id range for a shift-click in the structure
 * editor, mirroring the object browser's range-select behavior
 * (objectBrowserSelection.ts): the range spans every row between the anchor
 * and the clicked row in visible order, but rows marked for drop are not
 * selectable and are dropped from the result.
 */
export function structureColumnSelectionRange(columns: readonly { id: string; markedForDrop?: boolean }[], anchorId: string, currentId: string): string[] {
  const anchorIndex = columns.findIndex((column) => column.id === anchorId);
  const currentIndex = columns.findIndex((column) => column.id === currentId);
  if (anchorIndex < 0 || currentIndex < 0) {
    return columns.some((column) => column.id === currentId && !column.markedForDrop) ? [currentId] : [];
  }
  const start = Math.min(anchorIndex, currentIndex);
  const end = Math.max(anchorIndex, currentIndex);
  return columns
    .slice(start, end + 1)
    .filter((column) => !column.markedForDrop)
    .map((column) => column.id);
}

function isMysqlDeprecatedDefaultParameterType(baseType: string): boolean {
  const typeName = baseType.split(/\s+/)[0];
  return ["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "float", "double", "real"].includes(typeName ?? "");
}

export function isDataTypeLengthDisabled(_dbType: DatabaseType | undefined, baseType: string): boolean {
  const key = baseType.trim().toLowerCase();
  if (_dbType === "spark") return !["char", "varchar", "decimal", "numeric"].includes(key);
  if (_dbType === "starrocks") {
    return !["tinyint", "smallint", "int", "integer", "bigint", "largeint", "char", "varchar", "binary", "varbinary", "decimal", "decimal32", "decimal64", "decimal128", "decimal256"].includes(key);
  }
  if (_dbType === "duckdb") {
    return DUCKDB_TYPE_LENGTH_DISABLES.has(key.replace(/\s+/g, " "));
  } else if (_dbType === "questdb") {
    return key !== "geohash" && key !== "decimal";
  } else if (_dbType === "manticoresearch") {
    return key !== "bit" && key !== "float_vector";
  } else if (_dbType === "postgres" || _dbType === "gaussdb" || _dbType === "kwdb" || _dbType === "opengauss" || _dbType === "highgo" || _dbType === "uxdb" || _dbType === "vastbase" || _dbType === "kingbase") {
    return key.endsWith("[]") || POSTGRES_TYPE_LENGTH_DISABLES.includes(key);
  } else if (_dbType === "xugu") {
    // Xugu array suffixes and interval qualifiers require grammar-aware
    // placement; a generic TYPE(length) editor would emit invalid DDL for them.
    return key.endsWith("[]") || key.startsWith("interval ") || XUGU_TYPE_LENGTH_DISABLES.has(key);
  } else if (isOracleLikeStructureType(_dbType)) {
    if ((_dbType === "oracle" || _dbType === "oceanbase-oracle") && key === "float") return false;
    // Dameng/Oracle integer aliases have fixed precision; MySQL-style display widths generate invalid DDL.
    return ORACLE_LIKE_TYPE_LENGTH_DISABLES.includes(key);
  } else if (_dbType === "sqlserver") {
    // SQL Server exact integer and legacy LOB types do not accept MySQL-style display widths.
    return SQLSERVER_TYPE_LENGTH_DISABLES.includes(key);
  } else if (isMysqlLikeStructureType(_dbType)) {
    return key === "enum" || key === "set";
  } else {
    return DEFAULT_TYPE_LENGTH_DISABLES.includes(key);
  }
}

export function buildStructureTargetLabel(connectionName: string | undefined, database: string | undefined, schema: string | undefined, tableName: string | undefined): string {
  const parts = [connectionName, database];
  if (schema && schema !== database) parts.push(schema);
  if (tableName) parts.push(tableName);
  return parts.filter(Boolean).join(" / ");
}

/** PostGIS `geometry(...)`/`geography(...)` typmod accepts these geometry sub-type
 * names (case-insensitive). An empty value means "no sub-type constraint". */
export const POSTGRES_GEOMETRY_TYPES: readonly string[] = ["Point", "LineString", "Polygon", "MultiPoint", "MultiLineString", "MultiPolygon", "GeometryCollection", "CircularString", "CompoundCurve", "CurvePolygon", "MultiCurve", "MultiSurface", "PolyhedralSurface", "TIN", "Triangle"];

const POSTGRES_SPATIAL_TYPES = new Set(["geometry", "geography"]);
const POSTGRES_LIKE_DATABASES = new Set<DatabaseType | undefined>(["postgres", "gaussdb", "kwdb", "opengauss", "highgo", "uxdb", "vastbase", "kingbase"]);

/** Whether a column is a PostGIS `geometry`/`geography` on a PostgreSQL-family
 * database — the case where the structure editor shows dedicated geometry-type
 * and SRID controls instead of the generic length input. */
export function isPostgresGeometryDataType(dbType: DatabaseType | undefined, rawDataType: string): boolean {
  if (!POSTGRES_LIKE_DATABASES.has(dbType)) return false;
  const { baseType } = splitDataType(rawDataType);
  return POSTGRES_SPATIAL_TYPES.has(baseType.trim().toLowerCase());
}

/** Geometry sub-type parsed from `geometry(Point,4326)` → `"Point"`. Returns empty
 * for bare `geometry` (no typmod) and for `geometry(GEOMETRY,srid)` — the latter is
 * PostGIS's storage form of "any sub-type" (what a blank sub-type + SRID compiles to),
 * normalized back to empty to match the user-facing "leave blank" intent. This keeps
 * the clear (X) button visually emptying the field instead of showing "GEOMETRY".
 * `geometry(,4326)` is invalid and never produced. */
export function postgresGeometryTypeValue(rawDataType: string): string {
  const { params } = splitDataType(rawDataType);
  const geomType = splitPostgresGeometryParams(params).geomType;
  return geomType.toLowerCase() === "geometry" ? "" : geomType;
}

/** SRID parsed from `geometry(Point,4326)` → `"4326"`. Empty when unspecified. */
export function postgresGeometrySridValue(rawDataType: string): string {
  const { params } = splitDataType(rawDataType);
  return splitPostgresGeometryParams(params).srid;
}

function splitPostgresGeometryParams(params: string): { geomType: string; srid: string } {
  const trimmed = params.trim();
  if (!trimmed) return { geomType: "", srid: "" };
  const commaIndex = trimmed.indexOf(",");
  if (commaIndex === -1) return { geomType: trimmed, srid: "" };
  return { geomType: trimmed.slice(0, commaIndex).trim(), srid: trimmed.slice(commaIndex + 1).trim() };
}

/** Reassemble a PostGIS spatial type string from its parts.
 *
 * - both empty → bare `geometry` (no typmod)
 * - sub-type only → `geometry(Point)`
 * - SRID only   → `geometry(GEOMETRY,4326)` (PostGIS rejects `geometry(,4326)` (syntax error at `,`) and `geometry(4326)` ("Invalid geometry type modifier"); `GEOMETRY` is a valid sub-type token meaning any geometry, so it is the canonical way to constrain SRID only)
 * - both        → `geometry(Point,4326)`
 */
export function combinePostgresGeometryType(baseType: string, geomType: string, srid: string): string {
  const type = baseType.trim();
  const geom = geomType.trim();
  const sridValue = srid.trim();
  if (!type) return "";
  if (!geom && !sridValue) return type;
  if (!geom) return `${type}(GEOMETRY,${sridValue})`; // PostGIS rejects geometry(,4326) and geometry(4326); GEOMETRY = any sub-type, constrains SRID only
  if (!sridValue) return `${type}(${geom})`;
  return `${type}(${geom},${sridValue})`;
}
