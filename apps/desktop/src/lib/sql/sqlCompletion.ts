import { collectMysqlRoutineVariables } from "@/lib/sql/mysqlRoutineVariables";
import { Cassandra, MariaSQL, MSSQL, MySQL, PLSQL, PostgreSQL, SQLite, StandardSQL } from "@codemirror/lang-sql";
import type { Completion, CompletionInfo } from "@codemirror/autocomplete";
import type { DatabaseType, SqlSnippet } from "@/types/database";
import { buildMongoCompletionItemsFromContext, type MongoCompletionItem } from "@/lib/mongo/mongoCompletion";
import { CLOUDFLARE_D1_COMMON_FUNCTION_NAMES } from "@/lib/sql/cloudflareD1";
import { searchClickHouseFunctions } from "@/lib/sql/clickhouse/functionRegistry";
import type { ClickHouseFunctionDefinition, ClickHouseFunctionKind } from "@/lib/sql/clickhouse/functionTypes";
import type { SqlObjectNavigationType } from "@/lib/sql/sqlNavigation";
import { resolveSqlDialectId, sqlSemanticDialectFor, type SqlSemanticDialectAdapter } from "@/lib/sql/semantic/dialect";
import { skipOracleTableClauses, sqlSemanticQueryBlockSources, type SqlSemanticGroupedSourceScope } from "@/lib/sql/semantic/model";
import { findActiveSqlStatementSpan, matchDollarQuoteTag, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import { expandToSqlStatementWindow } from "@/lib/sql/insertValueHints";
import { hasExplicitMyBatisParameterSyntax, MYBATIS_BRACED_PARAMETER_OPTIONS, readSqlBracedParameterAt, type SqlBracedParameterOptions } from "@/lib/sql/sqlBracedParameter";
import type { SqlSemanticBuildOptions, SqlSemanticSpan, SqlSemanticToken } from "@/lib/sql/semantic/types";
import { isEditorStatePlausibleFor, resolveLexicalLeafFromSyntaxTree, resolveSqlStatementWindow } from "@/lib/sql/sqlSyntaxTreeWindow";
import { DEFAULT_SQL_SNIPPETS, MANTICORESEARCH_SQL_SNIPPETS, resolveSqlSnippetBodyForDatabase } from "@/lib/sql/sqlSnippetTemplates";
import { BACKSLASH_ESCAPE_STRING_DIALECTS } from "@/lib/sql/sqlStatementRanges";
import { normalizePreferredTableAlias, requiresClickhouseIdentifierQuote, requiresMysqlIdentifierQuote, requiresPostgresIdentifierQuote } from "@/lib/sql/sqlIdentifier";
import { isFullwidthParenthesis, isSqlIdentifierStart, MYSQL_FULLWIDTH_IDENTIFIER_CHARACTERS } from "@/lib/sql/sqlIdentifierCharacters";
import { identifierMatchScore, matchesIdentifierSearch } from "@/lib/sql/identifierSearch";
import { joinContinuation, updateContinuation, type JoinContinuation, type UpdateContinuation } from "./sqlClauseCompletion";
import type { SqlCompletionMatchMode } from "./sqlCompletionMatchMode";
import { containsHan, orderedSubsequenceSpan, pinyinFirstLetters } from "@/lib/common/pinyin";
import { quoteTableIdentifier, quoteTableIdentifierIfNeeded } from "@/lib/table/tableSelectSql";
import {
  driverProfileCompletionObjects,
  driverProfileCompletionTableMetadata,
  driverProfileCompletionTables,
  driverProfileContextKeywords,
  driverProfileDataTypes,
  driverProfileFunctionSignatures,
  driverProfileRoutineSignatures,
  driverProfileSqlKeywords,
} from "@/lib/database/driverProfileExtensions";
import { DORIS_FUNCTION_DOCS, DORIS_FUNCTION_SIGNATURES } from "@/lib/sql/doris/functions";
import { DUCKDB_FUNCTION_SIGNATURES } from "@/lib/sql/functionSignatures/duckdb";
import { HIVE_SPARK_FUNCTION_APPLY_TEMPLATES, HIVE_SPARK_FUNCTION_SIGNATURES } from "@/lib/sql/functionSignatures/hiveSpark";
import { ORACLE_FUNCTION_APPLY_TEMPLATES, ORACLE_FUNCTION_SIGNATURES } from "@/lib/sql/functionSignatures/oracle";
import { POSTGRES_FUNCTION_APPLY_TEMPLATES, POSTGRES_FUNCTION_SIGNATURES } from "@/lib/sql/functionSignatures/postgres";
import { SAPHANA_FUNCTION_APPLY_TEMPLATES, SAPHANA_FUNCTION_SIGNATURES } from "@/lib/sql/functionSignatures/saphana";
import { STARROCKS_FUNCTION_APPLY_TEMPLATES, STARROCKS_FUNCTION_DOCS, STARROCKS_FUNCTION_SIGNATURES } from "@/lib/sql/functionSignatures/starrocks";
import { TRINO_FUNCTION_APPLY_TEMPLATES, TRINO_FUNCTION_SIGNATURES } from "@/lib/sql/functionSignatures/trino";
import { rejectsAliasReferenceInHaving } from "@/lib/database/databaseFeatureSupport";
import { isOracleCompletionDatabase, isSequenceCompletionDatabase } from "@/lib/sql/oracleCompletionSession";
import { normalizeSqlTableCompletionSchemaQualification, type SqlTableCompletionSchemaQualification } from "@/lib/sql/sqlCompletionSchemaQualification";

export { DEFAULT_SQL_SNIPPETS, resolveSqlSnippetBodyForDatabase } from "@/lib/sql/sqlSnippetTemplates";

const SQLSERVER_DEFAULT_SCHEMA = "dbo";

const SQL_KEYWORDS = [
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "ON",
  "GROUP",
  "ORDER",
  "BY",
  "GROUP BY",
  "ORDER BY",
  "ASC",
  "DESC",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "TABLE",
  "VIEW",
  "AS",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "LIKE",
  "DISTINCT",
  "UNION",
  "ALL",
  "EXISTS",
  "BETWEEN",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "IF",
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "IIF",
  "CHOOSE",
  "COALESCE",
  "CAST",
  "ALTER",
  "DROP",
  "ADD",
  "COLUMN",
  "INDEX",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "CONSTRAINT",
  "DEFAULT",
  "CHECK",
  "UNIQUE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "TRUNCATE",
  "EXPLAIN",
  "ANALYZE",
  "WITH",
  "RECURSIVE",
  "OVER",
  "PARTITION BY",
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "NTILE",
  "CROSS",
  "APPLY",
  "CROSS APPLY",
  "OUTER APPLY",
  "ISJSON",
  "JSON_ARRAY",
  "JSON_ARRAYAGG",
  "JSON_ARRAY_APPEND",
  "JSON_ARRAY_INSERT",
  "JSON_CONTAINS",
  "JSON_CONTAINS_PATH",
  "JSON_DEPTH",
  "JSON_EXTRACT",
  "JSON_INSERT",
  "JSON_KEYS",
  "JSON_LENGTH",
  "JSON_MERGE_PATCH",
  "JSON_MERGE_PRESERVE",
  "JSON_MODIFY",
  "JSON_OBJECT",
  "JSON_OBJECTAGG",
  "JSON_OVERLAPS",
  "JSON_PATH_EXISTS",
  "JSON_PRETTY",
  "JSON_QUERY",
  "JSON_QUOTE",
  "JSON_REMOVE",
  "JSON_REPLACE",
  "JSON_SCHEMA_VALID",
  "JSON_SEARCH",
  "JSON_SET",
  "JSON_STORAGE_FREE",
  "JSON_STORAGE_SIZE",
  "JSON_TABLE",
  "JSON_TYPE",
  "JSON_UNQUOTE",
  "JSON_VALID",
  "JSON_VALUE",
  "OPENJSON",
  "OPENXML",
  "OPENROWSET",
  "FULL",
  "NATURAL",
  "USING",
  "LATERAL",
  "UNNEST",
  "FILTER",
  "EXCLUDE",
  "REPLACE",
  "QUALIFY",
  "PIVOT",
  "UNPIVOT",
  "ASOF",
  "POSITIONAL",
  "ANTI",
  "SEMI",
  "SAMPLE",
  "TABLESAMPLE",
  "STRUCT",
  "MAP",
  "LIST",
  "ARRAY",
  "LAMBDA",
  "LIST_TRANSFORM",
  "READ_CSV",
  "READ_PARQUET",
  "READ_JSON",
  "COPY",
  "EXPORT",
  "IMPORT",
  "DESCRIBE",
  "SHOW",
  "SUMMARIZE",
  "PRAGMA",
  "BIGINT",
  "BINARY",
  "BIT",
  "CHAR",
  "DATE",
  "DATETIME",
  "DATETIME2",
  "DATETIMEOFFSET",
  "DECIMAL",
  "FLOAT",
  "IMAGE",
  "INT",
  "INTEGER",
  "MONEY",
  "NCHAR",
  "NTEXT",
  "NUMERIC",
  "NVARCHAR",
  "REAL",
  "SMALLDATETIME",
  "SMALLINT",
  "SMALLMONEY",
  "TEXT",
  "TIME",
  "TIMESTAMP",
  "TIMESTAMPTZ",
  "TIMETZ",
  "INTERVAL",
  "TINYINT",
  "UNIQUEIDENTIFIER",
  "VARBINARY",
  "VARCHAR",
  "XML",
  // Common built-in functions
  "ABS",
  "CEIL",
  "CEILING",
  "FLOOR",
  "ROUND",
  "MOD",
  "POWER",
  "SQRT",
  "SIGN",
  "TRUNCATE",
  "CONCAT",
  "CONCAT_WS",
  "LENGTH",
  "CHAR_LENGTH",
  "UPPER",
  "LOWER",
  "TRIM",
  "LTRIM",
  "RTRIM",
  "SUBSTRING",
  "SUBSTR",
  "INSTR",
  "LOCATE",
  "LPAD",
  "RPAD",
  "REVERSE",
  "REPEAT",
  "SPACE",
  "FORMAT",
  "HEX",
  "UNHEX",
  "NOW",
  "CURDATE",
  "CURTIME",
  "DATE_ADD",
  "DATE_SUB",
  "DATE_FORMAT",
  "DATEDIFF",
  "TIMESTAMPDIFF",
  "EXTRACT",
  "YEAR",
  "MONTH",
  "DAY",
  "HOUR",
  "MINUTE",
  "SECOND",
  "DAYOFWEEK",
  "DAYOFYEAR",
  "LAST_DAY",
  "STR_TO_DATE",
  "CONVERT",
  "IFNULL",
  "NULLIF",
  "GREATEST",
  "LEAST",
  "GROUP_CONCAT",
  "FIND_IN_SET",
  "FIELD",
  "ELT",
  "REGEXP",
  "REGEXP_LIKE",
  "REGEXP_REPLACE",
  "REGEXP_SUBSTR",
  "UUID",
  "MD5",
  "SHA1",
  "SHA2",
  "CRC32",
];

const COMMON_SQL_KEYWORDS = [
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "CROSS",
  "FULL",
  "NATURAL",
  "ON",
  "USING",
  "GROUP",
  "ORDER",
  "BY",
  "GROUP BY",
  "ORDER BY",
  "PARTITION",
  "PARTITION BY",
  "ASC",
  "DESC",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "TABLE",
  "VIEW",
  "AS",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "LIKE",
  "DISTINCT",
  "UNION",
  "ALL",
  "EXISTS",
  "BETWEEN",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COALESCE",
  "CAST",
  "ALTER",
  "DROP",
  "ADD",
  "COLUMN",
  "INDEX",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "CONSTRAINT",
  "DEFAULT",
  "CHECK",
  "UNIQUE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "TRANSACTION",
  "START",
  "TEMPORARY",
  "SCHEMA",
  "RENAME",
  "CASCADE",
  "RESTRICT",
  "RETURNS",
  "LANGUAGE",
  "REVOKE",
  "ROLE",
  "COLLATE",
  "FIRST",
  "LAST",
  "ROWS",
  "LEVEL",
  "DO",
  "VARYING",
  "NULLS",
  "FETCH",
  "ONLY",
  "ROLLUP",
  "CUBE",
  "UNBOUNDED",
  "PRECEDING",
  "FOLLOWING",
  "SAVEPOINT",
  "RELEASE",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
  "ISOLATION",
  "SERIALIZABLE",
  "REPEATABLE",
  "READ",
  "COMMITTED",
  "UNCOMMITTED",
  "CALL",
  "PROCEDURE",
  "FUNCTION",
  "TRIGGER",
  "TYPE",
  "ENUM",
  "ALWAYS",
  "PARTIAL",
  "MAXVALUE",
  "GROUPING",
  "TRUNCATE",
  "EXPLAIN",
  "ANALYZE",
  "WITH",
  "RECURSIVE",
  "OVER",
  "PARTITION BY",
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "NTILE",
  "BIGINT",
  "BINARY",
  "BIT",
  "CHAR",
  "DATE",
  "DECIMAL",
  "FLOAT",
  "INT",
  "NUMERIC",
  "REAL",
  "SMALLINT",
  "TEXT",
  "TIME",
  "TIMESTAMP",
  "VARCHAR",
];

const POSTGRES_SQL_KEYWORDS = [
  "SHOW",
  "TEMP",
  "SEQUENCE",
  "INCREMENT",
  "MINVALUE",
  "CYCLE",
  "OVERLAPS",
  "INCLUDE",
  "PUBLIC",
  "WITHIN",
  "WITHIN GROUP",
  "COMMENT",
  "BIGSERIAL",
  "JSON",
  "JSONB",
  "SMALLSERIAL",
  "SERIAL",
  "UUID",
  "INET",
  "CIDR",
  "MACADDR",
  "MACADDR8",
  "TSVECTOR",
  "TSQUERY",
  "BYTEA",
  "BOOLEAN",
  "TIMESTAMPTZ",
  "TIMETZ",
  "INTERVAL",
  "INT2",
  "INT4",
  "INT8",
  "FLOAT4",
  "FLOAT8",
  "MONEY",
  "VARBIT",
  "DOUBLE PRECISION",
  "RETURNING",
  "ILIKE",
  "SIMILAR TO",
  "ON CONFLICT",
  "DO NOTHING",
  "DO UPDATE",
  "GENERATED",
  "IDENTITY",
  "MATERIALIZED",
  "VACUUM",
  "ARRAY_AGG",
  "JSONB_BUILD_OBJECT",
  "JSONB_AGG",
  "TO_JSONB",
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "LOCALTIME",
  "LOCALTIMESTAMP",
];

const MYSQL_SQL_KEYWORDS = [
  "AUTO_INCREMENT",
  "COMMENT",
  "UNSIGNED",
  "ZEROFILL",
  "ENGINE",
  "CHARSET",
  "COLLATE",
  "ENUM",
  "JSON",
  "BOOL",
  "BOOLEAN",
  "MEDIUMINT",
  "TINYTEXT",
  "MEDIUMTEXT",
  "LONGTEXT",
  "TINYBLOB",
  "MEDIUMBLOB",
  "LONGBLOB",
  "SHOW",
  "DESCRIBE",
  "REPLACE",
  "REPEAT",
  "DATABASE",
  "SCHEMA",
  "USER",
  "CURRENT_USER",
  "DUPLICATE KEY",
  "FORCE INDEX",
  "IGNORE INDEX",
  "USE INDEX",
  "JSON_EXTRACT",
  "JSON_UNQUOTE",
  "DATE_FORMAT",
  // Statement and operator vocabulary MySQL understands but the common list does
  // not cover: `SHOW BINARY LOGS`, `SHOW BINLOG EVENTS`, and the REGEXP / RLIKE
  // pattern operators (issue #13008).
  "BINARY LOGS",
  "BINLOG EVENTS",
  // `SHOW [FULL] PROCESSLIST` (#16112).
  "PROCESSLIST",
  "REGEXP",
  "RLIKE",
  "WINDOW",
];

const SAPHANA_SQL_KEYWORDS = [
  "TOP",
  "DUMMY",
  "UPSERT",
  "WITHIN GROUP",
  "WINDOW",
  "LIKE_REGEXPR",
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "CURRENT_UTCDATE",
  "CURRENT_UTCTIME",
  "CURRENT_UTCTIMESTAMP",
  "CURRENT_SCHEMA",
  "CURRENT_USER",
  "SESSION_USER",
  "SYSUUID",
  "NVARCHAR",
  "SECONDDATE",
  "SMALLDECIMAL",
  "ALPHANUM",
  "CLOB",
  "NCLOB",
  "BLOB",
  "VARBINARY",
  "TINYINT",
  "BOOLEAN",
  "ST_GEOMETRY",
  "ST_POINT",
];

const MANTICORESEARCH_SQL_KEYWORDS = ["FACET", "MATCH", "SHOW", "SHOW META", "SHOW TABLES", "CALL", "CALL PQ", "PQ", "META", "TABLES", "OPTION", "WITHIN GROUP ORDER BY"];

// ClickHouse query grammar adds FINAL, PREWHERE, SAMPLE and the TOTALS/ROLLUP/
// CUBE grouping modifiers plus DDL vocabulary. Keep them scoped to ClickHouse.
const CLICKHOUSE_SQL_KEYWORDS = ["FINAL", "PREWHERE", "SAMPLE", "TOTALS", "ROLLUP", "CUBE", "GLOBAL", "ARRAY", "ENGINE", "PARTITION", "TTL", "CODEC", "SETTINGS", "FORMAT", "OUTFILE", "ATTACH", "DETACH", "OPTIMIZE", "SYSTEM", "KILL", "MATERIALIZED", "PROJECTION", "GRANULARITY"];

// Cloud Spanner (GoogleSQL) DDL and functions that are not part of the common
// keyword set: change streams, search/vector indexes, property graphs, proto
// bundles, interleaved tables and the Spanner-specific functions.
const SPANNER_SQL_KEYWORDS = [
  "CREATE CHANGE STREAM",
  "ALTER CHANGE STREAM",
  "DROP CHANGE STREAM",
  "CREATE SEARCH INDEX",
  "DROP SEARCH INDEX",
  "CREATE VECTOR INDEX",
  "DROP VECTOR INDEX",
  "CREATE PROPERTY GRAPH",
  "DROP PROPERTY GRAPH",
  "CREATE SEQUENCE",
  "ALTER SEQUENCE",
  "DROP SEQUENCE",
  "CREATE MODEL",
  "ALTER MODEL",
  "DROP MODEL",
  "CREATE PROTO BUNDLE",
  "ALTER PROTO BUNDLE",
  "DROP PROTO BUNDLE",
  "CREATE SCHEMA",
  "DROP SCHEMA",
  "ALTER DATABASE",
  "INTERLEAVE IN PARENT",
  "INTERLEAVE IN",
  "ON DELETE CASCADE",
  "ON DELETE NO ACTION",
  "ROW DELETION POLICY",
  "ADD ROW DELETION POLICY",
  "DROP ROW DELETION POLICY",
  "REPLACE ROW DELETION POLICY",
  "OLDER_THAN",
  "STORING",
  "NULL_FILTERED",
  "TOKENLIST",
  "CHANGE STREAM",
  "SEARCH INDEX",
  "VECTOR INDEX",
  "PROPERTY GRAPH",
  "GRAPH_TABLE",
  "NODE TABLES",
  "EDGE TABLES",
  "SOURCE KEY",
  "DESTINATION KEY",
  "FOR ALL",
  "SET OPTIONS",
  "SQL SECURITY INVOKER",
  "THEN RETURN",
  "INSERT OR UPDATE",
  "INSERT OR IGNORE",
  "PROTO BUNDLE",
  "SEQUENCE",
  "MODEL",
  "WITH OFFSET",
  "UNNEST",
  "QUALIFY",
  "PIVOT",
  "UNPIVOT",
  "SAFE_CAST",
  "SELECT AS STRUCT",
  "SELECT AS VALUE",
  "EXCEPT DISTINCT",
  "INTERSECT DISTINCT",
  "GENERATE_UUID",
  "GET_NEXT_SEQUENCE_VALUE",
  "PENDING_COMMIT_TIMESTAMP",
  "COMMIT_TIMESTAMP",
  "JSON_QUERY",
  "JSON_VALUE",
  "JSON_QUERY_ARRAY",
  "JSON_VALUE_ARRAY",
  "PARSE_JSON",
  "TO_JSON",
  "TO_JSON_STRING",
  "ARRAY",
  "STRUCT",
  "INT64",
  "FLOAT32",
  "FLOAT64",
  "BIGNUMERIC",
  "STRING",
  "BYTES",
  "BOOL",
  "PROTO",
  "BIT_REVERSED_POSITIVE",
  "SKIP RANGE",
  "START COUNTER WITH",
];

const SQLITE_SQL_KEYWORDS = ["AUTOINCREMENT", "INTEGER", "BLOB", "BOOLEAN", "WITHOUT ROWID", "VACUUM", "PRAGMA", "JSON_EXTRACT", "JSON_SET", "STRFTIME"];

// DuckDB extends the common SQL grammar with analytical clauses, relation
// reshaping statements, and a few shorthand forms. Keep these scoped to
// DuckDB so database-specific completion does not leak into other dialects.
const DUCKDB_SQL_KEYWORDS = [
  "ASOF",
  "ANTI",
  "COLUMNS",
  "COPY",
  "DESCRIBE",
  "EXCLUDE",
  "EXPORT",
  "FILTER",
  "GROUP BY ALL",
  "IMPORT",
  "LATERAL",
  "LIST",
  "MAP",
  "PIVOT",
  "PIVOT_LONGER",
  "PIVOT_WIDER",
  "POSITIONAL",
  "QUALIFY",
  "READ_CSV",
  "READ_JSON",
  "READ_PARQUET",
  "REPLACE",
  "SAMPLE",
  "SEMI",
  "SHOW",
  "STRUCT",
  "SUMMARIZE",
  "TABLESAMPLE",
  "UNION BY NAME",
  "UNPIVOT",
  "USING SAMPLE",
  "WINDOW",
  "TIMESTAMPTZ",
  "INTERVAL",
];

const SQLSERVER_SQL_KEYWORDS = [
  "TOP",
  "IDENTITY",
  "IDENTITY_INSERT",
  "UNIQUEIDENTIFIER",
  "INTEGER",
  "ROWVERSION",
  "HIERARCHYID",
  "SQL_VARIANT",
  "GEOMETRY",
  "GEOGRAPHY",
  "NVARCHAR",
  "DATETIME2",
  "DATETIMEOFFSET",
  "BIT",
  "GO",
  "MERGE",
  "OUTPUT",
  "TRY_CAST",
  "TRY_CONVERT",
  "OPENJSON",
  "JSON_VALUE",
  "JSON_QUERY",
  "NOCOUNT",
  "XACT_ABORT",
  "ANSI_NULLS",
  "ANSI_PADDING",
  "ANSI_WARNINGS",
  "ANSI_DEFAULTS",
  "ARITHABORT",
  "ARITHIGNORE",
  "QUOTED_IDENTIFIER",
  "IMPLICIT_TRANSACTIONS",
  "TRANSACTION ISOLATION LEVEL",
  "DATEFIRST",
  "DATEFORMAT",
  "DEADLOCK_PRIORITY",
  "LOCK_TIMEOUT",
  "ROWCOUNT",
  "TEXTSIZE",
  "STATISTICS IO",
  "STATISTICS TIME",
  "STATISTICS XML",
  "SHOWPLAN_ALL",
  "SHOWPLAN_TEXT",
  "SHOWPLAN_XML",
  // T-SQL statements and control flow. `DECLARE` in particular is what issue #9319 reported:
  // typing `decl` only offered `DECIMAL`, so scripting a batch had no completion at all.
  "DECLARE",
  "EXEC",
  "EXECUTE",
  "PRINT",
  "RETURN",
  "IF",
  "WHILE",
  "BREAK",
  "CONTINUE",
  "GOTO",
  "WAITFOR",
  "RAISERROR",
  "THROW",
  "TRY",
  "CATCH",
  "BEGIN TRY",
  "BEGIN CATCH",
  "BEGIN TRANSACTION",
  "COMMIT TRANSACTION",
  "ROLLBACK TRANSACTION",
  "SAVE TRANSACTION",
  "TRIGGER",
  "PROCEDURE",
  "FUNCTION",
  "RETURNS",
  "PIVOT",
  "UNPIVOT",
  "CROSS APPLY",
  "OUTER APPLY",
  "OPTION",
  "RECOMPILE",
  "MAXRECURSION",
  // Frequently used T-SQL functions and session/system values. Built-in functions with
  // parameter signatures (CONVERT, ISNULL, GETDATE, NEWID, STUFF, ...) are completed from
  // SQLSERVER_FUNCTION_SIGNATURES instead; buildKeywordItems filters keywords that already
  // have a signature, so they are not duplicated here. IIF has no SQL Server signature
  // entry and is therefore listed as a keyword.
  "IIF",
  "CHOOSE",
  "STRING_AGG",
  "OBJECT_ID",
  "SCOPE_IDENTITY",
  "IDENT_CURRENT",
  "SP_EXECUTESQL",
  "SYSTEM_USER",
  "SESSION_USER",
  "CURRENT_USER",
  "USER_NAME",
  "SCHEMA_NAME",
  "DATABASEPROPERTYEX",
  "XACT_STATE",
  "ERROR_MESSAGE",
  "ERROR_NUMBER",
  "ERROR_SEVERITY",
  "ERROR_STATE",
  "ERROR_LINE",
  "ERROR_PROCEDURE",
  "@@ERROR",
  "@@IDENTITY",
  "@@ROWCOUNT",
  "@@TRANCOUNT",
  "@@FETCH_STATUS",
  "@@SERVERNAME",
  "@@VERSION",
  "@@SPID",
];

function sqlDialectCompletionWords(...sources: Array<string | undefined>): string[] {
  return sources
    .flatMap((source) => (source ?? "").split(/\s+/))
    .filter((keyword) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(keyword))
    .map((keyword) => keyword.toUpperCase());
}

const ORACLE_SQL_TYPES = [
  "BFILE",
  "BINARY_DOUBLE",
  "BINARY_FLOAT",
  "BLOB",
  "CHAR",
  "CLOB",
  "DATE",
  "DEC",
  "DECIMAL",
  "DOUBLE PRECISION",
  "FLOAT",
  "INT",
  "INTEGER",
  "INTERVAL DAY TO SECOND",
  "INTERVAL YEAR TO MONTH",
  "LONG",
  "LONG RAW",
  "NCHAR",
  "NCLOB",
  "NUMBER",
  "NUMERIC",
  "NVARCHAR2",
  "RAW",
  "REAL",
  "ROWID",
  "SMALLINT",
  "TIMESTAMP",
  "TIMESTAMP WITH LOCAL TIME ZONE",
  "TIMESTAMP WITH TIME ZONE",
  "UROWID",
  "VARCHAR",
  "VARCHAR2",
  "XMLTYPE",
];

const ORACLE_SYSTEM_VALUE_NAMES = ["SYSDATE", "SYSTIMESTAMP", "CURRENT_DATE", "CURRENT_TIMESTAMP", "LOCALTIMESTAMP", "SESSIONTIMEZONE", "DBTIMEZONE", "USER", "UID"] as const;

const ORACLE_SYSTEM_VALUE_NAME_SET = new Set<string>(ORACLE_SYSTEM_VALUE_NAMES);
const ORACLE_PSEUDO_COLUMN_NAMES = new Set(["CONNECT_BY_ISCYCLE", "CONNECT_BY_ISLEAF", "LEVEL", "ORA_ROWSCN", "ROWID", "ROWNUM"]);

export function isOracleSystemValueName(name: string, databaseType?: DatabaseType): boolean {
  return isOracleLikeDatabase(databaseType) && ORACLE_SYSTEM_VALUE_NAME_SET.has(name.toUpperCase());
}

export function isOraclePseudoColumnName(name: string, databaseType?: DatabaseType): boolean {
  return isOracleLikeDatabase(databaseType) && ORACLE_PSEUDO_COLUMN_NAMES.has(name.toUpperCase());
}

const NON_ORACLE_COMPLETION_WORDS = new Set(["BIGSERIAL", "BOOLEAN", "ELSEIF", "LIMIT", "LOCALTIME", "SERIAL", "STRING", "TEXT", "TIME", "USE"]);

const ORACLE_SQL_KEYWORDS = Array.from(
  new Set([
    ...sqlDialectCompletionWords(PLSQL.spec.keywords).filter((keyword) => !NON_ORACLE_COMPLETION_WORDS.has(keyword)),
    ...ORACLE_SQL_TYPES,
    "BULK COLLECT",
    "CONNECT BY",
    "DATABASE LINK",
    "EXECUTE IMMEDIATE",
    "FLASHBACK",
    "FOR UPDATE",
    "MATERIALIZED VIEW",
    "MERGE",
    "ORDER SIBLINGS BY",
    "OR REPLACE",
    "PACKAGE BODY",
    "PURGE",
    "RETURNING INTO",
    "SEQUENCE",
    "START WITH",
    "TYPE BODY",
  ]),
);

const DATABASE_SQL_KEYWORDS: Partial<Record<DatabaseType, string[]>> = {
  mysql: MYSQL_SQL_KEYWORDS,
  postgres: POSTGRES_SQL_KEYWORDS,
  redshift: POSTGRES_SQL_KEYWORDS,
  gaussdb: POSTGRES_SQL_KEYWORDS,
  opengauss: POSTGRES_SQL_KEYWORDS,
  kingbase: POSTGRES_SQL_KEYWORDS,
  vastbase: POSTGRES_SQL_KEYWORDS,
  highgo: POSTGRES_SQL_KEYWORDS,
  uxdb: POSTGRES_SQL_KEYWORDS,
  sundb: POSTGRES_SQL_KEYWORDS,
  sqlite: SQLITE_SQL_KEYWORDS,
  rqlite: SQLITE_SQL_KEYWORDS,
  turso: SQLITE_SQL_KEYWORDS,
  "cloudflare-d1": SQLITE_SQL_KEYWORDS,
  sqlserver: SQLSERVER_SQL_KEYWORDS,
  spanner: SPANNER_SQL_KEYWORDS,
  oracle: ORACLE_SQL_KEYWORDS,
  "oceanbase-oracle": ORACLE_SQL_KEYWORDS,
  manticoresearch: MANTICORESEARCH_SQL_KEYWORDS,
  duckdb: ["COMMENT", ...DUCKDB_SQL_KEYWORDS],
  clickhouse: ["COMMENT", ...CLICKHOUSE_SQL_KEYWORDS],
  doris: ["COMMENT", "MATERIALIZED", "MATERIALIZED VIEW", "DISTRIBUTED BY HASH", "DUPLICATE KEY", "AGGREGATE KEY", "UNIQUE KEY", "PRIMARY KEY", "PROPERTIES", "PARTITION BY", "BUCKETS", "LATERAL VIEW", "EXPLODE", "ARRAY", "MAP", "STRUCT", "BITMAP", "HLL"],
  starrocks: ["COMMENT", "MATERIALIZED", "MATERIALIZED VIEW", "DISTRIBUTED BY HASH", "DUPLICATE KEY", "PROPERTIES", "PARTITION BY", "BUCKETS", "LATERAL VIEW"],
  dameng: ["COMMENT"],
  spark: ["COMMENT"],
  iotdb: ["COMMENT"],
  saphana: SAPHANA_SQL_KEYWORDS,
};

// Keywords that appear in nearly every SQL query — boosted so frequency beats length tie-breaking.
// E.g. typing "WH" should rank WHERE (high frequency) above WHEN (CASE-only).
const HIGH_FREQUENCY_KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "AND",
  "OR",
  "JOIN",
  "ON",
  "IN",
  "AS",
  "GROUP",
  "ORDER",
  "BY",
  "GROUP BY",
  "ORDER BY",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "CROSS",
  "FULL",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "NOT",
  "NULL",
  "IS",
  "LIKE",
  "DISTINCT",
  "HAVING",
  "LIMIT",
  "COUNT",
  "SUM",
  "AVG",
  "MAX",
  "MIN",
  "CASE",
  "UNION",
  "ALL",
  "ASC",
  "DESC",
  "BETWEEN",
  "EXISTS",
]);

// `apply` is intentionally absent: a bare `apply` is a perfectly valid table name
// (issue #13829); only CROSS/OUTER APPLY is the table-source operator — see isApplyOperatorTrigger.
const TABLE_TRIGGER_KEYWORDS = new Set(["from", "join", "straight_join", "update", "into", "table", "describe", "explain"]);
const EXCLUSIVE_TABLE_TRIGGER_KEYWORDS = new Set(["from", "join", "straight_join", "update", "into"]);
const JOIN_MODIFIERS = new Set(["left", "right", "inner", "outer", "cross", "full", "natural"]);
const JOIN_MODIFIER_KEYWORD_PHRASES = ["LEFT JOIN", "RIGHT JOIN", "INNER JOIN", "FULL JOIN", "CROSS JOIN", "NATURAL JOIN", "LEFT OUTER JOIN", "RIGHT OUTER JOIN", "FULL OUTER JOIN"];
const PAIRED_KEYWORD_PREFIXES_BY_FOLLOWING: Readonly<Record<string, ReadonlySet<string>>> = {
  JOIN: new Set(["CROSS", "INNER", "LEFT", "RIGHT", "OUTER", "FULL", "NATURAL"]),
  BY: new Set(["ORDER", "GROUP", "PARTITION"]),
  APPLY: new Set(["CROSS", "OUTER"]),
  KEY: new Set(["PRIMARY", "FOREIGN", "UNIQUE", "DUPLICATE"]),
  INTO: new Set(["INSERT"]),
  VIEW: new Set(["MATERIALIZED"]),
};

function isPairPrefixKeywordForFollowing(keyword: string, followingKeyword: string): boolean {
  return PAIRED_KEYWORD_PREFIXES_BY_FOLLOWING[followingKeyword.toUpperCase()]?.has(keyword.toUpperCase()) ?? false;
}

const MAX_TABLE_COMPLETION_ITEMS = 200;
// Bounds the ranked column candidate pool, in parity with the table cap. Prefix
// matching, ranking, dedupe/qualification and the per-table prefilter still run
// first, so the cap only trims the tail of an already-ranked list (issue #15129).
const MAX_COLUMN_COMPLETION_ITEMS = 200;
const EXACT_LABEL_MATCH_BOOST = 10000;
const EXACT_CUSTOM_SNIPPET_TRIGGER_BOOST = 40000;

function isTableTriggerKeyword(keyword: string, options: SqlSemanticBuildOptions): boolean {
  const dialectId = resolveSqlDialectId(options);
  return TABLE_TRIGGER_KEYWORDS.has(keyword) || (keyword === "desc" && (dialectId === "mysql" || dialectId === "doris"));
}

/** APPLY is only a table-source trigger as the CROSS/OUTER APPLY operator; a bare `apply`
 *  may be a table name and must keep clause keywords available (issue #13829). The gap
 *  between CROSS/OUTER and APPLY may hold comments, so the remainder is comment-masked
 *  before the prefix check (PR #13889 review follow-up). */
function isApplyOperatorTrigger(lastWord: string, beforeToken: string, databaseType?: DatabaseType, parameterOptions?: SqlBracedParameterOptions): boolean {
  if (lastWord !== "apply") return false;
  const withoutApply = beforeToken.slice(0, beforeToken.length - "apply".length);
  const masked = maskSqlLiteralsAndComments(withoutApply, databaseType, parameterOptions).trimEnd();
  return /(?:^|[\s(])(?:cross|outer)$/i.test(masked);
}

// Keywords that only make sense in DDL / statement-start contexts (not inside SELECT/INSERT/UPDATE/DELETE)
const DDL_ONLY_KEYWORDS = new Set([
  "CREATE",
  "ALTER",
  "DROP",
  "COMMENT",
  "TABLE",
  "VIEW",
  "INDEX",
  "COLUMN",
  "ADD",
  "CONSTRAINT",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "DEFAULT",
  "CHECK",
  "UNIQUE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "TRUNCATE",
  "EXPLAIN",
  "DESCRIBE",
  "SHOW",
  "SUMMARIZE",
  "PRAGMA",
  "COPY",
  "EXPORT",
  "IMPORT",
  "IF",
]);

// Data type keywords — only relevant in DDL (CREATE/ALTER TABLE)
const DATA_TYPE_KEYWORDS = new Set([
  "BIGINT",
  "BINARY",
  "BIT",
  "CHAR",
  "DATE",
  "DATETIME",
  "DATETIME2",
  "DATETIMEOFFSET",
  "DECIMAL",
  "FLOAT",
  "IMAGE",
  "INT",
  "INTEGER",
  "ROWVERSION",
  "HIERARCHYID",
  "SQL_VARIANT",
  "GEOMETRY",
  "GEOGRAPHY",
  "MONEY",
  "NCHAR",
  "NTEXT",
  "NUMERIC",
  "NVARCHAR",
  "REAL",
  "SMALLDATETIME",
  "SMALLINT",
  "MEDIUMINT",
  "SMALLMONEY",
  "TEXT",
  "TIME",
  "TIMESTAMP",
  "TIMESTAMPTZ",
  "TIMETZ",
  "INTERVAL",
  "INT2",
  "INT4",
  "INT8",
  "FLOAT4",
  "FLOAT8",
  "VARBIT",
  "DOUBLE PRECISION",
  "TINYINT",
  "UNIQUEIDENTIFIER",
  "VARBINARY",
  "VARCHAR",
  "XML",
  "JSON",
  "JSONB",
  "UUID",
  // Spanner and CockroachDB share these types. This set only classifies
  // candidates; the active dialect's keyword table controls availability.
  "STRING",
  "BYTES",
  "SERIAL",
  "BIGSERIAL",
  "SMALLSERIAL",
  "BYTEA",
  "BOOLEAN",
  "BOOL",
  "INET",
  "CIDR",
  "MACADDR",
  "MACADDR8",
  "TSVECTOR",
  "TSQUERY",
  "ENUM",
  "TINYTEXT",
  "MEDIUMTEXT",
  "LONGTEXT",
  "TINYBLOB",
  "MEDIUMBLOB",
  "LONGBLOB",
  "ALPHANUM",
  "SECONDDATE",
  "SMALLDECIMAL",
  "ST_GEOMETRY",
  "ST_POINT",
  ...ORACLE_SQL_TYPES,
]);

// Window functions that should use OVER() completion (with signature help metadata)
const WINDOW_FUNCTION_SIGNATURES = new Map<string, string[]>([
  ["ROW_NUMBER", []],
  ["RANK", []],
  ["DENSE_RANK", []],
  ["CUME_DIST", []],
  ["PERCENT_RANK", []],
  ["LAG", ["expr", "offset", "default"]],
  ["LEAD", ["expr", "offset", "default"]],
  ["FIRST_VALUE", ["expr"]],
  ["LAST_VALUE", ["expr"]],
  ["NTH_VALUE", ["expr", "n"]],
  ["NTILE", ["n"]],
]);
const WINDOW_FUNCTION_REQUIRED_PARAMS = new Map<string, string[]>([
  ["LAG", ["expr"]],
  ["LEAD", ["expr"]],
  ["FIRST_VALUE", ["expr"]],
  ["LAST_VALUE", ["expr"]],
  ["NTH_VALUE", ["expr", "n"]],
  ["NTILE", ["n"]],
]);
const WINDOW_FUNCTIONS = new Set(WINDOW_FUNCTION_SIGNATURES.keys());

function getFunctionDescriptions(t?: SqlCompletionTranslations): Map<string, string> {
  const d = t?.functionDescriptions ?? {};
  return new Map<string, string>([
    ["COUNT", d.COUNT || "Returns the number of rows"],
    ["SUM", d.SUM || "Returns the sum of a numeric column"],
    ["AVG", d.AVG || "Returns the average of a numeric column"],
    ["MIN", d.MIN || "Returns the minimum value"],
    ["MAX", d.MAX || "Returns the maximum value"],
    ["GROUP_CONCAT", d.GROUP_CONCAT || "Concatenates group values into a string"],
    ["STRING_AGG", d.STRING_AGG || "Concatenates strings in a group"],
    ["CONCAT", d.CONCAT || "Concatenates multiple strings"],
    ["CONCAT_WS", d.CONCAT_WS || "Concatenates strings with a separator"],
    ["SUBSTRING", d.SUBSTRING || "Extracts a substring"],
    ["REPLACE", d.REPLACE || "Replaces content in a string"],
    ["TRIM", d.TRIM || "Removes leading and trailing spaces"],
    ["UPPER", d.UPPER || "Converts to uppercase"],
    ["LOWER", d.LOWER || "Converts to lowercase"],
    ["LENGTH", d.LENGTH || "Returns string length"],
    ["REGEXP_REPLACE", d.REGEXP_REPLACE || "Replaces using a regular expression"],
    ["DATE_FORMAT", d.DATE_FORMAT || "Formats a date with a pattern"],
    ["DATEDIFF", d.DATEDIFF || "Calculates the difference between two dates"],
    ["DATE_ADD", d.DATE_ADD || "Adds to a date"],
    ["DATE_SUB", d.DATE_SUB || "Subtracts from a date"],
    ["EXTRACT", d.EXTRACT || "Extracts a part from a date"],
    ["NOW", d.NOW || "Returns the current date and time"],
    ["CURRENT_DATE", d.CURRENT_DATE || "Returns the current date"],
    ["CURRENT_TIME", d.CURRENT_TIME || "Returns the current time"],
    ["CURRENT_TIMESTAMP", d.CURRENT_TIMESTAMP || "Returns the current date and time"],
    ["CURDATE", d.CURDATE || "Returns the current date"],
    ["CURTIME", d.CURTIME || "Returns the current time"],
    ["LOCALTIME", d.LOCALTIME || "Returns the current local time"],
    ["LOCALTIMESTAMP", d.LOCALTIMESTAMP || "Returns the current local date and time"],
    ["UTC_DATE", d.UTC_DATE || "Returns the current UTC date"],
    ["UTC_TIME", d.UTC_TIME || "Returns the current UTC time"],
    ["UTC_TIMESTAMP", d.UTC_TIMESTAMP || "Returns the current UTC date and time"],
    ["SYSDATE", d.SYSDATE || "Returns the current date and time"],
    ["DATE", d.DATE || "Extracts the date part"],
    ["TIME", d.TIME || "Extracts the time part"],
    ["TIMESTAMPDIFF", d.TIMESTAMPDIFF || "Returns the difference between two datetimes"],
    ["YEAR", d.YEAR || "Extracts the year"],
    ["MONTH", d.MONTH || "Extracts the month"],
    ["DAY", d.DAY || "Extracts the day"],
    ["HOUR", d.HOUR || "Extracts the hour"],
    ["MINUTE", d.MINUTE || "Extracts the minute"],
    ["SECOND", d.SECOND || "Extracts the second"],
    ["DAYOFWEEK", d.DAYOFWEEK || "Returns the weekday index"],
    ["DAYOFYEAR", d.DAYOFYEAR || "Returns the day of year"],
    ["LAST_DAY", d.LAST_DAY || "Returns the last day of the month"],
    ["STR_TO_DATE", d.STR_TO_DATE || "Converts a string to a date"],
    ["IF", d.IF || "Returns a value based on a condition"],
    ["LEFT", d.LEFT || "Returns the leftmost characters"],
    ["RIGHT", d.RIGHT || "Returns the rightmost characters"],
    ["SUBSTRING_INDEX", d.SUBSTRING_INDEX || "Returns a substring before a delimiter count"],
    ["CHAR_LENGTH", d.CHAR_LENGTH || "Returns the character length"],
    ["INSTR", d.INSTR || "Returns the position of a substring"],
    ["LOCATE", d.LOCATE || "Returns the position of a substring"],
    ["LPAD", d.LPAD || "Left-pads a string to a length"],
    ["RPAD", d.RPAD || "Right-pads a string to a length"],
    ["FIND_IN_SET", d.FIND_IN_SET || "Returns the index in a comma-separated list"],
    ["RAND", d.RAND || "Returns a random floating-point value"],
    ["MD5", d.MD5 || "Returns the MD5 hash"],
    ["SHA1", d.SHA1 || "Returns the SHA1 hash"],
    ["SHA2", d.SHA2 || "Returns the SHA2 hash"],
    ["ROUND", d.ROUND || "Rounds to the specified precision"],
    ["FLOOR", d.FLOOR || "Rounds down"],
    ["CEIL", d.CEIL || "Rounds up"],
    ["ABS", d.ABS || "Returns the absolute value"],
    ["MOD", d.MOD || "Returns the remainder"],
    ["COALESCE", d.COALESCE || "Returns the first non-NULL argument"],
    ["IFNULL", d.IFNULL || "Returns an alternate value when NULL"],
    ["NULLIF", d.NULLIF || "Returns NULL when values are equal"],
    ["CAST", d.CAST || "Converts an expression to a specified type"],
    ["JSON_EXTRACT", d.JSON_EXTRACT || "Extracts a value from JSON"],
    ["JSON_VALUE", d.JSON_VALUE || "Extracts a scalar value from JSON"],
    ["JSON_OBJECT", d.JSON_OBJECT || "Creates a JSON object"],
    ["JSON_ARRAY", d.JSON_ARRAY || "Creates a JSON array"],
    ["TIMESTAMPADD", d.TIMESTAMPADD || "Adds an interval to a datetime"],
    ["DAYNAME", d.DAYNAME || "Returns the name of the weekday"],
    ["WEEKOFYEAR", d.WEEKOFYEAR || "Returns the calendar week of the date"],
    ["YEARWEEK", d.YEARWEEK || "Returns the year and week for a date"],
    ["TIME_TO_SEC", d.TIME_TO_SEC || "Converts a time value to seconds"],
    ["SEC_TO_TIME", d.SEC_TO_TIME || "Converts seconds to a time value"],
    ["CONVERT_TZ", d.CONVERT_TZ || "Converts a datetime from one timezone to another"],
    ["REGEXP_LIKE", d.REGEXP_LIKE || "Matches a string against a regular expression pattern"],
    ["REGEXP_SUBSTR", d.REGEXP_SUBSTR || "Returns a substring matching a regular expression pattern"],
    ["REGEXP_INSTR", d.REGEXP_INSTR || "Returns the starting index of a substring matching a pattern"],
  ]);
}

const SQL_FUNCTION_SIGNATURES = new Map<string, string[]>([
  // Aggregate
  ["COUNT", ["expression"]],
  ["SUM", ["expression"]],
  ["AVG", ["expression"]],
  ["MIN", ["expression"]],
  ["MAX", ["expression"]],
  ["GROUP_CONCAT", ["expression", "separator"]],
  ["STRING_AGG", ["expression", "separator"]],
  ["ARRAY_AGG", ["expression"]],
  // String
  ["CONCAT", ["value", "...values"]],
  ["CONCAT_WS", ["separator", "...values"]],
  ["SUBSTRING", ["string", "start", "length"]],
  ["SUBSTR", ["string", "start", "length"]],
  ["REPLACE", ["string", "old", "new"]],
  ["TRIM", ["string"]],
  ["LTRIM", ["string"]],
  ["RTRIM", ["string"]],
  ["UPPER", ["string"]],
  ["LOWER", ["string"]],
  ["LENGTH", ["string"]],
  ["LPAD", ["string", "length", "pad"]],
  ["RPAD", ["string", "length", "pad"]],
  ["INSTR", ["string", "substring"]],
  ["LOCATE", ["substring", "string"]],
  ["REVERSE", ["string"]],
  ["REPEAT", ["string", "count"]],
  ["SPACE", ["count"]],
  ["FORMAT", ["number", "decimals"]],
  ["REGEXP_REPLACE", ["string", "pattern", "replacement"]],
  ["REGEXP_SUBSTR", ["string", "pattern"]],
  ["SPLIT_PART", ["string", "delimiter", "part"]],
  // Date / Time
  ["DATE_FORMAT", ["date", "format"]],
  ["DATEDIFF", ["date1", "date2"]],
  ["TIMESTAMPDIFF", ["unit", "datetime_expr1", "datetime_expr2"]],
  ["DATE_ADD", ["date", "INTERVAL expr unit"]],
  ["DATE_SUB", ["date", "INTERVAL expr unit"]],
  ["EXTRACT", ["unit", "date"]],
  ["YEAR", ["date"]],
  ["MONTH", ["date"]],
  ["DAY", ["date"]],
  ["HOUR", ["datetime"]],
  ["MINUTE", ["datetime"]],
  ["SECOND", ["datetime"]],
  ["DAYOFWEEK", ["date"]],
  ["DAYOFYEAR", ["date"]],
  ["LAST_DAY", ["date"]],
  ["STR_TO_DATE", ["string", "format"]],
  ["NOW", []],
  ["CURDATE", []],
  ["CURTIME", []],
  // Numeric
  ["ROUND", ["number", "decimals"]],
  ["FLOOR", ["number"]],
  ["CEIL", ["number"]],
  ["CEILING", ["number"]],
  ["ABS", ["number"]],
  ["MOD", ["dividend", "divisor"]],
  ["POWER", ["base", "exponent"]],
  ["SQRT", ["number"]],
  ["SIGN", ["number"]],
  ["TRUNCATE", ["number", "decimals"]],
  ["RAND", []],
  // Conditional
  ["COALESCE", ["value", "...values"]],
  ["IFNULL", ["expression", "fallback"]],
  ["NULLIF", ["expression1", "expression2"]],
  ["CAST", ["expression AS type"]],
  ["CONVERT", ["expression", "type"]],
  ["GREATEST", ["...values"]],
  ["LEAST", ["...values"]],
  ["IIF", ["condition", "true_value", "false_value"]],
  // Hash / Crypto
  ["MD5", ["string"]],
  ["SHA1", ["string"]],
  ["SHA2", ["string", "bit_length"]],
  ["UUID", []],
  // JSON
  ["JSON_EXTRACT", ["json", "path"]],
  ["JSON_VALUE", ["json", "path"]],
  ["JSON_QUERY", ["json", "path"]],
  ["JSON_OBJECT", ["key", "value", "...pairs"]],
  ["JSON_ARRAY", ["...values"]],
  ["JSON_SET", ["json", "path", "value"]],
  ["JSON_REMOVE", ["json", "path"]],
  ["JSON_CONTAINS", ["json", "value"]],
  ["JSON_LENGTH", ["json"]],
  ["JSON_KEYS", ["json"]],
  ["JSON_TYPE", ["json"]],
  ["JSON_PRETTY", ["json"]],
  ["JSON_VALID", ["json"]],
  ["JSON_ARRAYAGG", ["expression"]],
  ["JSON_OBJECTAGG", ["key", "value"]],
]);

const MYSQL_FUNCTION_SIGNATURES = new Map<string, string[]>([
  ["AES_ENCRYPT", ["str", "key_str"]],
  ["AES_DECRYPT", ["crypt_str", "key_str"]],
  ["CONVERT", ["expression", "type"]],
  ["DATE_FORMAT", ["date", "format"]],
  ["FROM_UNIXTIME", ["unix_timestamp"]],
  ["UNIX_TIMESTAMP", []],
  ["VERSION", []],
  ["SYSDATE", []],
  ["CURRENT_DATE", []],
  ["CURRENT_TIME", []],
  ["CURRENT_TIMESTAMP", []],
  ["CURDATE", []],
  ["CURTIME", []],
  ["LOCALTIME", []],
  ["LOCALTIMESTAMP", []],
  ["UTC_DATE", []],
  ["UTC_TIME", []],
  ["UTC_TIMESTAMP", []],
  ["DATE", ["expression"]],
  ["TIME", ["expression"]],
  ["DATE_ADD", ["date", "INTERVAL expr unit"]],
  ["DATE_SUB", ["date", "INTERVAL expr unit"]],
  ["DATEDIFF", ["date1", "date2"]],
  ["TIMESTAMPDIFF", ["unit", "datetime_expr1", "datetime_expr2"]],
  ["TIMESTAMPADD", ["unit", "interval", "datetime_expr"]],
  ["EXTRACT", ["unit FROM date"]],
  ["YEAR", ["date"]],
  ["MONTH", ["date"]],
  ["DAY", ["date"]],
  ["HOUR", ["datetime"]],
  ["MINUTE", ["datetime"]],
  ["SECOND", ["datetime"]],
  ["DAYOFWEEK", ["date"]],
  ["DAYOFYEAR", ["date"]],
  ["LAST_DAY", ["date"]],
  ["STR_TO_DATE", ["string", "format"]],
  ["MONTHNAME", ["date"]],
  ["DAYOFMONTH", ["date"]],
  ["WEEKDAY", ["date"]],
  ["WEEK", ["date", "mode"]],
  ["QUARTER", ["date"]],
  ["ADDDATE", ["date", "days"]],
  ["SUBDATE", ["date", "days"]],
  ["ADDTIME", ["datetime", "time"]],
  ["SUBTIME", ["datetime", "time"]],
  ["TIMEDIFF", ["datetime1", "datetime2"]],
  ["FROM_DAYS", ["day_number"]],
  ["TO_DAYS", ["date"]],
  ["MAKEDATE", ["year", "day_of_year"]],
  ["MAKETIME", ["hour", "minute", "second"]],
  ["DAYNAME", ["date"]],
  ["WEEKOFYEAR", ["date"]],
  ["YEARWEEK", ["date"]],
  ["TIME_TO_SEC", ["time"]],
  ["SEC_TO_TIME", ["seconds"]],
  ["CONVERT_TZ", ["dt", "from_tz", "to_tz"]],
  ["PERIOD_ADD", ["period", "months"]],
  ["PERIOD_DIFF", ["period1", "period2"]],
  ["TO_SECONDS", ["expr"]],
  ["MICROSECOND", ["expr"]],
  ["TIME_FORMAT", ["time", "format"]],
  ["TIMESTAMP", ["expr", "expr2"]],
  ["GET_FORMAT", ["type", "format"]],
  ["IFNULL", ["expression", "fallback"]],
  ["ISNULL", ["expr"]],
  ["IF", ["condition", "true_value", "false_value"]],
  ["CONCAT_WS", ["separator", "...values"]],
  ["LEFT", ["string", "length"]],
  ["RIGHT", ["string", "length"]],
  ["SUBSTRING_INDEX", ["string", "delimiter", "count"]],
  ["CHAR_LENGTH", ["string"]],
  ["CHARACTER_LENGTH", ["string"]],
  ["BIT_LENGTH", ["string"]],
  ["OCTET_LENGTH", ["string"]],
  ["ASCII", ["str"]],
  ["CHAR", ["...codes"]],
  ["ORD", ["str"]],
  ["MID", ["str", "pos", "len"]],
  ["LCASE", ["str"]],
  ["UCASE", ["str"]],
  ["SPACE", ["n"]],
  ["FORMAT", ["x", "d"]],
  ["QUOTE", ["str"]],
  ["SOUNDEX", ["str"]],
  ["WEIGHT_STRING", ["str"]],
  ["EXPORT_SET", ["bits", "on", "off", "separator", "number_of_bits"]],
  ["TO_BASE64", ["str"]],
  ["FROM_BASE64", ["str"]],
  ["COMPRESS", ["string_to_compress"]],
  ["UNCOMPRESS", ["string_to_uncompress"]],
  ["INSTR", ["string", "substring"]],
  ["LOCATE", ["substring", "string"]],
  ["LPAD", ["string", "length", "pad"]],
  ["RPAD", ["string", "length", "pad"]],
  ["REVERSE", ["string"]],
  ["POSITION", ["substring", "string"]],
  ["REPEAT", ["string", "count"]],
  ["STRCMP", ["string1", "string2"]],
  ["FIND_IN_SET", ["string", "string_list"]],
  ["ELT", ["index", "string1", "...strings"]],
  ["FIELD", ["value", "value1", "...values"]],
  ["MAKE_SET", ["bits", "string1", "...strings"]],
  ["REGEXP_LIKE", ["expr", "pattern"]],
  ["REGEXP_REPLACE", ["expr", "pattern", "replacement"]],
  ["REGEXP_SUBSTR", ["expr", "pattern"]],
  ["REGEXP_INSTR", ["expr", "pattern"]],
  ["RAND", []],
  ["POW", ["base", "exponent"]],
  ["EXP", ["number"]],
  ["LN", ["number"]],
  ["LOG", ["base", "number"]],
  ["LOG10", ["number"]],
  ["LOG2", ["number"]],
  ["SIN", ["number"]],
  ["PI", []],
  ["COS", ["number"]],
  ["TAN", ["number"]],
  ["COT", ["number"]],
  ["ASIN", ["number"]],
  ["ACOS", ["number"]],
  ["ATAN", ["number"]],
  ["ATAN2", ["y", "x"]],
  ["DEGREES", ["radians"]],
  ["RADIANS", ["degrees"]],
  ["BIN", ["number"]],
  ["HEX", ["value"]],
  ["UNHEX", ["string"]],
  ["OCT", ["number"]],
  ["CONV", ["number", "from_base", "to_base"]],
  ["TRUNCATE", ["number", "decimals"]],
  ["CRC32", ["expr"]],
  ["MD5", ["string"]],
  ["SHA", ["string"]],
  ["SHA1", ["string"]],
  ["SHA2", ["string", "bit_length"]],
  ["RANDOM_BYTES", ["len"]],
  ["JSON_EXTRACT", ["json", "path"]],
  ["JSON_VALUE", ["json_doc", "path"]],
  ["JSON_UNQUOTE", ["json"]],
  ["JSON_OBJECT", ["key", "value", "...pairs"]],
  ["JSON_ARRAY", ["...values"]],
  ["JSON_ARRAY_APPEND", ["json_doc", "path", "val"]],
  ["JSON_ARRAY_INSERT", ["json_doc", "path", "val"]],
  ["JSON_ARRAYAGG", ["col_or_expr"]],
  ["JSON_OBJECTAGG", ["key", "value"]],
  ["JSON_SET", ["json", "path", "value", "...path_value_pairs"]],
  ["JSON_INSERT", ["json", "path", "value", "...path_value_pairs"]],
  ["JSON_REPLACE", ["json", "path", "value", "...path_value_pairs"]],
  ["JSON_REMOVE", ["json", "path", "...paths"]],
  ["JSON_CONTAINS", ["target", "candidate"]],
  ["JSON_CONTAINS_PATH", ["json_doc", "one_or_all", "path"]],
  ["JSON_DEPTH", ["json_doc"]],
  ["JSON_KEYS", ["json_doc", "path"]],
  ["JSON_LENGTH", ["json"]],
  ["JSON_MERGE_PATCH", ["json_doc1", "json_doc2"]],
  ["JSON_MERGE_PRESERVE", ["json_doc1", "json_doc2"]],
  ["JSON_OVERLAPS", ["json_doc1", "json_doc2"]],
  ["JSON_PRETTY", ["json_val"]],
  ["JSON_QUOTE", ["string"]],
  ["JSON_SCHEMA_VALID", ["schema", "document"]],
  ["JSON_SCHEMA_VALIDATION_REPORT", ["schema", "document"]],
  ["JSON_SEARCH", ["json_doc", "one_or_all", "search_str"]],
  ["JSON_STORAGE_FREE", ["json_val"]],
  ["JSON_STORAGE_SIZE", ["json_val"]],
  ["JSON_TYPE", ["json_val"]],
  ["JSON_VALID", ["val"]],
  ["ANY_VALUE", ["arg"]],
  ["GROUPING", ["...exprs"]],
  ["GROUP_CONCAT", ["expression"]],
  ["STD", ["expr"]],
  ["STDDEV", ["expr"]],
  ["STDDEV_POP", ["expr"]],
  ["STDDEV_SAMP", ["expr"]],
  ["VARIANCE", ["expr"]],
  ["VAR_POP", ["expr"]],
  ["VAR_SAMP", ["expr"]],
  ["BIT_AND", ["expr"]],
  ["BIT_OR", ["expr"]],
  ["BIT_XOR", ["expr"]],
  ["BIT_COUNT", ["n"]],
  ["PASSWORD", ["string"]],
  ["DATABASE", []],
  ["SCHEMA", []],
  ["USER", []],
  ["CURRENT_USER", []],
  ["SESSION_USER", []],
  ["SYSTEM_USER", []],
  ["CONNECTION_ID", []],
  ["COLLATION", ["string"]],
  ["FOUND_ROWS", []],
  ["ROW_COUNT", []],
  ["LAST_INSERT_ID", []],
  ["BENCHMARK", ["count", "expression"]],
  ["SLEEP", ["seconds"]],
  ["UUID", []],
  ["UUID_SHORT", []],
  ["UUID_TO_BIN", ["string_uuid", "swap_flag"]],
  ["BIN_TO_UUID", ["binary_uuid", "swap_flag"]],
  ["IS_UUID", ["string_uuid"]],
  ["INET_ATON", ["expr"]],
  ["INET_NTOA", ["expr"]],
  ["INET6_ATON", ["expr"]],
  ["INET6_NTOA", ["expr"]],
  ["GET_LOCK", ["str", "timeout"]],
  ["RELEASE_LOCK", ["str"]],
  ["IS_FREE_LOCK", ["str"]],
  ["FORMAT_BYTES", ["count"]],
  ["FORMAT_PICO_TIME", ["time_val"]],
  ["NOW", []],
]);

/** Keywords that may also exist as built-in functions; keep both completion entries. */
const DUAL_ROLE_SQL_KEYWORDS = new Set(["LEFT", "RIGHT", "IF", "EXISTS", "TRUNCATE", "REPEAT", "DATABASE", "SCHEMA", "USER", "CURRENT_USER"]);

const SQLITE_FUNCTION_SIGNATURES = new Map<string, string[]>([
  ["JSON_EXTRACT", ["json", "path"]],
  ["JSON_SET", ["json", "path", "value"]],
  ["STRFTIME", ["format", "time"]],
  ["IFNULL", ["expression", "fallback"]],
  ["NOW", []],
]);

const CLOUDFLARE_D1_FUNCTION_SIGNATURES = new Map(Array.from(SQLITE_FUNCTION_SIGNATURES.entries()).filter(([name]) => name !== "NOW"));

const SQLSERVER_FUNCTION_SIGNATURES = new Map<string, string[]>([
  ["CONVERT", ["type", "expression"]],
  ["TRY_CAST", ["expression AS type"]],
  ["TRY_CONVERT", ["type", "expression"]],
  ["JSON_VALUE", ["expression", "path"]],
  ["JSON_QUERY", ["expression", "path"]],
  ["NEWID", []],
  ["GETDATE", []],
  ["GETUTCDATE", []],
  ["SYSDATETIME", []],
  ["SYSUTCDATETIME", []],
  ["DATEADD", ["datepart", "number", "date"]],
  ["DATEDIFF", ["datepart", "startdate", "enddate"]],
  ["DATEPART", ["datepart", "date"]],
  ["DATENAME", ["datepart", "date"]],
  ["EOMONTH", ["start_date"]],
  ["CHARINDEX", ["substring", "string"]],
  ["PATINDEX", ["pattern", "string"]],
  ["LEN", ["string"]],
  ["STUFF", ["string", "start", "length", "replace"]],
  ["ISNULL", ["expression", "replacement"]],
]);

const SQLSERVER_DATEPART_FUNCTIONS = new Set(["DATEADD", "DATEDIFF", "DATEPART", "DATENAME"]);
const SQLSERVER_DATEPART_VALUES = ["year", "quarter", "month", "dayofyear", "day", "week", "weekday", "hour", "minute", "second", "millisecond", "microsecond", "nanosecond", "tzoffset", "iso_week"];

const MANTICORESEARCH_FUNCTION_SIGNATURES = new Map<string, string[]>([
  ["MATCH", ["query"]],
  ["BM25F", ["field=weight", "...fields"]],
  ["EXIST", ["attribute", "default"]],
  ["IDF", ["keyword"]],
  ["PACKEDFACTORS", []],
  ["QUERY", []],
  ["REMAP", ["expression", "from_values", "to_values"]],
  ["SNIPPET", ["field", "query"]],
  ["WEIGHT", []],
  ["ZONESPANLIST", []],
  ["BIGINT", ["expression"]],
  ["DOUBLE", ["expression"]],
  ["INTEGER", ["expression"]],
  ["SINT", ["expression"]],
  ["TO_STRING", ["expression"]],
  ["UINT", ["expression"]],
  ["UINT64", ["expression"]],
  ["GEODIST", ["lat1", "lon1", "lat2", "lon2"]],
  ["CONTAINS", ["polygon", "point"]],
  ["POLY2D", ["...points"]],
  ["CRC32", ["expression"]],
  ["FIBONACCI", ["number"]],
  ["KNN_DIST", []],
  ["NOW", []],
  ["DATE_FORMAT", ["timestamp", "format"]],
  ["DAY", ["timestamp"]],
  ["MONTH", ["timestamp"]],
  ["YEAR", ["timestamp"]],
  ["HOUR", ["timestamp"]],
  ["MINUTE", ["timestamp"]],
  ["SECOND", ["timestamp"]],
]);

// 同一 SQL 方言族的兼容库共享一张函数表（以及函数插入模板），避免为每个兼容库重复维护同一份数据
const MYSQL_COMPAT_FUNCTION_DATABASES = new Set<DatabaseType>(["mysql", "goldendb", "gbase"]);
const POSTGRES_COMPAT_FUNCTION_DATABASES = new Set<DatabaseType>(["postgres", "redshift", "kingbase", "highgo", "uxdb", "vastbase", "gaussdb", "opengauss", "sundb"]);
const ORACLE_COMPAT_FUNCTION_DATABASES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "dameng", "yashandb", "oscar", "xugu"]);
const HIVE_SPARK_COMPAT_FUNCTION_DATABASES = new Set<DatabaseType>(["hive", "spark", "databricks", "impala", "transwarp", "kyuubi", "argo"]);
const TRINO_COMPAT_FUNCTION_DATABASES = new Set<DatabaseType>(["trino", "prestosql"]);

/**
 * Apache Doris / StarRocks 有意兼容 MySQL 语法，因此以 MySQL 函数表作为基线，
 * 再叠加 Doris 函数。StarRocks 的专属签名优先于兼容目录。
 */
const DORIS_COMPAT_FUNCTION_SIGNATURES = new Map<string, string[]>([...MYSQL_FUNCTION_SIGNATURES, ...DORIS_FUNCTION_SIGNATURES]);

const DATABASE_FUNCTION_SIGNATURES: Partial<Record<DatabaseType, Map<string, string[]>>> = {
  sqlite: SQLITE_FUNCTION_SIGNATURES,
  rqlite: SQLITE_FUNCTION_SIGNATURES,
  turso: SQLITE_FUNCTION_SIGNATURES,
  "cloudflare-d1": CLOUDFLARE_D1_FUNCTION_SIGNATURES,
  sqlserver: SQLSERVER_FUNCTION_SIGNATURES,
  manticoresearch: MANTICORESEARCH_FUNCTION_SIGNATURES,
  doris: DORIS_COMPAT_FUNCTION_SIGNATURES,
  starrocks: new Map([...DORIS_COMPAT_FUNCTION_SIGNATURES, ...STARROCKS_FUNCTION_SIGNATURES]),
  duckdb: DUCKDB_FUNCTION_SIGNATURES,
  saphana: SAPHANA_FUNCTION_SIGNATURES,
};

// 方言族注册：MySQL 兼容库、PostgreSQL 兼容库、Oracle 兼容库、Hive/Spark 兼容库、Trino/Presto
for (const [databaseTypes, signatures] of [
  [MYSQL_COMPAT_FUNCTION_DATABASES, MYSQL_FUNCTION_SIGNATURES],
  [POSTGRES_COMPAT_FUNCTION_DATABASES, POSTGRES_FUNCTION_SIGNATURES],
  [ORACLE_COMPAT_FUNCTION_DATABASES, ORACLE_FUNCTION_SIGNATURES],
  [HIVE_SPARK_COMPAT_FUNCTION_DATABASES, HIVE_SPARK_FUNCTION_SIGNATURES],
  [TRINO_COMPAT_FUNCTION_DATABASES, TRINO_FUNCTION_SIGNATURES],
] as Array<[ReadonlySet<DatabaseType>, Map<string, string[]>]>) {
  for (const databaseType of databaseTypes) DATABASE_FUNCTION_SIGNATURES[databaseType] = signatures;
}

/**
 * 取当前方言的「函数插入模板」：EXTRACT / POSITION / LISTAGG / PERCENTILE_CONT 这类函数的参数
 * 不是逗号列表，必须按模板插入；模板与签名表同源于方言族。DuckDB 沿用 PG 风格语法，共用 PG 模板。
 * Doris 和 StarRocks 沿用 MySQL 模板，StarRocks 的数组条件函数使用自己的模板。
 */
function functionApplyTemplate(databaseType: DatabaseType | undefined, name: string): string | undefined {
  if (!databaseType) return undefined;
  if (databaseType === "saphana") return SAPHANA_FUNCTION_APPLY_TEMPLATES.get(name);
  if (ORACLE_COMPAT_FUNCTION_DATABASES.has(databaseType)) return ORACLE_FUNCTION_APPLY_TEMPLATES.get(name);
  if (databaseType === "duckdb" || POSTGRES_COMPAT_FUNCTION_DATABASES.has(databaseType)) return POSTGRES_FUNCTION_APPLY_TEMPLATES.get(name);
  if (HIVE_SPARK_COMPAT_FUNCTION_DATABASES.has(databaseType)) return HIVE_SPARK_FUNCTION_APPLY_TEMPLATES.get(name);
  if (TRINO_COMPAT_FUNCTION_DATABASES.has(databaseType)) return TRINO_FUNCTION_APPLY_TEMPLATES.get(name);
  if (databaseType === "starrocks") return STARROCKS_FUNCTION_APPLY_TEMPLATES.get(name) ?? MYSQL_FUNCTION_APPLY_TEMPLATES.get(name);
  if (MYSQL_COMPAT_FUNCTION_DATABASES.has(databaseType) || databaseType === "doris") return MYSQL_FUNCTION_APPLY_TEMPLATES.get(name);
  return undefined;
}

const MYSQL_FUNCTION_APPLY_TEMPLATES = new Map<string, string>([
  ["DATE_ADD", "DATE_ADD(${date}, INTERVAL ${expr} ${unit})"],
  ["DATE_SUB", "DATE_SUB(${date}, INTERVAL ${expr} ${unit})"],
  ["ADDDATE", "ADDDATE(${date}, INTERVAL ${expr} ${unit})"],
  ["SUBDATE", "SUBDATE(${date}, INTERVAL ${expr} ${unit})"],
  ["POSITION", "POSITION(${substring} IN ${string})"],
  ["EXTRACT", "EXTRACT(${unit} FROM ${date})"],
]);

const COMMON_SQL_FUNCTION_NAMES = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "CONCAT",
  "SUBSTRING",
  "SUBSTR",
  "REPLACE",
  "TRIM",
  "LTRIM",
  "RTRIM",
  "UPPER",
  "LOWER",
  "LENGTH",
  "EXTRACT",
  "ROUND",
  "FLOOR",
  "CEIL",
  "CEILING",
  "ABS",
  "MOD",
  "POWER",
  "SQRT",
  "SIGN",
  "COALESCE",
  "NULLIF",
  "CAST",
  "GREATEST",
  "LEAST",
]);

const SQL_ALIAS_RESERVED_WORDS = new Set([
  "all",
  "alter",
  "and",
  "any",
  "as",
  "asc",
  "begin",
  "between",
  "by",
  "case",
  "check",
  "commit",
  "constraint",
  "create",
  "cross",
  "default",
  "delete",
  "desc",
  "distinct",
  "drop",
  "else",
  "end",
  "except",
  "exists",
  "for",
  "foreign",
  "from",
  "full",
  "grant",
  "group",
  "having",
  "in",
  "index",
  "inner",
  "insert",
  "intersect",
  "into",
  "is",
  "join",
  "left",
  "like",
  "limit",
  "natural",
  "not",
  "null",
  "offset",
  "on",
  "or",
  "order",
  "outer",
  "primary",
  "references",
  "right",
  "rollback",
  "select",
  "set",
  "table",
  "then",
  "to",
  "truncate",
  "union",
  "unique",
  "update",
  "values",
  "view",
  "when",
  "where",
  "with",
]);

const SQL_ALIAS_KEYWORD_WORDS = new Set(sqlAliasKeywordWords(SQL_KEYWORDS.join(" "), StandardSQL.spec.keywords, MySQL.spec.keywords, MariaSQL.spec.keywords, PostgreSQL.spec.keywords, MSSQL.spec.keywords, SQLite.spec.keywords, PLSQL.spec.keywords, Cassandra.spec.keywords));

function sqlAliasKeywordWords(...sources: Array<string | undefined>): string[] {
  return sources
    .flatMap((source) => (source ?? "").split(/\s+/))
    .filter((keyword) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(keyword))
    .map((keyword) => keyword.toLowerCase());
}

export interface SqlCompletionTable {
  name: string;
  catalog?: string;
  database?: string;
  schema?: string;
  type?: SqlObjectNavigationType;
  /** Synonym resolution target; navigation and object actions use this identity. */
  target?: { schema?: string; name: string; type?: SqlObjectNavigationType };
  tableType?: string;
  detail?: string;
  applyName?: string;
  boost?: number;
  comment?: string | null;
}

export interface SqlCompletionObject {
  name: string;
  schema?: string;
  type: "procedure" | "function" | "trigger" | "package" | "sequence";
  parentSchema?: string;
  parentName?: string;
  dataType?: string;
  signature?: string;
  routineId?: string;
  comment?: string | null;
  applyName?: string;
  boost?: number;
}

export interface SqlCompletionColumn {
  name: string;
  table: string;
  sourceAlias?: string;
  sourceQualifierSql?: string;
  schema?: string;
  dataType?: string;
  displayDataType?: string;
  isPrimaryKey?: boolean;
  isNullable?: boolean;
  comment?: string | null;
}

export interface SqlCompletionForeignKey {
  name: string;
  column: string;
  ref_schema?: string | null;
  ref_table: string;
  ref_column: string;
}

export type SqlCompletionClosingQuote = '"' | "'" | "`" | "]";

export interface SqlCompletionItem {
  label: string;
  filterText?: string;
  type: "keyword" | "table" | "column" | "snippet" | "function" | "schema" | "variable" | "sequence" | "text";
  detail?: string;
  info?: string | ((completion: Completion) => CompletionInfo | Promise<CompletionInfo>);
  apply?: string;
  sqlServerExecProcedure?: { name: string; schema?: string };
  replaceClosingQuote?: SqlCompletionClosingQuote;
  boost: number;
  exactMatch?: boolean;
  dedupeKey?: string;
  replaceSelectWildcard?: true;
  /** Enables the query editor's checkbox-based batch insertion for this column. */
  batchSelectionMode?: "select" | "insert";
  /** Batch insertion can quote columns without changing single-column completion. */
  batchSelectionApply?: string;
  /** Qualifier to prepend to every batch-selected column after the first one. */
  batchSelectionQualifier?: string;
  /** Optional column comment for batch insertion documentation. */
  comment?: string;
}

export function shouldChainSqlCompletionAfterAccept(item: { type?: string; apply?: string }): boolean {
  return item.type === "schema" && item.apply?.endsWith(".") === true;
}

export type SqlKeywordCase = "preserve" | "upper" | "lower";

type SqlCompletionApplyDialect = "mysql" | "postgres" | "sqlserver" | "oracle" | "upper" | "clickhouse" | "elasticsearch";

// QueryEditor may use another dialect as a CodeMirror syntax fallback.
// Completion apply text must still follow the connected database's identifier
// folding and quoting rules.
const MYSQL_LIKE_IDENTIFIER_DATABASES = new Set<DatabaseType>(["mysql", "hive", "argo", "transwarp", "kyuubi", "impala", "spark", "databend", "tdengine", "access", "doris", "starrocks"]);
const POSTGRES_LIKE_IDENTIFIER_DATABASES = new Set<DatabaseType>(["postgres", "redshift", "gaussdb", "kingbase", "highgo", "uxdb", "vastbase", "kwdb", "opengauss"]);
export const ORACLE_COMPAT_IDENTIFIER_DATABASES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "yashandb", "oscar", "xugu"]);
const UPPER_FOLDING_IDENTIFIER_DATABASES = new Set<DatabaseType>(["dameng", "db2", "snowflake"]);

function sqlCompletionApplyDialect(databaseType: DatabaseType | undefined, fallback: "mysql" | "postgres" | "sqlserver" | undefined): SqlCompletionApplyDialect | undefined {
  if (!databaseType) return fallback;
  if (databaseType === "clickhouse" || databaseType === "elasticsearch") return databaseType;
  if (MYSQL_LIKE_IDENTIFIER_DATABASES.has(databaseType)) return "mysql";
  if (POSTGRES_LIKE_IDENTIFIER_DATABASES.has(databaseType)) return "postgres";
  if (ORACLE_COMPAT_IDENTIFIER_DATABASES.has(databaseType)) return "oracle";
  if (UPPER_FOLDING_IDENTIFIER_DATABASES.has(databaseType)) return "upper";
  if (databaseType === "sqlserver") return "sqlserver";
  return fallback;
}

export type SqlCompletionStarSource = Pick<SqlCompletionReferencedTable, "name" | "nameQuoted" | "database" | "schema" | "schemaQuoted" | "columns" | "columnAliases">;

export interface SqlCompletionCteProjection {
  /** Named/unnamed outputs, physical stars, or an upstream projection in SELECT order. */
  parts: Array<string | undefined | SqlCompletionStarSource | SqlCompletionCteProjection>;
  aliases?: string[];
}

export interface SqlCompletionReferencedTable {
  name: string;
  /** Set when the reference is a WITH CTE rather than a physical table. */
  kind?: "cte";
  nameQuoted?: boolean;
  database?: string;
  schema?: string;
  schemaQuoted?: boolean;
  /** Physical PostgreSQL relation name, including SQL identifier folding. */
  metadataName?: string;
  /** Exact PostgreSQL catalog schema, or null for an unresolved same-name JOIN side. */
  metadataSchema?: string | null;
  alias?: string;
  aliasSql?: string;
  columns?: string[];
  columnAliases?: string[];
  /** Physical sources to load for this projection, including stars in upstream CTEs. */
  starSources?: SqlCompletionStarSource[];
  cteProjection?: SqlCompletionCteProjection;
}

export type SqlStatementKind = "select" | "insert" | "update" | "delete" | "create" | "alter" | "drop" | "unknown";

export type SqlCompletionContextKind = "table" | "schema" | "catalog" | "routine" | "column" | "alias_column" | "insert_target" | "update_target" | "exec" | "join" | "keyword";

export interface SqlCompletionContext {
  prefix: string;
  prefixQuoted?: boolean;
  replacementRange?: { start: number; end: number };
  preferredValueKeywords?: string[];
  localVariables?: string[];
  qualifier?: string;
  qualifierParts?: string[];
  qualifierQuoted?: boolean[];
  suggestTables: boolean;
  suggestColumns: boolean;
  suggestKeywords: boolean;
  suggestRoutines: boolean;
  suggestJoinConditions: boolean;
  joinContinuation?: JoinContinuation;
  updateContinuation?: UpdateContinuation;
  exclusiveTableSuggestions: boolean;
  exclusiveColumnSuggestions: boolean;
  exclusiveRoutineSuggestions: boolean;
  prioritizeSelectAliases: boolean;
  selectAliases: string[];
  referencedTables: SqlCompletionReferencedTable[];
  /** References resolved within the cursor query block, including correlated ancestors. */
  referencedTablesScoped?: boolean;
  insertTable?: string;
  insertDatabase?: string;
  insertSchema?: string;
  insertTableQuoted?: boolean;
  insertSchemaQuoted?: boolean;
  statementKind: SqlStatementKind;
  /** Whether the active query block at the cursor is a SELECT query (including embedded SELECTs). */
  inSelectQuery?: boolean;
  tableTriggerWord?: string;
  isGroupBy: boolean;
  isEmptyGroupBy: boolean;
  nonAggregatedSelectColumns: string[];
  comparisonLeftColumn?: string;
  mysqlWherePredicateStart?: boolean;
  onStar: boolean;
  selectListColumnContext: boolean;
  selectListWildcardAfterCursor?: boolean;
  preferredKeywords: string[];
  updateTarget?: { table: string; schema?: string };
  /** Whether the cursor sits on the assignment target (LHS) of an UPDATE SET clause. */
  updateSetTargetColumn?: boolean;
  deleteTarget?: { table: string; schema?: string };
  oracleTableFunctionContext?: boolean;
  autoAliasTableCompletions: boolean;
  /** The table position being completed is a DML target, where a generated alias can be rejected by the server. */
  tableCompletionTargetAliasUnsafe?: boolean;
  tableAliasAfterCursor?: boolean;
  suppressSqlServerTableAliasCompletion?: boolean;
  showCreateTableTarget?: "table" | "complete";
  openingParenAfterCursor: boolean;
  followingKeyword?: string;
  contextKind: SqlCompletionContextKind;
  dataTypeContext: boolean;
  /** The cursor follows a complete FROM/JOIN table reference, where the next word is an alias or a clause keyword. */
  afterTableReference?: boolean;
  /** The cursor follows a complete `JOIN … ON` predicate, where a clause keyword is the next expected word. */
  afterJoinCondition?: boolean;
  /** The cursor follows a complete WHERE/HAVING condition expression, where a clause keyword is expected next. */
  afterConditionExpression?: boolean;
}

const SQL_COMPLETION_CLOSING_QUOTES: Readonly<Record<string, SqlCompletionClosingQuote>> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "[": "]",
};

/**
 * CodeMirror runs its own matcher over each candidate label against the
 * document text between the completion result's `from` and the cursor. For a
 * bare identifier that text is exactly the typed prefix, but a
 * quoted-identifier completion has to replace the span *including* its opening
 * quote, so `from` sits on the quote and the text reads `` `test_ `` /`"test_"`/
 * `[test_`. No identifier label starts with a quote character, so CodeMirror
 * drops every option and the menu stays empty even though the provider found
 * matches (#12008).
 *
 * The provider already filtered and ranked candidates by the unquoted prefix,
 * so return that prefix when the only difference is the surrounding quote, and
 * let the caller bypass CodeMirror's matcher with its own match ranges.
 * Returns `undefined` when the text is a plain prefix CodeMirror can match.
 */
export function quotedCompletionFilterPrefix(query: string, prefix: string): string | undefined {
  if (!query || !prefix || query === prefix) return undefined;
  const closing = SQL_COMPLETION_CLOSING_QUOTES[query[0] ?? ""];
  if (!closing) return undefined;
  const quotedByClosingQuote = query.length > 1 && query.endsWith(closing);
  const inner = quotedByClosingQuote ? query.slice(1, -1) : query.slice(1);
  return inner === prefix ? prefix : undefined;
}

const SELECT_WILDCARD_FOLLOWING_CLAUSES = new Set(["except", "fetch", "for", "from", "group", "having", "intersect", "into", "limit", "offset", "order", "qualify", "union", "where", "window"]);
const SELECT_PROJECTION_MODIFIERS = new Set(["all", "distinct", "distinctrow"]);

function isStandaloneSelectWildcard(sql: string, cursor: number, selectListColumnContext: boolean, statementKind: SqlStatementKind, dialectId?: string, parameterOptions?: SqlBracedParameterOptions): boolean {
  if (!selectListColumnContext || statementKind !== "select" || sql[cursor] !== "*") return false;

  const tokens = tokenizeSqlSemantic(sql, dialectId, { parameterOptions }).filter((token) => token.kind !== "comment");
  const starIndex = tokens.findIndex((token) => token.span.start === cursor && token.text === "*");
  if (starIndex < 0) return false;

  const star = tokens[starIndex]!;
  let previousIndex = starIndex - 1;
  while (previousIndex >= 0 && tokens[previousIndex]!.depth === star.depth && tokens[previousIndex]!.kind === "word" && SELECT_PROJECTION_MODIFIERS.has(tokens[previousIndex]!.normalized)) previousIndex--;
  const previous = tokens[previousIndex];
  const startsProjection = previous?.depth === star.depth && (previous.normalized === "select" || previous.text === ",");
  if (!startsProjection) return false;

  const next = tokens.slice(starIndex + 1).find((token) => token.depth <= star.depth);
  if (!next) return true;
  if (next.depth !== star.depth) return false;
  return next.text === "," || next.text === ";" || (next.kind === "word" && SELECT_WILDCARD_FOLLOWING_CLAUSES.has(next.normalized));
}

export function prepareSqlCompletionReplacement(sql: string, cursor: number, context: Pick<SqlCompletionContext, "prefix" | "qualifier" | "replacementRange" | "selectListWildcardAfterCursor" | "joinContinuation">, items: SqlCompletionItem[]): { from: number; items: SqlCompletionItem[] } {
  const range = context.replacementRange;
  const rangeWidth = range ? cursor - range.start : -1;
  // Semantic and legacy parsers can disagree about a multi-line prefix. Never let
  // an oversized span replace text before the prefix at the cursor.
  const quotedPrefix = range && rangeWidth === context.prefix.length + 1 && !!SQL_COMPLETION_CLOSING_QUOTES[sql[range.start] ?? ""];
  const rangeMatchesPrefix = rangeWidth === context.prefix.length || quotedPrefix;
  const from = range && range.start >= 0 && range.start <= cursor && range.end === cursor && rangeMatchesPrefix ? range.start : cursor - context.prefix.length;
  const closingQuote = from < cursor ? SQL_COMPLETION_CLOSING_QUOTES[sql[from] ?? ""] : undefined;
  const replaceClosingQuote = sql[cursor] === closingQuote ? closingQuote : undefined;
  const replaceSelectWildcard = from === cursor && context.selectListWildcardAfterCursor === true;
  // A zero-width CodeMirror snippet without fields leaves the caret before
  // the inserted SQL. JOIN conditions are literal SQL, including any braces
  // in quoted identifiers, and typing should resume after the condition.
  if (context.joinContinuation) {
    items = items.map((item) => (item.type === "snippet" && item.apply ? { ...item, apply: item.apply.replace(/[{}]/g, "\\$&") + "${0}" } : item));
  }
  if (!closingQuote && !replaceSelectWildcard) return { from, items };
  return {
    from,
    items: items.map((item) => {
      let prepared = item;
      const apply = item.apply ?? item.label;
      if (closingQuote && (item.type === "column" || item.sqlServerExecProcedure) && !(apply.startsWith(sql[from] ?? "") && apply.endsWith(closingQuote)) && (context.qualifier || !apply.includes("."))) {
        const escaped = apply.replaceAll(closingQuote, closingQuote + closingQuote);
        prepared = { ...prepared, apply: `${sql[from]}${escaped}${closingQuote}` };
        // An explicitly typed quote takes precedence over generated batch quoting.
        if (item.batchSelectionApply !== undefined) prepared.batchSelectionApply = prepared.apply;
      }
      if (replaceClosingQuote && !prepared.replaceClosingQuote) prepared = { ...prepared, replaceClosingQuote };
      return replaceSelectWildcard && !prepared.replaceSelectWildcard ? { ...prepared, replaceSelectWildcard: true } : prepared;
    }),
  };
}

export interface PostgresSequenceLiteralCompletionContext {
  from: number;
  prefix: string;
  schema?: string;
  schemaQuoted: boolean;
  nameQuoted: boolean;
  nameQuoteClosed: boolean;
}

export interface SqlFunctionSignatureHelpOverload {
  signature: string;
  parameterGroups: string[][];
  activeGroup: number;
  activeParameter: number;
}

export interface SqlFunctionSignatureHelp {
  name: string;
  overloads: SqlFunctionSignatureHelpOverload[];
  activeOverload: number;
  /** Legacy single-overload fields retained for non-ClickHouse callers. */
  signature?: string;
  activeParameter?: number;
  parameters?: string[];
}

export interface SqlCompletionTranslations {
  nullValue: string;
  isNull: string;
  isNotNull: string;
  stringLiteral: string;
  numericLiteral: string;
  booleanValue: string;
  starExpansionColumns: string;
  tableAlias: string;
  functionDescriptions: Record<string, string>;
}

export interface SqlCompletionCatalog {
  name: string;
  detail?: string;
}

export interface SqlCompletionProviderInput {
  tables: SqlCompletionTable[];
  objects?: SqlCompletionObject[];
  columnsByTable: Map<string, SqlCompletionColumn[]>;
  foreignKeysByTable?: Map<string, SqlCompletionForeignKey[]>;
  schemas?: string[];
  catalogs?: readonly (string | SqlCompletionCatalog)[];
  translations?: SqlCompletionTranslations;
  snippets?: SqlSnippet[];
  dialect?: "mysql" | "postgres" | "sqlserver";
  databaseType?: DatabaseType;
  driverProfile?: string;
  currentSchema?: string;
  keywordCase?: SqlKeywordCase;
  functionCase?: SqlKeywordCase;
  identifierCase?: SqlKeywordCase;
  autoAliasTables?: boolean;
  preferredTableAlias?: string;
  qualifyColumnCompletions?: boolean;
  tableCompletionSchemaQualification?: SqlTableCompletionSchemaQualification;
  quoteIdentifiers?: boolean;
  functionCompletionIncludeParams?: boolean;
  sequenceCompletionEnabled?: boolean;
  snippetSingleLine?: boolean;
  completionMatchMode?: SqlCompletionMatchMode;
}

export function buildSqlCompletionItems(
  sql: string,
  cursor: number,
  input: {
    tables: SqlCompletionTable[];
    objects?: SqlCompletionObject[];
    columnsByTable: Map<string, SqlCompletionColumn[]>;
    foreignKeysByTable?: Map<string, SqlCompletionForeignKey[]>;
    schemas?: string[];
    catalogs?: readonly (string | SqlCompletionCatalog)[];
    translations?: SqlCompletionTranslations;
    snippets?: SqlSnippet[];
    dialect?: "mysql" | "postgres" | "sqlserver";
    databaseType?: DatabaseType;
    driverProfile?: string;
    currentSchema?: string;
    keywordCase?: SqlKeywordCase;
    functionCase?: SqlKeywordCase;
    identifierCase?: SqlKeywordCase;
    autoAliasTables?: boolean;
    preferredTableAlias?: string;
    qualifyColumnCompletions?: boolean;
    tableCompletionSchemaQualification?: SqlTableCompletionSchemaQualification;
    quoteIdentifiers?: boolean;
    functionCompletionIncludeParams?: boolean;
    sequenceCompletionEnabled?: boolean;
    snippetSingleLine?: boolean;
    completionMatchMode?: SqlCompletionMatchMode;
    parameterOptions?: SqlBracedParameterOptions;
  },
): SqlCompletionItem[] {
  if (isSqlCompletionSuppressedContext(sql, cursor, input)) return [];
  const context = getSqlCompletionContext(sql, cursor, input);
  return buildSqlCompletionItemsFromContext(context, input);
}

export function buildSqlCompletionItemsFromContext(context: SqlCompletionContext, input: SqlCompletionProviderInput): SqlCompletionItem[] {
  if (input.databaseType === "postgres") {
    const qualifiedNames = new Set(context.referencedTables.filter((table) => table.schema).map(postgresCompletionTableName));
    const referencedTables = context.referencedTables.map((table) => {
      if (table.columns || table.kind === "cte") return table;
      // A synchronous request can have one resolved JOIN side and one pending
      // search_path lookup. Never lend the pending alias the other side's columns.
      const metadataName = postgresCompletionTableName(table);
      const metadataSchema = postgresCompletionSchema(table, input.currentSchema) ?? input.columnsByTable.get(postgresCompletionCacheKey(table))?.[0]?.schema;
      return { ...table, metadataName, metadataSchema: metadataSchema ?? (qualifiedNames.has(metadataName) ? null : undefined) };
    });
    context = { ...context, referencedTables };
  }
  return new SqlCompletionProvider(context, input).build();
}

function expandCteProjection(projection: SqlCompletionCteProjection, table: SqlCompletionReferencedTable, input: SqlCompletionProviderInput, hasScopedFallback: boolean): Array<SqlCompletionColumn | undefined> | undefined {
  const columns: Array<SqlCompletionColumn | undefined> = [];
  const output = (name: string) => ({ name, table: table.name, schema: table.schema });
  for (const part of projection.parts) {
    if (typeof part !== "object") {
      columns.push(part === undefined ? undefined : output(part));
    } else if ("parts" in part) {
      const nested = expandCteProjection(part, table, input, hasScopedFallback);
      if (!nested) return undefined;
      for (const column of nested) columns.push(column);
    } else {
      const source = columnsForReferencedTable(part, input.columnsByTable, input.currentSchema, input.databaseType);
      if (source.length) {
        for (const column of source) columns.push({ ...column, ...output(column.name) });
      } else if (part.columns?.length) {
        for (const name of part.columns) columns.push(output(name));
      } else if (hasScopedFallback) {
        // The scoped parser keeps only names whose positions are certain at unknown widths.
        return undefined;
      } else {
        // Keep an unresolved star's slot so an alias never renames the following expression.
        columns.push(undefined);
      }
    }
  }
  projection.aliases?.forEach((name, index) => {
    columns[index] = { ...columns[index], ...output(name) };
  });
  return columns;
}

// A self-join may give each reference to the same CTE its own column list.
function cteColumnsKey(table: SqlCompletionReferencedTable): string {
  return table.kind === "cte" && table.alias && (table.cteProjection || table.columns?.length) ? `cte:${JSON.stringify([table.name, table.alias])}` : table.name;
}

function ensureReferencedTableColumns(input: SqlCompletionProviderInput, context: SqlCompletionContext): Map<string, SqlCompletionColumn[]> {
  let map = input.columnsByTable;
  for (const table of context.referencedTables) {
    if (!table.cteProjection && (!table.columns?.length || (table.kind !== "cte" && map.has(table.name)))) continue;
    // The editor can already have populated the CTE key with its explicit list.
    // Replace that partial result after expansion; never append the original names.
    // Correlation aliases apply to the full output, including duplicates and
    // unresolved slots. Materialize them before prefix filtering or deduplication.
    const projection = table.cteProjection && table.columnAliases?.length ? { parts: [table.cteProjection], aliases: table.columnAliases } : table.cteProjection;
    const expanded = projection && expandCteProjection(projection, table, input, !!context.referencedTablesScoped && !!table.columns?.length);
    const cached = input.columnsByTable.get(table.name);
    const columns = expanded?.filter((column): column is SqlCompletionColumn => !!column) ?? (table.columns ?? []).map((name, index) => (cached?.[index]?.name === name ? cached[index] : { name, table: table.name, schema: table.schema }));
    if (map === input.columnsByTable) map = new Map(input.columnsByTable);
    map.set(cteColumnsKey(table), uniqueColumnsByName(columns));
  }
  return map;
}

class SqlCompletionProvider {
  private readonly items: SqlCompletionItem[] = [];
  private readonly t?: SqlCompletionTranslations;
  private readonly dialect?: SqlCompletionApplyDialect;
  // Keep identifier folding semantics even when generated identifier quotes are
  // disabled. Quoting and folding are independent database behaviors.
  private readonly identifierDialect?: SqlCompletionApplyDialect;
  private readonly databaseType?: DatabaseType;
  private readonly columnsByTable: Map<string, SqlCompletionColumn[]>;
  private readonly matchMode: SqlCompletionMatchMode;

  constructor(
    private readonly context: SqlCompletionContext,
    private readonly input: SqlCompletionProviderInput,
  ) {
    this.t = input.translations;
    const dialect = sqlCompletionApplyDialect(input.databaseType, input.dialect);
    this.identifierDialect = dialect;
    // "Quote identifiers in generated SQL" off: Oracle-like and upper-folding (Dameng, DB2)
    // completions insert bare names instead of quoting mixed-case ones.
    this.dialect = input.quoteIdentifiers === false && (dialect === "oracle" || dialect === "upper") ? undefined : dialect;
    this.databaseType = input.databaseType;
    this.columnsByTable = ensureReferencedTableColumns(input, context);
    this.matchMode = input.completionMatchMode ?? "fuzzy";
  }

  build(): SqlCompletionItem[] {
    const { context } = this;
    if (context.suppressSqlServerTableAliasCompletion || context.showCreateTableTarget === "complete") return [];
    if (context.joinContinuation && context.joinContinuation !== "condition") {
      const on = applySqlKeywordCase("ON", this.input.keywordCase);
      const conditions = buildJoinConditionItems(context, this.columnsByTable, this.input, this.dialect);
      const aliases = context.joinContinuation === "table" && supportsTableAliases(this.databaseType) ? buildAliasItems(context, this.matchMode) : [];
      const results = dedupeAndSort([...conditions, ...aliases], context);
      results.push({ label: on, type: "keyword", apply: on, boost: 1000, exactMatch: context.joinContinuation === "on" });
      return results;
    }
    if (context.updateContinuation) {
      const { includeSet, column, comparisons } = context.updateContinuation;
      const predicate = comparisons.join(keywordJoiner(this.input.keywordCase));
      const set = includeSet ? applySqlKeywordCase("SET", this.input.keywordCase) + " " : "";
      const where = applySqlKeywordCase("WHERE", this.input.keywordCase);
      const template = (value: string) => `${set}${column} = ${value} ${where} ${predicate}`;
      this.items.push({ label: template("…"), apply: template("${1}"), type: "snippet", detail: "WHERE from previous SELECT", boost: 7200 });
    }
    const pendingJoinKeyword = isPendingJoinKeywordContext(context);
    const completionTables = [
      ...this.input.tables.map((table) => {
        const metadata = driverProfileCompletionTableMetadata(this.input.driverProfile, table.name);
        if (!metadata) return table;
        return {
          ...table,
          detail: table.detail ?? metadata.detail,
          boost: (table.boost ?? 0) + (metadata.boost ?? 0),
        };
      }),
      ...driverProfileCompletionTables(this.input.driverProfile, context),
    ];

    if (this.databaseType === "mongodb") {
      return dedupeAndSort(buildMongoCompletionItemsFromContext({ mode: "root", prefix: context.prefix, from: 0 }).map(mongoCompletionItemToSqlCompletionItem), context);
    }

    const snippets = this.databaseType === "manticoresearch" ? [...(this.input.snippets ?? DEFAULT_SQL_SNIPPETS), ...MANTICORESEARCH_SQL_SNIPPETS] : (this.input.snippets ?? DEFAULT_SQL_SNIPPETS);
    const customSnippetItems = buildSnippetItems(
      context.prefix,
      snippets.filter((snippet) => !shouldFormatBuiltinSnippet(snippet)),
      this.input.keywordCase,
      this.databaseType,
      this.matchMode,
    );
    if (context.preferredValueKeywords?.length) {
      return dedupeAndSort([...customSnippetItems, ...buildPreferredKeywordItems(context.prefix, context.preferredValueKeywords, this.input.keywordCase, this.matchMode)], context);
    }

    const preferReferencedColumns = hasMatchingReferencedColumnPrefix(context, this.columnsByTable, this.matchMode);
    if (!context.dataTypeContext && !context.showCreateTableTarget) {
      this.items.push(...customSnippetItems);
    }
    this.items.push(...buildLocalVariableItems(context, this.matchMode));
    if (!pendingJoinKeyword && !context.exclusiveTableSuggestions && !context.exclusiveColumnSuggestions && !context.exclusiveRoutineSuggestions) {
      if (!preferReferencedColumns && !context.dataTypeContext) {
        this.items.push(...buildSnippetItems(context.prefix, snippets.filter(shouldFormatBuiltinSnippet), this.input.keywordCase, this.databaseType, this.matchMode, this.input.snippetSingleLine));
      }
      if ((!preferReferencedColumns && !context.dataTypeContext) || context.suggestRoutines) {
        const functionItems = context.dataTypeContext
          ? []
          : buildFunctionSnippetItems(context.prefix, getFunctionDescriptions(this.t), this.databaseType, context.openingParenAfterCursor, this.input.keywordCase, this.input.functionCase, this.input.functionCompletionIncludeParams, this.input.driverProfile, this.matchMode);
        this.items.push(...(preferReferencedColumns ? functionItems.filter((item) => item.label.toLowerCase().startsWith(context.prefix.toLowerCase())) : functionItems));
        if (isOracleLikeDatabase(this.databaseType)) {
          this.items.push(...buildOracleSystemValueItems(context.prefix, this.input.keywordCase, this.matchMode));
        }
      }
    }

    if (this.databaseType === "manticoresearch" && context.exclusiveRoutineSuggestions) {
      this.items.push(
        ...buildSnippetItems(
          context.prefix,
          MANTICORESEARCH_SQL_SNIPPETS.filter((snippet) => snippet.id === "builtin-manticore-call-pq"),
          this.input.keywordCase,
          this.databaseType,
          this.matchMode,
        ),
      );
    }

    if (context.preferredKeywords.length > 0) {
      this.items.push(...buildPreferredKeywordItems(context.prefix, context.preferredKeywords, this.input.keywordCase, this.matchMode));
    }

    const suppressAliasesForUpdateSetLhs = !!context.updateSetTargetColumn && requiresUnqualifiedUpdateSetTargetColumns(this.databaseType, this.dialect);
    if (!pendingJoinKeyword && !suppressAliasesForUpdateSetLhs && context.suggestColumns && !context.qualifier && !context.insertTable && context.prefix) {
      this.items.push(...buildReferencedAliasItems(context, this.t, this.matchMode));
    }

    if (!context.exclusiveTableSuggestions && !context.exclusiveColumnSuggestions && !context.exclusiveRoutineSuggestions && context.prioritizeSelectAliases) {
      const selectAliasItems = buildSelectAliasItems(context, this.matchMode);
      this.items.push(...selectAliasItems);
      if (context.isEmptyGroupBy && !context.prefix) {
        const allSelectAliasesItem = buildGroupByAllSelectAliasItem(context, selectAliasItems, this.columnsByTable, this.dialect, this.matchMode, this.input.qualifyColumnCompletions, this.input.autoAliasTables);
        if (allSelectAliasesItem) this.items.push(allSelectAliasesItem);
      }
    }

    if (!context.exclusiveTableSuggestions && !context.exclusiveColumnSuggestions && !context.exclusiveRoutineSuggestions && context.isGroupBy && context.nonAggregatedSelectColumns.length > 0) {
      this.items.push(...buildNonAggregatedColumnItems(context, this.columnsByTable, this.dialect, this.matchMode, this.input.qualifyColumnCompletions, this.input.autoAliasTables));
    }

    if (!context.exclusiveTableSuggestions && !context.exclusiveColumnSuggestions && !context.exclusiveRoutineSuggestions && context.suggestJoinConditions) {
      this.items.push(...buildJoinConditionItems(context, this.columnsByTable, this.input, this.dialect));
    }

    if (context.suggestKeywords && !context.exclusiveRoutineSuggestions && !pendingJoinKeyword) {
      this.items.push(...buildJoinModifierKeywordItems(context.prefix, this.input.keywordCase, context.followingKeyword, this.matchMode, isTableReferenceClauseKeywordContext(context)));
      this.items.push(...buildKeywordItems(context.prefix, context, this.databaseType, this.input.keywordCase, this.input.driverProfile, this.matchMode));
    } else if (shouldOfferKeywordPrefixContinuations(context, pendingJoinKeyword)) {
      this.items.push(...buildKeywordPrefixContinuationItems(context.prefix, context, this.databaseType, this.input.keywordCase, this.input.driverProfile, this.matchMode));
    }

    if (!context.exclusiveTableSuggestions && context.suggestColumns) {
      this.items.push(...buildColumnItems(context, this.columnsByTable, this.dialect, this.databaseType, this.input.quoteIdentifiers, this.matchMode, this.input.qualifyColumnCompletions, this.input.autoAliasTables, this.input.foreignKeysByTable, this.input.currentSchema));
      this.items.push(...buildSelectAllColumnItems(context, this.columnsByTable, this.t, this.dialect, this.databaseType, this.input.quoteIdentifiers, this.matchMode));
      this.items.push(...buildInsertAllColumnItems(context, this.columnsByTable, this.databaseType, this.t, this.dialect, this.input.keywordCase, this.matchMode, this.input.currentSchema));
      if ((this.input.sequenceCompletionEnabled ?? true) && (isOracleLikeDatabase(this.databaseType) || isSequenceCompletionDatabase(this.databaseType)) && context.qualifier && !completionQualifierIsReferencedTable(context)) {
        const profileObjects = driverProfileCompletionObjects(this.input.driverProfile, context);
        const allObjects = [...(this.input.objects ?? []), ...profileObjects];
        const hasKnownSequence = allObjects.some((object) => sequenceMatchesQualifier(object, context));
        const nextValMatches = matchesPrefix("NEXTVAL", context.prefix, this.matchMode);
        const currValMatches = matchesPrefix("CURRVAL", context.prefix, this.matchMode);
        if ((hasKnownSequence && (nextValMatches || currValMatches)) || (!completionQualifierIsKnownTableOrSchema(context, completionTables, this.input.schemas) && (nextValMatches || currValMatches))) {
          this.items.push(...buildOracleSequencePseudoColumnItems(context.prefix, this.input.keywordCase, hasKnownSequence, this.matchMode));
        }
      }
    }

    const emptyTableNameCompletion = !context.prefix && (context.suggestTables || context.exclusiveTableSuggestions);
    if (!pendingJoinKeyword && !emptyTableNameCompletion && !context.qualifier && !context.tableAliasAfterCursor && context.referencedTables.length > 0 && !context.suggestColumns && !context.insertTable && supportsTableAliases(this.databaseType)) {
      this.items.push(...buildAliasItems(context, this.matchMode));
    }

    if (!context.exclusiveColumnSuggestions && context.suggestTables) {
      const autoAliasTables = !!this.input.autoAliasTables && context.autoAliasTableCompletions && !context.tableCompletionTargetAliasUnsafe && supportsTableAliases(this.databaseType);
      const schemaQualification = normalizeSqlTableCompletionSchemaQualification(this.input.tableCompletionSchemaQualification);
      const preferredAlias = normalizePreferredTableAlias(this.input.preferredTableAlias);
      const existingAliases = new Set(context.referencedTables.map((ref) => (ref.alias || (preferredAlias ? ref.name : "")).toLowerCase()).filter((alias): alias is string => !!alias));
      const tableAlias = autoAliasTables ? (name: string) => generateTableCompletionAlias(name, existingAliases, preferredAlias) : undefined;
      this.items.push(...buildForeignKeyRelatedTableItems(context, completionTables, this.input.foreignKeysByTable, this.dialect, tableAlias, this.databaseType, this.input.currentSchema, schemaQualification, this.input.identifierCase, this.identifierDialect, this.matchMode));
      this.items.push(...buildReferencedTableItems(context, completionTables, this.dialect, this.input.identifierCase, this.identifierDialect, this.matchMode));
      this.items.push(...buildTableItems(context, completionTables, this.dialect, tableAlias, this.databaseType, this.input.currentSchema, schemaQualification, this.input.identifierCase, this.identifierDialect, this.matchMode));
      if (this.databaseType === "clickhouse") {
        this.items.push(...buildClickHouseFunctionItems(context.prefix, context.openingParenAfterCursor, "table", this.input.functionCompletionIncludeParams, this.matchMode));
      }
      // SQL Server table-valued functions are relation sources used directly in
      // FROM/JOIN (`FROM dbo.Split(@csv)`), so they belong in the table
      // candidate set alongside tables and views (#13131). The completion
      // assistant reports the return kind through dataType: IF/TF/FT functions
      // come back as "table" while scalar FN/FS functions carry their return
      // type name, so only the "table" kind is admitted here and unknown
      // categories stay conservative (#13394 review). Scalar functions remain
      // in the routine context only.
      if (this.databaseType === "sqlserver") {
        // Scope the candidates the way the regular tables arrive: a typed
        // schema qualifier narrows to that schema, otherwise the current one
        // applies. Without this the raw object list leaks TVFs from other
        // schemas into `FROM dbo.` (t8y2/dbx#13394 review).
        const qualifierSchema = context.qualifierParts?.[context.qualifierParts.length - 1] ?? context.qualifier?.split(".").filter(Boolean).pop();
        const scope = qualifierSchema ?? this.input.currentSchema;
        const tableValuedFunctionObjects = (this.input.objects ?? []).filter((object) => object.type === "function" && object.dataType?.trim().toLowerCase() === "table" && (!scope || !object.schema || normalizeIdentifierPart(scope) === normalizeIdentifierPart(object.schema)));
        const tableValuedFunctions = tableValuedFunctionObjects.map((object) => ({ name: object.name, schema: object.schema, type: "function" as const, detail: object.signature ?? "FUNCTION" }));
        // Within one schema a function name is unique, so the signature lookup
        // by name cannot cross schemas once the scope above is applied.
        const signaturesByLabel = new Map(tableValuedFunctionObjects.map((object) => [object.name.toLowerCase(), object.signature]));
        const tableItems = buildTableItems(context, tableValuedFunctions, this.dialect, undefined, this.databaseType, this.input.currentSchema, schemaQualification, this.input.identifierCase, this.identifierDialect);
        // A table-valued function must be invoked as a call: even without a
        // signature the insert is `Name()`, never the bare name
        // (t8y2/dbx#13394 review).
        this.items.push(
          ...tableItems.map((item) => ({
            ...item,
            apply: buildRoutineApply(item.apply || item.label, signaturesByLabel.get(item.label.toLowerCase()), this.input.functionCompletionIncludeParams),
          })),
        );
      }
      if (isOracleLikeDatabase(this.databaseType)) {
        this.items.push(...buildOracleTableFunctionItems(context.prefix, this.input.keywordCase, this.input.functionCase, this.input.functionCompletionIncludeParams, this.matchMode));
      } else if (supportsJsonTableFunction(this.databaseType) && context.inSelectQuery && !context.qualifier && !context.showCreateTableTarget) {
        this.items.push(...buildJsonTableFunctionItems(context.prefix, context.openingParenAfterCursor, this.input.keywordCase, this.input.functionCase, this.input.functionCompletionIncludeParams, this.matchMode));
      }
      if (!context.showCreateTableTarget && !context.qualifier && this.input.catalogs && this.input.catalogs.length > 0) {
        this.items.push(...buildCatalogItems(context.prefix, this.input.catalogs, this.dialect, this.matchMode));
      }
      if (!context.showCreateTableTarget && this.input.schemas && this.input.schemas.length > 0) {
        this.items.push(...buildSchemaItems(context.prefix, this.input.schemas, this.dialect, this.matchMode));
      }
    }

    if (context.suggestRoutines || context.exclusiveRoutineSuggestions || context.oracleTableFunctionContext) {
      const profileObjects = driverProfileCompletionObjects(this.input.driverProfile, context);
      this.items.push(...buildObjectItems(context, [...(this.input.objects ?? []), ...profileObjects], this.dialect, this.databaseType, this.input.currentSchema, this.input.functionCompletionIncludeParams, this.input.sequenceCompletionEnabled ?? true, this.matchMode));
    }

    if (context.comparisonLeftColumn && context.suggestKeywords) {
      this.items.push(...buildComparisonValueItems(context, this.columnsByTable, this.t, this.input.keywordCase, this.matchMode));
    }

    if (context.onStar) {
      const starItem = buildStarExpansionItem(context, this.columnsByTable, this.t, this.dialect, this.databaseType, {
        autoAliasTables: this.input.autoAliasTables,
        qualifyColumnCompletions: this.input.qualifyColumnCompletions,
        quoteIdentifiers: this.input.quoteIdentifiers,
      });
      if (starItem) this.items.push(starItem);
    }

    if (context.prefix) {
      const demoteFunctionsForClause = isClauseKeywordExpectedContext(context) && !context.exclusiveRoutineSuggestions;
      for (const item of this.items) {
        if (demoteFunctionsForClause && item.type === "function") {
          item.boost -= TABLE_REFERENCE_FUNCTION_PENALTY;
          continue;
        }
        // Alias snippets reuse the prefix as a label while applying alias SQL, so they are not exact name matches.
        const isAliasSnippet = item.type === "snippet" && item.apply === formatAliasCompletionApply(item.label);
        const isExactLabelMatch = !isAliasSnippet && item.label.toLowerCase() === context.prefix.toLowerCase();
        const isExactFilterTextMatch = item.filterText?.toLowerCase() === context.prefix.toLowerCase();
        const isExactCommentMatch = item.comment?.toLowerCase() === context.prefix.toLowerCase();
        if (isExactLabelMatch || isExactFilterTextMatch || isExactCommentMatch) {
          item.exactMatch = true;
          item.boost += EXACT_LABEL_MATCH_BOOST;
        }
      }
    }

    return dedupeAndSort(this.items, context);
  }
}

export function shouldAutoOpenSqlCompletion(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}, precomputedContext?: SqlCompletionContext): boolean {
  if (getPostgresSequenceLiteralCompletionContext(sql, cursor, options.databaseType)) return true;
  if (isSqlCompletionSuppressedContext(sql, cursor, options)) return false;
  const previousChar = sql[cursor - 1];
  if (!previousChar) return false;
  // Whitespace typed directly in front of an existing token (re-indenting a select
  // list, spacing out "a,b") is layout, not a request for a new token; accepting a
  // suggestion there would glue it onto that token (dbx#14144).
  if (/\s/.test(previousChar) && /[\w$@`"[\p{Script=Han}]/u.test(sql[cursor] ?? "")) return false;
  // Statement-bounded prefix: every probe below is anchored at the cursor and
  // only looks back within the current statement. Slicing the whole prefix (and
  // the literal-masking scans inside the modifier/expression helpers) made each
  // completion trigger O(document) on large scripts.
  const statementSpan = sqlCompletionStatementSpan(sql, cursor, options);
  const beforeCursor = sql.slice(statementSpan.start, cursor);
  if (/\bon\s+$/i.test(beforeCursor)) return true;
  if (isAfterJoinModifierContext(beforeCursor, options.databaseType, options.parameterOptions)) return true;
  if (/\bcall\s+(?:[A-Za-z_][\w$]*\.)?$/i.test(beforeCursor)) return true;
  const context = precomputedContext ?? getSqlCompletionContext(sql, cursor, options);
  if (context.suppressSqlServerTableAliasCompletion || context.showCreateTableTarget === "complete") return false;
  if (context.joinContinuation || context.updateContinuation) return true;
  if (previousChar === "(" && (context.insertTable || context.preferredValueKeywords?.length)) return true;
  if (previousChar === "," && context.exclusiveTableSuggestions && /^\s*(?:[;)]|$)/.test(sql.slice(cursor, statementSpan.end))) return true;
  if (/[,;()[\]]/.test(previousChar)) return false;
  if (context.exclusiveTableSuggestions || context.exclusiveRoutineSuggestions || context.suggestTables) {
    return true;
  }
  if (context.exclusiveColumnSuggestions || shouldAutoOpenColumnCompletion(context, beforeCursor, beforeCursor.length, options.databaseType, options.parameterOptions)) return true;
  if (context.dataTypeContext) return true;
  return /[A-Za-z_$@.\p{Script=Han}]/u.test(previousChar);
}

const WHITESPACE_PROJECTION_BOUNDARIES = new Set(["from", "where", "group", "order", "having", "limit", "union", "intersect", "except", "join", "on", "set", "values", "returning", "into", "window"]);

/**
 * SQL positions where a whitespace-only edit requests completion. Keep the
 * check token-based so ordinary formatting spaces stay free of schema work.
 */
export function sqlWhitespaceCompletionContext(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}): "select-list" | "update-set" | "show-create-table" | "from" | "where" | "join-condition" | "update-target" | null {
  const safeCursor = Math.max(0, Math.min(cursor, sql.length));
  if (!/\s/.test(sql[safeCursor - 1] ?? "")) return null;
  if (isSqlIdentifierStart(sql[safeCursor]) || /[`"[]/.test(sql[safeCursor] ?? "")) return null;
  if (isSqlCompletionSuppressedContext(sql, safeCursor, options)) return null;
  const dialectId = resolveSqlDialectId(options);
  const whitespaceWindow = options.cursorSyntax?.cursor === safeCursor ? options.cursorSyntax.whitespaceWindow : undefined;
  const window = whitespaceWindow ?? resolveSqlStatementWindow(sql, safeCursor - 1, options.editorState, dialectId, options.parameterOptions);
  const windowSql = sql.slice(window.from, window.to);
  const statementPrefix = sql.slice(window.from, safeCursor);
  if (showCreateTableTarget(statementPrefix, statementPrefix.length, options) === "table") return "show-create-table";
  const tokens = tokenizeSqlSemantic(windowSql, dialectId, {
    mysqlDashCommentRequiresWhitespace: !!options.databaseType && MYSQL_DASH_COMMENT_DIALECTS.has(options.databaseType),
    // Backslash escaping is a database-type trait, not a dialect-id one (Doris/StarRocks/ClickHouse do not resolve to "mysql");
    // the dialect fallback only preserves the no-databaseType default.
    mysqlBackslashEscape: (!!options.databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(options.databaseType)) || dialectId === "mysql",
    parameterOptions: options.parameterOptions,
  }).filter((token) => token.kind !== "comment" && token.span.end <= safeCursor - window.from);
  if (tokens.length === 0) return null;
  if (tokens[tokens.length - 1]!.kind === "string") return null;

  interface WhitespaceScope {
    kind: "root" | "paren" | "case";
    update: boolean;
    select: boolean;
    delete: boolean;
    from: boolean;
    set: boolean;
    boundary: boolean;
    last: SqlSemanticToken | null;
  }
  const scopes: WhitespaceScope[] = [{ kind: "root", update: false, select: false, delete: false, from: false, set: false, boundary: false, last: null }];
  let active = scopes[0]!;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const normalized = token.normalized;
    if (token.text === "(" || token.text === "\uFF08") {
      scopes.push({ kind: "paren", update: false, select: false, delete: false, from: false, set: false, boundary: false, last: null });
      active = scopes[scopes.length - 1]!;
      continue;
    }
    if (token.text === ")" || token.text === "\uFF09") {
      if (scopes.length > 1) scopes.pop();
      active = scopes[scopes.length - 1]!;
      active.last = { ...token, text: ")", normalized: ")" };
      continue;
    }
    if (normalized === "case") {
      scopes.push({ kind: "case", update: false, select: false, delete: false, from: false, set: false, boundary: false, last: token });
      active = scopes[scopes.length - 1]!;
      continue;
    }
    if (normalized === "end" && active.kind === "case") {
      scopes.pop();
      active = scopes[scopes.length - 1]!;
      active.last = { ...token, text: "END", normalized: "END" };
      continue;
    }
    if (active.kind === "case") {
      active.last = token;
      continue;
    }
    const clauseWord = token.kind === "word";
    if (clauseWord && normalized === "from" && active.last?.normalized !== "distinct") {
      active.from = true;
      active.boundary = true;
    } else if (clauseWord && normalized === "delete") {
      active.delete = true;
    } else if (normalized === "update") {
      active.update = true;
      active.boundary = false;
    } else if (normalized === "select") {
      active.select = true;
      active.boundary = false;
    } else if (normalized === "set") {
      active.set = true;
      active.boundary = false;
    } else if (WHITESPACE_PROJECTION_BOUNDARIES.has(normalized)) {
      // ClickHouse's `SELECT * EXCEPT (col)` is a wildcard modifier, not a set operation.
      const clickhouseWildcardExcept = normalized === "except" && dialectId === "clickhouse" && tokens[index + 1]?.text === "(";
      if (!clickhouseWildcardExcept) active.boundary = true;
    }
    active.last = token;
  }

  const last = active.last;
  if (!last) return null;

  const lastWord = last.kind === "word" ? last.normalized : "";
  const previousWord = tokens[tokens.length - 2]?.normalized;
  const nextTable = lastWord === "join" || lastWord === "straight_join" || (last.text === "," && isInTableListContext(statementPrefix, options.databaseType, options.parameterOptions));
  const afterFrom = active.from && (active.select || active.delete || active.update) && ((lastWord === "from" && previousWord !== "distinct") || nextTable);
  const afterWhere = lastWord === "where" && ((active.from && (active.select || active.delete)) || active.update);
  if (afterFrom || afterWhere) {
    // A space inserted inside a gap before an existing token is a layout edit.
    let next = safeCursor;
    while (sql[next] === " " || sql[next] === "\t") next++;
    if (isSqlIdentifierStart(sql[next]) || /[`"[]/.test(sql[next] ?? "")) return null;
    return afterFrom ? "from" : "where";
  }
  if (safeCursor >= window.to || /^\s*(?:;|$)/.test(sql.slice(safeCursor, window.to))) {
    if (active.from && active.select && joinContinuation(tokens, true)) return "join-condition";
    if (active.update && !active.set && updateContinuation(sql, window.from + tokens[0]!.span.start, tokens, options)) return "update-target";
  }
  if (active.boundary) return null;

  if (active.update && active.set) {
    if (last.normalized === "set" || last.text === ",") return "update-set";
  }
  if (active.select) {
    if (lastWord === "select" || lastWord === "distinct" || lastWord === "all" || last.text === ",") return "select-list";
  }
  return null;
}

function shouldAutoOpenColumnCompletion(context: SqlCompletionContext, sql: string, cursor: number, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  if (!context.suggestColumns || context.referencedTables.length === 0) return false;
  if (context.prefix.length > 0) return true;
  if (context.selectListColumnContext) return true;
  return isColumnCompletionExpressionStart(sql.slice(0, cursor), databaseType, parameterOptions);
}

function isColumnCompletionExpressionStart(beforeCursor: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeCursor, databaseType, parameterOptions).trimEnd();
  if (!cleaned) return false;
  return /(?:\b(?:where|on|having|and|or|not|is|like|in|between|by|returning)\b|[,(])$/i.test(cleaned);
}

export function isSqlCompletionSuppressedContext(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}): boolean {
  const context = getSqlLexicalContext(sql, cursor, options);
  return context.inLineComment || context.inBlockComment || context.inStringLiteral;
}

/**
 * Resolves the statement window backing a boundary-sensitive lookup, preferring CodeMirror's own
 * incrementally-parsed syntax tree (see sqlSyntaxTreeWindow.ts) when the caller has a live,
 * plausibly-matching `EditorState`, and falling back to the bounded heuristic scanner in
 * insertValueHints.ts otherwise -- e.g. pure-string test/utility callers, or a live editor whose
 * background parse hasn't caught up to `cursor` yet. The tree path never blocks and is never worse
 * than the scanner; see sqlSyntaxTreeWindow.ts's doc comment for the one known, disclosed gap
 * (dollar-quoted bodies, guarded rather than silently trusted).
 */
export function getPostgresSequenceLiteralCompletionContext(sql: string, cursor: number, databaseType?: DatabaseType): PostgresSequenceLiteralCompletionContext | null {
  if (databaseType !== "postgres") return null;
  const position = Math.max(0, Math.min(cursor, sql.length));
  const literalStart = activeSingleQuotedLiteralStart(sql, position);
  if (literalStart == null) return null;

  const beforeLiteral = sql.slice(0, literalStart);
  if (!isPostgresSequenceFunctionCall(beforeLiteral)) return null;

  const rawLiteral = sql.slice(literalStart + 1, position);
  const parsed = parsePostgresRegclassPrefix(rawLiteral);
  if (!parsed) return null;
  return {
    from: literalStart + 1 + parsed.nameStart,
    prefix: parsed.name,
    schema: parsed.schema,
    schemaQuoted: parsed.schemaQuoted,
    nameQuoted: parsed.nameQuoted,
    nameQuoteClosed: parsed.nameQuoteClosed,
  };
}

export function buildPostgresSequenceLiteralCompletionItems(context: PostgresSequenceLiteralCompletionContext, objects: SqlCompletionObject[], matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return objects
    .filter((object) => object.type === "sequence")
    .filter((object) => {
      if (context.schema) {
        if (!object.schema) return false;
        const schemaMatches = context.schemaQuoted ? object.schema === context.schema : object.schema.toLowerCase() === context.schema.toLowerCase();
        if (!schemaMatches) return false;
      }
      return context.nameQuoted ? object.name.startsWith(context.prefix) : matchesPrefix(object.name, context.prefix, matchMode);
    })
    .map((object) => {
      const identifier = context.nameQuoted ? `${escapePostgresSequenceLiteralQuotedIdentifier(object.name)}"` : escapePostgresSequenceLiteralIdentifier(quoteSqlIdentifier(object.name, "postgres"));
      return {
        label: object.name,
        filterText: context.nameQuoted ? identifier.slice(0, -1) : escapePostgresSequenceLiteralIdentifier(object.name),
        type: "sequence" as const,
        detail: object.schema ? `sequence in ${object.schema}` : "sequence",
        info: object.comment?.trim() || undefined,
        apply: identifier,
        replaceClosingQuote: context.nameQuoted && !context.nameQuoteClosed ? ('"' as const) : undefined,
        boost: computeBoost(object.name, context.prefix, matchMode) + 1_200,
      };
    })
    .sort(compareCompletionItems)
    .slice(0, MAX_TABLE_COMPLETION_ITEMS);
}

function escapePostgresSequenceLiteralIdentifier(value: string): string {
  return value.replaceAll("'", "''");
}

function escapePostgresSequenceLiteralQuotedIdentifier(value: string): string {
  return escapePostgresSequenceLiteralIdentifier(value.replaceAll('"', '""'));
}

function isPostgresSequenceFunctionCall(beforeLiteral: string): boolean {
  const call = /(?:nextval|currval|setval)\s*\(\s*$/i.exec(beforeLiteral);
  if (!call) return false;

  const beforeFunction = beforeLiteral.slice(0, call.index);
  const beforeFunctionTrimmed = beforeFunction.trimEnd();
  if (!beforeFunctionTrimmed.endsWith(".")) {
    return !beforeFunction || /\s$/.test(beforeFunction) || !/[\w$."`]$/.test(beforeFunction);
  }

  const beforeDot = beforeFunctionTrimmed.slice(0, -1).trimEnd();
  const qualifier = /(?:"((?:""|[^"])*)"|([A-Za-z_][\w$]*))$/.exec(beforeDot);
  if (!qualifier) return false;
  const quotedQualifier = qualifier[1];
  const qualifierName = (quotedQualifier ?? qualifier[2] ?? "").replaceAll('""', '"');
  if (quotedQualifier != null ? qualifierName !== "pg_catalog" : qualifierName.toLowerCase() !== "pg_catalog") return false;
  const beforeQualifier = beforeDot.slice(0, qualifier.index);
  return !beforeQualifier || /\s$/.test(beforeQualifier) || !/[\w$."`]$/.test(beforeQualifier);
}

function activeSingleQuotedLiteralStart(sql: string, cursor: number): number | null {
  let literalStart: number | null = null;
  let dollarQuoteDelimiter: string | null = null;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let index = 0; index < cursor; index += 1) {
    const char = sql[index] ?? "";
    const next = sql[index + 1] ?? "";
    if (dollarQuoteDelimiter) {
      if (sql.startsWith(dollarQuoteDelimiter, index)) {
        index += dollarQuoteDelimiter.length - 1;
        dollarQuoteDelimiter = null;
      }
      continue;
    }
    if (inLineComment) {
      if (char === "\n" || char === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        index++;
      }
      continue;
    }
    if (literalStart != null) {
      if (char === "'" && next === "'") {
        index++;
      } else if (char === "'") {
        literalStart = null;
      }
      continue;
    }
    if (inDoubleQuote) {
      if (char === '"' && next === '"') index++;
      else if (char === '"') inDoubleQuote = false;
      continue;
    }
    if (char === "-" && next === "-") {
      inLineComment = true;
      index++;
    } else if (char === "/" && next === "*") {
      inBlockComment = true;
      index++;
    } else if (char === '"') {
      inDoubleQuote = true;
    } else if (char === "$") {
      const delimiter = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(index, cursor))?.[0];
      if (delimiter) {
        dollarQuoteDelimiter = delimiter;
        index += delimiter.length - 1;
      }
    } else if (char === "'") {
      literalStart = index;
    }
  }
  return literalStart;
}

function parsePostgresRegclassPrefix(raw: string): { nameStart: number; name: string; schema?: string; schemaQuoted: boolean; nameQuoted: boolean; nameQuoteClosed: boolean } | null {
  const parts: Array<{ start: number; value: string; quoted: boolean; quoteClosed: boolean }> = [];
  let index = 0;
  while (index < raw.length && /\s/.test(raw[index] ?? "")) index++;
  while (index <= raw.length && parts.length < 2) {
    const start = index;
    let quoted = false;
    let quoteClosed = false;
    let value = "";
    if (raw[index] === '"') {
      quoted = true;
      index++;
      const valueStart = index;
      while (index < raw.length) {
        const char = raw[index] ?? "";
        if (char === '"' && raw[index + 1] === '"') {
          value += '"';
          index += 2;
        } else if (char === '"') {
          quoteClosed = true;
          index++;
          break;
        } else if (char === "'" && raw[index + 1] === "'") {
          value += "'";
          index += 2;
        } else {
          value += char;
          index++;
        }
      }
      parts.push({ start: valueStart, value, quoted, quoteClosed });
    } else {
      while (index < raw.length && raw[index] !== ".") {
        const char = raw[index] ?? "";
        if (char === "'" && raw[index + 1] === "'") {
          value += "'";
          index += 2;
        } else if (/\s/.test(char) || char === '"') {
          return null;
        } else {
          value += char;
          index++;
        }
      }
      parts.push({ start, value, quoted, quoteClosed });
    }
    if (index >= raw.length) break;
    if (raw[index] !== "." || (!quoteClosed && quoted)) return null;
    index++;
    if (index >= raw.length) parts.push({ start: index, value: "", quoted: false, quoteClosed: false });
  }
  if (index < raw.length || parts.length === 0 || parts.length > 2) return null;
  const name = parts[parts.length - 1]!;
  const schema = parts.length === 2 ? parts[0] : undefined;
  return {
    nameStart: name.start,
    name: name.value,
    schema: schema?.value ? (schema.quoted ? schema.value : schema.value.toLowerCase()) : undefined,
    schemaQuoted: schema?.quoted ?? false,
    nameQuoted: name.quoted,
    nameQuoteClosed: name.quoteClosed,
  };
}

export function isSqlStringLiteralContext(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}): boolean {
  return getSqlLexicalContext(sql, cursor, options).inStringLiteral;
}

export function isSqlCommentContext(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}): boolean {
  const context = getSqlLexicalContext(sql, cursor, options);
  return context.inLineComment || context.inBlockComment;
}

function getSqlLexicalContext(sql: string, cursor: number, options: SqlSemanticBuildOptions): { inLineComment: boolean; inBlockComment: boolean; inStringLiteral: boolean } {
  const end = Math.max(0, Math.min(cursor, sql.length));
  if (options.cursorSyntax?.cursor === end) return options.cursorSyntax.lexical;
  const editorState = options.editorState;
  if (editorState && isEditorStatePlausibleFor(editorState, sql)) {
    const treeContext = resolveLexicalLeafFromSyntaxTree(editorState, end);
    if (treeContext) return treeContext;
  }
  const dialectId = resolveSqlDialectId(options);
  const allowMyBatisPlaceholders = hasExplicitMyBatisParameterSyntax(options.parameterOptions);
  // Bound the backward scan so huge documents do not pay O(document) on every keystroke (this
  // runs on every completion request). expandToSqlStatementWindow's `from` is verified rather
  // than assumed clean (it widens its own backward scan until the boundary is confirmed, or
  // grounds at the true document start), so scanning forward from it here is safe.
  const start = expandToSqlStatementWindow(sql, end, end, dialectId, allowMyBatisPlaceholders).from;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  let inBracket = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | null = null;

  for (let index = start; index < end; index += 1) {
    const ch = sql[index] ?? "";
    const next = sql[index + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }

    if (dollarTag) {
      if (sql.startsWith(dollarTag, index)) {
        index += dollarTag.length - 1;
        dollarTag = null;
      }
      continue;
    }
    if (inSingleQuote) {
      if (ch === "\\" && next) {
        index += 1;
      } else if (ch === "'" && next === "'") {
        index += 1;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (inDoubleQuote) {
      if (ch === "\\" && next) {
        index += 1;
      } else if (ch === '"' && next === '"') {
        index += 1;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (inBracket) {
      if (ch === "]") inBracket = false;
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      index += 1;
    } else if (ch === "#" && (dialectId === "mysql" || dialectId === "doris")) {
      const parameter = allowMyBatisPlaceholders && next === "{" ? readSqlBracedParameterAt(sql, index, MYBATIS_BRACED_PARAMETER_OPTIONS) : null;
      if (parameter) {
        index = parameter.end - 1;
      } else {
        inLineComment = true;
      }
    } else if (ch === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
    } else if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === '"') {
      inDoubleQuote = true;
    } else if (ch === "`") {
      inBacktick = true;
    } else if (ch === "[") {
      inBracket = true;
    } else if (ch === "$" && options.databaseType !== "mysql" && options.dialect !== "mysql") {
      const marker = matchDollarQuoteTag(sql, index);
      if (marker) {
        dollarTag = marker;
        index += marker.length - 1;
      }
    }
  }

  // Only single-quoted and dollar-quoted text is a value literal here. Double quotes,
  // backticks, and brackets delimit identifiers in common SQL dialects, so they must not
  // suppress identifier completion.
  return {
    inLineComment,
    inBlockComment,
    inStringLiteral: inSingleQuote || dollarTag !== null,
  };
}

export function isSqlLikeCompletionStatement(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}): boolean {
  const activeStatementSpan = activeSqlCompletionStatementSpan(sql, cursor, options);
  const lineBlock = currentSqlLikeLineBlockSpan(sql, cursor, activeStatementSpan);
  const statementSpan = lineBlock ?? activeStatementSpan;
  const statement = sql.slice(statementSpan.start, statementSpan.end).trimStart();
  if (/^(select|with)\b/i.test(statement)) return true;
  return lineBlock != null;
}

function activeSqlCompletionStatementSpan(sql: string, cursor: number, options: SqlSemanticBuildOptions): SqlSemanticSpan {
  const safeCursor = Math.max(0, Math.min(cursor, sql.length));
  const dialectId = resolveSqlDialectId(options);
  // Tokenizing the full document on every keystroke is O(document) and, with
  // autocompletion's activateOnTyping, runs on every keystroke. Bound tokenization
  // to the statement window around the cursor (preferring the live syntax tree, see
  // resolveSqlStatementWindow) and translate spans back. Pass dialectId through so the
  // window boundary agrees with tokenizeSqlSemantic below on dialect-sensitive lexing
  // (e.g. '#' as a MySQL comment vs a PostgreSQL operator) when falling back to the scanner.
  const window = options.cursorSyntax?.cursor === safeCursor ? options.cursorSyntax.window : resolveSqlStatementWindow(sql, safeCursor, options.editorState, dialectId, options.parameterOptions);
  const windowSql = sql.slice(window.from, window.to);
  const windowCursor = safeCursor - window.from;
  const tokens = tokenizeSqlSemantic(windowSql, dialectId, { parameterOptions: options.parameterOptions });
  const statementSpan = findActiveSqlStatementSpan(windowSql, tokens, windowCursor);
  const firstStatementToken = tokens.find((token) => token.kind !== "comment" && token.span.end > statementSpan.start && token.span.start < statementSpan.end);
  const result = firstStatementToken ? { start: firstStatementToken.span.start, end: statementSpan.end } : statementSpan;
  return { start: result.start + window.from, end: result.end + window.from };
}

// Equal-length masking of string/comment characters, so parenthesis depth and
// line-start keywords can be scanned on the masked copy while offsets stay
// valid against the original text.
function maskSqlForStructureScan(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "\\" && i + 1 < sql.length) {
          out += "  ";
          i += 2;
          continue;
        }
        const same = sql[i] === quote;
        out += same ? quote : " ";
        i += 1;
        if (same) break;
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < sql.length) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += sql[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Statements users type without a trailing semicolon: a line starting one of
// these at top level begins a new statement block (t8y2/dbx#9370).
const STATEMENT_START_LINE_PATTERN = /^(?:select|with|insert|update|delete|create|drop|alter)\b/i;

function currentSqlLikeLineBlockSpan(sql: string, cursor: number, activeStatementSpan: SqlSemanticSpan): SqlSemanticSpan | null {
  const safeCursor = Math.max(0, Math.min(cursor, sql.length));
  const beforeCursor = sql.slice(activeStatementSpan.start, safeCursor);
  const masked = maskSqlForStructureScan(beforeCursor);
  const lines = beforeCursor.split(/\r?\n/);
  let start: number | null = null;
  let localOffset = 0;
  let depth = 0;
  let inWithStatement = false;
  let seenWithMainQuery = false;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const offset = activeStatementSpan.start + localOffset;
    if (trimmed && depth === 0) {
      const indentation = line.length - trimmed.length;
      if (/^(get|post|put|delete|patch|head)\s+\//i.test(trimmed)) {
        start = null;
        inWithStatement = false;
        seenWithMainQuery = false;
      } else if (/^with\b/i.test(trimmed)) {
        start = offset + indentation;
        inWithStatement = true;
        seenWithMainQuery = false;
      } else if (/^select\b/i.test(trimmed)) {
        if (inWithStatement && !seenWithMainQuery) {
          seenWithMainQuery = true;
        } else {
          start = offset + indentation;
          inWithStatement = false;
          seenWithMainQuery = false;
        }
      } else if (STATEMENT_START_LINE_PATTERN.test(trimmed)) {
        if (inWithStatement && !seenWithMainQuery && /^(?:insert|update|delete)\b/i.test(trimmed)) {
          seenWithMainQuery = true;
        } else {
          start = /^(?:insert|update|delete)\b/i.test(trimmed) ? offset + indentation : null;
          inWithStatement = false;
          seenWithMainQuery = false;
        }
      }
    }
    for (let i = localOffset; i < localOffset + line.length; i += 1) {
      const ch = masked[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth = Math.max(0, depth - 1);
    }
    localOffset += line.length;
    if (localOffset < beforeCursor.length) {
      const isCrLf = beforeCursor[localOffset] === "\r" && beforeCursor[localOffset + 1] === "\n";
      localOffset += isCrLf ? 2 : 1;
    }
  }

  if (start == null) return null;
  if (activeStatementSpan.start > start) return null;

  const statementSql = sql.slice(activeStatementSpan.start, activeStatementSpan.end);
  const blockEnd = currentLineBlockEnd(statementSql, safeCursor - activeStatementSpan.start, start - activeStatementSpan.start);
  return { start, end: blockEnd == null ? activeStatementSpan.end : Math.min(activeStatementSpan.end, activeStatementSpan.start + blockEnd) };
}

function currentLineBlockEnd(sql: string, cursor: number, start: number): number | null {
  const masked = maskSqlForStructureScan(sql);
  const startTrimmed = sql.slice(start).trimStart();
  const isWith = /^with\b/i.test(startTrimmed);
  let lineStart = sql.lastIndexOf("\n", cursor - 1) + 1;
  let depth = 0;
  let seenWithMainQuery = !isWith;

  let scanOffset = start;
  while (scanOffset < lineStart) {
    const nextNewline = sql.indexOf("\n", scanOffset);
    const lineEnd = nextNewline >= 0 && nextNewline < lineStart ? nextNewline : lineStart;
    const lineTrimmed = sql.slice(scanOffset, lineEnd).trimStart();
    if (depth === 0 && isWith && !seenWithMainQuery && /^(?:select|insert|update|delete)\b/i.test(lineTrimmed)) {
      seenWithMainQuery = true;
    }
    for (let i = scanOffset; i < lineEnd; i += 1) {
      const ch = masked[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth = Math.max(0, depth - 1);
    }
    if (nextNewline < 0 || nextNewline >= lineStart) break;
    scanOffset = nextNewline + 1;
  }

  let atCursorLine = true;
  while (lineStart < sql.length) {
    const lineEnd = sql.indexOf("\n", lineStart);
    const boundedLineEnd = lineEnd >= 0 ? lineEnd : sql.length;
    const originalTrimmed = sql.slice(lineStart, boundedLineEnd).trimStart();
    const trimmed = masked.slice(lineStart, boundedLineEnd).trimStart();
    if (lineStart > start && /^(get|post|put|delete|patch|head)\s+\//i.test(originalTrimmed)) {
      return lineStart;
    }
    // A blank line only ends the block when the next non-empty line opens a new
    // top-level statement. Blank lines *inside* one statement (`SELECT list`
    // then a blank line then `FROM t`) must keep the later FROM in scope so
    // column hints still resolve (#10196); #9370's next-statement exclusion is
    // already handled by the statement-start rule below.
    if (lineStart > start && !originalTrimmed && depth === 0) {
      const nextContent = nextNonEmptyLineTrimmed(sql, boundedLineEnd);
      const isNextWithMainQuery = isWith && !seenWithMainQuery && nextContent !== null && /^(?:select|insert|update|delete)\b/i.test(nextContent);
      if (!isNextWithMainQuery && (nextContent === null || STATEMENT_START_LINE_PATTERN.test(nextContent) || /^(get|post|put|delete|patch|head)\s+\//i.test(nextContent))) {
        return lineStart;
      }
    }
    // The cursor's own line always belongs to the block; only a following
    // top-level statement line ends it.
    if (!atCursorLine && lineStart > start && depth === 0 && STATEMENT_START_LINE_PATTERN.test(trimmed)) {
      if (isWith && !seenWithMainQuery && /^(?:select|insert|update|delete)\b/i.test(trimmed)) {
        seenWithMainQuery = true;
      } else {
        return lineStart;
      }
    }
    if (lineEnd < 0) break;
    for (let i = lineStart; i < boundedLineEnd; i += 1) {
      const ch = masked[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth = Math.max(0, depth - 1);
    }
    if (depth === 0 && isWith && !seenWithMainQuery && /^(?:select|insert|update|delete)\b/i.test(trimmed)) {
      seenWithMainQuery = true;
    }
    lineStart = lineEnd + 1;
    atCursorLine = false;
  }
  return null;
}

function nextNonEmptyLineTrimmed(sql: string, from: number): string | null {
  let offset = from;
  while (offset < sql.length) {
    const lineEnd = sql.indexOf("\n", offset);
    const boundedEnd = lineEnd >= 0 ? lineEnd : sql.length;
    const trimmed = sql.slice(offset, boundedEnd).trim();
    if (trimmed) return trimmed;
    if (lineEnd < 0) return null;
    offset = lineEnd + 1;
  }
  return null;
}

export function getSqlCompletionResultValidFor(sql: string, cursor: number): RegExp | undefined {
  void sql;
  void cursor;
  return undefined;
}

export function getSqlProcedureCall(sql: string, options: SqlSemanticBuildOptions, truncatedPrefix = false) {
  if (!/\bcall\b/i.test(sql)) return null;
  const dialect = resolveSqlDialectId(options);
  const databaseType = options.databaseType;
  const tokens = tokenizeSqlSemantic(sql, dialect, {
    mysqlDashCommentRequiresWhitespace: !!databaseType && MYSQL_DASH_COMMENT_DIALECTS.has(databaseType),
    mysqlBackslashEscape: !!databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(databaseType),
    squareBracketsAsDelimiters: dialect === "postgres",
    parameterOptions: options.parameterOptions,
  }).filter((token) => token.kind !== "comment");
  let depth = 0;
  let activeParameter = 0;
  for (let index = tokens.length - 1; index >= 0; index--) {
    const token = tokens[index];
    if (token.kind !== "punctuation") continue;
    if (token.text === ";") return null;
    if ([")", "]", "）"].includes(token.text)) depth++;
    if (["(", "[", "（"].includes(token.text)) {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (token.text === "[") return null;
      const parts = [];
      let beforeName = index - 1;
      while (beforeName >= 0) {
        const part = tokens[beforeName];
        if (part.kind !== "word" && (part.kind !== "quoted_identifier" || !part.closed)) break;
        parts.unshift(part);
        beforeName--;
        if (tokens[beforeName]?.text !== ".") break;
        beforeName--;
      }
      const call = tokens[beforeName];
      const name = parts.pop();
      if (!name || call?.kind !== "word" || call.normalized !== "call" || (truncatedPrefix && call.span.start === 0)) return null;
      const identifier = (part: typeof name) => {
        if (part.kind !== "quoted_identifier") return part.text;
        const quote = part.quote === "[" ? "]" : (part.quote ?? '"');
        return part.text.slice(1, -1).replaceAll(quote + quote, quote);
      };
      return {
        name: sql.slice(parts[0]?.span.start ?? name.span.start, name.span.end),
        nameEnd: name.span.end,
        prefix: identifier(name),
        prefixQuoted: name.kind === "quoted_identifier",
        qualifierParts: parts.map(identifier),
        qualifierQuoted: parts.map((part) => part.kind === "quoted_identifier"),
        activeParameter,
      };
    }
    if (token.text === "," && depth === 0) activeParameter++;
  }
  return null;
}

export function buildSqlProcedureSignatureHelp(call: NonNullable<ReturnType<typeof getSqlProcedureCall>>, signatures: string[]): SqlFunctionSignatureHelp | null {
  const overloads = signatures
    .map(splitRoutineSignatureParameters)
    .filter((parameters) => parameters.length > 0)
    .sort((left, right) => Number(call.activeParameter < right.length) - Number(call.activeParameter < left.length))
    .map((parameters) => ({
      signature: `${call.name}(${parameters.join(", ")})`,
      parameterGroups: [parameters],
      activeGroup: 0,
      activeParameter: call.activeParameter,
    }));
  return overloads.length ? { name: call.name, overloads, activeOverload: 0 } : null;
}

export function getSqlFunctionSignatureHelp(sql: string, cursor: number, databaseType?: DatabaseType, driverProfile?: string, options?: { truncatedPrefix?: boolean }): SqlFunctionSignatureHelp | null {
  const beforeCursor = sql.slice(0, cursor);
  const call = findActiveFunctionCall(beforeCursor, options?.truncatedPrefix === true);
  if (!call) return null;

  const observedParameter = countTopLevelCommas(call.groupText);
  if (databaseType !== "clickhouse") {
    const lookupName = call.name.toUpperCase();
    const parameters =
      activeFunctionSignatures(databaseType, driverProfile).get(lookupName) ??
      WINDOW_FUNCTION_SIGNATURES.get(lookupName) ??
      (lookupName === "JSON_TABLE" && (supportsJsonTableFunction(databaseType) || isOracleLikeDatabase(databaseType)) ? ["expr", "path COLUMNS (...)"] : undefined) ??
      driverProfileRoutineSignatures(driverProfile).get(lookupName);
    if (!parameters) return null;
    const activeParameter = Math.min(observedParameter, Math.max(0, parameters.length - 1));
    const signature = `${lookupName}(${parameters.join(", ")})`;
    const legacyHelp = { name: lookupName, signature, activeParameter, parameters };
    Object.defineProperties(legacyHelp, {
      overloads: {
        value: [{ signature, parameterGroups: [parameters], activeGroup: 0, activeParameter }],
        enumerable: false,
      },
      activeOverload: { value: 0, enumerable: false },
    });
    return legacyHelp as SqlFunctionSignatureHelp;
  }

  const parameterGroups = searchClickHouseFunctions(call.name, 50)
    .find((definition) => [definition.name, ...(definition.aliases ?? [])].some((name) => name.toLowerCase() === call.name.toLowerCase()))
    ?.signatures.map((signature) => signature.parameterGroups);
  if (!parameterGroups) return null;

  const overloads = parameterGroups
    .map((groups, sourceIndex) => ({ groups, sourceIndex }))
    .filter(({ groups }) => groups[call.activeGroup] != null)
    .sort((left, right) => {
      const leftAccepts = functionParameterGroupAccepts(left.groups[call.activeGroup], observedParameter);
      const rightAccepts = functionParameterGroupAccepts(right.groups[call.activeGroup], observedParameter);
      return Number(rightAccepts) - Number(leftAccepts) || left.sourceIndex - right.sourceIndex;
    })
    .map(({ groups }) => {
      const parameters = groups[call.activeGroup];
      return {
        signature: call.name + groups.map((group) => `(${group.join(", ")})`).join(""),
        parameterGroups: groups,
        activeGroup: call.activeGroup,
        activeParameter: Math.min(observedParameter, Math.max(0, parameters.length - 1)),
      };
    });
  if (overloads.length === 0) return null;

  return {
    name: call.name,
    overloads,
    activeOverload: 0,
  };
}

function functionParameterGroupAccepts(parameters: string[], observedParameter: number): boolean {
  if (observedParameter < parameters.length) return true;
  return parameters.some((parameter) => parameter.startsWith("..."));
}

function sqlCompletionStatementSpan(sql: string, cursor: number, options: SqlSemanticBuildOptions): SqlSemanticSpan {
  const activeStatementSpan = activeSqlCompletionStatementSpan(sql, cursor, options);
  return currentSqlLikeLineBlockSpan(sql, cursor, activeStatementSpan) ?? activeStatementSpan;
}

function detectStatementKind(previousStatements: string): SqlStatementKind {
  const trimmed = previousStatements.trim();
  if (!trimmed) return "unknown";
  const firstWord = /^([A-Za-z_][\w$]*)/.exec(trimmed)?.[1]?.toLowerCase();
  if (!firstWord) return "unknown";
  const kindMap: Record<string, SqlStatementKind> = {
    select: "select",
    with: "select",
    insert: "insert",
    update: "update",
    delete: "delete",
    create: "create",
    alter: "alter",
    drop: "drop",
  };
  return kindMap[firstWord] ?? "unknown";
}

const STATEMENT_VERB_KEYWORDS = new Set(["select", "insert", "update", "delete", "merge"]);

function isInSelectQueryContext(beforeCursor: string, databaseType?: DatabaseType, parameterOptions?: SqlBracedParameterOptions): boolean {
  const tokens = tokenizeSqlSemantic(beforeCursor, resolveSqlDialectId({ databaseType }), {
    mysqlDashCommentRequiresWhitespace: !!databaseType && MYSQL_DASH_COMMENT_DIALECTS.has(databaseType),
    mysqlBackslashEscape: !!databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(databaseType),
    parameterOptions,
  }).filter((token) => token.kind !== "comment");
  const verbByDepth = new Map<number, string>();
  let currentDepth = 0;
  let previous: (typeof tokens)[number] | undefined;

  for (const token of tokens) {
    if (token.kind === "punctuation" && (token.text === "(" || token.text === "\uFF08")) {
      currentDepth = token.depth + 1;
    } else if (token.kind === "punctuation" && (token.text === ")" || token.text === "\uFF09")) {
      currentDepth = token.depth;
      for (const depth of verbByDepth.keys()) {
        if (depth > currentDepth) verbByDepth.delete(depth);
      }
    } else {
      currentDepth = token.depth;
      const isForUpdateLockClause = token.normalized === "update" && previous?.kind === "word" && previous.normalized === "for";
      if (token.kind === "word" && previous?.text !== "." && !isForUpdateLockClause && STATEMENT_VERB_KEYWORDS.has(token.normalized)) {
        verbByDepth.set(token.depth, token.normalized);
      }
    }
    previous = token;
  }

  for (let depth = currentDepth; depth >= 0; depth--) {
    const verb = verbByDepth.get(depth);
    if (verb) return verb === "select";
  }
  return false;
}

function isCallRoutineContext(beforeToken: string): boolean {
  return /\bcall\s+(?:[A-Za-z_][\w$]*\.)?$/i.test(beforeToken) || /\bcall\s+(?:[A-Za-z_][\w$]*\.)?[A-Za-z_][\w$]*$/i.test(beforeToken);
}

const SQL_IDENTIFIER_START_CHAR = /[@_\p{ID_Start}]/u;
const SQL_IDENTIFIER_SUFFIX_CHAR = /^[$@_\u200c\u200d\p{ID_Continue}]$/u;
const SQL_IDENTIFIER_CONTINUE_CHAR = /[$_\u200c\u200d\p{ID_Continue}]/u;

function hasTableAliasAfterCursor(sql: string, cursor: number): boolean {
  if (hasAliasMarkerAt(sql, cursor, false)) return true;
  let pos = cursor;
  while (pos < sql.length) {
    const codePoint = sql.codePointAt(pos);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    if (char !== "." && !SQL_IDENTIFIER_CONTINUE_CHAR.test(char)) break;
    // Advance by the full code point so supplementary Unicode identifiers
    // do not leave the scan between UTF-16 surrogate halves.
    pos += char.length;
  }
  if (sql[pos] === '"' || sql[pos] === "`" || sql[pos] === "]") pos++;
  return hasAliasMarkerAt(sql, pos, true);
}

function hasAliasMarkerAt(sql: string, pos: number, allowImplicitAlias: boolean): boolean {
  const following = sql.slice(skipSqlWhitespaceAndComments(sql, pos));
  if (/^as\b/i.test(following)) return true;
  if (/^(?:"[^"]+"|`[^`]+`|\[[^\]]+\])/.test(following)) return true;
  if (!allowImplicitAlias) return false;
  const implicitAlias = /^([A-Za-z_][\w$]*)/.exec(following)?.[1]?.toLowerCase();
  return !!implicitAlias && !isUnsafeSqlAlias(implicitAlias);
}

function skipSqlWhitespaceAndComments(sql: string, pos: number): number {
  for (;;) {
    while (pos < sql.length && /\s/.test(sql[pos])) pos++;
    if (sql.startsWith("--", pos)) {
      const newline = sql.indexOf("\n", pos + 2);
      if (newline === -1) return sql.length;
      pos = newline + 1;
    } else if (sql.startsWith("/*", pos)) {
      const end = sql.indexOf("*/", pos + 2);
      if (end === -1) return sql.length;
      pos = end + 2;
    } else {
      return pos;
    }
  }
}

function getFollowingKeywordAfterCursor(sql: string, cursor: number, maxPos?: number): string | undefined {
  let pos = cursor;
  const bound = maxPos !== undefined ? Math.min(sql.length, maxPos) : sql.length;
  while (pos < bound) {
    const codePoint = sql.codePointAt(pos);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    if (!SQL_IDENTIFIER_CONTINUE_CHAR.test(char)) break;
    pos += char.length;
  }
  const nextPos = skipSqlWhitespaceAndComments(sql, pos);
  if (nextPos >= bound) return undefined;
  const match = /^([A-Za-z_][\w$]*)/.exec(sql.slice(nextPos, bound));
  return match ? match[1].toUpperCase() : undefined;
}

function isCompletionGroupedSource(tokens: ReturnType<typeof tokenizeSqlSemantic>, open: number, close: number, scopes: readonly SqlSemanticGroupedSourceScope[]): boolean {
  // Empty placeholder scopes also describe extra query parentheses, ((SELECT ...)).
  // Only a matching scope with parsed row sources identifies a table/JOIN group.
  return open >= 0 && close >= 0 && scopes.some((scope) => scope.sources.length > 0 && scope.span.start === tokens[open].span.end && scope.span.end === tokens[close].span.start);
}

/**
 * The legacy reference scan deliberately tolerates unfinished SQL, but scanning the whole
 * statement also finds declarations in sibling/child queries. For multi-query SELECTs,
 * use the semantic declaration parser to choose visible sources without replacing the
 * legacy projection metadata or relying on the cursor intent's confidence.
 */
function scopedQueryCompletionReferences(sql: string, cursor: number, references: SqlCompletionReferencedTable[], ctes: readonly ScannedCteDefinition[], options: SqlSemanticBuildOptions): SqlCompletionReferencedTable[] | undefined {
  if (sql.length > 128 * 1024 || !/\bselect\b[\s\S]*\bselect\b/i.test(sql)) return undefined;
  const dialect = sqlSemanticDialectFor(options);
  const tokens = tokenizeSqlSemantic(sql, dialect.id, {
    mysqlDashCommentRequiresWhitespace: dialect.id === "mysql",
    mysqlBackslashEscape: dialect.id === "mysql",
    parameterOptions: options.parameterOptions,
  }).filter((token) => token.kind !== "comment");
  if (!tokens.length || tokens.length > 20_000 || !["select", "with"].includes(tokens[0].normalized)) return undefined;
  // WITH can precede DML too; mutation targets use the established completion path.
  const mainStatement = tokens.find((token) => token.depth === 0 && token.kind === "word" && ["select", "insert", "update", "delete", "merge"].includes(token.normalized));
  if (mainStatement?.normalized !== "select") return undefined;
  const blocks: Array<{ start: number; end: number; depth: number }> = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind !== "word" || token.normalized !== "select") continue;
    if (blocks.length >= 128) return undefined;
    let end = index + 1;
    while (end < tokens.length) {
      const next = tokens[end];
      if (next.depth < token.depth || next.text === ";" || (next.depth === token.depth && next.kind === "word" && ["union", "intersect", "except"].includes(next.normalized))) break;
      end++;
    }
    blocks.push({ start: index, end, depth: token.depth });
  }
  if (blocks.length < 2) return undefined;
  // Keep the established unresolved CTE-star fallback until column lineage is available.
  // A query containing an inline view still needs its own scope even when CTEs precede it.
  if (
    ctes.length > 0 &&
    blocks.filter((block) => block.depth === 0).length === 1 &&
    blocks.every((block) => block.depth === 0 || ctes.some((cte) => tokens[block.start].span.start > cte.bodyStart && tokens[block.start].span.start < cte.bodyEnd && block.depth === (tokens.find((token) => token.span.start === cte.bodyStart)?.depth ?? -1) + 1))
  )
    return undefined;
  function queryBoundary(open: number) {
    const introducer = tokens[open]?.text === "(" ? tokens[open - 1] : undefined;
    let fromComma = false;
    if (introducer?.text === ",") {
      // SELECT-list/function commas introduce correlated expressions; FROM-list commas
      // introduce derived tables. Only inspect the clause at the comma's nesting level.
      for (let index = open - 2; index >= 0; index--) {
        const token = tokens[index];
        if (token.depth < introducer.depth) break;
        if (token.depth !== introducer.depth || token.kind !== "word") continue;
        if (["select", "from", "where", "group", "having", "order", "limit", "offset"].includes(token.normalized)) {
          fromComma = token.normalized === "from";
          break;
        }
      }
    }
    const keyword = introducer?.kind === "word" ? introducer.normalized : "";
    let first = open + 1;
    while (tokens[first]?.text === "(") first++;
    const startsQuery = tokens[first]?.kind === "word" && ["select", "with"].includes(tokens[first].normalized);
    return {
      open,
      derived: fromComma || ["from", "join", "lateral", "apply"].includes(keyword),
      isolated: startsQuery && (fromComma || ["from", "join"].includes(keyword)),
    };
  }
  const boundaries = new Map(
    blocks.map((block) => {
      let open = block.start - 1;
      while (open >= 0 && tokens[open].depth >= block.depth) open--;
      return [block, queryBoundary(open)] as const;
    }),
  );
  // A nested WITH body may refer to outer queries even before its own main SELECT.
  // Find isolation from enclosing parentheses, including FROM (WITH ...) wrappers
  // whose main SELECT starts after the cursor and is absent from `containing`.
  const parents: number[] = [];
  for (let index = 0; index < tokens.length && tokens[index].span.start < cursor; index++) {
    if (tokens[index].text === "(") parents.push(index);
    else if (tokens[index].text === ")") parents.pop();
  }
  const blockedOwners = new Set<(typeof blocks)[number]>();
  for (const open of parents) {
    if (!queryBoundary(open).isolated) continue;
    // Non-LATERAL hides the FROM sources of the SELECT owning this derived table,
    // not the sources of more distant queries that can legally be correlated.
    const owner = blocks.filter((block) => block.start < open && block.end > open).sort((a, b) => b.depth - a.depth)[0];
    if (owner) blockedOwners.add(owner);
  }
  const containing = blocks.filter((block) => !blockedOwners.has(block) && tokens[block.start].span.start < cursor && (tokens[block.end]?.span.start ?? sql.length) >= cursor).sort((a, b) => b.depth - a.depth);
  if (!containing.length) return undefined;
  // Legacy names have already lost their quote information. Re-read CTE declarations
  // in this scoped path so unquoted aliases fold without changing quoted names.
  const normalizedCtes = scanCteDefinitions(sql, options.databaseType, dialect);
  const result: SqlCompletionReferencedTable[] = [];
  const visibleNames = new Set<string>();
  const nameKey = (name: string) => (["mysql", "sqlserver", "sqlite"].includes(dialect.id) ? name.toLowerCase() : name);
  for (const block of containing) {
    const groupedScopes: SqlSemanticGroupedSourceScope[] = [];
    const sources = sqlSemanticQueryBlockSources(tokens.slice(block.start, block.end), options, groupedScopes);
    // Aliased JOIN groups hide their members outside the parentheses, but their ON
    // expressions (including correlated queries) still see the group's inner sources.
    const scopes = [
      ...groupedScopes
        .filter((scope) => scope.span.start <= cursor && cursor <= scope.span.end)
        .sort((a, b) => b.depth - a.depth)
        .map((scope) => scope.sources),
      sources,
    ];
    // Once an isolated owner was skipped, a distant ancestor's unresolved projection
    // must not restore the global scan and make that owner's FROM sources visible again.
    const crossesIsolation = [...blockedOwners].some((owner) => owner.depth > block.depth);
    // Until an inline view's closing parenthesis and alias are available, the declaration
    // parser cannot describe it. Do not turn that partial parse into an empty column list.
    if (!crossesIsolation && blocks.some((child) => child.depth === block.depth + 1 && child.start > block.start && child.end <= block.end && boundaries.get(child)?.derived && !sources.some((source) => source.sourceSpan.start === tokens[boundaries.get(child)!.open].span.start))) return undefined;
    for (const scopeSources of scopes) {
      const scopeNames = new Set<string>();
      for (const source of scopeSources) {
        // An enclosing derived table is not visible inside its own body, even with LATERAL.
        if (source.kind === "subquery" && source.sourceSpan.start < cursor && source.sourceSpan.end > cursor) continue;
        let columns = source.columns;
        let unresolvedProjection = false;
        if (source.kind === "subquery") {
          const openIndex = tokens.findIndex((token) => token.span.start === source.sourceSpan.start);
          if (openIndex < 0) {
            if (!crossesIsolation) return undefined;
            continue;
          }
          const closeIndex = tokens.findIndex((token, index) => index > openIndex && token.text === ")" && token.depth === tokens[openIndex].depth);
          if (closeIndex < 0) {
            if (!crossesIsolation) return undefined;
            continue;
          }
          const isGroupedSource = isCompletionGroupedSource(tokens, openIndex, closeIndex, groupedScopes);
          // Preserve explicit group column aliases; otherwise do not borrow an ON
          // subquery's columns from either this projection scan or the legacy fallback.
          if (isGroupedSource && !columns?.length) unresolvedProjection = true;
          const expressions = isGroupedSource ? [] : completionProjectionExpressions(sql.slice(tokens[openIndex].span.end, tokens[closeIndex].span.start), dialect);
          // A star may need physical-table metadata that the local projection parser cannot
          // expand yet. Preserve that existing fallback instead of removing its only columns.
          const unresolvedStar = expressions.some((expression) => SELECT_WILDCARD_PATTERN.test(expression.trim()));
          if (unresolvedStar) {
            if (!crossesIsolation) return undefined;
            columns = undefined;
            unresolvedProjection = true;
          } else if (expressions.length) {
            // Read this body's projection, not a same-named alias elsewhere in the statement.
            // The legacy expression parser distinguishes CAST's inner AS from an output alias
            // and stops at set operators; the declaration parser's projection names do not.
            const projected = expressions.map((expression, index) => normalizedSelectColumnName(expression, dialect) ?? source.columns?.[index]);
            const aliases = source.aliasSpan ? tokens.filter((token) => token.span.start >= source.aliasSpan!.end && token.span.end <= source.sourceSpan.end && (token.kind === "word" || token.kind === "quoted_identifier")) : [];
            columns = projected.map((name, index) => (aliases[index] ? dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(aliases[index]), aliases[index].kind === "quoted_identifier") : name)).filter((name): name is string => !!name);
          }
        }
        const key = nameKey(source.alias ?? source.name);
        if (visibleNames.has(key)) continue;
        scopeNames.add(key);
        const existing = references.find((reference) => nameKey(reference.name) === nameKey(source.name) && nameKey(completionLookupIdentifier(reference.alias ?? reference.name, options.databaseType)) === key);
        const cte = source.kind === "table" && !source.qualifierParts.length ? normalizedCtes.find((candidate) => nameKey(candidate.name) === nameKey(source.name)) : undefined;
        let columnAliases = source.columnAliases ?? (unresolvedProjection ? undefined : existing?.columnAliases);
        if (cte?.projection && columnAliases?.length) {
          columns = completionProjectionWithAliases(cte.projection, columnAliases).slots.filter((name): name is string => name !== undefined);
          // Aliases have been applied before filtering unnamed outputs. Applying them
          // again to the shortened list downstream would shift the remaining columns.
          columnAliases = undefined;
        }
        result.push({
          ...existing,
          name: source.name,
          nameQuoted: !!source.qualifiedName?.parts[source.qualifiedName.parts.length - 1]?.quote,
          database: source.metadataTarget?.database,
          schema: source.qualifierParts[source.qualifierParts.length - 1],
          schemaQuoted: !!source.qualifiedName?.parts[source.qualifiedName.parts.length - 2]?.quote,
          alias: source.alias,
          aliasSql: source.aliasSpan ? sql.slice(source.aliasSpan.start, source.aliasSpan.end) : existing?.aliasSql,
          columns: unresolvedProjection ? undefined : columns?.length ? columns : (cte?.columns ?? (existing?.kind !== "cte" ? existing?.columns : undefined)),
          columnAliases,
          kind: cte ? "cte" : existing?.kind !== "cte" ? existing?.kind : undefined,
        });
      }
      // Shadow enclosing groups/queries, while retaining same-named tables from
      // different schemas within one scope (e.g. sales.orders JOIN archive.orders).
      for (const name of scopeNames) visibleNames.add(name);
    }
  }
  return result;
}

export function getSqlCompletionContext(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}): SqlCompletionContext {
  const statementSpan = sqlCompletionStatementSpan(sql, cursor, options);
  // Extract the full statement at cursor position for referenced tables
  const rawStatement = sql.slice(statementSpan.start, statementSpan.end);
  const fullStatement = rawStatement.trim();
  const cursorInStatement = cursor - statementSpan.start - (rawStatement.length - rawStatement.trimStart().length);

  // Content before cursor within the current statement
  const beforeCursor = sql.slice(statementSpan.start, cursor);

  const trailingIdentifier = parseTrailingIdentifierContext(beforeCursor, options.databaseType);
  const prefix = trailingIdentifier?.prefix ?? "";
  const qualifier = trailingIdentifier?.qualifier;
  const qualifierParts = trailingIdentifier?.qualifierParts;
  const bareStart = trailingIdentifier?.start ?? beforeCursor.length;
  const beforeToken = beforeCursor.slice(0, Math.max(0, bareStart)).trimEnd();
  const showCreateTarget = showCreateTableTarget(beforeCursor, bareStart, options);
  let lastWordStart = beforeToken.length;
  while (lastWordStart > 0 && /[\w$]/.test(beforeToken[lastWordStart - 1] ?? "")) {
    lastWordStart -= 1;
  }

  const lastWord = /([A-Za-z_][\w$]*)$/.exec(beforeToken.slice(lastWordStart))?.[1]?.toLowerCase() ?? "";

  // CTE bodies are their own scope: resolve them first so the outer query's
  // referenced tables are read from a statement with those bodies blanked out.
  const cteDefs = scanCteDefinitions(fullStatement, options.databaseType);
  // Inside a CTE body only that body's own sources and the CTEs declared before it
  // are in scope; the CTE being defined (unless the body references it, as a
  // recursive CTE does) and the outer query would otherwise count as extra row
  // sources and force every column suggestion to be qualified (#14109).
  const enclosingCteIndex = cteDefs.findIndex((cte) => cursorInStatement > cte.bodyStart && cursorInStatement <= cte.bodyEnd);
  const enclosingCte = enclosingCteIndex >= 0 ? cteDefs[enclosingCteIndex] : undefined;
  const scopedStatement = enclosingCte ? keepOnlyCteBody(fullStatement, enclosingCte) : maskResolvedCteBodies(fullStatement, cursorInStatement, cteDefs);
  let aliasAtCursor = false;
  const trackTableAlias = resolveSqlDialectId(options) === "sqlserver" && !!prefix && !qualifier;
  let referencedTables = extractReferencedTables(
    scopedStatement,
    options.databaseType,
    trackTableAlias
      ? (alias) => {
          aliasAtCursor ||= alias.start < cursorInStatement && cursorInStatement <= alias.end;
        }
      : undefined,
    options.parameterOptions,
  );
  const visibleCteDefs = enclosingCte ? cteDefs.slice(0, enclosingCteIndex).concat(referencedTables.some((rt) => rt.name.toLowerCase() === enclosingCte.name.toLowerCase()) ? [enclosingCte] : []) : cteDefs;
  for (const cte of visibleCteDefs) {
    const matching = referencedTables.filter((rt) => rt.name.toLowerCase() === cte.name.toLowerCase());
    if (matching.length === 0) {
      referencedTables.push({ name: cte.name, columns: cte.columns, kind: "cte" });
    } else {
      for (const existing of matching) {
        existing.kind = "cte";
        if (!existing.columns || existing.columns.length === 0) {
          existing.columns = cte.columns;
        }
      }
    }
  }

  // Merge subquery alias references
  const subqueryRefs = extractSubqueryReferences(enclosingCte ? scopedStatement : fullStatement, cteDefs, options.databaseType);
  for (const sq of subqueryRefs) {
    if (!referencedTables.some((rt) => rt.name.toLowerCase() === sq.name.toLowerCase() && rt.alias === sq.alias)) {
      referencedTables.push(sq);
    }
  }

  // Detect INSERT INTO table (column list) context
  const insertInfo = detectInsertColumnListContext(beforeCursor);
  const updateInfo = detectUpdateCompletionContext(beforeCursor, options.databaseType, options.parameterOptions);
  const deleteInfo = detectDeleteCompletionContext(beforeCursor);
  const oracleTableFunctionContext = detectOracleTableFunctionContext(beforeCursor, options.databaseType, options.parameterOptions);

  // Hoisted out of the three checks below: they previously called isInTableListContext with
  // identical arguments three times, which was cheap when it was regex-based but now runs a full
  // tokenizeSqlSemantic pass, so the duplicate work is worth avoiding.
  const inTableListContext = isInTableListContext(beforeToken, options.databaseType, options.parameterOptions);
  const applyTableTrigger = isApplyOperatorTrigger(lastWord, beforeToken, options.databaseType, options.parameterOptions);
  const showCreateTableSlot = showCreateTarget === "table";
  const afterTableTrigger = showCreateTableSlot || isTableTriggerKeyword(lastWord, options) || isAfterDropTableIfExists(beforeToken, options.databaseType, options.parameterOptions) || applyTableTrigger || (JOIN_MODIFIERS.has(lastWord) && isFollowedByJoin(beforeToken)) || inTableListContext;
  const exclusiveTableSuggestions = showCreateTableSlot || EXCLUSIVE_TABLE_TRIGGER_KEYWORDS.has(lastWord) || applyTableTrigger || (JOIN_MODIFIERS.has(lastWord) && isFollowedByJoin(beforeToken)) || inTableListContext;
  const scopedReferences = exclusiveTableSuggestions ? undefined : scopedQueryCompletionReferences(fullStatement, cursorInStatement, referencedTables, cteDefs, options);
  if (scopedReferences) referencedTables = scopedReferences;
  const statementKind = detectStatementKind(beforeCursor || fullStatement);
  if (updateInfo || statementKind === "update") {
    referencedTables = normalizeUpdateReferencedTables(referencedTables, resolveSqlDialectId(options) === "sqlserver");
  }
  const tableAliasAfterCursor = hasTableAliasAfterCursor(sql, cursor);
  const autoAliasTableCompletions = (lastWord === "from" || lastWord === "join" || lastWord === "straight_join" || (JOIN_MODIFIERS.has(lastWord) && isFollowedByJoin(beforeToken)) || inTableListContext) && !tableAliasAfterCursor;
  const sqlServerExecName = options.databaseType === "sqlserver" && /(?:^|[\s;)]|\*\/)exec(?:ute)?(?:\s+@[\p{ID_Start}_#][\p{ID_Continue}#$@]*\s*=)?$/iu.test(beforeToken);
  const exclusiveColumnSuggestions = !!qualifier && !exclusiveTableSuggestions && !insertInfo && !sqlServerExecName;
  const activePrefixIsCte = cteDefs.some((cte) => normalizeIdentifierPart(cte.name) === normalizeIdentifierPart(prefix));
  if (exclusiveTableSuggestions && !activePrefixIsCte && ((prefix && referencedTables.length > 1) || (!prefix && !!qualifier))) {
    referencedTables = removeActiveTableCompletionReference(referencedTables, prefix, qualifier);
  }

  // Check if we're in a context where columns are expected
  const selectListScan = scanSelectListContext(beforeCursor);
  const selectListColumnContext = selectListScan.inSelectList;
  const inColumnContext = selectListColumnContext || selectListScan.inSelectListParens || isInColumnContext(beforeCursor, options.databaseType) || !!insertInfo;
  const inJoinConditionContext = isInJoinConditionContext(beforeCursor);
  let joinSlot: JoinContinuation | undefined;
  let updateSlot: UpdateContinuation | undefined;
  if (cursor >= statementSpan.end && !qualifier && !exclusiveTableSuggestions) {
    const space = /\s$/.test(beforeCursor);
    if (statementKind === "select" && referencedTables.length >= 2 && (space || prefix.toLowerCase() === "on")) {
      joinSlot = joinContinuation(tokenizeSqlSemantic(beforeCursor, resolveSqlDialectId(options), { parameterOptions: options.parameterOptions }), space);
    } else if (statementKind === "update" && space && statementSpan.start > 0) {
      updateSlot = updateContinuation(sql, statementSpan.start, tokenizeSqlSemantic(beforeCursor, resolveSqlDialectId(options), { parameterOptions: options.parameterOptions }), options);
    }
  }
  const prioritizeSelectAliases = isInOrderOrGroupByContext(beforeCursor, options.databaseType);
  const inCallRoutineContext = sqlServerExecName || isCallRoutineContext(beforeCursor);
  const inPotentialPackageMemberContext = !!qualifier && !exclusiveTableSuggestions && !insertInfo && !updateInfo?.inSetClause && !oracleTableFunctionContext;
  const dataTypeContext = isColumnDataTypeContext(beforeToken, options.databaseType, options.parameterOptions);
  const suggestColumns = !sqlServerExecName && !showCreateTarget && !dataTypeContext && (!!qualifier || !!updateInfo?.inSetClause || !!insertInfo || (inColumnContext && referencedTables.length > 0));
  const suggestRoutines = !dataTypeContext && (inCallRoutineContext || oracleTableFunctionContext || inPotentialPackageMemberContext || (!exclusiveTableSuggestions && !exclusiveColumnSuggestions && !insertInfo && !updateInfo?.inSetClause && prefix.length >= 2));

  const inSelectQuery = isInSelectQueryContext(beforeCursor || fullStatement, options.databaseType, options.parameterOptions);
  const selectListWildcardAfterCursor = isStandaloneSelectWildcard(rawStatement, cursor - statementSpan.start, selectListColumnContext, statementKind, resolveSqlDialectId(options), options.parameterOptions);
  const preferredValueKeywords = sqlServerDatepartCompletionValues(beforeCursor, options.databaseType);
  const mysqlVariablesAllowed = (options.databaseType === "mysql" || (!options.databaseType && options.dialect === "mysql")) && !prefix.startsWith("@") && !qualifier && !dataTypeContext && !afterTableTrigger && !insertInfo && !inCallRoutineContext;
  const localVariables = prefix.startsWith("@") ? collectSqlServerLocalVariables(sql, cursor, options) : mysqlVariablesAllowed ? collectMysqlRoutineVariables(sql, cursor) : undefined;
  // Without AS, a partial clause keyword can look like an alias until it is complete.
  const suppressSqlServerTableAliasCompletion = aliasAtCursor && statementKind === "select" && !suggestColumns && !exclusiveTableSuggestions && (lastWord === "as" || !SQLSERVER_TABLE_REFERENCE_CONTINUATIONS.some((keyword) => keyword.toLowerCase().startsWith(prefix.toLowerCase())));
  const preferredKeywords = qualifier ? [] : preferredKeywordsForCompletion(beforeCursor, beforeToken, selectListColumnContext, exclusiveTableSuggestions, updateInfo, deleteInfo, options.databaseType, options.driverProfile, options.parameterOptions);
  const contextKind = detectCompletionContextKind({
    qualifier,
    exclusiveTableSuggestions,
    exclusiveColumnSuggestions,
    insertInfo,
    updateInfo,
    inCallRoutineContext,
    oracleTableFunctionContext,
    afterTableTrigger,
    lastWord,
    statementKind,
    suggestColumns,
    suggestRoutines,
  });

  return {
    prefix,
    preferredValueKeywords,
    localVariables,
    qualifier: insertInfo ? undefined : qualifier,
    qualifierParts: insertInfo ? undefined : qualifierParts,
    qualifierQuoted: insertInfo ? undefined : trailingIdentifier?.qualifierQuoted,
    prefixQuoted: trailingIdentifier?.prefixQuoted,
    suggestTables: insertInfo || dataTypeContext ? false : afterTableTrigger,
    suggestColumns,
    suggestKeywords: !exclusiveTableSuggestions && !exclusiveColumnSuggestions && !insertInfo && !inCallRoutineContext,
    suggestRoutines,
    suggestJoinConditions: insertInfo ? false : !!joinSlot || (inJoinConditionContext && referencedTables.length >= 2),
    joinContinuation: joinSlot,
    updateContinuation: updateSlot,
    exclusiveTableSuggestions: insertInfo ? false : exclusiveTableSuggestions,
    exclusiveColumnSuggestions: exclusiveColumnSuggestions || !!insertInfo || !!updateInfo?.inSetClause,
    exclusiveRoutineSuggestions: inCallRoutineContext,
    prioritizeSelectAliases: insertInfo ? false : prioritizeSelectAliases,
    selectAliases: prioritizeSelectAliases ? extractSelectAliases(fullStatement) : [],
    referencedTables,
    referencedTablesScoped: scopedReferences !== undefined,
    insertTable: insertInfo?.table,
    insertDatabase: insertInfo?.database,
    insertSchema: insertInfo?.schema,
    insertTableQuoted: insertInfo?.nameQuoted,
    insertSchemaQuoted: insertInfo?.schemaQuoted,
    statementKind,
    inSelectQuery,
    tableTriggerWord: lastWord || undefined,
    isGroupBy: isInGroupByContext(beforeCursor),
    isEmptyGroupBy: isEmptyGroupByContext(beforeCursor),
    nonAggregatedSelectColumns: extractNonAggregatedSelectColumns(fullStatement),
    comparisonLeftColumn: detectComparisonLeftColumn(beforeCursor),
    mysqlWherePredicateStart:
      (options.databaseType === "mysql" || (!options.databaseType && options.dialect === "mysql")) &&
      prefix.length > 0 &&
      !trailingIdentifier?.prefixQuoted &&
      startsMysqlWherePredicate(beforeToken, options.parameterOptions) &&
      /^(?:\s*(?:$|[);]|\b(?:AND|OR|ORDER|GROUP|LIMIT|HAVING|UNION)\b))/i.test(sql.slice(cursor, statementSpan.end)),
    onStar: detectOnStar(beforeCursor),
    selectListColumnContext,
    selectListWildcardAfterCursor,
    preferredKeywords,
    updateTarget: updateInfo?.target,
    ...(updateInfo?.inSetTargetColumn ? { updateSetTargetColumn: true } : {}),
    deleteTarget: deleteInfo?.target,
    oracleTableFunctionContext,
    autoAliasTableCompletions,
    tableAliasAfterCursor,
    ...(suppressSqlServerTableAliasCompletion ? { suppressSqlServerTableAliasCompletion } : {}),
    ...(showCreateTarget ? { showCreateTableTarget: showCreateTarget } : {}),
    openingParenAfterCursor: /^\s*\(/.test(sql.slice(cursor)),
    followingKeyword: getFollowingKeywordAfterCursor(sql, cursor, statementSpan.end),
    contextKind,
    dataTypeContext,
    afterTableReference: !dataTypeContext && !qualifier && !exclusiveTableSuggestions && !suggestColumns && !insertInfo && isAfterSelectBodyExpression(beforeToken, options.databaseType, options.parameterOptions),
    afterJoinCondition: !dataTypeContext && !qualifier && !exclusiveTableSuggestions && !insertInfo && isAfterJoinOnCondition(beforeToken, options.databaseType, options.parameterOptions),
    afterConditionExpression: !dataTypeContext && !qualifier && !exclusiveTableSuggestions && !insertInfo && isAfterSelectBodyExpression(beforeToken, options.databaseType, options.parameterOptions) && isAfterConditionExpression(beforeToken, options.databaseType, options.parameterOptions),
  };
}

const SQLSERVER_DECLARATION_BOUNDARY_KEYWORDS = new Set(["alter", "begin", "create", "declare", "delete", "drop", "end", "exec", "execute", "go", "if", "insert", "merge", "print", "raiserror", "return", "select", "set", "throw", "update", "while", "with"]);

function collectSqlServerLocalVariables(sql: string, cursor: number, options: SqlSemanticBuildOptions): string[] | undefined {
  if (resolveSqlDialectId(options) !== "sqlserver") return undefined;
  const beforeCursor = sql.slice(0, Math.max(0, Math.min(cursor, sql.length)));
  const allTokens = tokenizeSqlSemantic(beforeCursor, "sqlserver");
  let batchStart = 0;
  for (const token of allTokens) {
    if (token.kind !== "word" || token.normalized !== "go") continue;
    const lineStart = beforeCursor.lastIndexOf("\n", token.span.start - 1) + 1;
    const lineEndIndex = beforeCursor.indexOf("\n", token.span.end);
    const lineEnd = lineEndIndex < 0 ? beforeCursor.length : lineEndIndex;
    if (/^\s*go(?:\s+\d+)?\s*$/i.test(beforeCursor.slice(lineStart, lineEnd))) {
      batchStart = lineEndIndex < 0 ? lineEnd : lineEnd + 1;
    }
  }

  const batchSql = beforeCursor.slice(batchStart);
  const tokens = tokenizeSqlSemantic(batchSql, "sqlserver").filter((token) => token.kind !== "comment" && token.kind !== "string");
  const variables: string[] = [];
  const seen = new Set<string>();
  const addVariable = (variable: string) => {
    if (!/^@[A-Za-z_@$#][\w@$#]*$/u.test(variable) || variable.startsWith("@@")) return;
    const key = variable.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    variables.push(variable);
  };

  collectSqlServerRoutineParameters(tokens, addVariable);

  for (let index = 0; index < tokens.length; index += 1) {
    const declare = tokens[index];
    if (declare?.kind !== "word" || declare.normalized !== "declare") continue;
    const declarationDepth = declare.depth;
    let expectVariable = true;

    for (let declarationIndex = index + 1; declarationIndex < tokens.length; declarationIndex += 1) {
      const token = tokens[declarationIndex]!;
      if (token.depth < declarationDepth || (token.depth === declarationDepth && token.text === ";")) break;
      if (token.depth === declarationDepth && token.kind === "word" && SQLSERVER_DECLARATION_BOUNDARY_KEYWORDS.has(token.normalized) && sqlTokenStartsLine(batchSql, token.span.start)) {
        break;
      }
      if (expectVariable) {
        if (token.kind === "word" && /^@[A-Za-z_@$#][\w@$#]*$/u.test(token.text) && !token.text.startsWith("@@")) {
          const next = tokens[declarationIndex + 1];
          if (next && next.text !== "," && next.text !== ";") {
            addVariable(token.text);
          }
          expectVariable = false;
        }
      } else if (token.depth === declarationDepth && token.text === ",") {
        expectVariable = true;
      }
    }
  }

  return variables;
}

function collectSqlServerRoutineParameters(tokens: ReturnType<typeof tokenizeSqlSemantic>, addVariable: (variable: string) => void) {
  for (let index = 0; index < tokens.length; index += 1) {
    const start = tokens[index];
    if (start?.kind !== "word" || (start.normalized !== "create" && start.normalized !== "alter")) continue;

    let routineIndex = index + 1;
    if (start.normalized === "create" && tokens[routineIndex]?.kind === "word" && tokens[routineIndex]?.normalized === "or" && tokens[routineIndex + 1]?.kind === "word" && tokens[routineIndex + 1]?.normalized === "alter") {
      routineIndex += 2;
    }
    const routine = tokens[routineIndex];
    if (routine?.kind !== "word" || !["proc", "procedure", "function"].includes(routine.normalized)) continue;

    if (routine.normalized === "function") {
      const openingIndex = tokens.findIndex((token, tokenIndex) => tokenIndex > routineIndex && token.kind === "punctuation" && token.text === "(" && token.depth === routine.depth);
      if (openingIndex < 0) continue;
      const openingDepth = tokens[openingIndex]!.depth;
      for (let parameterIndex = openingIndex + 1; parameterIndex < tokens.length; parameterIndex += 1) {
        const token = tokens[parameterIndex]!;
        if (token.kind === "punctuation" && token.text === ")" && token.depth === openingDepth) break;
        if (token.kind === "word" && token.depth === openingDepth + 1) addVariable(token.text);
      }
      continue;
    }

    for (let parameterIndex = routineIndex + 1; parameterIndex < tokens.length; parameterIndex += 1) {
      const token = tokens[parameterIndex]!;
      if (token.depth < routine.depth) break;
      if (token.depth !== routine.depth || token.kind !== "word") continue;
      if (token.normalized === "as") {
        const previous = tokens[parameterIndex - 1];
        if (previous?.kind === "word" && previous.text.startsWith("@") && !previous.text.startsWith("@@")) continue;
        break;
      }
      addVariable(token.text);
    }
  }
}

function sqlTokenStartsLine(sql: string, position: number): boolean {
  const lineStart = sql.lastIndexOf("\n", Math.max(0, position - 1)) + 1;
  return sql.slice(lineStart, position).trim().length === 0;
}

function sqlServerDatepartCompletionValues(beforeCursor: string, databaseType?: DatabaseType): string[] | undefined {
  if (databaseType !== "sqlserver") return undefined;
  const call = findActiveFunctionCall(beforeCursor);
  if (!call || call.activeGroup !== 0 || !SQLSERVER_DATEPART_FUNCTIONS.has(call.name.toUpperCase())) return undefined;
  return countTopLevelCommas(call.groupText) === 0 ? SQLSERVER_DATEPART_VALUES : undefined;
}

function findEnclosingCreateTableBodyStart(cleaned: string): number {
  let depth = 0;
  let bodyStart = -1;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    const char = cleaned[i];
    if (char === ")") {
      depth++;
    } else if (char === "(") {
      if (depth > 0) {
        depth--;
      } else {
        bodyStart = i;
        break;
      }
    }
  }
  if (bodyStart < 0) return -1;
  const beforeParen = cleaned.slice(0, bodyStart).trimEnd();
  const createTableRegex = /\bcreate\s+(?:(?:temp|temporary|global\s+temporary|local\s+temporary|or\s+replace)\s+)*table\b(?:\s+if\s+not\s+exists)?\s+[^();,]+$/i;
  if (!createTableRegex.test(beforeParen)) {
    return -1;
  }
  return bodyStart;
}

function findEnclosingAlterTableBodyStart(cleaned: string): number {
  let depth = 0;
  let bodyStart = -1;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    const char = cleaned[i];
    if (char === ")") {
      depth++;
    } else if (char === "(") {
      if (depth > 0) {
        depth--;
      } else {
        bodyStart = i;
        break;
      }
    }
  }
  if (bodyStart < 0) return -1;
  const beforeParen = cleaned.slice(0, bodyStart).trimEnd();
  if (!/\balter\s+table\b[\s\S]*?\badd\s*$/i.test(beforeParen)) {
    return -1;
  }
  return bodyStart;
}

function isCreateTableColumnTypeContext(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions);
  const bodyStart = findEnclosingCreateTableBodyStart(cleaned);
  if (bodyStart < 0) return false;

  let depth = 0;
  let segmentStart = bodyStart + 1;
  for (let index = bodyStart + 1; index < cleaned.length; index += 1) {
    const char = cleaned[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (char === "," && depth === 0) segmentStart = index + 1;
  }

  const segment = cleaned.slice(segmentStart).trim();
  return /^(?:[A-Za-z_#@][\w$#@]*|`[^`]+`|"[^"]+"|\[[^\]]+\])$/.test(segment);
}

function isAlterTableColumnTypeContext(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions);
  const bodyStart = findEnclosingAlterTableBodyStart(cleaned);
  if (bodyStart >= 0) {
    let depth = 0;
    let segmentStart = bodyStart + 1;
    for (let index = bodyStart + 1; index < cleaned.length; index += 1) {
      const char = cleaned[index];
      if (char === "(") depth += 1;
      else if (char === ")") depth = Math.max(0, depth - 1);
      else if (char === "," && depth === 0) segmentStart = index + 1;
    }
    const segment = cleaned.slice(segmentStart).trim();
    return /^(?:[A-Za-z_#@][\w$#@]*|`[^`]+`|"[^"]+"|\[[^\]]+\])$/.test(segment);
  }

  const alterRegex = /\balter\s+table\b[\s\S]*?\b(?:add(?:\s+column)?|alter\s+column|modify(?:\s+column)?)\s+(?:[A-Za-z_#@][\w$#@]*|`[^`]+`|"[^"]+"|\[[^\]]+\])$/i;
  return alterRegex.test(cleaned.trimEnd());
}

function isColumnDataTypeContext(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  return isCreateTableColumnTypeContext(beforeToken, databaseType, parameterOptions) || isAlterTableColumnTypeContext(beforeToken, databaseType, parameterOptions);
}

export function removeActiveTableCompletionReference(referencedTables: SqlCompletionReferencedTable[], prefix: string, qualifier?: string): SqlCompletionReferencedTable[] {
  const qualifierParts = qualifier
    ?.split(".")
    .filter(Boolean)
    .map((part) => normalizeIdentifierPart(part));
  if (!prefix) {
    if (!qualifierParts?.length) return referencedTables;
    const trailingName = qualifierParts[qualifierParts.length - 1]!;
    const trailingSchema = qualifierParts.length >= 2 ? qualifierParts[qualifierParts.length - 2] : undefined;
    return referencedTables.filter((table) => {
      if (table.alias || table.database) return true;
      if (normalizeIdentifierPart(table.name) !== trailingName) return true;
      const tableSchema = table.schema ? normalizeIdentifierPart(table.schema) : undefined;
      return tableSchema !== trailingSchema;
    });
  }
  const activeName = normalizeIdentifierPart(prefix);
  const activeSchema = qualifierParts?.length ? qualifierParts[qualifierParts.length - 1] : undefined;
  const activeDatabase = qualifierParts && qualifierParts.length >= 2 ? qualifierParts[qualifierParts.length - 2] : undefined;
  return referencedTables.filter((table) => {
    if (table.alias) return true;
    if (normalizeIdentifierPart(table.name) !== activeName) return true;
    if (activeSchema && table.schema && normalizeIdentifierPart(table.schema) !== activeSchema) return true;
    if (activeDatabase && table.database && normalizeIdentifierPart(table.database) !== activeDatabase) return true;
    return false;
  });
}

function detectCompletionContextKind(options: {
  qualifier?: string;
  exclusiveTableSuggestions: boolean;
  exclusiveColumnSuggestions: boolean;
  insertInfo: ReturnType<typeof detectInsertColumnListContext>;
  updateInfo: ReturnType<typeof detectUpdateCompletionContext>;
  inCallRoutineContext: boolean;
  oracleTableFunctionContext: boolean;
  afterTableTrigger: boolean;
  lastWord: string;
  statementKind: SqlStatementKind;
  suggestColumns: boolean;
  suggestRoutines: boolean;
}): SqlCompletionContextKind {
  if (options.insertInfo) return "column";
  if (options.updateInfo?.inSetClause) return "column";
  if (options.inCallRoutineContext) return "exec";
  if (options.qualifier && options.exclusiveColumnSuggestions) return "alias_column";
  if (options.suggestColumns) return options.qualifier ? "alias_column" : "column";
  if (options.oracleTableFunctionContext || options.suggestRoutines) return "routine";
  if (options.exclusiveTableSuggestions || options.afterTableTrigger) {
    if (options.statementKind === "insert" && options.lastWord === "into") return "insert_target";
    return options.lastWord === "join" ? "join" : "table";
  }
  return "keyword";
}

function parseTrailingIdentifierContext(input: string, databaseType?: DatabaseType): { start: number; prefix: string; prefixQuoted?: boolean; qualifier?: string; qualifierParts?: string[]; qualifierQuoted?: boolean[] } | null {
  if (databaseType === "sqlserver" && input.includes("[") && !input.endsWith("]")) {
    const tokens = tokenizeSqlSemantic(input, "sqlserver");
    const tail = tokens[tokens.length - 1];
    if (tail?.kind === "quoted_identifier" && tail.quote === "[" && tail.closed === false) {
      return parseTrailingIdentifierContext(`${input}]`, databaseType);
    }
  }
  if ((databaseType === "oceanbase-oracle" || databaseType === "saphana") && input.includes('"')) {
    const tokens = tokenizeSqlSemantic(input, databaseType === "saphana" ? "generic" : "oracle");
    const tail = tokens[tokens.length - 1];
    if (tail?.kind === "quoted_identifier" && tail.quote === '"' && tail.closed === false) {
      return parseTrailingIdentifierContext(`${input}"`, databaseType);
    }
  }
  if (/\s$/.test(input)) return null;
  let i = input.length - 1;
  while (i >= 0 && /\s/.test(input[i] ?? "")) i--;
  if (i < 0) return null;

  const endsWithDot = input[i] === ".";
  const tail = input.slice(0, endsWithDot ? i : i + 1);
  if (!tail) {
    return endsWithDot ? { start: i, prefix: "" } : null;
  }
  const parts: string[] = [];
  let index = tail.length;

  while (index > 0) {
    const parsed = parseTrailingIdentifierPart(tail, index, databaseType);
    if (!parsed) {
      const omittedSqlServerSchema = databaseType === "sqlserver" && tail[index - 1] === "." && parseTrailingIdentifierPart(tail, index - 1, databaseType);
      if (!omittedSqlServerSchema) break;
      parts.unshift(SQLSERVER_DEFAULT_SCHEMA);
      index -= 1;
      continue;
    }
    parts.unshift(parsed.raw);
    index = parsed.start;
    if (index <= 0 || tail[index - 1] !== ".") break;
    index -= 1;
  }

  if (parts.length === 0) return null;
  const start = index;

  if (parts.length >= 2 || endsWithDot) {
    const qualifierParts = (endsWithDot ? parts : parts.slice(0, -1)).map((part) => completionLookupIdentifier(part, databaseType));
    const rawPrefix = endsWithDot ? "" : unquoteIdentifier(parts[parts.length - 1] ?? "");
    const prefixPart = databaseType === "oceanbase-oracle" ? rawPrefix.replaceAll('""', '"') : rawPrefix;
    const qualifierValue = qualifierParts.join(".");
    return {
      start,
      prefix: prefixPart,
      qualifier: qualifierValue || undefined,
      qualifierParts: qualifierParts.length > 0 ? qualifierParts : undefined,
      qualifierQuoted: (endsWithDot ? parts : parts.slice(0, -1)).map((part) => part.startsWith('"')),
      prefixQuoted: !endsWithDot && parts[parts.length - 1]?.startsWith('"'),
    };
  }

  return {
    start,
    prefix: databaseType === "oceanbase-oracle" ? unquoteIdentifier(parts[0] ?? "").replaceAll('""', '"') : unquoteIdentifier(parts[0] ?? ""),
    prefixQuoted: parts[0]?.startsWith('"'),
  };
}

function parseTrailingIdentifierPart(input: string, endExclusive: number, databaseType?: DatabaseType): { start: number; raw: string } | null {
  if (endExclusive <= 0) return null;
  const end = endExclusive - 1;
  const tailChar = input[end];
  if (!tailChar) return null;

  if (tailChar === '"') {
    let start = end - 1;
    while (start >= 0) {
      if (input[start] === '"') {
        if (start > 0 && input[start - 1] === '"') {
          start -= 2;
          continue;
        }
        return { start, raw: input.slice(start, endExclusive) };
      }
      start -= 1;
    }
    return null;
  }

  if (tailChar === "`") {
    const start = input.lastIndexOf("`", end - 1);
    if (start < 0) return null;
    return { start, raw: input.slice(start, endExclusive) };
  }

  if (tailChar === "]") {
    let start = end - 1;
    while (start >= 0) {
      if (input[start] === "[") return { start, raw: input.slice(start, endExclusive) };
      start -= 1;
    }
    return null;
  }

  let start = endExclusive;

  while (start > 0) {
    let previous = start - 1;
    const low = input.charCodeAt(previous);
    if (previous > 0 && low >= 0xdc00 && low <= 0xdfff) {
      const high = input.charCodeAt(previous - 1);
      if (high >= 0xd800 && high <= 0xdbff) previous--;
    }
    const char = input.slice(previous, start);
    if (!SQL_IDENTIFIER_SUFFIX_CHAR.test(char) && !(databaseType === "mysql" && isFullwidthParenthesis(char))) break;
    start = previous;
  }
  if (start === endExclusive) return null;
  const raw = input.slice(start, endExclusive);
  const firstCodePoint = raw.codePointAt(0);
  if (firstCodePoint === undefined || (!SQL_IDENTIFIER_START_CHAR.test(String.fromCodePoint(firstCodePoint)) && !(databaseType === "mysql" && isFullwidthParenthesis(String.fromCodePoint(firstCodePoint))))) {
    return null;
  }

  return { start, raw };
}

/**
 * Check if the content before cursor is in a column-expected context.
 */
function isInColumnContext(beforeCursor: string, databaseType?: DatabaseType): boolean {
  if (!beforeCursor) return false;

  if (isInSelectListContext(beforeCursor)) return true;
  if (isInOrderOrGroupByContext(beforeCursor, databaseType)) return true;

  // Strip string literals
  const cleaned = beforeCursor.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, "''");

  // Get all words/tokens
  const lastWords = cleaned.trimEnd().split(/\s+/);
  // Do not treat an incomplete trailing identifier prefix (e.g. `FROM users or` while typing `ORDER BY`) as a completed column-introducing keyword.
  const lastCompleteWordIndex = /[A-Za-z_][\w$]*$/.test(cleaned) ? lastWords.length - 2 : lastWords.length - 1;

  // Check the last 3 words for column-context keywords
  for (let i = lastCompleteWordIndex; i >= Math.max(0, lastWords.length - 3); i--) {
    const rawWord = lastWords[i]?.toLowerCase() ?? "";
    if (/^[=<>!+\-/(,]$/.test(rawWord)) return true;
    const word = rawWord.replace(/[^a-z0-9.]/g, "");
    // Operators that indicate column context
    // Keywords that directly precede column expressions
    if (["where", "on", "having", "set", "and", "or", "not", "is", "like", "in", "between", "select", "returning"].includes(word)) {
      return true;
    }
    // "ORDER BY" / "GROUP BY" — when we see "by", check the word before it
    if (word === "by" && i > 0) {
      const prevWord = lastWords[i - 1]?.toLowerCase() ?? "";
      if (["order", "group"].includes(prevWord)) return true;
    }
  }

  return false;
}

function isInSelectListContext(beforeCursor: string): boolean {
  return scanSelectListContext(beforeCursor).inSelectList;
}

/**
 * `inSelectList` is true when the cursor sits directly in an open SELECT list.
 * `inSelectListParens` is true when it sits inside parentheses nested in one,
 * such as a function argument: `SELECT a, SUM(|`.
 */
function scanSelectListContext(beforeCursor: string): { inSelectList: boolean; inSelectListParens: boolean } {
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  const selectOpenByDepth = new Map<number, boolean>();
  const nestedInSelectByDepth = new Map<number, boolean>();

  for (let i = 0; i < beforeCursor.length; i++) {
    const ch = beforeCursor[i] ?? "";
    const next = beforeCursor[i + 1] ?? "";

    if (inSingleQuote) {
      if (ch === "\\" && next) {
        i++;
      } else if (ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (inDoubleQuote) {
      if (ch === '"' && next === '"') {
        i++;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      continue;
    }
    if (ch === "(") {
      const inheritsSelectList = selectOpenByDepth.get(depth) === true || nestedInSelectByDepth.get(depth) === true;
      depth++;
      nestedInSelectByDepth.set(depth, inheritsSelectList);
      continue;
    }
    if (ch === ")") {
      selectOpenByDepth.delete(depth);
      nestedInSelectByDepth.delete(depth);
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (!/[A-Za-z_]/.test(ch)) continue;

    let end = i + 1;
    while (end < beforeCursor.length && /[A-Za-z0-9_$]/.test(beforeCursor[end] ?? "")) end++;
    const word = beforeCursor.slice(i, end).toLowerCase();
    if (word === "select") {
      selectOpenByDepth.set(depth, true);
      nestedInSelectByDepth.delete(depth);
    } else if (word === "from") {
      selectOpenByDepth.set(depth, false);
      nestedInSelectByDepth.delete(depth);
    }
    i = end - 1;
  }

  return { inSelectList: selectOpenByDepth.get(depth) === true, inSelectListParens: nestedInSelectByDepth.get(depth) === true };
}

function isInJoinConditionContext(beforeCursor: string): boolean {
  const cleaned = beforeCursor
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, "''")
    .toLowerCase();
  const lastJoinIndex = cleaned.lastIndexOf(" join ");
  const currentJoinSegment = lastJoinIndex >= 0 ? cleaned.slice(lastJoinIndex) : cleaned;
  if (!/\bon\b/.test(currentJoinSegment)) return false;
  return /\b(?:on|and)\s+[a-z0-9_$]*$/i.test(currentJoinSegment);
}

function lastStandaloneKeywordIndex(cleaned: string, keyword: string): number {
  // `\bhaving\b` — a bare `lastIndexOf("having")` also anchors on identifiers
  // like `having_count` (t8y2/dbx#8953 review).
  const pattern = new RegExp(`\\b${keyword}\\b`, "g");
  let last = -1;
  for (let match = pattern.exec(cleaned); match; match = pattern.exec(cleaned)) {
    last = match.index;
  }
  return last;
}

function isInOrderOrGroupByContext(beforeCursor: string, databaseType?: DatabaseType): boolean {
  const cleaned = beforeCursor
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
    .toLowerCase();
  const lastOrderBy = cleaned.lastIndexOf("order by");
  const lastGroupBy = cleaned.lastIndexOf("group by");
  // SELECT aliases may be referenced inside HAVING for permissive engines
  // (MySQL family, SQLite family, DuckDB, BigQuery, Spark, Snowflake, ...),
  // so aliases stay visible there just like in ORDER BY/GROUP BY — but
  // confirmed rejecters (PostgreSQL family, SQL Server, DB2, Oracle family,
  // Trino, ...) hide them, and their "Unknown column" diagnostic keeps
  // flagging those (t8y2/dbx#8953 review).
  const lastHaving = lastStandaloneKeywordIndex(cleaned, "having");
  const lastContext = Math.max(lastOrderBy, lastGroupBy, lastHaving);
  if (lastContext < 0) return false;

  const segment = cleaned.slice(lastContext);
  if (/\b(?:where|limit|offset|union|intersect|except|join|from)\b/.test(segment)) return false;
  // An unknown database type keeps the permissive legacy behavior; only
  // dialects known to reject HAVING aliases lose the alias visibility
  // (everything else — Spark, Snowflake, Hive family, unlisted types —
  // stays permissive).
  if (lastContext === lastHaving && rejectsAliasReferenceInHaving(databaseType)) return false;
  return true;
}

function isInGroupByContext(beforeCursor: string): boolean {
  const cleaned = beforeCursor
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
    .toLowerCase();
  const lastGroupBy = cleaned.lastIndexOf("group by");
  if (lastGroupBy < 0) return false;
  // Make sure GROUP BY is after ORDER BY (if both exist) — we want the closest
  const lastOrderBy = cleaned.lastIndexOf("order by");
  if (lastOrderBy > lastGroupBy) return false;
  const segment = cleaned.slice(lastGroupBy);
  return !/\b(?:where|having|limit|offset|union|intersect|except|join|from)\b/.test(segment);
}

function isEmptyGroupByContext(beforeCursor: string): boolean {
  if (!isInGroupByContext(beforeCursor)) return false;
  const cleaned = beforeCursor
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
    .toLowerCase();
  const lastGroupBy = cleaned.lastIndexOf("group by");
  return lastGroupBy >= 0 && cleaned.slice(lastGroupBy + "group by".length).trim().length === 0;
}

const AGGREGATE_FUNCTION_PATTERN = /^(COUNT|SUM|AVG|MIN|MAX|GROUP_CONCAT|STRING_AGG|ARRAY_AGG|JSON_ARRAYAGG|JSON_OBJECTAGG)\s*\(/i;

function extractNonAggregatedSelectColumns(sql: string): string[] {
  const selectList = extractSelectList(sql);
  if (!selectList) return [];

  const columns: string[] = [];
  for (const expression of splitTopLevel(selectList, ",")) {
    const trimmed = expression.trim();
    if (trimmed === "*") continue;
    if (AGGREGATE_FUNCTION_PATTERN.test(trimmed)) continue;

    const colName = extractSelectColumnNameFromExpression(trimmed);
    if (colName) columns.push(colName);
  }

  return columns;
}

function detectOnStar(beforeCursor: string): boolean {
  // Cursor is right after * in SELECT clause
  return /\bselect\b[^;]*\*$/i.test(beforeCursor);
}

function detectComparisonLeftColumn(beforeCursor: string): string | undefined {
  // Match: column_name = | column.column = | alias.column =
  const match = /\b([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)\s*(?:=|!=|<>|>=|<=|>|<)\s*$/i.exec(beforeCursor);
  return match?.[1];
}

function startsMysqlWherePredicate(beforeIdentifier: string, parameterOptions?: SqlBracedParameterOptions): boolean {
  if (!/\b(?:where|and|or)$/i.test(beforeIdentifier)) return false;
  const tokens = tokenizeSqlSemantic(beforeIdentifier, "mysql", { parameterOptions }).filter((token) => token.kind !== "comment");
  const last = tokens[tokens.length - 1];
  if (last?.kind !== "word" || !["where", "and", "or"].includes(last.normalized)) return false;
  if (last.normalized === "where") return true;
  for (let index = tokens.length - 2; index >= 0; index--) {
    const token = tokens[index]!;
    if (token.kind !== "word" || token.depth !== last.depth) continue;
    if (token.normalized === "where") return true;
    if (["between", "case", "select", "from", "on", "group", "order", "having", "limit", "set", "join"].includes(token.normalized)) return false;
  }
  return false;
}

function detectInsertColumnListContext(beforeCursor: string): { table: string; database?: string; schema?: string; nameQuoted?: boolean; schemaQuoted?: boolean } | null {
  // Keep quoted identifiers intact so schema/table targets resolve to their
  // real names instead of placeholder string contents.
  const cleaned = beforeCursor.replace(/'[^']*'/g, "''");
  const identifier = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][\\w$]*)';
  const qualifiedIdentifier = `${identifier}(?:\\.${identifier}){0,2}`;
  // MySQL's `INSERT IGNORE INTO` targets a table the same way as `INSERT INTO`.
  const match = new RegExp(`\\binsert\\s+(?:ignore\\s+)?into\\s+(${qualifiedIdentifier})\\s*\\([^)]*$`, "i").exec(cleaned);
  if (!match) return null;
  const fullTable = match[1];
  if (!fullTable) return null;
  const parts = splitQualifiedNameParts(fullTable);
  const rawParts = splitQualifiedNameRawParts(fullTable);
  const table = parts[parts.length - 1];
  if (!table) return null;
  return {
    table,
    database: parts.length >= 3 ? parts[parts.length - 3] : undefined,
    schema: parts.length >= 2 ? parts[parts.length - 2] : undefined,
    nameQuoted: isQuotedIdentifier(rawParts[rawParts.length - 1]),
    schemaQuoted: parts.length >= 2 ? isQuotedIdentifier(rawParts[rawParts.length - 2]) : undefined,
  };
}

const UPDATE_CLAUSE_END_KEYWORDS = new Set(["where", "from", "returning", "order", "limit", "output", "using", "option"]);
const UPDATE_LEADING_MODIFIERS = new Set(["low_priority", "ignore", "only"]);
const SQLITE_UPDATE_CONFLICT_ACTIONS = new Set(["abort", "fail", "ignore", "replace", "rollback"]);
const UPDATE_ASSIGNMENT_OPERATORS = new Set(["=", ":=", "+=", "-=", "*=", "/=", "%=", "&=", "^=", "|="]);
const UPDATE_TARGET_ALIAS_STOP_WORDS = new Set(["set", "where", "from", "join", "straight_join", "left", "right", "inner", "outer", "cross", "full", "natural", "as", "returning", "order", "limit", "output", "using", "on"]);
const UPDATE_RHS_INCOMPLETE_KEYWORDS = new Set(["and", "or", "not", "is", "in", "like", "ilike", "between", "case", "when", "then", "else", "as", "over", "distinct", "all", "any", "some"]);
const SQLSERVER_UPDATE_STATISTICS_SCOPE_WORDS = new Set(["all", "index", "table"]);

function detectUpdateCompletionContext(beforeCursor: string, databaseType?: DatabaseType, parameterOptions?: SqlBracedParameterOptions): { target: { table: string; schema?: string }; afterTarget: boolean; inSetClause: boolean; inSetTargetColumn: boolean; afterSetAssignments: boolean } | null {
  if (!/\bupdate\b/i.test(beforeCursor)) return null;
  const dialectId = resolveSqlDialectId({ databaseType });
  const tokens = tokenizeSqlSemantic(beforeCursor, dialectId, {
    mysqlDashCommentRequiresWhitespace: !!databaseType && MYSQL_DASH_COMMENT_DIALECTS.has(databaseType),
    mysqlBackslashEscape: !!databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(databaseType),
    parameterOptions,
  }).filter((token) => token.kind !== "comment");
  if (tokens.length === 0) return null;

  let updateIndex = -1;
  const firstDepthZeroWord = tokens.find((token) => token.depth === 0 && token.kind === "word")?.normalized;
  if (firstDepthZeroWord === "update") {
    updateIndex = tokens.findIndex((token) => token.depth === 0 && token.kind === "word" && token.normalized === "update");
  } else if (firstDepthZeroWord === "with") {
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.depth !== 0 || token.kind !== "word") continue;
      if (token.normalized === "update") {
        updateIndex = index;
        break;
      }
      if (token.normalized === "select" || token.normalized === "insert" || token.normalized === "delete" || token.normalized === "merge") {
        return null;
      }
    }
  }
  if (updateIndex < 0) return null;

  let index = updateIndex + 1;
  if (tokens[index]?.kind === "word" && (tokens[index]!.normalized === "statistics" || (SQLSERVER_UPDATE_STATISTICS_SCOPE_WORDS.has(tokens[index]!.normalized) && tokens[index + 1]?.kind === "word" && tokens[index + 1]!.normalized === "statistics"))) {
    return null;
  }

  while (index < tokens.length) {
    const token = tokens[index];
    if (!token || token.depth !== 0 || token.kind !== "word") break;
    const next = tokens[index + 1];
    if (UPDATE_LEADING_MODIFIERS.has(token.normalized) && next && !(next.kind === "word" && (next.normalized === "set" || next.normalized === "where"))) {
      index += 1;
      continue;
    }
    if (token.normalized === "or" && next?.kind === "word" && SQLITE_UPDATE_CONFLICT_ACTIONS.has(next.normalized)) {
      index += 2;
      continue;
    }
    if (token.normalized === "top") {
      let afterTop = index;
      if (next?.text === "(") {
        let close = index + 2;
        while (close < tokens.length && !(tokens[close]?.text === ")" && tokens[close]?.depth === 0)) close += 1;
        if (close < tokens.length) afterTop = close + 1;
      } else if (next?.kind === "number") {
        afterTop = index + 2;
      }
      if (afterTop > index) {
        if (tokens[afterTop]?.kind === "word" && tokens[afterTop]?.normalized === "percent") afterTop += 1;
        index = afterTop;
        continue;
      }
    }
    break;
  }

  const parts: string[] = [];
  while (index < tokens.length) {
    const token = tokens[index];
    if (!token || token.depth !== 0 || (token.kind !== "word" && token.kind !== "quoted_identifier")) break;
    parts.push(databaseType === "postgres" && token.kind === "word" ? token.text.toLowerCase() : unquoteIdentifier(token.text));
    index += 1;
    if (tokens[index]?.depth === 0 && tokens[index]?.text === ".") {
      index += 1;
      // SQL Server omitted default schema `db..table`
      if (dialectId === "sqlserver" && tokens[index]?.depth === 0 && tokens[index]?.text === ".") {
        parts.push("dbo");
        index += 1;
      }
      continue;
    }
    break;
  }
  const table = parts[parts.length - 1];
  if (!table) return null;
  const schema = parts.length >= 2 ? parts[parts.length - 2] : undefined;
  const target = schema ? { schema, table } : { table };

  let setIndex = -1;
  for (let i = index; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.depth === 0 && token.kind === "word" && token.normalized === "set") {
      setIndex = i;
      break;
    }
  }

  if (setIndex < 0) {
    const trailingSpace = /\s$/.test(beforeCursor);
    const remaining = tokens.slice(index);
    let afterTarget = false;
    if (remaining.length === 0) {
      afterTarget = trailingSpace;
    } else if (remaining.length === 1) {
      const only = remaining[0]!;
      afterTarget = only.depth === 0 && (only.kind === "word" || only.kind === "quoted_identifier");
    } else if (remaining.length === 2) {
      const [first, second] = remaining;
      if (first?.depth === 0 && second?.depth === 0) {
        if (first.kind === "word" && first.normalized === "as" && (second.kind === "word" || second.kind === "quoted_identifier")) {
          afterTarget = trailingSpace;
        } else if ((first.kind === "word" || first.kind === "quoted_identifier") && !(first.kind === "word" && UPDATE_TARGET_ALIAS_STOP_WORDS.has(first.normalized)) && second.kind === "word") {
          afterTarget = true;
        }
      }
    } else if (remaining.length === 3) {
      const [first, second, third] = remaining;
      if (first?.depth === 0 && second?.depth === 0 && third?.depth === 0 && first.kind === "word" && first.normalized === "as" && (second.kind === "word" || second.kind === "quoted_identifier") && third.kind === "word") {
        afterTarget = true;
      }
    }
    return { target, afterTarget, inSetClause: false, inSetTargetColumn: false, afterSetAssignments: false };
  }

  let side: "lhs" | "rhs" = "lhs";
  let inLhsTuple = false;
  let cursorDepth = 0;
  let rhsStartIndex = -1;
  const nestedSelectDepths = new Set<number>();
  for (let i = setIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.depth === 0 && token.kind === "word" && UPDATE_CLAUSE_END_KEYWORDS.has(token.normalized)) {
      return { target, afterTarget: false, inSetClause: false, inSetTargetColumn: false, afterSetAssignments: false };
    }
    if (token.kind === "punctuation" && (token.text === "(" || token.text === "\uFF08")) {
      if (token.depth === 0 && side === "lhs") inLhsTuple = true;
      cursorDepth = token.depth + 1;
    } else if (token.kind === "punctuation" && (token.text === ")" || token.text === "\uFF09")) {
      if (token.depth === 0 && inLhsTuple) inLhsTuple = false;
      cursorDepth = token.depth;
      for (const depth of nestedSelectDepths) {
        if (depth > cursorDepth) nestedSelectDepths.delete(depth);
      }
    } else {
      cursorDepth = token.depth;
      if (token.depth > 0 && token.kind === "word" && (token.normalized === "select" || token.normalized === "with")) {
        nestedSelectDepths.add(token.depth);
      } else if (token.depth === 0) {
        if (side === "lhs" && token.kind === "operator" && UPDATE_ASSIGNMENT_OPERATORS.has(token.text)) {
          side = "rhs";
          inLhsTuple = false;
          rhsStartIndex = i;
        } else if (token.kind === "punctuation" && token.text === ",") {
          side = "lhs";
          inLhsTuple = false;
          rhsStartIndex = -1;
        }
      }
    }
  }

  if (nestedSelectDepths.size > 0) {
    return { target, afterTarget: false, inSetClause: false, inSetTargetColumn: false, afterSetAssignments: false };
  }

  const inSetTargetColumn = side === "lhs" && (cursorDepth === 0 || (inLhsTuple && cursorDepth === 1));
  const last = tokens[tokens.length - 1];
  const prev = tokens[tokens.length - 2];
  const afterSetAssignments =
    side === "rhs" &&
    cursorDepth === 0 &&
    rhsStartIndex >= 0 &&
    tokens.length - 2 > rhsStartIndex &&
    !!last &&
    last.depth === 0 &&
    last.kind === "word" &&
    last.span.end === beforeCursor.length &&
    !!prev &&
    prev.span.end < last.span.start &&
    prev.kind !== "operator" &&
    prev.text !== "(" &&
    prev.text !== "," &&
    prev.text !== "." &&
    !(prev.kind === "word" && UPDATE_RHS_INCOMPLETE_KEYWORDS.has(prev.normalized));

  return { target, afterTarget: false, inSetClause: true, inSetTargetColumn, afterSetAssignments };
}

function detectDeleteCompletionContext(beforeCursor: string): { target?: { table: string; schema?: string }; afterTarget: boolean } | null {
  const cleaned = beforeCursor.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
  const match = /^\s*delete(?:\s+[A-Za-z_][\w$]*)?\s+from\s+((?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*))?)(?:\s+(?:as\s+)?([A-Za-z_][\w$]*))?/i.exec(cleaned);
  if (!match) return /^\s*delete\s+(?:from\s+)?[A-Za-z_][\w$]*$/i.test(cleaned) ? { afterTarget: false } : null;
  const [first, second] = splitQualifiedName(match[1] ?? "");
  const target = first ? (second ? { schema: first, table: second } : { table: first }) : undefined;
  const afterTargetText = cleaned.slice(match[0].length).trimStart();
  return { target, afterTarget: !afterTargetText || /^[A-Za-z_][\w$]*$/i.test(afterTargetText) };
}

function detectOracleTableFunctionContext(beforeCursor: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeCursor, databaseType, parameterOptions);
  return /\b(?:from|join)\s+table\s*\(\s*(?:(?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)\.){0,2}[A-Za-z_][\w$]*$/i.test(cleaned);
}

function preferredKeywordsForCompletion(
  beforeCursor: string,
  beforeToken: string,
  selectListColumnContext: boolean,
  exclusiveTableSuggestions: boolean,
  updateInfo: ReturnType<typeof detectUpdateCompletionContext>,
  deleteInfo: ReturnType<typeof detectDeleteCompletionContext>,
  databaseType: DatabaseType | undefined,
  driverProfile?: string,
  parameterOptions?: SqlBracedParameterOptions,
): string[] {
  const keywords: string[] = [];
  if (databaseType !== "sqlserver" && databaseType !== "sqlite" && /^create\s+or$/i.test(maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions).trim())) {
    keywords.push("REPLACE");
  }
  if (selectListColumnContext && hasSelectListExpression(beforeCursor, databaseType, parameterOptions)) keywords.push("FROM");
  if (isAfterJoinModifierContext(beforeCursor, databaseType, parameterOptions)) keywords.push("JOIN");
  if (!exclusiveTableSuggestions && isAfterSelectBodyExpression(beforeToken, databaseType, parameterOptions)) {
    if (databaseType === "mysql" && /\s(?:force|ignore|use)$/i.test(beforeToken)) keywords.push("INDEX");
    keywords.push("LIMIT");
  }
  if (isAfterConditionExpression(beforeToken, databaseType, parameterOptions)) keywords.push("AND", "OR");
  keywords.push(...dropTableIfExistsKeywords(beforeToken, databaseType, parameterOptions));
  if (updateInfo?.afterTarget) keywords.push("SET");
  if (updateInfo?.afterSetAssignments) keywords.push("WHERE");
  if (deleteInfo?.afterTarget) keywords.push("WHERE");
  keywords.push(...driverProfileContextKeywords(driverProfile, { beforeCursor, beforeToken, databaseType }));
  return keywords;
}

const DROP_TABLE_NAME_SLOT_PATTERN = /^\s*drop\s+(?:temporary\s+)?table\s+if\s+exists$/i;

function showCreateTableTarget(sql: string, nameStart: number, options: SqlSemanticBuildOptions): SqlCompletionContext["showCreateTableTarget"] {
  if (!/\bshow\b/i.test(sql)) return undefined;
  const dialect = resolveSqlDialectId(options);
  if (dialect !== "mysql" && dialect !== "doris") return undefined;
  const beforeName = maskSqlLiteralsAndComments(sql.slice(0, nameStart), options.databaseType, options.parameterOptions);
  if (/^\s*show\s+create\s+table\s+$/i.test(beforeName)) return "table";
  if (/^\s*show\s+create\s+table(?:\s|$)/i.test(beforeName)) return "complete";
  return undefined;
}
const DROP_TABLE_IF_SLOT_PATTERN = /^\s*drop\s+(?:temporary\s+)?table$/i;
const DROP_TABLE_EXISTS_SLOT_PATTERN = /^\s*drop\s+(?:temporary\s+)?table\s+if$/i;

/** `DROP TABLE IF EXISTS |` expects a table name, but `exists` is not a table trigger keyword (#14113). */
function isAfterDropTableIfExists(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  return DROP_TABLE_NAME_SLOT_PATTERN.test(maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions).trim());
}

/** Offer the optional `IF EXISTS` words while a DROP TABLE statement is still waiting for them. */
function dropTableIfExistsKeywords(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): string[] {
  const cleaned = maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions).trim();
  if (DROP_TABLE_IF_SLOT_PATTERN.test(cleaned)) return ["IF"];
  if (DROP_TABLE_EXISTS_SLOT_PATTERN.test(cleaned)) return ["EXISTS"];
  return [];
}

function hasSelectListExpression(beforeCursor: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeCursor, databaseType, parameterOptions).trimEnd();
  const selectIndex = lastTopLevelKeywordIndex(cleaned, "select");
  if (selectIndex < 0) return false;
  const afterSelect = cleaned.slice(selectIndex + "select".length).trim();
  return !!afterSelect && !/^distinct\s*$/i.test(afterSelect);
}

function isAfterSelectBodyExpression(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions).trimEnd();
  if (!/^\s*(?:with\b[\s\S]*\bselect\b|select\b)/i.test(cleaned)) return false;
  if (!/\bfrom\b/i.test(cleaned)) return false;
  if (/\b(?:limit|offset|union|intersect|except)\b/i.test(cleaned)) return false;
  if (/[,.(+\-*/%<>=!&|]$/.test(cleaned)) return false;
  const lastKeyword = /\b([A-Za-z_][\w$]*)\s*$/.exec(cleaned)?.[1]?.toLowerCase();
  if (lastKeyword && SELECT_BODY_INCOMPLETE_TAIL_KEYWORDS.has(lastKeyword)) return false;
  return true;
}

/**
 * A complete `ON a = b` predicate also ends a condition where a clause keyword can
 * come next. `isInColumnContext` treats the operators in that predicate as "a column
 * goes here", which kept `suggestColumns` true and silenced the keyword ranking after
 * `LEFT JOIN … ON …` (#13283).
 */
function isAfterJoinOnCondition(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions).trimEnd();
  // Only SELECT/WITH statements: in `UPDATE … JOIN … ON …` a top-level ON also
  // exists, but the boost is not wanted while SET assignments continue.
  if (!/^\s*(select|with)\b/i.test(cleaned)) return false;
  const lastOn = lastTopLevelKeywordIndex(cleaned, "on");
  if (lastOn < 0) return false;
  // Once a later clause boundary follows the join predicate, the cursor is in
  // that clause (WHERE column, GROUP BY expression, LIMIT number, UNION branch),
  // not at a clause-keyword position.
  const lastClauseBoundary = Math.max(
    lastTopLevelKeywordIndex(cleaned, "where"),
    lastTopLevelKeywordIndex(cleaned, "group"),
    lastTopLevelKeywordIndex(cleaned, "order"),
    lastTopLevelKeywordIndex(cleaned, "having"),
    lastTopLevelKeywordIndex(cleaned, "limit"),
    lastTopLevelKeywordIndex(cleaned, "offset"),
    lastTopLevelKeywordIndex(cleaned, "union"),
    lastTopLevelKeywordIndex(cleaned, "intersect"),
    lastTopLevelKeywordIndex(cleaned, "except"),
  );
  if (lastClauseBoundary > lastOn) return false;
  const lastKeyword = /\b([A-Za-z_][\w$]*)\s*$/.exec(cleaned)?.[1]?.toLowerCase();
  if (lastKeyword && CONDITION_INCOMPLETE_TAIL_KEYWORDS.has(lastKeyword)) return false;
  if (lastKeyword && SELECT_BODY_INCOMPLETE_TAIL_KEYWORDS.has(lastKeyword) && !JOIN_MODIFIERS.has(lastKeyword)) return false;
  return isExpressionTailComplete(cleaned);
}

const SELECT_BODY_INCOMPLETE_TAIL_KEYWORDS = new Set(["where", "and", "or", "not", "having", "group", "order", "by", "on", "is", "in", "like", "between", ...JOIN_MODIFIERS]);
const CONDITION_INCOMPLETE_TAIL_KEYWORDS = new Set(["where", "and", "or", "not", "having", "on", "is", "in", "like", "between", "exists"]);

function isAfterConditionExpression(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions).trimEnd();
  if (!hasActiveConditionClause(cleaned)) return false;
  const lastKeyword = /\b([A-Za-z_][\w$]*)\s*$/.exec(cleaned)?.[1]?.toLowerCase();
  if (lastKeyword && CONDITION_INCOMPLETE_TAIL_KEYWORDS.has(lastKeyword)) return false;
  return isExpressionTailComplete(cleaned);
}

function isAfterJoinModifierContext(beforeCursor: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  const cleaned = maskSqlLiteralsAndComments(beforeCursor, databaseType, parameterOptions).trimEnd();
  const modifier = /\b([A-Za-z_][\w$]*)\s*$/.exec(cleaned)?.[1]?.toLowerCase();
  if (!modifier || !JOIN_MODIFIERS.has(modifier)) return false;

  const beforeModifier = cleaned.slice(0, cleaned.length - modifier.length).trimEnd();
  const lastTableIntro = Math.max(lastTopLevelKeywordIndex(beforeModifier, "from"), lastTopLevelKeywordIndex(beforeModifier, "join"));
  if (lastTableIntro < 0) return false;

  const lastClauseBoundary = Math.max(
    lastTopLevelKeywordIndex(beforeModifier, "where"),
    lastTopLevelKeywordIndex(beforeModifier, "group"),
    lastTopLevelKeywordIndex(beforeModifier, "order"),
    lastTopLevelKeywordIndex(beforeModifier, "having"),
    lastTopLevelKeywordIndex(beforeModifier, "limit"),
    lastTopLevelKeywordIndex(beforeModifier, "offset"),
    lastTopLevelKeywordIndex(beforeModifier, "union"),
    lastTopLevelKeywordIndex(beforeModifier, "intersect"),
    lastTopLevelKeywordIndex(beforeModifier, "except"),
  );
  if (lastClauseBoundary > lastTableIntro) return false;

  const tableSegment = beforeModifier
    .slice(lastTableIntro)
    .replace(/^\s*(?:from|join)\b/i, "")
    .trim();
  return tableSegment.length > 0;
}

function hasActiveConditionClause(sql: string): boolean {
  const lower = sql.toLowerCase();
  const whereIndex = lastTopLevelKeywordIndex(lower, "where");
  const havingIndex = lastTopLevelKeywordIndex(lower, "having");
  const onIndex = lastTopLevelKeywordIndex(lower, "on");
  const conditionIndex = Math.max(whereIndex, havingIndex, onIndex);
  if (conditionIndex < 0) return false;
  const afterCondition = lower.slice(conditionIndex);
  return !/\b(?:group\s+by|order\s+by|limit|offset|union|intersect|except)\b/.test(afterCondition);
}

function isExpressionTailComplete(sql: string): boolean {
  const trimmed = sql.trimEnd();
  if (!trimmed) return false;
  const lastChar = trimmed[trimmed.length - 1] ?? "";
  if (/[,.(+\-*/%<>=!&|]$/.test(lastChar)) return false;
  return /(?:\)|\]|\b(?:true|false|null)\b|`[^`]+`|"[^"]*"|''|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][\w$]*\b)$/i.test(trimmed);
}

function lastTopLevelKeywordIndex(sql: string, keyword: string): number {
  const lower = sql.toLowerCase();
  const target = keyword.toLowerCase();
  let depth = 0;
  let lastIndex = -1;
  for (let index = 0; index < lower.length; index++) {
    const ch = lower[index] ?? "";
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && lower.startsWith(target, index) && !isIdentifierPart(lower[index - 1]) && !isIdentifierPart(lower[index + target.length])) {
      lastIndex = index;
      index += target.length - 1;
    }
  }
  return lastIndex;
}

// Dialects whose unquoted identifiers are ANSI/ASCII-only in practice; matching a Unicode
// unquoted token as a table reference there is a false-positive risk. Everything else defaults
// to Unicode support (MySQL/Postgres/SQL Server/SQLite/DuckDB and the many Chinese-vendor
// engines this product supports legitimately use non-ASCII unquoted identifiers).
const ASCII_ONLY_UNQUOTED_IDENTIFIER_DATABASES = new Set<DatabaseType>(["clickhouse", "snowflake", "bigquery", "hive", "argo", "transwarp", "spark", "trino", "prestosql", "impala", "db2", "teradata"]);

// Dialects where a bare "--" needs trailing whitespace/EOL to start a comment, since MySQL
// reserves unspaced "--" for double-negation (e.g. `SELECT 1--1`). Scoped to mysql itself plus
// its wire-protocol-compatible clones confirmed to share this exact parser quirk; other
// MySQL-family members (hive, impala, spark, access, databend, tdengine, kyuubi) are left out
// since their grammars aren't confirmed to share it, and the safe default (unchanged behavior,
// bare "--" always starts a comment) is correct there.
const MYSQL_DASH_COMMENT_DIALECTS = new Set<DatabaseType>(["mysql", "doris", "starrocks"]);

// Dialects that use MySQL-style backslash escaping (`\'`) inside '...' strings by convention.
// Deliberately a *different, wider* set than MYSQL_DASH_COMMENT_DIALECTS above: that one is
// narrowly scoped to a confirmed MySQL-only parser quirk (the "--" double-negation rule), while
// backslash escaping is a much more widely shared trait across MySQL's wire-protocol/grammar
// lineage -- confirmed by a real regression where Hive (not in MYSQL_DASH_COMMENT_DIALECTS) lost
// a table reference because its backslash-escaped string wasn't recognized. Not applied
// unconditionally to every dialect: see readQuotedString's doc comment in semantic/tokens.ts for
// why that's unsafe (a trailing backslash before a closing quote in a dialect that doesn't escape
// it, e.g. a Postgres Windows-path string literal, would misread the real closing quote as
// escaped and swallow the rest of the query).
// The authoritative set lives in sqlStatementRanges.ts (the statement splitter depends on it too);
// import it here to keep a single source of truth.

// Table/schema/db unquoted-identifier continue class needs @ and # in addition to what
// SQL_IDENTIFIER_CONTINUE_CHAR covers, so splice its inner class body into a locally-built class
// instead of retyping the same Unicode escapes by hand.
const TABLE_REF_UNQUOTED_CONTINUE_SOURCE = `[@#${SQL_IDENTIFIER_CONTINUE_CHAR.source.slice(1, -1)}]`;
// The start class intentionally excludes '@' (unlike SQL_IDENTIFIER_START_CHAR, which includes
// it for a different purpose at its own call sites), so it's kept as its own small literal.
const TABLE_REF_UNQUOTED_START_SOURCE = "[_\\p{ID_Start}]";
const TABLE_REF_UNQUOTED_IDENTIFIER_UNICODE = `${TABLE_REF_UNQUOTED_START_SOURCE}${TABLE_REF_UNQUOTED_CONTINUE_SOURCE}*`;
const TABLE_REF_UNQUOTED_IDENTIFIER_ASCII = "[A-Za-z_][\\w$@#]*";
// Alias-group continue class is character-for-character identical to SQL_IDENTIFIER_CONTINUE_CHAR.
const TABLE_REF_ALIAS_UNICODE = `${TABLE_REF_UNQUOTED_START_SOURCE}${SQL_IDENTIFIER_CONTINUE_CHAR.source}*`;
const TABLE_REF_ALIAS_ASCII = "[A-Za-z_][\\w$]*";

const TABLE_REF_QUOTED_IDENTIFIER = `(?:"[^"]+"|\`[^\`]+\`|\\[[^\\]]+\\])`;

// Keywords that introduce a table reference, deduplicated into one array so buildTableRefPattern's
// regex has a single source of truth instead of an inline copy.
const TABLE_REF_INTRODUCER_KEYWORDS = ["from", "join", "straight_join", "update", "apply"];
const TABLE_REF_NON_UPDATE_INTRODUCERS = ["from", "join", "straight_join", "apply"];
const UPDATE_TABLE_MODIFIER_SEGMENT = "(?:(?:low_priority|ignore|only)(?=\\s+(?!set\\b|where\\b))|or\\s+(?:abort|fail|ignore|replace|rollback)(?=\\s+(?!set\\b|where\\b))|top\\s*(?:\\([^)]*\\)|\\d+)(?:\\s+percent)?(?=\\s+(?!set\\b|where\\b)))";
const NON_MUTATION_UPDATE_PREFIX_PATTERN = /\b(?:for|on|do|then|key|before|after|of|grant|revoke|deny)\s*$/i;

function buildTableRefPattern(unquotedIdentifier: string, aliasIdentifier: string, allowSqlServerDoubleDot: boolean): RegExp {
  const identifier = `(?:${TABLE_REF_QUOTED_IDENTIFIER}|${unquotedIdentifier})`;
  const alias = `(?:${TABLE_REF_QUOTED_IDENTIFIER}|${aliasIdentifier})`;
  const qualifiedSeparator = allowSqlServerDoubleDot ? `\\.(?:${identifier}|\\.${identifier})` : `\\.${identifier}`;
  return new RegExp(`\\b(?:${TABLE_REF_NON_UPDATE_INTRODUCERS.join("|")}|update(?:\\s+${UPDATE_TABLE_MODIFIER_SEGMENT})*)\\s+(${identifier}(?:${qualifiedSeparator}){0,3})(?:\\s+(?:as\\s+)?(${alias}))?`, "giu");
}

function buildCommaTableRefPattern(unquotedIdentifier: string, aliasIdentifier: string, allowSqlServerDoubleDot: boolean): RegExp {
  const identifier = `(?:${TABLE_REF_QUOTED_IDENTIFIER}|${unquotedIdentifier})`;
  const alias = `(?:${TABLE_REF_QUOTED_IDENTIFIER}|${aliasIdentifier})`;
  const qualifiedSeparator = allowSqlServerDoubleDot ? `\\.(?:${identifier}|\\.${identifier})` : `\\.${identifier}`;
  return new RegExp(`\\s*,\\s*(${identifier}(?:${qualifiedSeparator}){0,3})(?:\\s+(?:as\\s+)?(${alias}))?`, "giuy");
}

const TABLE_REF_MYSQL_IDENTIFIER = `[_\\p{ID_Start}${MYSQL_FULLWIDTH_IDENTIFIER_CHARACTERS}][@#${SQL_IDENTIFIER_CONTINUE_CHAR.source.slice(1, -1)}${MYSQL_FULLWIDTH_IDENTIFIER_CHARACTERS}]*`;
const TABLE_REF_MYSQL_ALIAS = `[_\\p{ID_Start}${MYSQL_FULLWIDTH_IDENTIFIER_CHARACTERS}][${SQL_IDENTIFIER_CONTINUE_CHAR.source.slice(1, -1)}${MYSQL_FULLWIDTH_IDENTIFIER_CHARACTERS}]*`;

// Precompiled once at module load (not per extractReferencedTables call) since this runs on
// effectively every keystroke through the SQL editor's completion pipeline.
const TABLE_REF_PATTERN_ASCII = buildTableRefPattern(TABLE_REF_UNQUOTED_IDENTIFIER_ASCII, TABLE_REF_ALIAS_ASCII, false);
const TABLE_REF_PATTERN_UNICODE_DEFAULT = buildTableRefPattern(TABLE_REF_UNQUOTED_IDENTIFIER_UNICODE, TABLE_REF_ALIAS_UNICODE, false);
const TABLE_REF_PATTERN_UNICODE_SQLSERVER = buildTableRefPattern(TABLE_REF_UNQUOTED_IDENTIFIER_UNICODE, TABLE_REF_ALIAS_UNICODE, true);
const TABLE_REF_PATTERN_MYSQL = buildTableRefPattern(TABLE_REF_MYSQL_IDENTIFIER, TABLE_REF_MYSQL_ALIAS, false);

const COMMA_TABLE_REF_PATTERN_ASCII = buildCommaTableRefPattern(TABLE_REF_UNQUOTED_IDENTIFIER_ASCII, TABLE_REF_ALIAS_ASCII, false);
const COMMA_TABLE_REF_PATTERN_UNICODE_DEFAULT = buildCommaTableRefPattern(TABLE_REF_UNQUOTED_IDENTIFIER_UNICODE, TABLE_REF_ALIAS_UNICODE, false);
const COMMA_TABLE_REF_PATTERN_UNICODE_SQLSERVER = buildCommaTableRefPattern(TABLE_REF_UNQUOTED_IDENTIFIER_UNICODE, TABLE_REF_ALIAS_UNICODE, true);
const COMMA_TABLE_REF_PATTERN_MYSQL = buildCommaTableRefPattern(TABLE_REF_MYSQL_IDENTIFIER, TABLE_REF_MYSQL_ALIAS, false);

const FUNCTION_FROM_CLAUSE_PREFIX_PATTERN = /\b(?:substring|trim|extract|overlay)\s*\([^()]*$/i;

/**
 * Masks string literals and comments so keyword/table-reference scanning never mistakes text
 * inside them for real SQL (e.g. `'from 测试表'` or `-- from 测试表`). Built on
 * tokenizeSqlSemantic's own dialect-aware scan (the same one used for statement-span/lexical-
 * context detection elsewhere in this file) rather than a hand-rolled lexer, so backtick- and
 * bracket-quoted identifier spans are skipped correctly for free.
 *
 * `"..."` is dialect-ambiguous: Postgres/SQL Server/generic always treat it as identifier
 * quoting, while MySQL's own dialect adapter (see semantic/dialect.ts) also lists '"' as a valid
 * identifierQuotes entry -- but only because MySQL *can* be run with the ANSI_QUOTES sql_mode.
 * Under MySQL's actual default sql_mode (ANSI_QUOTES disabled) it's a plain string literal instead,
 * with the exact same rules as `'...'`, everywhere in a statement: inside function arguments
 * (`CONCAT("from ghost_table", name)`), CASE branches (`WHEN x THEN "from ghost_case"`), nested
 * expressions, anywhere. There's no way for this code to observe the connected server's *actual*
 * runtime sql_mode, so rather than guessing a dialect-wide default (and being wrong for whichever
 * sql_mode isn't guessed), this resolves the ambiguity by *position* instead, for dialects in
 * MYSQL_DASH_COMMENT_DIALECTS (MySQL itself plus confirmed sql_mode-parity wire-protocol clones --
 * the same scope already used above for MySQL's other sql_mode-governed lexical quirks): a `"..."`
 * span immediately in table-reference position -- right after one of
 * TABLE_REF_INTRODUCER_KEYWORDS (`from`/`join`/`straight_join`/`update`/`apply`, exactly what
 * extractReferencedTables's own regex looks for below), or a `.`-qualified continuation of one
 * (`"db"."orders"`) -- is left unmasked as a potential identifier, matching ANSI_QUOTES-enabled
 * MySQL. Every other `"..."` position (function args, CASE branches, operator-adjacent values, and
 * everywhere else) is masked as a value, matching MySQL's actual default sql_mode. This is correct
 * under *both* sql_modes at once: a real ANSI_QUOTES table name in `FROM "orders"` still resolves,
 * while the ghost-table false positives this function exists to fix (`CONCAT("from ghost_table",
 * ...)`, `CASE ... THEN "from ghost_case"`) stay masked regardless of the connected sql_mode.
 *
 * For every other dialect, where `"..."` unconditionally means identifier (Postgres, SQL Server's
 * ANSI mode, generic), a `"..."` span right after an operator token (`=`, `<`, `<>`, `!=`, ...) is
 * still masked as if it were a value: that position is unambiguous regardless of dialect (`col =
 * "literal"` is never a quoted identifier there), so leaving it unmasked would misdetect e.g.
 * Postgres's `WHERE note = "from ghost"` as a table reference. Every other position (right after
 * FROM/JOIN, a `.` qualifier, a function's `(`, etc.) is left unmasked as a potential identifier for
 * these dialects, same as before.
 *
 * The masked replacement doesn't need to preserve length or map back to offsets in `sql` --
 * callers only read captured regex groups (or do their own keyword search) off the masked copy.
 * It DOES need to preserve a non-whitespace trailing marker for string/value tokens though: most
 * callers of this helper trim trailing whitespace and then look at the last character to decide
 * whether an expression is "complete" (e.g. `isAfterConditionExpression`'s
 * `isExpressionTailComplete`). Collapsing a trailing value to a single space would get eaten by
 * that trim, exposing whatever came before it (e.g. the `=` in `WHERE x = "value"`) as if it were
 * the real tail, wrongly reporting an in-progress/incomplete expression -- confirmed to wrongly
 * suppress the AND/OR keyword suggestion after a perfectly complete condition. So string/masked
 * value tokens are replaced with their own quote character doubled (`''` / `""`), mirroring the
 * pre-existing convention this helper's predecessor (the regex-based `stripSqlLiterals`) already
 * used for exactly this reason. Comments don't represent a value and are still collapsed to a
 * single space -- getting trimmed away and exposing the real preceding tail is the correct
 * behavior there (already covered by existing tests).
 */
function maskSqlLiteralsAndComments(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlBracedParameterOptions): string {
  const dialectId = resolveSqlDialectId({ databaseType });
  const mysqlFamily = !!databaseType && MYSQL_DASH_COMMENT_DIALECTS.has(databaseType);
  const mysqlBackslashEscape = !!databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(databaseType);
  // "..." always tokenizes as quoted_identifier here (never forced to "string") -- MySQL-family
  // string-vs-identifier ambiguity is resolved below by token position instead, so the underlying
  // scan doesn't need to guess a dialect-wide default. See this function's doc comment above.
  const tokens = tokenizeSqlSemantic(sql, dialectId, { mysqlDashCommentRequiresWhitespace: mysqlFamily, mysqlBackslashEscape, parameterOptions });

  let out = "";
  let cursor = 0;
  // Tracks "the previous non-comment token was an operator" for the unconditional-identifier
  // dialects' operator-adjacency fallback below -- a comment sitting between an operator and its
  // value (e.g. `= /* x */ "from ghost"`) must not reset this, or the value right after the
  // comment escapes masking.
  let afterValueOperator = false;
  // Tracks whether the *next* token sits in table-reference position (right after
  // TABLE_REF_INTRODUCER_KEYWORDS, or a `.`-qualified continuation of one) for the MySQL-family
  // position-based rule below. Survives comment tokens the same way afterValueOperator does --
  // `FROM /* c */ "orders"` must still resolve "orders" as a table.
  let tableRefState: "none" | "expectSegment" | "afterSegment" = "none";
  for (const t of tokens) {
    out += sql.slice(cursor, t.span.start);
    const isDoubleQuotedIdentifier = t.kind === "quoted_identifier" && t.quote === '"';
    const isTableRefSegment = tableRefState === "expectSegment" && (t.kind === "quoted_identifier" || t.kind === "word");
    const maskAsValue = t.kind === "string" || (isDoubleQuotedIdentifier && (afterValueOperator || (mysqlFamily && !isTableRefSegment)));
    if (t.kind === "comment") {
      out += " ";
    } else if (maskAsValue) {
      out += (t.quote ?? '"').repeat(2);
    } else {
      out += sql.slice(t.span.start, t.span.end);
    }
    cursor = t.span.end;
    afterValueOperator = t.kind === "operator" || (t.kind === "comment" && afterValueOperator);
    if (t.kind !== "comment") {
      tableRefState =
        tableRefState === "expectSegment" && t.kind === "word" && UPDATE_LEADING_MODIFIERS.has(t.normalized)
          ? "expectSegment"
          : tableRefState === "expectSegment" && (t.kind === "quoted_identifier" || t.kind === "word")
            ? "afterSegment"
            : tableRefState === "afterSegment" && t.kind === "punctuation" && t.text === "."
              ? "expectSegment"
              : t.kind === "word" && TABLE_REF_INTRODUCER_KEYWORDS.includes(t.normalized)
                ? "expectSegment"
                : "none";
    }
  }
  out += sql.slice(cursor);
  return out;
}

const ORACLE_TABLE_CLAUSE_START = /^(?:partition|subpartition|sample)$/i;
const ORACLE_TABLE_ALIAS_AFTER_CLAUSE = new RegExp("\\s*(?:as\\s+)?(" + TABLE_REF_QUOTED_IDENTIFIER + "|" + TABLE_REF_ALIAS_UNICODE + ")", "iuy");

function oracleTableClauseEnds(maskedSql: string): Map<number, number> {
  // Oracle literals have already been masked. The generic tokenizer treats a
  // placeholder such as q'q' as ordinary tokens instead of reopening a q-literal.
  const tokens = tokenizeSqlSemantic(maskedSql);
  const ends = new Map<number, number>();
  for (let index = 0; index < tokens.length; index++) {
    const end = skipOracleTableClauses(tokens, index);
    if (end === index) continue;
    ends.set(tokens[index].span.start, tokens[end - 1].span.end);
    index = end - 1;
  }
  return ends;
}

function extractReferencedTables(sql: string, databaseType?: DatabaseType, onAlias?: (span: SqlSemanticSpan) => void, parameterOptions?: SqlBracedParameterOptions): SqlCompletionReferencedTable[] {
  // Keywords that should NOT be treated as table aliases
  const ALIAS_BLACKLIST = new Set([
    "where",
    "group",
    "order",
    "having",
    "limit",
    "offset",
    "union",
    "intersect",
    "except",
    "and",
    "or",
    "not",
    "is",
    "like",
    "in",
    "between",
    "exists",
    "select",
    "from",
    "join",
    "straight_join",
    "left",
    "right",
    "inner",
    "outer",
    "cross",
    "apply",
    "full",
    "natural",
    "on",
    "as",
    "set",
    "insert",
    "update",
    "delete",
    "create",
    "drop",
    "alter",
    "into",
    "values",
    "returning",
    "for",
    "window",
    "partition",
    "over",
    "with",
    "recursive",
    "lateral",
    "when",
    "then",
    "else",
    "end",
    "case",
    "cast",
    "coalesce",
    "null",
    "true",
    "false",
    "distinct",
    "all",
    "primary",
    "key",
    "foreign",
    "references",
    "constraint",
    "default",
    "check",
    "unique",
    "index",
    "table",
    "view",
    "database",
    "schema",
    "describe",
    "explain",
    "analyze",
    "pivot",
    "unpivot",
    "asof",
    "positional",
    "anti",
    "semi",
    "sample",
    "filter",
    "qualify",
    "offset",
    "fetch",
    "next",
    "rows",
    "only",
    "preceding",
    "following",
    "current",
    "unbounded",
    "asc",
    "desc",
    "nulls",
    "first",
    "last",
    "ignore",
    "respect",
  ]);

  // STRAIGHT_JOIN is a standalone MySQL table introducer, not a modifier followed by JOIN.
  // Unquoted identifiers may contain non-ASCII letters (e.g. Chinese/Japanese/Korean database,
  // schema and table names are valid unquoted MySQL/Postgres/etc. identifiers) for dialects that
  // actually support it — ANSI-strict dialects (ClickHouse, Snowflake, BigQuery, Hive/Spark/
  // Trino/Presto/Impala, Db2, Teradata) keep the ASCII-only shape to avoid false-positive matches.
  // An unresolved databaseType (e.g. a scratch editor before a connection is picked) also defaults
  // to ASCII-only, matching this function's behavior before dialect-aware Unicode matching existed.
  const pattern = !databaseType || ASCII_ONLY_UNQUOTED_IDENTIFIER_DATABASES.has(databaseType) ? TABLE_REF_PATTERN_ASCII : databaseType === "mysql" ? TABLE_REF_PATTERN_MYSQL : databaseType === "sqlserver" ? TABLE_REF_PATTERN_UNICODE_SQLSERVER : TABLE_REF_PATTERN_UNICODE_DEFAULT;
  const commaPattern =
    !databaseType || ASCII_ONLY_UNQUOTED_IDENTIFIER_DATABASES.has(databaseType) ? COMMA_TABLE_REF_PATTERN_ASCII : databaseType === "mysql" ? COMMA_TABLE_REF_PATTERN_MYSQL : databaseType === "sqlserver" ? COMMA_TABLE_REF_PATTERN_UNICODE_SQLSERVER : COMMA_TABLE_REF_PATTERN_UNICODE_DEFAULT;
  // These are shared module-level RegExp objects (built once for performance), so reset
  // lastIndex before each scan rather than relying on a fresh object per call.
  pattern.lastIndex = 0;
  // Scan a masked copy so string literals and comments can never be mistaken for a real
  // FROM/JOIN table reference; double-quoted table names survive masking (see
  // maskSqlLiteralsAndComments), so the returned table info built from `match` is unaffected.
  const scanSql = maskSqlLiteralsAndComments(sql, databaseType, parameterOptions);
  const postgresIdentifiers = !!databaseType && POSTGRES_LIKE_IDENTIFIER_DATABASES.has(databaseType);
  const referenced: SqlCompletionReferencedTable[] = [];

  let oracleClauseEnds: Map<number, number> | undefined;
  const pushMatchedTableReference = (matched: RegExpExecArray, activeRegex: RegExp): boolean => {
    const rawName = matched[1];
    let rawAlias: string | undefined = matched[2];
    let aliasEnd = matched.index + matched[0].length;
    if (databaseType === "oracle" && rawAlias && ORACLE_TABLE_CLAUSE_START.test(rawAlias)) {
      // The regex sees the clause keyword in the alias slot. Resume after its arguments
      // so FROM-list commas and the next JOIN are still processed by the existing scan.
      oracleClauseEnds ??= oracleTableClauseEnds(scanSql);
      const clauseEnd = oracleClauseEnds.get(aliasEnd - rawAlias.length);
      if (clauseEnd !== undefined) {
        ORACLE_TABLE_ALIAS_AFTER_CLAUSE.lastIndex = clauseEnd;
        rawAlias = ORACLE_TABLE_ALIAS_AFTER_CLAUSE.exec(scanSql)?.[1];
        aliasEnd = rawAlias ? ORACLE_TABLE_ALIAS_AFTER_CLAUSE.lastIndex : clauseEnd;
        activeRegex.lastIndex = aliasEnd;
      }
    }
    const aliasQuoted = !!rawAlias && isQuotedIdentifier(rawAlias);
    if (rawAlias && !aliasQuoted && ALIAS_BLACKLIST.has(rawAlias.toLowerCase())) {
      activeRegex.lastIndex = aliasEnd - rawAlias.length;
    }
    const quotedName = !!rawName && isQuotedIdentifier(rawName);
    // Alias/clause words can still be legal unquoted PostgreSQL table names (#13742).
    if (!quotedName && rawName && ALIAS_BLACKLIST.has(rawName.toLowerCase()) && (!postgresIdentifiers || requiresPostgresIdentifierQuote(rawName.toLowerCase()))) {
      return false;
    }
    // Filter out SQL keywords that accidentally matched as unquoted aliases
    const cleanAlias = rawAlias && (aliasQuoted || !ALIAS_BLACKLIST.has(rawAlias.toLowerCase())) ? (aliasQuoted ? unquoteIdentifier(rawAlias) : rawAlias) : undefined;
    const aliasSql = cleanAlias ? rawAlias : undefined;
    if (cleanAlias && rawAlias && onAlias) {
      onAlias({ start: aliasEnd - rawAlias.length, end: aliasEnd });
    }
    if (isElasticsearchStyleIndexName(rawName)) {
      referenced.push({ name: unquoteIdentifier(rawName), alias: cleanAlias, aliasSql });
      return true;
    }
    const rawParts = splitQualifiedNameRawParts(rawName);
    const omittedSqlServerSchema = databaseType === "sqlserver" && rawParts.length >= 3 && rawParts[rawParts.length - 2] === "";
    const unquotedRawParts = rawParts.map((part) => completionLookupIdentifier(part, databaseType));
    const parts = unquotedRawParts.filter(Boolean);
    const name = unquotedRawParts[unquotedRawParts.length - 1];
    if (!name) return false;
    const table: SqlCompletionReferencedTable = {
      name,
      nameQuoted: isQuotedIdentifier(rawParts[rawParts.length - 1]),
      database: omittedSqlServerSchema ? unquotedRawParts[unquotedRawParts.length - 3] || undefined : parts.length >= 3 ? parts[parts.length - 3] : undefined,
      schema: omittedSqlServerSchema ? SQLSERVER_DEFAULT_SCHEMA : parts.length >= 2 ? parts[parts.length - 2] : undefined,
      schemaQuoted: omittedSqlServerSchema ? undefined : parts.length >= 2 ? isQuotedIdentifier(rawParts[rawParts.length - 2]) : undefined,
      alias: cleanAlias,
      aliasSql,
    };
    referenced.push(table);
    return true;
  };

  const scanCommaList = (startIndex: number) => {
    commaPattern.lastIndex = startIndex;
    let commaMatch: RegExpExecArray | null;
    while ((commaMatch = commaPattern.exec(scanSql)) !== null) {
      if (!pushMatchedTableReference(commaMatch, commaPattern)) {
        // Stop comma-list scanning before a clause keyword (e.g. `FROM a, WHERE ...`).
        const keywordStart = commaMatch.index + commaMatch[0].indexOf(commaMatch[1]);
        pattern.lastIndex = keywordStart;
        break;
      }
      pattern.lastIndex = commaPattern.lastIndex;
    }
  };

  let activeUpdateHeaderEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(scanSql)) !== null) {
    const isUpdate = /^update\b/i.test(match[0]);
    if (isUpdate && NON_MUTATION_UPDATE_PREFIX_PATTERN.test(scanSql.slice(0, match.index))) {
      pattern.lastIndex = match.index + "update".length;
      continue;
    }
    if (!pushMatchedTableReference(match, pattern)) {
      // A keyword-like projection (SELECT apply FROM ...) must not consume the real FROM.
      pattern.lastIndex = match.index + match[0].search(/\s/) + 1;
      continue;
    }
    const isFrom = /^from\b/i.test(match[0]) && !FUNCTION_FROM_CLAUSE_PREFIX_PATTERN.test(scanSql.slice(0, match.index));
    if (isUpdate) {
      activeUpdateHeaderEnd = findTopLevelKeywordOffset(scanSql, pattern.lastIndex, "set");
      if (activeUpdateHeaderEnd < 0) activeUpdateHeaderEnd = scanSql.length;
    }
    if (isFrom || isUpdate) {
      scanCommaList(pattern.lastIndex);
    } else if (/^(?:join|straight_join)\b/i.test(match[0]) && activeUpdateHeaderEnd >= 0 && match.index < activeUpdateHeaderEnd) {
      // MySQL allows comma-joined tables after a JOIN ... ON predicate before SET (`UPDATE a JOIN b ON ..., c SET ...`).
      let depth = 0;
      for (let pos = pattern.lastIndex; pos < activeUpdateHeaderEnd; pos += 1) {
        const ch = scanSql[pos];
        if (ch === "(") {
          depth += 1;
          continue;
        }
        if (ch === ")") {
          if (depth > 0) depth -= 1;
          continue;
        }
        if (depth !== 0) continue;
        if (ch === ",") {
          const prevLastIndex = pattern.lastIndex;
          scanCommaList(pos);
          if (pattern.lastIndex > pos) {
            pos = pattern.lastIndex - 1;
          } else {
            pattern.lastIndex = prevLastIndex;
          }
          continue;
        }
        if ((ch === "j" || ch === "J" || ch === "s" || ch === "S") && !isIdentifierPart(scanSql[pos - 1]) && /^(?:join|straight_join)\b/i.test(scanSql.slice(pos))) {
          break;
        }
      }
    }
  }
  return referenced;
}

function findTopLevelKeywordOffset(scanSql: string, startIndex: number, keyword: string): number {
  let depth = 0;
  const keywordLen = keyword.length;
  for (let i = startIndex; i < scanSql.length; i += 1) {
    const ch = scanSql[i];
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (!isIdentifierPart(scanSql[i - 1]) && scanSql.slice(i, i + keywordLen).toLowerCase() === keyword && !isIdentifierPart(scanSql[i + keywordLen])) {
      return i;
    }
  }
  return -1;
}

function isElasticsearchStyleIndexName(name: string | undefined): name is string {
  if (!name) return false;
  if ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("`") && name.endsWith("`"))) return false;
  return /[-*]/.test(name);
}

function extractSelectAliases(sql: string): string[] {
  const selectList = extractSelectList(sql);
  if (!selectList) return [];

  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const expression of splitTopLevel(selectList, ",")) {
    const alias = extractSelectAlias(expression);
    if (!alias) continue;
    const key = alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    aliases.push(alias);
  }

  return aliases;
}

function isIdentifierPart(ch: string | undefined): boolean {
  return !!ch && (/[A-Za-z0-9_$]/.test(ch) || SQL_IDENTIFIER_CONTINUE_CHAR.test(ch));
}

function isClauseKeywordAt(lower: string, index: number, keyword: string): boolean {
  if (lower.slice(index, index + keyword.length) !== keyword) return false;
  const prevChar = lower[index - 1];
  const nextChar = lower[index + keyword.length];
  if (prevChar === "." || isIdentifierPart(prevChar) || isIdentifierPart(nextChar)) return false;
  if (keyword === "order" || keyword === "group") {
    return /^\s+by\b/.test(lower.slice(index + keyword.length));
  }
  return true;
}

const SELECT_IDENTIFIER_PATTERN_SOURCE = `(?:"[^"]+"|\`[^\`]+\`|\\[[^\\]]+\\]|[_\u200c\u200d\\p{ID_Start}][$\u200c\u200d\\p{ID_Continue}]*)`;
const SELECT_EXPLICIT_ALIAS_PATTERN = new RegExp(`\\bas\\s+(${SELECT_IDENTIFIER_PATTERN_SOURCE})$`, "iu");
const SELECT_TRAILING_IDENTIFIER_PATTERN = new RegExp(`(?:^|[\\s)'"\`\\]])(${SELECT_IDENTIFIER_PATTERN_SOURCE})$`, "u");
const SELECT_DOTTED_IDENTIFIER_PATTERN = new RegExp(`^(?:${SELECT_IDENTIFIER_PATTERN_SOURCE}\\s*\\.\\s*)*${SELECT_IDENTIFIER_PATTERN_SOURCE}$`, "u");
const SELECT_WILDCARD_PATTERN = new RegExp(`^(?:(${SELECT_IDENTIFIER_PATTERN_SOURCE})\\s*\\.\\s*)?\\*$`, "u");
const CTE_NAME_PATTERN = new RegExp(`^(${SELECT_IDENTIFIER_PATTERN_SOURCE})`, "u");

function extractSelectAlias(expression: string): string | null {
  const trimmed = expression.trim();
  const explicitAlias = SELECT_EXPLICIT_ALIAS_PATTERN.exec(trimmed)?.[1];
  if (explicitAlias) return unquoteIdentifier(explicitAlias);

  const implicitMatch = SELECT_TRAILING_IDENTIFIER_PATTERN.exec(trimmed)?.[1];
  if (!implicitMatch) return null;
  const expressionWithoutAlias = trimmed.slice(0, trimmed.length - implicitMatch.length).trimEnd();
  if (!expressionWithoutAlias || SELECT_DOTTED_IDENTIFIER_PATTERN.test(trimmed)) return null;
  if (/[+\-*/%&|^!=<>~,]\s*$/.test(expressionWithoutAlias)) return null;
  return unquoteIdentifier(implicitMatch);
}

function extractSelectColumnNameFromExpression(expression: string): string | null {
  const trimmed = expression.trim();
  const alias = extractSelectAlias(trimmed);
  if (alias) return alias;

  if (SELECT_DOTTED_IDENTIFIER_PATTERN.test(trimmed)) {
    const parts = splitQualifiedNameParts(trimmed);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  const lastMatch = SELECT_TRAILING_IDENTIFIER_PATTERN.exec(trimmed)?.[1];
  if (lastMatch && !/[+\-*/%&|^!=<>~,]\s*$/.test(trimmed.slice(0, trimmed.length - lastMatch.length))) {
    return unquoteIdentifier(lastMatch);
  }

  return null;
}

function completionDeclarationTokens(sql: string, dialect: SqlSemanticDialectAdapter) {
  return tokenizeSqlSemantic(sql, dialect.id, {
    mysqlDashCommentRequiresWhitespace: dialect.id === "mysql",
    mysqlBackslashEscape: dialect.id === "mysql",
  }).filter((token) => token.kind !== "comment");
}

function completionExpressionText(sql: string, tokens: ReturnType<typeof completionDeclarationTokens>): string {
  // Preserve adjacency (1e3, ::type, ARRAY[...]); inserting spaces can create aliases.
  // Gaps contain only whitespace or comments because comment tokens were removed.
  return tokens.map((token, index) => (index ? sql.slice(tokens[index - 1].span.end, token.span.start).replace(/[^\r\n]/g, " ") : "") + token.text).join("");
}

function completionProjectionSelectIndex(tokens: ReturnType<typeof completionDeclarationTokens>): number {
  // Keep the previous selection for WITH forms not parsed below, such as ClickHouse
  // scalar bindings and PostgreSQL SEARCH/CYCLE clauses, rather than losing columns.
  let fallbackIndex = -1;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === "word" && token.normalized === "select" && (fallbackIndex < 0 || token.depth < tokens[fallbackIndex].depth)) fallbackIndex = index;
  }
  const afterParens = (open: number) => {
    const close = tokens.findIndex((token, index) => index > open && token.text === ")" && token.depth === tokens[open].depth);
    return close < 0 ? tokens.length : close + 1;
  };
  let index = 0;
  while (index < tokens.length) {
    // Query parentheses and set operations take their output names from the first branch.
    if (tokens[index].text === "(") {
      index++;
      continue;
    }
    if (tokens[index].kind !== "word") return fallbackIndex;
    if (tokens[index].normalized === "select") return index;
    if (tokens[index].normalized !== "with") return fallbackIndex;
    index++;
    if (tokens[index]?.kind === "word" && tokens[index].normalized === "recursive") index++;
    // Skip CTE declarations without mistaking their SELECTs for the query's output.
    do {
      if (tokens[index]?.kind !== "word" && tokens[index]?.kind !== "quoted_identifier") return fallbackIndex;
      index++;
      if (tokens[index]?.text === "(") index = afterParens(index);
      if (tokens[index]?.kind !== "word" || tokens[index].normalized !== "as") return fallbackIndex;
      index++;
      if (tokens[index]?.kind === "word" && tokens[index].normalized === "not") index++;
      if (tokens[index]?.kind === "word" && tokens[index].normalized === "materialized") index++;
      if (tokens[index]?.text !== "(") return fallbackIndex;
      index = afterParens(index);
      if (tokens[index]?.text !== ",") break;
      index++;
    } while (index < tokens.length);
  }
  return fallbackIndex;
}

/** Keep strings and quoted identifiers intact while splitting the first SELECT's outputs. */
function completionProjectionExpressions(sql: string, dialect: SqlSemanticDialectAdapter): string[] {
  const tokens = completionDeclarationTokens(sql, dialect);
  const selectIndex = completionProjectionSelectIndex(tokens);
  if (selectIndex < 0) return [];
  const depth = tokens[selectIndex].depth;
  let start = selectIndex + 1;
  if (tokens[start]?.kind === "word" && ["distinct", "all"].includes(tokens[start].normalized)) start++;
  const expressions: string[] = [];
  let expression: typeof tokens = [];
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.depth < depth || token.text === ";") break;
    if (token.depth === depth) {
      if (token.kind === "word" && tokens[index - 1]?.text !== "." && ["from", "where", "group", "having", "order", "limit", "offset", "union", "intersect", "except"].includes(token.normalized)) break;
      if (token.text === ",") {
        expressions.push(completionExpressionText(sql, expression));
        expression = [];
        continue;
      }
    }
    expression.push(token);
  }
  if (expression.length) expressions.push(completionExpressionText(sql, expression));
  return expressions;
}

function completionIdentifierChain(tokens: ReturnType<typeof completionDeclarationTokens>): boolean {
  return tokens.length > 0 && tokens.length % 2 === 1 && tokens.every((token, index) => (index % 2 === 0 ? token.kind === "word" || token.kind === "quoted_identifier" : token.text === "."));
}

type CompletionProjectionName = { strength: 0 } | { strength: 1 | 2; name: string };

/** Names produced by PostgreSQL's TypeName grammar, before catalog lookup. */
function postgresProjectionCastTypeName(typeSql: string, dialect: SqlSemanticDialectAdapter): string | undefined {
  const tokens = completionDeclarationTokens(typeSql, dialect);
  while (/^\[\s*\d*\s*\]$/.test(tokens[tokens.length - 1]?.text ?? "")) tokens.pop();
  let modifier: string | undefined;
  const open = tokens.findIndex((token) => token.text === "(" && token.depth === 0);
  if (open >= 0) {
    const close = tokens.findIndex((token, index) => index > open && token.text === ")" && token.depth === 0);
    if (close < 0 || !tokens.slice(open + 1, close).every((token) => token.kind === "number" || token.kind === "string" || [",", "+", "-"].includes(token.text))) return undefined;
    modifier = typeSql.slice(tokens[open].span.end, tokens[close].span.start).trim();
    tokens.splice(open, close - open + 1);
  }
  if (!tokens.length) return undefined;
  // A qualified or quoted user type is a GenericType: SQL aliases must not rewrite it.
  if (completionIdentifierChain(tokens) && (tokens.length > 1 || tokens[0].kind === "quoted_identifier")) {
    const last = tokens[tokens.length - 1];
    return dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(last), last.kind === "quoted_identifier");
  }
  if (!tokens.every((token) => token.kind === "word")) return undefined;
  const words = tokens.map((token) => token.normalized).join(" ");
  const aliases: Record<string, string> = {
    int: "int4",
    integer: "int4",
    smallint: "int2",
    bigint: "int8",
    real: "float4",
    "double precision": "float8",
    decimal: "numeric",
    dec: "numeric",
    numeric: "numeric",
    boolean: "bool",
    char: "bpchar",
    character: "bpchar",
    nchar: "bpchar",
    "national char": "bpchar",
    "national character": "bpchar",
    "char varying": "varchar",
    "character varying": "varchar",
    "nchar varying": "varchar",
    "national char varying": "varchar",
    "national character varying": "varchar",
    bit: "bit",
    "bit varying": "varbit",
    timestamp: "timestamp",
    "timestamp without time zone": "timestamp",
    "timestamp with time zone": "timestamptz",
    time: "time",
    "time without time zone": "time",
    "time with time zone": "timetz",
  };
  if (words === "float") {
    if (modifier === undefined) return "float8";
    if (!/^\d+$/.test(modifier) || Number(modifier) < 1 || Number(modifier) > 53) return undefined;
    return Number(modifier) <= 24 ? "float4" : "float8";
  }
  if (/^interval(?: (?:year|month|day|hour|minute|second)(?: to (?:month|day|hour|minute|second))?)?$/.test(words)) return "interval";
  return Object.prototype.hasOwnProperty.call(aliases, words) ? aliases[words] : tokens.length === 1 ? words : undefined;
}

function postgresProjectionIsQuery(tokens: ReturnType<typeof completionDeclarationTokens>, recursion = 0): boolean {
  if (recursion > 24) return false;
  if (tokens[0]?.kind === "word" && ["select", "with"].includes(tokens[0].normalized)) return true;
  if (tokens[0]?.text !== "(") return false;
  const close = tokens.findIndex((token, index) => index > 0 && token.text === ")" && token.depth === tokens[0].depth);
  if (close < 0 || !postgresProjectionIsQuery(tokens.slice(1, close), recursion + 1)) return false;
  if (close === tokens.length - 1) return true;
  const next = tokens[close + 1];
  return next.kind === "word" && ["union", "intersect", "except", "order", "limit", "offset", "fetch", "for"].includes(next.normalized);
}

/** Match FigureColnameInternal's 0 (unnamed), 1 (type fallback), and 2 (strong name).
 * undefined remains separate: an unsupported expression might have a strong name.
 */
function postgresDefaultProjectionName(expression: string, tokens: ReturnType<typeof completionDeclarationTokens>, dialect: SqlSemanticDialectAdapter, recursion: number): CompletionProjectionName | undefined {
  const closeParen = (open: number) => tokens.findIndex((token, index) => index > open && token.text === ")" && token.depth === tokens[open].depth);
  const infer = (sql: string, allowImplicitAlias = false) => completionProjectionName(sql, dialect, recursion + 1, allowImplicitAlias);
  const trimmed = completionExpressionText(expression, tokens).trim();
  if ((tokens.length === 1 && (tokens[0].kind === "string" || tokens[0].kind === "number" || tokens[0].kind === "parameter" || (tokens[0].kind === "word" && ["true", "false", "null"].includes(tokens[0].normalized)))) || /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed))
    return { strength: 0 };
  if (tokens[0]?.kind === "word" && tokens[0].normalized === "not") return infer(expression.slice(tokens[0].span.end)) === undefined ? undefined : { strength: 0 };
  // Operators bind outside an unparenthesized :: cast: a + b::int has no name.
  // Validate both sides conservatively so a trailing SELECT alias still reaches the alias path.
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.depth !== 0) continue;
    // The lexer splits exponent signs out of numeric literals (1e-3::numeric).
    if (
      ["+", "-"].includes(token.text) &&
      tokens[index - 1]?.kind === "word" &&
      tokens[index - 1].normalized === "e" &&
      tokens[index - 1].span.end === token.span.start &&
      tokens[index + 1]?.kind === "number" &&
      tokens[index + 1].span.start === token.span.end &&
      /(?:^|[^\w$])(?:\d+(?:\.\d*)?|\.\d+)[eE]$/.test(expression.slice(0, token.span.start))
    )
      continue;
    const symbol = token.kind !== "parameter" && /^[+\-*/%^<>=!~|&#@]+$/.test(token.text);
    const keyword = token.kind === "word" && ["and", "or", "is", "like", "ilike", "between", "in"].includes(token.normalized);
    if (!symbol && !keyword) continue;
    let end = index + 1;
    if (symbol) while (end < tokens.length && tokens[end].depth === 0 && /^[+\-*/%^<>=!~|&#@]+$/.test(tokens[end].text) && tokens[end - 1].span.end === tokens[end].span.start) end++;
    const right = infer(expression.slice(tokens[end - 1].span.end));
    if (index === 0 && ["+", "-"].includes(token.text)) return right === undefined ? undefined : { strength: 0 };
    const left = infer(expression.slice(0, token.span.start));
    return left === undefined || right === undefined ? undefined : { strength: 0 };
  }
  // The lexer represents ::integer as parameter(":") + parameter(":integer").
  for (let index = tokens.length - 2; index >= 0; index--) {
    if (tokens[index].depth !== 0 || tokens[index].text !== ":" || !tokens[index + 1].text.startsWith(":") || tokens[index].span.end !== tokens[index + 1].span.start) continue;
    const name = postgresProjectionCastTypeName(expression.slice(tokens[index + 1].span.start + 1), dialect);
    if (name !== undefined) {
      const input = infer(expression.slice(0, tokens[index].span.start));
      return input === undefined ? undefined : input.strength === 2 ? input : { name, strength: 1 };
    }
  }
  if (tokens[0]?.text === "(" && closeParen(0) === tokens.length - 1) {
    const body = expression.slice(tokens[0].span.end, tokens[tokens.length - 1].span.start);
    if (postgresProjectionIsQuery(tokens.slice(1, -1))) {
      const outputs = completionProjectionExpressions(body, dialect);
      const output = outputs.length === 1 ? infer(outputs[0], true) : undefined;
      // A scalar subquery has already finalized its output name, even ?column?.
      return output === undefined ? undefined : { name: output.strength === 0 ? "?column?" : output.name, strength: 2 };
    }
    return infer(body);
  }
  const open = tokens.findIndex((token) => token.depth === 0 && token.text === "(");
  if (open < 1 || !completionIdentifierChain(tokens.slice(0, open))) return undefined;
  const close = closeParen(open);
  if (close < 0) return undefined;
  if (open === 1 && tokens[0].kind === "word" && tokens[0].normalized === "cast") {
    if (close !== tokens.length - 1) return undefined;
    const as = tokens.findIndex((token, index) => index > open && index < close && token.depth === 1 && token.kind === "word" && token.normalized === "as");
    if (as < 0) return undefined;
    const name = postgresProjectionCastTypeName(expression.slice(tokens[as].span.end, tokens[close].span.start), dialect);
    const input = infer(expression.slice(tokens[open].span.end, tokens[as].span.start));
    return name === undefined || input === undefined ? undefined : input.strength === 2 ? input : { name, strength: 1 };
  }
  // A complete call can have aggregate/window suffixes, but not arithmetic after it.
  let index = close + 1;
  const suffixes = new Set<string>();
  while (index < tokens.length) {
    const suffix = tokens[index];
    if (suffix.kind !== "word" || !["filter", "over", "within"].includes(suffix.normalized) || suffixes.has(suffix.normalized)) return undefined;
    suffixes.add(suffix.normalized);
    index++;
    if (suffix.normalized === "within") {
      if (tokens[index]?.kind !== "word" || tokens[index].normalized !== "group") return undefined;
      index++;
    }
    if (tokens[index]?.text === "(") {
      const end = closeParen(index);
      if (end < 0) return undefined;
      index = end + 1;
    } else if (suffix.normalized === "over" && (tokens[index]?.kind === "word" || tokens[index]?.kind === "quoted_identifier")) index++;
    else return undefined;
  }
  // SQL TRIM syntax does not use its keyword as the function name. Leave this unsupported.
  if (open === 1 && tokens[0].kind === "word" && ["trim", "treat", "values", "any", "all", "some"].includes(tokens[0].normalized)) return undefined;
  const name = tokens[open - 1];
  return { name: dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(name), name.kind === "quoted_identifier"), strength: 2 };
}

function completionProjectionName(expression: string, dialect: SqlSemanticDialectAdapter, recursion = 0, allowImplicitAlias = true): CompletionProjectionName | undefined {
  if (recursion > 24) return undefined;
  const tokens = completionDeclarationTokens(expression, dialect);
  const last = tokens[tokens.length - 1];
  const lastIsIdentifier = last && (last.kind === "word" || last.kind === "quoted_identifier");
  const explicitAs = tokens[tokens.length - 2];
  if (lastIsIdentifier && explicitAs?.kind === "word" && explicitAs.normalized === "as" && explicitAs.depth === 0) return { name: dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(last), last.kind === "quoted_identifier"), strength: 2 };
  if (dialect.id === "postgres") {
    const inferred = postgresDefaultProjectionName(expression, tokens, dialect, recursion);
    if (inferred !== undefined) return inferred;
  }
  if (lastIsIdentifier && completionIdentifierChain(tokens)) return { name: dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(last), last.kind === "quoted_identifier"), strength: 2 };
  if (!allowImplicitAlias || !extractSelectColumnNameFromExpression(completionExpressionText(expression, tokens))) return undefined;
  return lastIsIdentifier ? { name: dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(last), last.kind === "quoted_identifier"), strength: 2 } : undefined;
}

function normalizedSelectColumnName(expression: string, dialect: SqlSemanticDialectAdapter, recursion = 0, allowImplicitAlias = true): string | null {
  const inferred = completionProjectionName(expression, dialect, recursion, allowImplicitAlias);
  return inferred && inferred.strength !== 0 ? inferred.name : null;
}

function extractSelectList(sql: string): string | null {
  const lower = sql.toLowerCase();
  const selectIndex = lower.search(/\bselect\b/);
  if (selectIndex < 0) return null;

  let start = selectIndex + "select".length;
  const afterSelect = sql.slice(start);
  const modifierMatch = /^\s+(?:distinct|all)\b/i.exec(afterSelect);
  if (modifierMatch) {
    start += modifierMatch[0].length;
  }

  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  let inBracket = false;

  for (let i = start; i < sql.length; i++) {
    const ch = sql[i];

    if (!inSingleQuote && !inDoubleQuote && !inBacktick && !inBracket) {
      if (ch === "-" && sql[i + 1] === "-") {
        const nextNewline = sql.indexOf("\n", i + 2);
        if (nextNewline === -1) {
          return sql.slice(start, i).trim() || null;
        }
        i = nextNewline;
        continue;
      }
      if (ch === "/" && sql[i + 1] === "*") {
        const commentEnd = sql.indexOf("*/", i + 2);
        if (commentEnd === -1) {
          return sql.slice(start, i).trim() || null;
        }
        i = commentEnd + 1;
        continue;
      }
    }

    if (ch === "'" && !inDoubleQuote && !inBacktick && !inBracket) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote && !inBacktick && !inBracket) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (ch === "`" && !inSingleQuote && !inDoubleQuote && !inBracket) {
      inBacktick = !inBacktick;
      continue;
    }
    if (ch === "[" && !inSingleQuote && !inDoubleQuote && !inBacktick) {
      inBracket = true;
      continue;
    }
    if (ch === "]" && inBracket) {
      inBracket = false;
      continue;
    }
    if (inSingleQuote || inDoubleQuote || inBacktick || inBracket) continue;

    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (ch === ";") {
        return sql.slice(start, i).trim() || null;
      }
      if (
        isClauseKeywordAt(lower, i, "from") ||
        isClauseKeywordAt(lower, i, "where") ||
        isClauseKeywordAt(lower, i, "group") ||
        isClauseKeywordAt(lower, i, "having") ||
        isClauseKeywordAt(lower, i, "order") ||
        isClauseKeywordAt(lower, i, "limit") ||
        isClauseKeywordAt(lower, i, "offset") ||
        isClauseKeywordAt(lower, i, "union") ||
        isClauseKeywordAt(lower, i, "intersect") ||
        isClauseKeywordAt(lower, i, "except")
      ) {
        return sql.slice(start, i).trim() || null;
      }
    }
  }

  const remainder = sql.slice(start).trim();
  return remainder || null;
}

function findMatchingParen(sql: string, openPos: number): number {
  if (sql[openPos] !== "(") return -1;
  let depth = 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  let inBracket = false;
  for (let i = openPos + 1; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDoubleQuote && !inBacktick && !inBracket) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote && !inBacktick && !inBracket) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (ch === "`" && !inSingleQuote && !inDoubleQuote && !inBracket) {
      inBacktick = !inBacktick;
      continue;
    }
    if (ch === "[" && !inSingleQuote && !inDoubleQuote && !inBacktick) {
      inBracket = true;
      continue;
    }
    if (ch === "]" && inBracket) {
      inBracket = false;
      continue;
    }
    if (inSingleQuote || inDoubleQuote || inBacktick || inBracket) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractReferencedTablesInBody(sql: string, knownCtes?: readonly ScannedCteDefinition[], databaseType?: DatabaseType): SqlCompletionReferencedTable[] {
  const refs = extractReferencedTables(sql, databaseType);
  if (knownCtes && knownCtes.length > 0) {
    for (const cte of knownCtes) {
      if (refs.some((r) => r.name.toLowerCase() === cte.name.toLowerCase())) continue;
      const escaped = cte.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`\\b(?:from|join|straight_join)\\s+(?:${escaped}|"${escaped}"|\`${escaped}\`|\\[${escaped}\\])(?:\\s+(?:as\\s+)?(${SELECT_IDENTIFIER_PATTERN_SOURCE}))?`, "iu");
      const match = pattern.exec(sql);
      if (match) {
        const alias = match[1] ? unquoteIdentifier(match[1]) : undefined;
        refs.push({ name: cte.name, alias });
      }
    }
  }
  return refs;
}

// Guards the subquery-reference recursion below on pathological inputs. Real statements
// stay far below this depth; the cap only exists so a hostile/degenerate document cannot
// turn completion into unbounded work.
const MAX_COMPLETION_SUBQUERY_DEPTH = 64;

function extractSelectColumnNames(sql: string, knownCtes?: readonly ScannedCteDefinition[], databaseType?: DatabaseType, normalizedDialect?: SqlSemanticDialectAdapter, projection?: CompletionProjection, depth = 0): string[] {
  if (depth > MAX_COMPLETION_SUBQUERY_DEPTH) return [];
  const expressions = normalizedDialect ? completionProjectionExpressions(sql, normalizedDialect) : splitTopLevel(extractSelectList(sql) ?? "", ",");
  if (!expressions.length) {
    if (projection) projection.widthKnown = false;
    return [];
  }

  const nameKey = (name: string) => (!normalizedDialect || ["mysql", "sqlserver", "sqlite"].includes(normalizedDialect.id) ? name.toLowerCase() : name);
  const cteColumnsByName = new Map<string, string[]>();
  if (knownCtes) {
    for (const cte of knownCtes) {
      if (cte.columns.length > 0) {
        cteColumnsByName.set(nameKey(cte.name), cte.columns);
      }
    }
  }

  type ProjectedReference = SqlCompletionReferencedTable & { projection?: CompletionProjection };
  let referencedInBody: ProjectedReference[] | null = null;
  function getReferencedInBody(): ProjectedReference[] {
    if (!referencedInBody) {
      if (normalizedDialect) {
        const tokens = completionDeclarationTokens(sql, normalizedDialect);
        const selectIndex = completionProjectionSelectIndex(tokens);
        if (selectIndex < 0) return (referencedInBody = []);
        const setOperator = tokens.findIndex((token, index) => index > selectIndex && token.depth === tokens[selectIndex].depth && token.kind === "word" && ["union", "intersect", "except"].includes(token.normalized));
        const dialectId = normalizedDialect.id;
        const dialect = dialectId === "mysql" || dialectId === "postgres" || dialectId === "sqlserver" || dialectId === "clickhouse" || dialectId === "doris" ? dialectId : undefined;
        const groupedScopes: SqlSemanticGroupedSourceScope[] = [];
        const sources = sqlSemanticQueryBlockSources(tokens.slice(selectIndex, setOperator < 0 ? undefined : setOperator), { databaseType, dialect }, groupedScopes);
        referencedInBody = sources.map((source) => {
          // Keep each source's columns on that declaration: a schema-qualified table,
          // table function, or same-named derived alias must not inherit a CTE's columns.
          const cte = source.kind === "table" && source.qualifierParts.length === 0 ? knownCtes?.find((candidate) => nameKey(candidate.name) === nameKey(source.name)) : undefined;
          let columns = cte?.columns ?? (source.kind === "table_function" ? source.columns : undefined);
          let sourceProjection = cte?.projection ?? (columns?.length ? { slots: columns, widthKnown: true } : undefined);
          let aliases = source.columnAliases;
          if (source.kind === "subquery") {
            const open = tokens.findIndex((token) => token.span.start === source.sourceSpan.start);
            const close = open < 0 ? -1 : tokens.findIndex((token, index) => index > open && token.text === ")" && token.depth === tokens[open].depth);
            if (close >= 0) {
              if (isCompletionGroupedSource(tokens, open, close, groupedScopes)) {
                // Member metadata is not resolved here. Let the declaration below
                // supply aliases, without borrowing an ON subquery's projection.
                sourceProjection = { slots: [], widthKnown: false };
                columns = [];
              } else {
                sourceProjection = { slots: [], widthKnown: true };
                columns = extractSelectColumnNames(sql.slice(tokens[open].span.end, tokens[close].span.start), knownCtes, databaseType, normalizedDialect, sourceProjection, depth + 1);
              }
            }
            const aliasTokens = source.aliasSpan ? tokens.filter((token) => token.span.start >= source.aliasSpan!.end && token.span.end <= source.sourceSpan.end && (token.kind === "word" || token.kind === "quoted_identifier")) : [];
            if (aliasTokens.length) aliases = aliasTokens.map((token) => normalizedDialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(token), token.kind === "quoted_identifier"));
          }
          if (aliases?.length && sourceProjection) {
            sourceProjection = completionProjectionWithAliases(sourceProjection, aliases);
            columns = sourceProjection.slots.filter((name): name is string => name !== undefined);
          }
          return { name: source.name, alias: source.alias, columns, projection: sourceProjection };
        });
        return referencedInBody;
      }
      referencedInBody = extractReferencedTablesInBody(sql, knownCtes, databaseType);
      const subqueryRefs = extractSubqueryReferences(sql, knownCtes, databaseType, depth);
      for (const sq of subqueryRefs) {
        if (sq.alias && sq.columns?.length) {
          const sqAlias = sq.alias.toLowerCase();
          cteColumnsByName.set(sqAlias, sq.columns);
          if (!referencedInBody.some((r) => r.alias?.toLowerCase() === sqAlias)) {
            referencedInBody.push(sq);
          }
        }
      }
    }
    return referencedInBody;
  }

  const names: string[] = [];
  for (const expression of expressions) {
    const trimmed = expression.trim();
    if (!trimmed) continue;

    if (normalizedDialect) {
      const tokens = tokenizeSqlSemantic(trimmed, normalizedDialect.id).filter((token) => token.kind !== "comment");
      const bareStar = tokens.length === 1 && tokens[0].text === "*";
      const qualifiedStar = tokens.length === 3 && (tokens[0].kind === "word" || tokens[0].kind === "quoted_identifier") && tokens[1].text === "." && tokens[2].text === "*";
      if (bareStar || qualifiedStar) {
        const refs = getReferencedInBody();
        const appendSource = (source?: ProjectedReference) => {
          if (source?.columns) names.push(...source.columns);
          if (!projection) return;
          if (source?.projection) {
            if (projection.widthKnown && !source.projection.widthKnown) projection.knownPrefixLength = projection.slots.length + (source.projection.knownPrefixLength ?? 0);
            projection.slots.push(...source.projection.slots);
            projection.widthKnown &&= source.projection.widthKnown;
          } else if (source?.columns?.length) projection.slots.push(...source.columns);
          else {
            if (projection.widthKnown) projection.knownPrefixLength = projection.slots.length;
            projection.widthKnown = false;
          }
        };
        if (qualifiedStar) {
          const qualifier = normalizedDialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(tokens[0]), tokens[0].kind === "quoted_identifier");
          const source = refs.find((reference) => nameKey(reference.alias ?? reference.name) === nameKey(qualifier));
          appendSource(source);
        } else {
          if (!refs.length && projection) projection.widthKnown = false;
          for (const source of refs) appendSource(source);
        }
        continue;
      }
    }

    // Check wildcard: * or qualifier.*
    const wildcardMatch = normalizedDialect ? null : SELECT_WILDCARD_PATTERN.exec(trimmed);
    if (wildcardMatch) {
      const rawQualifier = wildcardMatch[1];
      if (rawQualifier) {
        const qualifier = unquoteIdentifier(rawQualifier).toLowerCase();
        const refs = getReferencedInBody();
        const matchedRef = refs.find((r) => r.alias?.toLowerCase() === qualifier || r.name.toLowerCase() === qualifier);
        const targetName = matchedRef ? matchedRef.name.toLowerCase() : qualifier;
        const targetCols = cteColumnsByName.get(targetName);
        if (targetCols) {
          names.push(...targetCols);
        }
      } else {
        // Bare wildcard: expand columns from all referenced CTEs/sources
        const refs = getReferencedInBody();
        for (const r of refs) {
          const targetCols = cteColumnsByName.get(r.name.toLowerCase());
          if (targetCols) {
            names.push(...targetCols);
          }
        }
      }
      continue;
    }

    const colName = normalizedDialect ? normalizedSelectColumnName(trimmed, normalizedDialect) : extractSelectColumnNameFromExpression(trimmed);
    projection?.slots.push(colName ?? undefined);
    if (colName) {
      names.push(colName);
    }
  }

  return names;
}

interface CompletionProjection {
  /** Retain unnamed outputs until positional column aliases have been applied. */
  slots: Array<string | undefined>;
  /** A physical-table star has an unknown number of outputs without metadata. */
  widthKnown: boolean;
  /** Explicitly named columns before an unresolved star still have known positions. */
  knownPrefixLength?: number;
}

function completionProjectionWithAliases(projection: CompletionProjection, aliases: readonly string[]): CompletionProjection {
  const knownPositions = projection.widthKnown ? projection.slots.length : (projection.knownPrefixLength ?? 0);
  if (!projection.widthKnown && aliases.length > knownPositions) {
    // The declaration establishes this output prefix even when a star's width is
    // unknown. Retain names only beyond its maximum reach in the shortened slots:
    // even a zero-column star cannot place those outputs inside the renamed prefix.
    return { slots: [...aliases, ...projection.slots.slice(aliases.length)], widthKnown: false, knownPrefixLength: aliases.length };
  }
  return { ...projection, slots: projection.slots.map((name, index) => (index < knownPositions ? (aliases[index] ?? name) : name)) };
}

interface ScannedCteDefinition {
  name: string;
  columns: string[];
  projection?: CompletionProjection;
  /** Index of the `(` opening the CTE body. */
  bodyStart: number;
  /** Index of the `)` closing the CTE body. */
  bodyEnd: number;
}

function scanNormalizedCteDefinitions(sql: string, databaseType: DatabaseType | undefined, dialect: SqlSemanticDialectAdapter): ScannedCteDefinition[] {
  const tokens = completionDeclarationTokens(sql, dialect);
  const withIndex = tokens.findIndex((token) => token.kind === "word" && token.normalized === "with");
  if (withIndex < 0) return [];
  const ctes: ScannedCteDefinition[] = [];
  const closeParen = (open: number) => tokens.findIndex((token, index) => index > open && token.text === ")" && token.depth === tokens[open].depth);
  let index = withIndex + 1;
  if (tokens[index]?.kind === "word" && tokens[index].normalized === "recursive") index++;
  while (index < tokens.length) {
    const name = tokens[index];
    if (name.kind !== "word" && name.kind !== "quoted_identifier") break;
    index++;
    let columns: string[] = [];
    if (tokens[index]?.text === "(") {
      const close = closeParen(index);
      if (close < 0) break;
      columns = tokens
        .slice(index + 1, close)
        .filter((token) => token.kind === "word" || token.kind === "quoted_identifier")
        .map((token) => dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(token), token.kind === "quoted_identifier"));
      index = close + 1;
    }
    if (tokens[index]?.kind !== "word" || tokens[index].normalized !== "as") break;
    index++;
    if (tokens[index]?.text !== "(") break;
    const close = closeParen(index);
    if (close < 0) break;
    const bodyStart = tokens[index].span.start;
    const bodyEnd = tokens[close].span.start;
    const projection: CompletionProjection = { slots: [], widthKnown: true };
    const inferred = extractSelectColumnNames(sql.slice(tokens[index].span.end, bodyEnd), ctes, databaseType, dialect, projection);
    if (columns.length) {
      if (!projection.widthKnown || projection.slots.length >= columns.length) {
        Object.assign(projection, completionProjectionWithAliases(projection, columns));
        columns = projection.slots.filter((name): name is string => name !== undefined);
      } else {
        projection.slots = columns;
        projection.widthKnown = false;
        projection.knownPrefixLength = columns.length;
      }
    } else columns = inferred;
    ctes.push({
      name: dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(name), name.kind === "quoted_identifier"),
      columns,
      projection,
      bodyStart,
      bodyEnd,
    });
    index = close + 1;
    if (tokens[index]?.text !== ",") break;
    index++;
  }
  return ctes;
}

/**
 * Scans `WITH` definitions, keeping each body's span so callers can tell which
 * part of the statement belongs to a CTE rather than to the outer query.
 */
function scanCteDefinitions(sql: string, databaseType?: DatabaseType, normalizedDialect?: SqlSemanticDialectAdapter): ScannedCteDefinition[] {
  if (normalizedDialect) return scanNormalizedCteDefinitions(sql, databaseType, normalizedDialect);
  const ctes: ScannedCteDefinition[] = [];
  let lower = sql.toLowerCase();
  const withMatch = /\bwith\b/.exec(lower);
  if (!withMatch) return ctes;

  let pos = withMatch.index + "with".length;
  lower = lower.slice(pos);
  const recursiveMatch = /^\s+recursive\b/.exec(lower);
  if (recursiveMatch) {
    pos += recursiveMatch[0].length;
  }

  while (pos < sql.length) {
    while (pos < sql.length && /\s/.test(sql[pos])) pos++;
    if (pos >= sql.length) break;
    if (sql[pos] === "," || sql[pos] === ";") {
      pos++;
      continue;
    }

    const remaining = sql.slice(pos);
    const nameMatch = CTE_NAME_PATTERN.exec(remaining);
    if (!nameMatch) break;
    const cteName = unquoteIdentifier(nameMatch[1]);
    pos += nameMatch[0].length;

    while (pos < sql.length && /\s/.test(sql[pos])) pos++;

    let columns: string[] = [];
    if (pos < sql.length && sql[pos] === "(") {
      const colListEnd = findMatchingParen(sql, pos);
      if (colListEnd !== -1) {
        const colList = sql.slice(pos + 1, colListEnd).trim();
        if (!/\bselect\b/i.test(colList)) {
          columns = splitTopLevel(colList, ",")
            .map((c) => unquoteIdentifier(c.trim()))
            .filter(Boolean);
          pos = colListEnd + 1;
          while (pos < sql.length && /\s/.test(sql[pos])) pos++;
        }
      }
    }

    while (pos < sql.length && /\s/.test(sql[pos])) pos++;
    if (/\bas\b/i.test(sql.slice(pos, pos + 5))) {
      pos += 2;
      while (pos < sql.length && /\s/.test(sql[pos])) pos++;
    }

    if (pos >= sql.length || sql[pos] !== "(") break;
    const bodyEnd = findMatchingParen(sql, pos);
    if (bodyEnd === -1) break;

    if (columns.length === 0) {
      const body = sql.slice(pos + 1, bodyEnd);
      columns = extractSelectColumnNames(body, ctes, databaseType);
    }

    ctes.push({ name: cteName, columns, bodyStart: pos, bodyEnd });
    pos = bodyEnd + 1;
  }

  return ctes;
}

export function extractCteDefinitions(sql: string, databaseType?: DatabaseType): Array<{ name: string; columns: string[] }> {
  return scanCteDefinitions(sql, databaseType).map(({ name, columns }) => ({ name, columns }));
}

/**
 * Blanks out CTE bodies whose projected columns are already known, so the outer
 * query's referenced tables stay scoped to its own row sources. Without this the
 * tables read inside a CTE (`WITH cte AS (SELECT id, name FROM t) SELECT na|`)
 * would count as extra outer row sources and force every column suggestion to be
 * qualified, hiding the bare `name` candidate the CTE actually provides.
 *
 * The body holding the cursor is never blanked -- completion inside a CTE body
 * still needs that body's own tables -- and neither is a body whose columns could
 * not be resolved (e.g. `SELECT *`), where the underlying table remains the only
 * source of column names.
 */
function maskResolvedCteBodies(statement: string, cursorOffset: number, ctes: readonly ScannedCteDefinition[]): string {
  let masked = statement;
  for (const cte of ctes) {
    if (cte.columns.length === 0) continue;
    if (cursorOffset > cte.bodyStart && cursorOffset <= cte.bodyEnd) continue;
    const bodyLength = cte.bodyEnd - cte.bodyStart - 1;
    if (bodyLength <= 0) continue;
    masked = `${masked.slice(0, cte.bodyStart + 1)}${" ".repeat(bodyLength)}${masked.slice(cte.bodyEnd)}`;
  }
  return masked;
}

/**
 * Blanks everything outside one CTE body, keeping offsets, so completion inside
 * that body reads only the body's own row sources (#14109).
 */
function keepOnlyCteBody(statement: string, cte: ScannedCteDefinition): string {
  return `${" ".repeat(cte.bodyStart + 1)}${statement.slice(cte.bodyStart + 1, cte.bodyEnd)}${" ".repeat(Math.max(0, statement.length - cte.bodyEnd))}`;
}

function extractSubqueryReferences(sql: string, knownCtes?: readonly ScannedCteDefinition[], databaseType?: DatabaseType, depth = 0): SqlCompletionReferencedTable[] {
  const refs: SqlCompletionReferencedTable[] = [];
  if (depth > MAX_COMPLETION_SUBQUERY_DEPTH) return refs;

  for (const openParen of topLevelSubqueryOpenParens(sql)) {
    const closeParen = findMatchingParen(sql, openParen);
    if (closeParen === -1) continue;

    // Extract alias after closing paren
    let pos = closeParen + 1;
    while (pos < sql.length && /\s/.test(sql[pos])) pos++;
    if (/\bas\b/i.test(sql.slice(pos, pos + 4))) {
      pos += 2;
      while (pos < sql.length && /\s/.test(sql[pos])) pos++;
    }
    const aliasMatch = CTE_NAME_PATTERN.exec(sql.slice(pos));
    if (!aliasMatch) continue;
    const rawAlias = aliasMatch[1];
    const aliasQuoted = isQuotedIdentifier(rawAlias);
    const alias = unquoteIdentifier(rawAlias);
    if (!aliasQuoted && ALIAS_BLACKLIST_FOR_REF.has(alias.toLowerCase())) continue;

    // Extract SELECT columns from subquery body
    const body = sql.slice(openParen + 1, closeParen);
    const columns = extractSelectColumnNames(body, knownCtes, databaseType, undefined, undefined, depth + 1);

    refs.push({ name: alias, alias, aliasSql: rawAlias, columns });
  }

  return refs;
}

/**
 * Open-paren positions of `FROM (` / `JOIN (` at the *top level* of `sql`.
 *
 * Depth matters here: `extractSelectColumnNames` expands `alias.*` by recursing into each
 * body it sees, so scanning every nesting level from every level re-analyzed the whole
 * descendant subtree once per ancestor. A chain of N `SELECT p.* FROM ( ... ) p` wrappers --
 * the shape generated by a stack of derived tables -- then cost O(2^N) and hung the editor
 * on completion (reported as a paste freeze). Each level now only yields its own subqueries;
 * deeper ones are reached exactly once, from their parent body.
 */
function topLevelSubqueryOpenParens(sql: string): number[] {
  const opens: number[] = [];
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let inBracket = false;
  let lastWord = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (inBracket) {
      if (ch === "]") inBracket = false;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      lastWord = "";
      continue;
    }
    if (ch === "[") {
      inBracket = true;
      lastWord = "";
      continue;
    }
    if (ch === "(") {
      if (depth === 0 && (lastWord === "from" || lastWord === "join")) opens.push(i);
      depth += 1;
      lastWord = "";
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      lastWord = "";
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[\w$]/.test(sql[end]!)) end++;
      lastWord = sql.slice(i, end).toLowerCase();
      i = end - 1;
      continue;
    }
    if (!/\s/.test(ch)) lastWord = "";
  }
  return opens;
}

const ALIAS_BLACKLIST_FOR_REF = new Set(["where", "group", "order", "having", "limit", "offset", "union", "intersect", "except", "and", "or", "not", "is", "like", "in", "between", "exists", "select", "on", "set", "left", "right", "inner", "outer", "cross", "full", "natural", "join"]);

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  let inBracket = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDoubleQuote && !inBacktick && !inBracket) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote && !inBacktick && !inBracket) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (ch === "`" && !inSingleQuote && !inDoubleQuote && !inBracket) {
      inBacktick = !inBacktick;
      continue;
    }
    if (ch === "[" && !inSingleQuote && !inDoubleQuote && !inBacktick) {
      inBracket = true;
      continue;
    }
    if (ch === "]" && inBracket) {
      inBracket = false;
      continue;
    }
    if (inSingleQuote || inDoubleQuote || inBacktick || inBracket) continue;
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }

  parts.push(text.slice(start));
  return parts;
}

function splitQualifiedName(input: string): [string | undefined, string | undefined] {
  const unquoted = splitQualifiedNameParts(input);
  if (unquoted.length >= 2) return [unquoted[unquoted.length - 2], unquoted[unquoted.length - 1]];
  return [unquoted[0], undefined];
}

function splitQualifiedNameParts(input: string): string[] {
  return splitQualifiedNameRawParts(input)
    .map((part) => unquoteIdentifier(part))
    .filter(Boolean);
}

function splitQualifiedNameRawParts(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inDoubleQuote = false;
  let inBacktick = false;
  let inBracket = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"' && !inBacktick && !inBracket) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }
    if (ch === "`" && !inDoubleQuote && !inBracket) {
      inBacktick = !inBacktick;
      current += ch;
      continue;
    }
    if (ch === "[" && !inDoubleQuote && !inBacktick) inBracket = true;
    if (ch === "]" && inBracket) {
      current += ch;
      if (input[i + 1] === "]") {
        current += input[++i];
      } else {
        inBracket = false;
      }
      continue;
    }
    if (ch === "." && !inDoubleQuote && !inBacktick && !inBracket) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  return parts;
}

function isQuotedIdentifier(value: string | undefined): boolean {
  if (!value) return false;
  return (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("`") && value.endsWith("`")) || (value.startsWith("[") && value.endsWith("]"));
}

function unquoteIdentifier(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("`") && value.endsWith("`")) || (value.startsWith("[") && value.endsWith("]"))) {
    return value.slice(1, -1);
  }
  return value;
}

function completionLookupIdentifier(value: string, databaseType?: DatabaseType): string {
  const name = unquoteIdentifier(value);
  if (databaseType !== "snowflake") return name;
  return value.startsWith('"') ? name.replaceAll('""', '"') : name.toUpperCase();
}

export function quoteSqlIdentifier(identifier: string, dialect?: SqlCompletionApplyDialect): string {
  if (dialect === "oracle") {
    // Oracle folds bare identifiers to uppercase, so only all-uppercase names
    // stay resolvable unquoted; mixed-case names keep their quotes.
    if (/^[A-Z][A-Z0-9_$#]*$/.test(identifier) && !POSTGRES_IDENTIFIER_KEYWORDS.has(identifier.toLowerCase())) return identifier;
    return `"${identifier.replaceAll('"', '""')}"`;
  }
  if (dialect === "upper") {
    if (/^[A-Z][A-Z0-9_$#]*$/.test(identifier) && !POSTGRES_IDENTIFIER_KEYWORDS.has(identifier.toLowerCase())) return identifier;
    return `"${identifier.replaceAll('"', '""')}"`;
  }
  if (dialect === "clickhouse") {
    if (!requiresClickhouseIdentifierQuote(identifier, POSTGRES_IDENTIFIER_KEYWORDS)) return identifier;
    return `\`${identifier.replaceAll("`", "``")}\``;
  }
  if ((dialect !== "postgres" && dialect !== "elasticsearch") || !requiresPostgresIdentifierQuote(identifier, POSTGRES_IDENTIFIER_KEYWORDS)) return identifier;
  return `"${identifier.replaceAll('"', '""')}"`;
}

const POSTGRES_IDENTIFIER_KEYWORDS = new Set(SQL_KEYWORDS.map((keyword) => keyword.toLowerCase()));
const SQLSERVER_IDENTIFIER_KEYWORDS = new Set(sqlDialectCompletionWords(MSSQL.spec.keywords).map((keyword) => keyword.toLowerCase()));
const SQLSERVER_REGULAR_IDENTIFIER = /^[\p{L}_][\p{L}\p{Nd}_@$#]*$/u;

// Unlike quoteSqlIdentifier (also used by the data grid condition editor, which
// intentionally leaves MySQL identifiers unquoted and applies backticks itself
// at insertion time), SQL editor completion apply/insertText needs the quoting
// baked in up front, so MySQL reserved-word identifiers get backtick-quoted here.
function quoteCompletionApplyIdentifier(identifier: string, dialect?: SqlCompletionApplyDialect): string {
  if (dialect === "mysql") {
    if (!requiresMysqlIdentifierQuote(identifier, POSTGRES_IDENTIFIER_KEYWORDS)) return identifier;
    return `\`${identifier.replaceAll("`", "``")}\``;
  }
  if (dialect === "clickhouse") {
    if (!requiresClickhouseIdentifierQuote(identifier, POSTGRES_IDENTIFIER_KEYWORDS)) return identifier;
    return `\`${identifier.replaceAll("`", "``")}\``;
  }
  if (dialect === "sqlserver") {
    if (SQLSERVER_REGULAR_IDENTIFIER.test(identifier) && !requiresMysqlIdentifierQuote(identifier.toLowerCase(), SQLSERVER_IDENTIFIER_KEYWORDS)) return identifier;
    const escaped = identifier.replaceAll("]", "]]");
    return `[${escaped}]`;
  }
  return quoteSqlIdentifier(identifier, dialect);
}

// A plain identifier the user typed bare. Anything outside this shape (spaces,
// dots, punctuation) could not have been written unquoted in valid SQL, so it
// keeps the dialect's quoting.
const BARE_QUALIFIER_PART = /^[\p{L}_][\p{L}\p{Nd}_$#@]*$/u;

// Batch-selected columns repeat the qualifier the user already wrote in the
// document. Re-quoting it through `quoteCompletionApplyIdentifier` changes its
// meaning on folding dialects: `FROM orders ap` folds to AP, while `"ap"`
// addresses a different identifier, so every column after the first came out
// unreadable (#11330, #15190).
function completionBatchQualifierPart(part: string, quoted: boolean | undefined, dialect?: SqlCompletionApplyDialect): string {
  const applied = quoteCompletionApplyIdentifier(part, dialect);
  // Unknown quoting info, an explicitly quoted part, or a value that never
  // could have been typed bare: keep the dialect-correct quoting as before.
  if (quoted !== false || !BARE_QUALIFIER_PART.test(part)) return applied;
  // A bare reserved word is not valid input, so it stays quoted too.
  if (POSTGRES_IDENTIFIER_KEYWORDS.has(part.toLowerCase())) return applied;
  return part;
}

function completionBatchSelectionQualifier(context: SqlCompletionContext, dialect?: SqlCompletionApplyDialect): string | undefined {
  const parts = context.qualifierParts ?? context.qualifier?.split(".").filter(Boolean);
  if (!parts?.length) return undefined;
  // The semantic layer may rebuild qualifierParts; only trust the quote flags
  // when they describe the same parts, otherwise fall back to the old behavior.
  const quoted = context.qualifierQuoted?.length === parts.length ? context.qualifierQuoted : undefined;
  return parts.map((part, index) => completionBatchQualifierPart(part, quoted?.[index], dialect)).join(".");
}

/**
 * Formats a referenced table's alias or name for use as a column/join qualifier.
 *
 * Unlike catalog object names, an alias or bare table name already written in
 * the user's SQL is folded by the database (`FROM table_a ta` -> TA,
 * `FROM table_a` -> TABLE_A). Re-quoting it (`"ta"` / `"table_a"`) addresses a
 * different case-sensitive identifier and fails with ORA-00904 on Oracle
 * (#11330, #15190, #15725).
 */
function referencedTableQualifierApplySql(reference: Pick<SqlCompletionReferencedTable, "name" | "nameQuoted" | "alias" | "aliasSql">, dialect?: SqlCompletionApplyDialect): string {
  if (reference.aliasSql) return reference.aliasSql;
  if (reference.alias) return reference.alias;
  if (reference.nameQuoted === false && BARE_QUALIFIER_PART.test(reference.name) && !POSTGRES_IDENTIFIER_KEYWORDS.has(reference.name.toLowerCase())) {
    return reference.name;
  }
  return quoteCompletionApplyIdentifier(reference.name, dialect);
}

function quoteCompletionApplyName(applyName: string, dialect?: SqlCompletionApplyDialect): string {
  if (dialect !== "mysql" && dialect !== "oracle" && dialect !== "sqlserver" && dialect !== "clickhouse") return applyName;
  const parts = splitQualifiedNameRawParts(applyName);
  if (parts.length === 0) return applyName;
  return parts.map((part) => ((dialect === "sqlserver" && !part) || isQuotedIdentifier(part) ? part : quoteCompletionApplyIdentifier(part, dialect))).join(".");
}

function quoteCompletionRoutineIdentifier(identifier: string, dialect?: SqlCompletionApplyDialect): string {
  if (dialect === "oracle" && /^[A-Z][A-Z0-9_$#]*$/.test(identifier) && !POSTGRES_IDENTIFIER_KEYWORDS.has(identifier.toLowerCase())) return identifier;
  return quoteCompletionApplyIdentifier(identifier, dialect);
}

function quoteCompletionRoutineName(applyName: string, dialect?: SqlCompletionApplyDialect): string {
  if (dialect !== "oracle") return quoteCompletionApplyName(applyName, dialect);
  const parts = splitQualifiedNameRawParts(applyName);
  if (parts.length === 0) return applyName;
  return parts.map((part) => (isQuotedIdentifier(part) ? part : quoteCompletionRoutineIdentifier(part, dialect))).join(".");
}

function quoteSelectStarColumnIdentifier(identifier: string, dialect?: SqlCompletionApplyDialect, databaseType?: DatabaseType, quoteIdentifiers?: boolean): string {
  // "Quote identifiers in generated SQL" off: the single-column path emits bare
  // names for Oracle-like / upper-folding dialects (#9775); star expansions must
  // follow the same setting instead of forcing quotes for mixed-case names.
  if (quoteIdentifiers === false) {
    const applyDialect = databaseType ? sqlCompletionApplyDialect(databaseType, undefined) : dialect;
    if (applyDialect === "oracle" || applyDialect === "upper") return identifier;
  }
  if (databaseType === "oracle" || databaseType === "oceanbase-oracle" || (databaseType === undefined && dialect === "oracle")) return quoteTableIdentifierIfNeeded("oracle", identifier);
  if (databaseType === "clickhouse" || (databaseType === undefined && dialect === "clickhouse")) {
    return quoteTableIdentifierIfNeeded("clickhouse", identifier);
  }
  if (!requiresPostgresIdentifierQuote(identifier, POSTGRES_IDENTIFIER_KEYWORDS)) return identifier;
  if (databaseType) return quoteTableIdentifier(databaseType, identifier);
  if (dialect === "mysql") return `\`${identifier.replaceAll("`", "``")}\``;
  if (dialect === "sqlserver") return `[${identifier.replaceAll("]", "]]")}]`;
  return quoteSqlIdentifier(identifier, dialect);
}

// Only dialects that fold unquoted identifiers (Oracle to upper, PostgreSQL to
// lower) can re-case a name and still resolve the same object. Elsewhere, e.g.
// MySQL on Linux, `settle_mz` and `SETTLE_MZ` are different tables (#12938).
function applySqlIdentifierCase(value: string, identifierCase?: SqlKeywordCase, dialect?: SqlCompletionApplyDialect): string {
  if (!identifierCase || identifierCase === "preserve" || isQuotedIdentifier(value.trim())) return value;
  if (dialect !== "oracle" && dialect !== "upper" && dialect !== "postgres") return value;
  if (quoteCompletionApplyIdentifier(value, dialect) !== value) return value;
  const cased = identifierCase === "lower" ? value.toLowerCase() : identifierCase === "upper" ? value.toUpperCase() : value;
  const pattern = dialect === "postgres" ? /^[A-Za-z_][A-Za-z0-9_$]*$/ : /^[A-Za-z][A-Za-z0-9_$#]*$/;
  return pattern.test(cased) && !POSTGRES_IDENTIFIER_KEYWORDS.has(cased.toLowerCase()) ? cased : value;
}

function quoteCasedIdentifier(originalName: string, casedName: string, dialect?: SqlCompletionApplyDialect): string {
  if (isQuotedIdentifier(originalName.trim())) return originalName;
  // applySqlIdentifierCase only returns a different spelling when it is safe unquoted.
  return casedName !== originalName ? casedName : quoteCompletionApplyIdentifier(originalName, dialect);
}

function applySqlIdentifierCaseToName(name: string, identifierCase?: SqlKeywordCase, dialect?: SqlCompletionApplyDialect, identifierDialect = dialect): string {
  if (!identifierCase || identifierCase === "preserve") return name;
  const parts = splitQualifiedNameRawParts(name);
  if (parts.length === 0) return name;
  return parts
    .map((part) => {
      if (isQuotedIdentifier(part.trim())) return part;
      const cased = applySqlIdentifierCase(part, identifierCase, identifierDialect);
      return quoteCasedIdentifier(part, cased, dialect);
    })
    .join(".");
}

/**
 * Build a normalized table-name -> set-of-schemas index used to detect when a
 * bare table name is ambiguous across schemas. Shared by buildTableItems and
 * buildForeignKeyRelatedTableItems so both apply the same ambiguity signal.
 */
function collectSchemasByTableName(tables: SqlCompletionTable[], databaseType?: DatabaseType): Map<string, Set<string>> {
  const schemasByTableName = new Map<string, Set<string>>();
  for (const table of tables) {
    const tableName = databaseType === "postgres" ? table.name : normalizeIdentifierPart(table.name);
    const schemas = schemasByTableName.get(tableName) ?? new Set<string>();
    schemas.add(databaseType === "postgres" ? (table.schema ?? "") : normalizeIdentifierPart(table.schema ?? ""));
    schemasByTableName.set(tableName, schemas);
  }
  return schemasByTableName;
}

/**
 * Resolve the schema-qualification signals for a completion table.
 *
 * Shared by buildTableItems and buildForeignKeyRelatedTableItems so foreign-key
 * related candidates stay consistent with regular table candidates: when the
 * same table name exists in multiple schemas, both qualify the apply text with
 * `schema.table`. Otherwise an FK candidate would insert a bare `customers AS cs`
 * that may reference the wrong schema and carry a different dedupeKey than the
 * regular candidate, producing a duplicate. Oracle keeps its current-schema
 * behavior; the generic/PostgreSQL/SQL Server paths qualify on ambiguity.
 */
function resolveTableSchemaQualification(
  table: SqlCompletionTable,
  dialect: SqlCompletionApplyDialect | undefined,
  databaseType: DatabaseType | undefined,
  currentSchema: string | undefined,
  schemasByTableName: Map<string, Set<string>>,
  schemaQualificationMode: SqlTableCompletionSchemaQualification,
  identifierCase?: SqlKeywordCase,
  identifierDialect?: SqlCompletionApplyDialect,
): { ambiguousTableName: boolean; schemaQualification: boolean; defaultApplyName: string } {
  const oracleSchemaQualification = isOracleCompletionDatabase(databaseType) && table.schema && table.schema.toUpperCase() !== "PUBLIC" && (!currentSchema || normalizeIdentifierPart(table.schema) !== normalizeIdentifierPart(currentSchema));
  // A bare table name is ambiguous when metadata contains the same name in multiple schemas.
  // Collision mode keeps Oracle's current-schema behavior and qualifies the
  // generic/PostgreSQL/SQL Server paths only when metadata is ambiguous.
  const ambiguousTableName = !isOracleCompletionDatabase(databaseType) && (schemasByTableName.get(databaseType === "postgres" ? table.name : normalizeIdentifierPart(table.name))?.size ?? 0) > 1;
  const schemaQualification = !!table.schema && (schemaQualificationMode === "always" || (schemaQualificationMode === "collision" && (oracleSchemaQualification || ambiguousTableName)));
  const tableName = applySqlIdentifierCase(table.name, identifierCase, identifierDialect ?? dialect);
  const quotedTable = quoteCasedIdentifier(table.name, tableName, dialect);
  const defaultApplyName = schemaQualification && table.schema ? `${quoteCasedIdentifier(table.schema, applySqlIdentifierCase(table.schema, identifierCase, identifierDialect ?? dialect), dialect)}.${quotedTable}` : quotedTable;
  return { ambiguousTableName, schemaQualification, defaultApplyName };
}

/**
 * In-scope relations that are not in the catalog — `WITH` CTEs and resolved
 * subquery aliases — never reached the table-name candidates, so a CTE could
 * complete its columns but not its own name (#8381).
 *
 * The parser records columns for the references it resolved, which is what
 * separates a real in-scope relation from the half-typed name the cursor
 * currently sits in (that one has no columns and stays out of the list).
 *
 * In-scope relations outrank catalog matches: a CTE is what the statement
 * actually selects from, while a catalog table is only a name that matched
 * (the catalog path scores initials and subsequence matches up to 2400).
 */
function buildReferencedTableItems(context: SqlCompletionContext, completionTables: SqlCompletionTable[], dialect?: SqlCompletionApplyDialect, identifierCase?: SqlKeywordCase, identifierDialect?: SqlCompletionApplyDialect, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  const knownTables = new Set(completionTables.map((table) => normalizeIdentifierPart(table.name)));
  const seen = new Set<string>();
  const items: SqlCompletionItem[] = [];
  for (const reference of context.referencedTables) {
    // CTE definitions cannot be the half-finished identifier under the cursor,
    // so they stay table candidates even when their projection is a bare `*`
    // (column extraction drops `*`, leaving the columns list empty).
    if ((!reference.columns || reference.columns.length === 0) && reference.kind !== "cte") continue;
    if (!matchesPrefix(reference.name, context.prefix, matchMode)) continue;
    const key = normalizeIdentifierPart(reference.name);
    if (!key || knownTables.has(key) || seen.has(key)) continue;
    seen.add(key);
    const tableName = applySqlIdentifierCase(reference.name, identifierCase, identifierDialect ?? dialect);
    const applyName = quoteCasedIdentifier(reference.name, tableName, dialect);
    items.push({
      label: tableName,
      type: "table",
      detail: reference.schema ? `${reference.schema}.${tableName}` : undefined,
      apply: applyName,
      boost: computeBoost(reference.name, context.prefix, matchMode) + 5_000,
    });
  }
  return items;
}

export function tableCompletionComment(table: SqlCompletionTable): string | undefined {
  if (table.comment?.trim()) return table.comment.trim();
  if (table.detail) {
    const arrowIndex = table.detail.indexOf("→");
    if (arrowIndex >= 0) {
      const comment = table.detail.slice(arrowIndex + 1).trim();
      if (comment) return comment;
    }
  }
  return undefined;
}

export function matchesTableSearch(table: SqlCompletionTable, prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): boolean {
  if (!prefix) return true;
  if (matchesPrefix(table.name, prefix, matchMode)) return true;
  const comment = tableCompletionComment(table);
  return !!comment && matchesPrefix(comment, prefix, matchMode);
}

export function computeTableBoost(table: SqlCompletionTable, prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): number {
  if (!prefix) return computeBoost(table.name, prefix, matchMode);
  const nameScore = computeBoost(table.name, prefix, matchMode);
  const comment = tableCompletionComment(table);
  const commentScore = comment ? computeBoost(comment, prefix, matchMode) : -1;
  return Math.max(nameScore, commentScore > 0 ? commentScore - 50 : -1);
}

export function matchesColumnSearch(column: SqlCompletionColumn, prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): boolean {
  if (!prefix) return true;
  if (matchesIdentifierSearch(column.name, prefix, matchMode)) return true;
  const comment = column.comment?.trim();
  return !!comment && matchesIdentifierSearch(comment, prefix, matchMode);
}

export function computeColumnBoost(column: SqlCompletionColumn, displayLabel: string, prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): number {
  if (!prefix) return Math.max(identifierMatchScore(column.name, prefix, matchMode), identifierMatchScore(displayLabel, prefix, matchMode));
  const nameScore = Math.max(identifierMatchScore(column.name, prefix, matchMode), identifierMatchScore(displayLabel, prefix, matchMode));
  const comment = column.comment?.trim();
  const commentScore = comment ? identifierMatchScore(comment, prefix, matchMode) : -1;
  return Math.max(nameScore, commentScore > 0 ? commentScore - 50 : -1);
}

function buildTableItems(
  context: Pick<SqlCompletionContext, "prefix" | "qualifier" | "qualifierParts">,
  tables: SqlCompletionTable[],
  dialect?: SqlCompletionApplyDialect,
  tableAlias?: (name: string) => string,
  databaseType?: DatabaseType,
  currentSchema?: string,
  schemaQualificationMode: SqlTableCompletionSchemaQualification = "collision",
  identifierCase?: SqlKeywordCase,
  identifierDialect?: SqlCompletionApplyDialect,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  const { prefix } = context;
  const qualifierSchema = context.qualifierParts?.[context.qualifierParts.length - 1] ?? context.qualifier?.split(".").filter(Boolean).pop();
  const matchingTables = tables.filter((table) => matchesTableSearch(table, prefix, matchMode));
  // Ambiguity is decided among matching tables only.
  const schemasByTableName = collectSchemasByTableName(matchingTables, databaseType);
  return matchingTables
    .map((table) => {
      const qualifiedByContext = !!qualifierSchema && !!table.schema && normalizeIdentifierPart(qualifierSchema) === normalizeIdentifierPart(table.schema);
      const { ambiguousTableName, defaultApplyName } = resolveTableSchemaQualification(table, dialect, databaseType, currentSchema, schemasByTableName, schemaQualificationMode, identifierCase, identifierDialect);
      const tableName = applySqlIdentifierCase(table.name, identifierCase, identifierDialect ?? dialect);
      const unqualifiedApplyName = quoteCasedIdentifier(table.name, tableName, dialect);
      const rawSuppliedApplyName = table.applyName?.trim();
      const suppliedApplyName = (dialect === "sqlserver" || dialect === "clickhouse") && rawSuppliedApplyName ? quoteCompletionApplyName(rawSuppliedApplyName, dialect) : rawSuppliedApplyName;
      const casedSuppliedApplyName = suppliedApplyName ? applySqlIdentifierCaseToName(suppliedApplyName, identifierCase, dialect, identifierDialect) : undefined;
      const suppliedApplyNameIsQualified = suppliedApplyName?.includes(".") === true;
      const applyName =
        qualifiedByContext || schemaQualificationMode === "never"
          ? unqualifiedApplyName
          : schemaQualificationMode === "always" && table.schema
            ? defaultApplyName
            : ambiguousTableName && table.schema && (!suppliedApplyName || !suppliedApplyNameIsQualified)
              ? defaultApplyName
              : (casedSuppliedApplyName ?? defaultApplyName);
      const alias = tableAlias?.(table.name) ?? "";
      const schemaDetail = ambiguousTableName && table.schema ? `${table.schema}.${table.name}` : undefined;
      const comment = tableCompletionComment(table);
      const commentDetail = comment ? `→ ${comment}` : undefined;
      const tableDetail = table.detail ?? commentDetail;
      const detail = tableDetail && schemaDetail ? `${schemaDetail}  ${tableDetail}` : (tableDetail ?? schemaDetail ?? (table.type === "table" ? undefined : table.type));
      const nameMatches = matchesPrefix(table.name, prefix, matchMode);
      return {
        label: tableName,
        filterText: nameMatches ? undefined : comment || prefix,
        type: "table" as const,
        detail,
        apply: formatTableAliasApply(applyName, alias),
        boost: computeTableBoost(table, prefix, matchMode) + 1000 + (table.boost ?? 0),
        comment,
        dedupeKey:
          schemaQualificationMode === "never" && table.schema
            ? `${quoteCasedIdentifier(table.schema, applySqlIdentifierCase(table.schema, identifierCase, identifierDialect ?? dialect), dialect)}.${unqualifiedApplyName}`
            : table.applyName || ambiguousTableName || (isOracleCompletionDatabase(databaseType) && table.schema)
              ? applyName
              : undefined,
      };
    })
    .sort(compareCompletionItems)
    .slice(0, MAX_TABLE_COMPLETION_ITEMS);
}

function buildForeignKeyRelatedTableItems(
  context: SqlCompletionContext,
  tables: SqlCompletionTable[],
  foreignKeysByTable?: Map<string, SqlCompletionForeignKey[]>,
  dialect?: SqlCompletionApplyDialect,
  tableAlias?: (name: string) => string,
  databaseType?: DatabaseType,
  currentSchema?: string,
  schemaQualificationMode: SqlTableCompletionSchemaQualification = "collision",
  identifierCase?: SqlKeywordCase,
  identifierDialect?: SqlCompletionApplyDialect,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  if (!foreignKeysByTable || context.referencedTables.length === 0) return [];
  const candidates = new Map<string, { table: SqlCompletionTable; detail: string }>();
  const candidateKey = (table: SqlCompletionTable) => (databaseType === "postgres" ? JSON.stringify([table.schema, table.name]) : (table.schema?.toLowerCase() ?? "") + "." + table.name.toLowerCase());
  for (const ref of context.referencedTables) {
    for (const [ownerKey, foreignKeys] of foreignKeysByTable.entries()) {
      const owner = foreignKeyOwnerFromKey(ownerKey);
      for (const foreignKey of foreignKeys) {
        if (referencedTableMatchesName(ref, owner.name, owner.schema)) {
          const target = findCompletionTable(tables, foreignKey.ref_table, foreignKey.ref_schema, databaseType);
          if (target && matchesTableSearch(target, context.prefix, matchMode)) {
            candidates.set(candidateKey(target), { table: target, detail: `related by ${foreignKey.column} → ${qualifiedCompletionName(foreignKey.ref_table, foreignKey.ref_schema)}.${foreignKey.ref_column}` });
          }
        } else if (referencedTableMatchesName(ref, foreignKey.ref_table, foreignKey.ref_schema)) {
          const target = findCompletionTable(tables, owner.name, owner.schema, databaseType);
          if (target && matchesTableSearch(target, context.prefix, matchMode)) {
            candidates.set(candidateKey(target), { table: target, detail: `related by ${qualifiedCompletionName(owner.name, owner.schema)}.${foreignKey.column} → ${foreignKey.ref_column}` });
          }
        }
      }
    }
  }

  // Reuse buildTableItems' ambiguity signal so FK candidates qualify with
  // `schema.table` exactly when regular candidates would. Built from the same
  // prefix-matching table set buildTableItems uses, keeping the two in lockstep.
  const schemasByTableName = collectSchemasByTableName(
    tables.filter((table) => matchesTableSearch(table, context.prefix, matchMode)),
    databaseType,
  );
  const qualifierSchema = context.qualifierParts?.[context.qualifierParts.length - 1] ?? context.qualifier?.split(".").filter(Boolean).pop();

  return [...candidates.values()]
    .map(({ table, detail }) => {
      const qualifiedByContext = !!qualifierSchema && !!table.schema && normalizeIdentifierPart(qualifierSchema) === normalizeIdentifierPart(table.schema);
      const { ambiguousTableName, defaultApplyName } = resolveTableSchemaQualification(table, dialect, databaseType, currentSchema, schemasByTableName, schemaQualificationMode, identifierCase, identifierDialect);
      const tableName = applySqlIdentifierCase(table.name, identifierCase, identifierDialect ?? dialect);
      const unqualifiedApplyName = quoteCasedIdentifier(table.name, tableName, dialect);
      const applyName = qualifiedByContext || schemaQualificationMode === "never" ? unqualifiedApplyName : defaultApplyName;
      const alias = tableAlias?.(table.name) ?? "";
      const comment = tableCompletionComment(table);
      const nameMatches = matchesPrefix(table.name, context.prefix, matchMode);
      return {
        label: tableName,
        filterText: nameMatches ? undefined : comment || context.prefix,
        type: "table" as const,
        detail,
        apply: formatTableAliasApply(applyName, alias),
        boost: computeTableBoost(table, context.prefix, matchMode) + 3600,
        comment,
        // Mirror buildTableItems' dedupeKey so an FK candidate and the regular
        // candidate for the same schema-qualified table collapse to one entry.
        dedupeKey:
          schemaQualificationMode === "never" && table.schema
            ? `${quoteCasedIdentifier(table.schema, applySqlIdentifierCase(table.schema, identifierCase, identifierDialect ?? dialect), dialect)}.${unqualifiedApplyName}`
            : ambiguousTableName || (isOracleCompletionDatabase(databaseType) && table.schema)
              ? applyName
              : undefined,
      };
    })
    .sort(compareCompletionItems);
}

function foreignKeyOwnerFromKey(ownerKey: string): { name: string; schema?: string; database?: string } {
  const parts = ownerKey
    .replace(/:quoted:s=[01]:t=[01]$/, "")
    .split(".")
    .filter(Boolean);
  const name = parts.pop() ?? ownerKey;
  const schema = parts.pop();
  const database = parts.pop();
  return { name, schema, database };
}

function qualifiedCompletionName(name: string, schema?: string | null): string {
  return schema ? `${schema}.${name}` : name;
}

function findCompletionTable(tables: SqlCompletionTable[], name: string, schema?: string | null, databaseType?: DatabaseType): SqlCompletionTable | undefined {
  const normalizedName = normalizeIdentifierPart(name);
  if (databaseType === "postgres") return tables.find((table) => table.name === name && (!schema || table.schema === schema));
  const normalizedSchema = schema ? normalizeIdentifierPart(schema) : undefined;
  return tables.find((table) => normalizeIdentifierPart(table.name) === normalizedName && (!normalizedSchema || !table.schema || normalizeIdentifierPart(table.schema) === normalizedSchema));
}

function buildSchemaItems(prefix: string, schemas: string[], dialect?: SqlCompletionApplyDialect, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return schemas
    .filter((schema) => matchesPrefix(schema, prefix, matchMode))
    .slice(0, 50)
    .map((schema) => ({
      label: schema,
      type: "schema" as const,
      detail: "schema",
      apply: `${quoteCompletionApplyIdentifier(schema, dialect)}.`,
      boost: computeBoost(schema, prefix, matchMode) + 700,
    }));
}

function buildCatalogItems(prefix: string, catalogs: readonly (string | SqlCompletionCatalog)[], dialect?: SqlCompletionApplyDialect, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return catalogs
    .map((entry) => (typeof entry === "string" ? { name: entry, detail: "catalog" } : { name: entry.name, detail: entry.detail?.trim() || "catalog" }))
    .filter((catalog) => matchesPrefix(catalog.name, prefix, matchMode))
    .slice(0, 50)
    .map((catalog) => ({
      label: catalog.name,
      type: "schema" as const,
      detail: catalog.detail,
      apply: `${quoteCompletionApplyIdentifier(catalog.name, dialect)}.`,
      boost: computeBoost(catalog.name, prefix, matchMode) + 650,
    }));
}

function buildObjectItems(
  context: SqlCompletionContext,
  objects: SqlCompletionObject[],
  dialect?: SqlCompletionApplyDialect,
  databaseType?: DatabaseType,
  currentSchema?: string,
  includeParams = true,
  sequenceCompletionEnabled = true,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  if (completionQualifierIsReferencedTable(context)) return [];
  const onlyProcedures = context.contextKind === "exec";
  const sqlServerExec = databaseType === "sqlserver" && onlyProcedures;
  const execQualifiers = sqlServerExec ? (context.qualifierParts ?? context.qualifier?.split(".") ?? []) : [];
  // Local SQL Server metadata cannot identify a four-part linked-server target.
  if (execQualifiers.length > 2 || execQualifiers.some((part) => !part)) return [];
  const execSchema = execQualifiers[execQualifiers.length - 1];
  const onlyFunctions = context.suggestColumns && context.referencedTables.length > 0 && !context.qualifier;
  const prioritizeOracleFunctions = isOracleCompletionDatabase(databaseType) && context.statementKind === "select";
  const allowOracleSequences = sequenceCompletionEnabled && isSequenceCompletionDatabase(databaseType) && !onlyProcedures;
  return objects
    .filter((object) => {
      if (execSchema && normalizeIdentifierPart(object.schema ?? "") !== normalizeIdentifierPart(execSchema)) return false;
      if (object.type === "sequence") {
        return allowOracleSequences && objectMatchesCompletionContext(object, context, databaseType, currentSchema, matchMode);
      }
      return (!onlyProcedures || object.type === "procedure") && (!onlyFunctions || (object.type === "function" && object.name.toLowerCase().startsWith(context.prefix.toLowerCase()))) && objectMatchesCompletionContext(object, context, databaseType, currentSchema, matchMode);
    })
    .map((object) => {
      const qualifiedByContext = objectIsQualifiedByContext(object, context, databaseType, currentSchema);
      const objectInCurrentSchema = !!currentSchema && !!object.schema && normalizeIdentifierPart(object.schema) === normalizeIdentifierPart(currentSchema);
      const suppliedApplyName = object.applyName ? quoteCompletionRoutineName(object.applyName, dialect) : undefined;
      const oceanBaseApplyName = databaseType === "oceanbase-oracle" ? [...(object.schema && !objectInCurrentSchema ? [object.schema] : []), ...(object.parentName ? [object.parentName] : []), object.name].map((part) => quoteCompletionRoutineIdentifier(part, dialect)).join(".") : undefined;
      const applyName =
        execSchema || qualifiedByContext || (context.qualifier && (databaseType === "oceanbase-oracle" ? normalizeIdentifierPart(object.schema ?? "") === normalizeIdentifierPart(oceanBaseRoutineQualifierParts(context)[0] ?? "") : object.schema?.toLowerCase() === context.qualifier.toLowerCase()))
          ? quoteCompletionRoutineIdentifier(object.name, dialect)
          : (oceanBaseApplyName ?? suppliedApplyName ?? (object.schema && !objectInCurrentSchema ? `${quoteCompletionRoutineIdentifier(object.schema, dialect)}.${quoteCompletionRoutineIdentifier(object.name, dialect)}` : quoteCompletionRoutineIdentifier(object.name, dialect)));
      const locationDetail = object.type === "trigger" && object.parentName ? `trigger on ${object.parentName}` : object.parentName ? `${object.type} in ${object.parentName}` : object.schema ? `${object.type} in ${object.schema}` : object.type;
      const signature = object.signature?.trim();
      const detail = [locationDetail, signature ? `(${signature})` : undefined, object.dataType ? `[${object.dataType}]` : undefined].filter(Boolean).join("  ");
      const schemaBoost = onlyFunctions ? Math.min(object.boost ?? 0, 1000) : (object.boost ?? 0);
      const typeBoost = routineTypeBoost(object.type, prioritizeOracleFunctions && !onlyFunctions, onlyFunctions);
      const baseDedupeKey = object.applyName || (isOracleCompletionDatabase(databaseType) && object.schema) ? applyName : undefined;
      return {
        label: object.name,
        type: object.type === "sequence" ? ("sequence" as const) : ("function" as const),
        detail,
        info: buildRoutineInfo(object),
        ...(sqlServerExec ? { sqlServerExecProcedure: { name: object.name, schema: object.schema } } : {}),
        apply: sqlServerExec ? escapeSnippetFieldName(applyName) : object.type === "trigger" || object.type === "package" || object.type === "sequence" || (databaseType === "oceanbase-oracle" && object.signature == null) ? applyName : buildRoutineApply(applyName, object.signature, includeParams),
        boost: computeBoost(object.name, context.prefix, matchMode) + typeBoost + schemaBoost,
        dedupeKey: object.routineId ? JSON.stringify([applyName, object.routineId]) : signature ? `${baseDedupeKey ?? object.name}(${signature})` : baseDedupeKey,
        // Preserve exact routine matches before the capped candidate list is truncated.
        exactMatch: !!context.prefix && object.name.toLowerCase() === context.prefix.toLowerCase(),
      };
    })
    .sort((left, right) => compareCompletionItems(left, right, context))
    .slice(0, MAX_TABLE_COMPLETION_ITEMS);
}

function buildRoutineApply(applyName: string, signature?: string, includeParams = true): string {
  const parameters = splitRoutineSignatureParameters(signature?.trim() ?? "");
  if (parameters.length === 0) return `${applyName}()`;
  if (!includeParams) return `${applyName}(\${})`;
  return `${applyName}(${parameters.map((parameter, index) => `\${${index + 1}:${escapeSnippetFieldName(parameter)}}`).join(", ")})`;
}

function splitRoutineSignatureParameters(signature: string): string[] {
  if (!signature) return [];
  const parameters: string[] = [];
  let start = 0;
  let parenthesisDepth = 0;
  let bracketDepth = 0;
  let quoted = false;

  for (let index = 0; index < signature.length; index++) {
    const char = signature[index];
    if (char === '"') {
      if (quoted && signature[index + 1] === '"') {
        index++;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (quoted) continue;
    if (char === "(") parenthesisDepth++;
    else if (char === ")" && parenthesisDepth > 0) parenthesisDepth--;
    else if (char === "[") bracketDepth++;
    else if (char === "]" && bracketDepth > 0) bracketDepth--;
    else if (char === "," && parenthesisDepth === 0 && bracketDepth === 0) {
      const parameter = signature.slice(start, index).trim();
      if (parameter) parameters.push(parameter);
      start = index + 1;
    }
  }

  const parameter = signature.slice(start).trim();
  if (parameter) parameters.push(parameter);
  return parameters;
}

function escapeSnippetFieldName(value: string): string {
  return value.replace(/[{}]/g, "\\$&");
}

function buildRoutineInfo(object: SqlCompletionObject): string | undefined {
  const qualifiedName = object.parentName ? [object.parentSchema ?? object.schema, object.parentName, object.name].filter(Boolean).join(".") : [object.schema, object.name].filter(Boolean).join(".");
  const parts = [qualifiedName || object.name, object.signature?.trim(), object.comment?.trim()].filter((part): part is string => !!part);
  return parts.length > 1 ? parts.join("\n") : undefined;
}

function routineTypeBoost(type: SqlCompletionObject["type"], prioritizeFunctions: boolean, columnsExpected = false): number {
  if (type === "package") return 1600;
  if (type === "sequence") return columnsExpected ? 800 : 1500;
  if (type === "function") return prioritizeFunctions ? 1800 : 900;
  return prioritizeFunctions ? 900 : 1800;
}

function completionQualifierIsReferencedTable(context: SqlCompletionContext): boolean {
  if (!context.qualifier) return false;
  const qualifier = context.qualifier;
  const qualifierLower = qualifier.toLowerCase();
  const qualifiedTarget = qualifiedTableTargetFromContext(context);
  return context.referencedTables.some((table) => referencedTableMatchesColumnQualifier(table, qualifier, qualifierLower, qualifiedTarget, context.qualifierQuoted));
}

function sequenceMatchesQualifier(object: SqlCompletionObject, context: SqlCompletionContext): boolean {
  if (object.type !== "sequence") return false;
  if (!context.qualifier) return false;
  const parts = context.qualifierParts?.length ? context.qualifierParts : context.qualifier.split(".").filter(Boolean);
  if (parts.length === 1) {
    return normalizeIdentifierPart(object.name) === normalizeIdentifierPart(parts[0]);
  }
  if (parts.length === 2) {
    const [schema, name] = parts;
    const schemaMatches = !object.schema || normalizeIdentifierPart(object.schema) === normalizeIdentifierPart(schema);
    return schemaMatches && normalizeIdentifierPart(object.name) === normalizeIdentifierPart(name);
  }
  return false;
}

function completionQualifierIsKnownTableOrSchema(context: SqlCompletionContext, tables: SqlCompletionTable[], schemas?: string[]): boolean {
  if (!context.qualifier) return false;
  const parts = context.qualifierParts?.length ? context.qualifierParts : context.qualifier.split(".").filter(Boolean);
  if (parts.length === 1) {
    const name = normalizeIdentifierPart(parts[0]);
    if (schemas?.some((s) => normalizeIdentifierPart(s) === name)) return true;
    if (tables.some((t) => normalizeIdentifierPart(t.name) === name)) return true;
    return false;
  }
  if (parts.length === 2) {
    const [schema, table] = parts;
    if (tables.some((t) => normalizeIdentifierPart(t.name) === normalizeIdentifierPart(table) && (!t.schema || normalizeIdentifierPart(t.schema) === normalizeIdentifierPart(schema)))) return true;
    return false;
  }
  return false;
}

function buildOracleSequencePseudoColumnItems(prefix: string, keywordCase?: SqlKeywordCase, hasKnownSequence = false, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  const pseudoColumns = ["NEXTVAL", "CURRVAL"] as const;
  return pseudoColumns
    .filter((col) => matchesPrefix(col, prefix, matchMode))
    .map((col) => {
      const label = applySqlKeywordCase(col, keywordCase);
      const isNextVal = col === "NEXTVAL";
      return {
        label,
        type: "column" as const,
        detail: "sequence pseudo-column",
        apply: label,
        boost: computeBoost(col, prefix, matchMode) + (hasKnownSequence ? (isNextVal ? 2200 : 2100) : isNextVal ? 1200 : 1100),
      };
    });
}

function oceanBaseRoutineQualifierParts(context: SqlCompletionContext): string[] {
  return (context.qualifierParts ?? context.qualifier?.split(".") ?? []).map((part, index) => (context.qualifierQuoted?.[index] ? part.replaceAll('""', '"') : part.toUpperCase()));
}

function objectIsQualifiedByContext(object: SqlCompletionObject, context: SqlCompletionContext, databaseType?: DatabaseType, currentSchema?: string): boolean {
  if (!context.qualifier || !object.parentName) return false;
  if (databaseType === "oceanbase-oracle") {
    const parts = oceanBaseRoutineQualifierParts(context);
    const owner = object.parentSchema ?? object.schema;
    return object.parentName === parts[parts.length - 1] && (parts.length === 1 ? !!currentSchema && owner === currentSchema : owner === parts[parts.length - 2]);
  }
  const qualifier = context.qualifier.toLowerCase();
  const qualifierParts = qualifier.split(".").filter(Boolean);
  const qualifierSchema = qualifierParts.length > 1 ? qualifierParts[qualifierParts.length - 2] : undefined;
  const qualifierPackage = qualifierParts[qualifierParts.length - 1];
  return object.parentName.toLowerCase() === qualifier || (!!qualifierPackage && object.parentName.toLowerCase() === qualifierPackage && (!qualifierSchema || !object.parentSchema || object.parentSchema.toLowerCase() === qualifierSchema));
}

function objectMatchesCompletionContext(object: SqlCompletionObject, context: SqlCompletionContext, databaseType?: DatabaseType, currentSchema?: string, matchMode: SqlCompletionMatchMode = "fuzzy"): boolean {
  if (context.oracleTableFunctionContext && object.type !== "function") return false;
  if (databaseType === "oceanbase-oracle") {
    const prefixMatches = context.prefixQuoted ? object.name.startsWith(context.prefix) : matchesPrefix(object.name, context.prefix, matchMode);
    if (!context.qualifier) return prefixMatches;
    const parts = oceanBaseRoutineQualifierParts(context);
    return prefixMatches && (object.parentName ? objectIsQualifiedByContext(object, context, databaseType, currentSchema) : parts.length === 1 && normalizeIdentifierPart(object.schema ?? "") === normalizeIdentifierPart(parts[0] ?? ""));
  }
  if (object.type === "sequence") {
    if (context.qualifier) {
      const qualifier = context.qualifier.toLowerCase();
      return !!object.schema && object.schema.toLowerCase() === qualifier && matchesPrefix(object.name, context.prefix, matchMode);
    }
    return matchesPrefix(object.name, context.prefix, matchMode);
  }
  if (context.qualifier) {
    const qualifier = context.qualifier.toLowerCase();
    const qualifierParts = qualifier.split(".").filter(Boolean);
    const qualifierSchema = qualifierParts.length > 1 ? qualifierParts[qualifierParts.length - 2] : undefined;
    const qualifierPackage = qualifierParts[qualifierParts.length - 1];
    if (object.parentName && object.parentName.toLowerCase() === qualifier) return matchesPrefix(object.name, context.prefix, matchMode);
    if (object.parentName && qualifierPackage && object.parentName.toLowerCase() === qualifierPackage && (!qualifierSchema || !object.parentSchema || object.parentSchema.toLowerCase() === qualifierSchema)) return matchesPrefix(object.name, context.prefix, matchMode);
    if (object.schema && object.schema.toLowerCase() === qualifier) return matchesPrefix(object.name, context.prefix, matchMode);
    if (object.parentSchema && `${object.parentSchema}.${object.parentName ?? ""}`.toLowerCase() === qualifier) return matchesPrefix(object.name, context.prefix, matchMode);
  }
  return matchesPrefix(object.name, context.prefix, matchMode);
}

function buildOracleTableFunctionItems(prefix: string, keywordCase?: SqlKeywordCase, functionCase?: SqlKeywordCase, includeParams = true, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  const items = [
    { label: applySqlKeywordCase("TABLE", keywordCase), detail: "Oracle table function", apply: includeParams ? `${applySqlKeywordCase("TABLE", keywordCase)}(\${function_call})` : `${applySqlKeywordCase("TABLE", keywordCase)}(\${})` },
    { label: applySqlKeywordCase("THE", keywordCase), detail: "Oracle nested-table expression", apply: includeParams ? `${applySqlKeywordCase("THE", keywordCase)}(\${subquery})` : `${applySqlKeywordCase("THE", keywordCase)}(\${})` },
    { label: applySqlFunctionCase("XMLTABLE", functionCase), detail: "XML to relational rows", apply: includeParams ? `${applySqlFunctionCase("XMLTABLE", functionCase)}(\${xpath})` : `${applySqlFunctionCase("XMLTABLE", functionCase)}(\${})` },
    { label: applySqlFunctionCase("JSON_TABLE", functionCase), detail: "JSON to relational rows", apply: includeParams ? `${applySqlFunctionCase("JSON_TABLE", functionCase)}(\${expr}, \${path})` : `${applySqlFunctionCase("JSON_TABLE", functionCase)}(\${})` },
  ];
  return items
    .filter((item) => matchesPrefix(item.label, prefix, matchMode))
    .map((item) => ({
      ...item,
      type: "function" as const,
      boost: computeBoost(item.label, prefix, matchMode) + 600,
    }));
}

function supportsJsonTableFunction(databaseType?: DatabaseType): boolean {
  return !!databaseType && (databaseType === "saphana" || MYSQL_COMPAT_FUNCTION_DATABASES.has(databaseType));
}

function buildJsonTableFunctionItems(prefix: string, omitOpeningParen = false, keywordCase?: SqlKeywordCase, functionCase?: SqlKeywordCase, includeParams = true, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  if (!matchesPrefix("JSON_TABLE", prefix, matchMode)) return [];
  const label = applySqlFunctionCase("JSON_TABLE", functionCase);
  const apply = omitOpeningParen ? label : includeParams ? applyGeneratedSqlTemplateKeywordCase(`${label}(\${expr}, \${path} COLUMNS (\${column} \${type} PATH \${column_path}))`, keywordCase) : `${label}(\${})`;
  return [
    {
      label,
      type: "function",
      detail: "JSON to relational rows",
      apply,
      boost: computeBoost("JSON_TABLE", prefix, matchMode) + 600,
    },
  ];
}

function applySqlKeywordCase(value: string, keywordCase?: SqlKeywordCase): string {
  if (keywordCase === "lower") return value.toLowerCase();
  return value.toUpperCase();
}

function applySqlFunctionCase(value: string, functionCase?: SqlKeywordCase): string {
  if (functionCase === "lower") return value.toLowerCase();
  if (functionCase === "upper") return value.toUpperCase();
  return value;
}

const GENERATED_SQL_TEMPLATE_KEYWORDS_RE = /\b(?:AS|INTERVAL|OVER|PARTITION|BY|ORDER|FROM|IN|FOR|WITHIN|GROUP|COLUMNS|PATH|WITH|PLACING)\b/g;

/**
 * Applies the keyword preference to syntax embedded in built-in completion
 * templates while keeping snippet placeholders intact.
 */
function applyGeneratedSqlTemplateKeywordCase(value: string, keywordCase?: SqlKeywordCase): string {
  return value
    .split(/(\$\{[^}]*\})/g)
    .map((part) => (part.startsWith("${") ? part : part.replace(GENERATED_SQL_TEMPLATE_KEYWORDS_RE, (keyword) => applySqlKeywordCase(keyword, keywordCase))))
    .join("");
}

function keywordJoiner(keywordCase?: SqlKeywordCase): string {
  return keywordCase === "lower" ? " and " : " AND ";
}

function shouldFormatBuiltinSnippet(snippet: SqlSnippet): boolean {
  return snippet.id.startsWith("builtin-");
}

function applyBuiltinSnippetKeywordCase(snippet: SqlSnippet, text: string, keywordCase?: SqlKeywordCase): string {
  if (!shouldFormatBuiltinSnippet(snippet)) return text;
  if (keywordCase === "lower") return text.toLowerCase();
  return text;
}

const BUILTIN_SNIPPET_PLACEHOLDER_RE = /\b(idx_name|left_column|right_column|columns|values|condition|column|default|value|name|type|table)\b/g;

function applyBuiltinSnippetPlaceholders(snippet: SqlSnippet, body = snippet.body): string {
  if (!shouldFormatBuiltinSnippet(snippet)) return body;
  return body.replace(BUILTIN_SNIPPET_PLACEHOLDER_RE, (match) => `\${${match}}`);
}

function snippetMaxTabstopNumber(body: string): number {
  let max = 0;
  for (const match of body.matchAll(/\$\{?(\d+)/g)) {
    const seq = Number(match[1]);
    if (seq > max) max = seq;
  }
  return max;
}

// CodeMirror's snippet engine has no VSCode-style `$0` (final cursor position):
// a bare `$0` is inserted literally and `${0}` sorts *before* `${1}` because
// fields are ordered by number. Renumber the final cursor to max tabstop + 1 —
// Tab walks ${1}..${n}, then lands on it as the last field and snippet mode
// ends, matching VSCode. Only `0` is translated: PostgreSQL bind parameters
// start at $1, so bare `$1`/`$2` stay literal, and `\`-escaped `$0` is kept.
function finalizeSnippetCursor(body: string): string {
  if (!/\$0|\$\{0/.test(body)) return body;
  const finalSeq = snippetMaxTabstopNumber(body) + 1;
  return body.replace(/\\[\s\S]|\$(?:0(?!\d)|\{0(:[^{}]*)?\})/g, (match, placeholder: string | undefined) => (match.startsWith("\\") ? match : `\${${finalSeq}${placeholder ?? ""}}`));
}

function buildPreferredKeywordItems(prefix: string, keywords: string[], keywordCase?: SqlKeywordCase, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return keywords
    .filter((keyword) => matchesPrefix(keyword, prefix, matchMode))
    .map((keyword, index) => ({
      label: applySqlKeywordCase(keyword, keywordCase),
      type: "keyword" as const,
      boost: computeBoost(keyword, prefix, matchMode) + 6200 - index,
    }));
}

function buildLocalVariableItems(context: SqlCompletionContext, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return (context.localVariables ?? [])
    .filter((variable) => matchesPrefix(variable, context.prefix, matchMode))
    .map((variable) => ({
      label: variable,
      apply: variable.startsWith("@") ? variable : quoteCompletionApplyIdentifier(variable, "mysql"),
      type: "variable" as const,
      detail: "local variable",
      boost: computeBoost(variable, context.prefix, matchMode) + 4_000,
    }));
}

function selectStarExpansionColumns(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>): SqlCompletionColumn[] {
  const references = referencedTablesForSelectAllColumns(context);
  if (context.qualifier || references.length > 1) {
    return references.flatMap((reference) => uniqueColumnsByName(columnsForSelectAllReferencedTable(reference, columnsByTable)));
  }
  if (references.length === 1) {
    const matched = uniqueColumnsByName(columnsForSelectAllReferencedTable(references[0]!, columnsByTable));
    if (matched.length > 0) return matched;
  }
  return uniqueColumnsByName([...columnsByTable.values()].flat());
}

export interface SqlSelectStarExpansionOptions {
  autoAliasTables?: boolean;
  qualifyColumnCompletions?: boolean;
  /** "Quote identifiers in generated SQL" setting; false keeps Oracle-like / upper-folding columns bare. */
  quoteIdentifiers?: boolean;
}

export function selectStarResultColumnsMatch(options: { currentSql: string; targetFrom: number; targetTo: number; statementSql: string; sourceStatement?: string; sourceFrom?: number; sourceTo?: number }): boolean {
  if (!options.sourceStatement) return false;
  const hasSourceFrom = typeof options.sourceFrom === "number";
  const hasSourceTo = typeof options.sourceTo === "number";
  if (hasSourceFrom !== hasSourceTo) return false;
  if (!hasSourceFrom || !hasSourceTo) return options.statementSql === options.sourceStatement;
  // 词边界检查：已执行语句可能是当前内容的真前缀（如 `FROM users` → `FROM users_backup`），
  // 此时 slice 仍与 sourceStatement 相等，会用旧表列回退到新表。要求 sourceTo 落在标识符边界。
  const sourceToAtBoundary = !/[\w$]/.test(options.currentSql[options.sourceTo!] ?? "");
  return options.targetFrom >= options.sourceFrom! && options.targetTo <= options.sourceTo! && sourceToAtBoundary && options.currentSql.slice(options.sourceFrom, options.sourceTo) === options.sourceStatement;
}

export function buildSelectStarExpansion(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>, dialect?: SqlCompletionApplyDialect, qualifierSql = context.qualifier, databaseType?: DatabaseType, options?: SqlSelectStarExpansionOptions): string | null {
  const columns = selectStarExpansionColumns(context, columnsByTable);
  if (columns.length === 0) return null;
  // `alias.*` replaces only the `*`, so the first column must continue the already typed `alias.`.
  if (qualifierSql) return buildSelectAllColumnExpansion(columns, qualifierSql, true, dialect, databaseType, options?.quoteIdentifiers);

  const references = referencedTablesForSelectAllColumns(context);
  if (references.length <= 1) {
    const singleReference = references.length === 1 ? references[0] : undefined;
    const shouldQualifySingleAlias = !!singleReference?.alias && !!options?.autoAliasTables && options?.qualifyColumnCompletions !== false;
    if (shouldQualifySingleAlias) {
      const qualifier = referencedTableQualifierApplySql(singleReference, dialect);
      return columns.map((column) => `${qualifier}.${quoteSelectStarColumnIdentifier(column.name, dialect, databaseType, options?.quoteIdentifiers)}`).join(", ");
    }
    return columns.map((column) => quoteSelectStarColumnIdentifier(column.name, dialect, databaseType, options?.quoteIdentifiers)).join(", ");
  }

  return references
    .flatMap((reference) => {
      const qualifier = referencedTableQualifierApplySql(reference, dialect);
      return uniqueColumnsByName(columnsForSelectAllReferencedTable(reference, columnsByTable)).map((column) => `${qualifier}.${quoteSelectStarColumnIdentifier(column.name, dialect, databaseType, options?.quoteIdentifiers)}`);
    })
    .join(", ");
}

function buildStarExpansionItem(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>, t?: SqlCompletionTranslations, dialect?: SqlCompletionApplyDialect, databaseType?: DatabaseType, options?: SqlSelectStarExpansionOptions): SqlCompletionItem | null {
  const expansion = buildSelectStarExpansion(context, columnsByTable, dialect, context.qualifier, databaseType, options);
  if (!expansion) return null;
  const columnCount = selectStarExpansionColumns(context, columnsByTable).length;
  return {
    label: "* → columns",
    type: "snippet" as const,
    detail: `${(t?.starExpansionColumns ?? "{count} columns").replace("{count}", String(columnCount))}: ${expansion.length > 60 ? expansion.slice(0, 57) + "..." : expansion}`,
    apply: expansion,
    boost: 1900,
  };
}

function buildSelectAllColumnItems(
  context: SqlCompletionContext,
  columnsByTable: Map<string, SqlCompletionColumn[]>,
  t?: SqlCompletionTranslations,
  dialect?: SqlCompletionApplyDialect,
  databaseType?: DatabaseType,
  quoteIdentifiers?: boolean,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  if (!context.selectListColumnContext || context.statementKind !== "select" || context.onStar || context.referencedTables.length === 0) {
    return [];
  }

  const items: SqlCompletionItem[] = [];
  const emittedRefs = new Set<string>();
  const targetRefs = referencedTablesForSelectAllColumns(context);
  const shouldQualify = !!context.qualifier || context.referencedTables.length > 1;

  for (const ref of targetRefs) {
    const displayRef = context.qualifier || ref.alias || ref.name;
    const refKey = ref.metadataName !== undefined ? JSON.stringify([displayRef, ref.metadataSchema, ref.metadataName]) : `${displayRef}.${ref.schema ?? ""}.${ref.name}`.toLowerCase();
    if (emittedRefs.has(refKey)) continue;
    emittedRefs.add(refKey);

    const columns = uniqueColumnsByName(columnsForSelectAllReferencedTable(ref, columnsByTable));
    if (columns.length === 0) continue;

    const label = `${displayRef}.*`;
    if (!selectAllColumnItemMatchesPrefix(label, ref, columns, context.prefix, matchMode)) continue;

    const qualifier = context.qualifier ? (completionBatchSelectionQualifier(context, dialect) ?? context.qualifier) : ref.alias || shouldQualify ? referencedTableQualifierApplySql(ref, dialect) : undefined;
    const expansion = buildSelectAllColumnExpansion(columns, qualifier, !!context.qualifier, dialect, databaseType, quoteIdentifiers);
    const countText = (t?.starExpansionColumns ?? "{count} columns").replace("{count}", String(columns.length));
    items.push({
      label,
      type: "snippet" as const,
      detail: `${countText}: ${expansion.length > 60 ? expansion.slice(0, 57) + "..." : expansion}`,
      apply: expansion,
      boost: 2400 + selectAllColumnItemPrefixBoost(label, ref, columns, context.prefix, matchMode) - items.length,
    });
  }

  return items;
}

function buildInsertAllColumnItems(
  context: SqlCompletionContext,
  columnsByTable: Map<string, SqlCompletionColumn[]>,
  databaseType?: DatabaseType,
  t?: SqlCompletionTranslations,
  dialect?: SqlCompletionApplyDialect,
  keywordCase?: SqlKeywordCase,
  matchMode: SqlCompletionMatchMode = "fuzzy",
  currentSchema?: string,
): SqlCompletionItem[] {
  if (!context.insertTable) return [];
  // The INSERT column prefix controls the replacement/filter range, but the
  // all-column snippet must always expand the complete target table.
  const columns = uniqueColumnsByName(columnsForInsertTarget(context, columnsByTable, databaseType, currentSchema));
  if (columns.length === 0) return [];

  const label = `${context.insertTable}.*`;
  if (!selectAllColumnItemMatchesPrefix(label, { name: context.insertTable, schema: context.insertSchema }, columns, context.prefix, matchMode)) return [];

  const columnList = columns.map((column) => quoteCompletionApplyIdentifier(column.name, dialect)).join(", ");
  const valuesKeyword = applySqlKeywordCase("VALUES", keywordCase);
  const valueList = columns.map((_, index) => `\${${index + 1}:value}`).join(", ");
  const expansion = `${columnList}) ${valuesKeyword} (${valueList})`;
  const preview = `${columnList}) ${valuesKeyword} (${columns.map(() => "value").join(", ")})`;
  const countText = (t?.starExpansionColumns ?? "{count} columns").replace("{count}", String(columns.length));
  return [
    {
      label,
      type: "snippet" as const,
      detail: `${countText}: ${preview.length > 60 ? preview.slice(0, 57) + "..." : preview}`,
      apply: expansion,
      boost: 2450 + selectAllColumnItemPrefixBoost(label, { name: context.insertTable, schema: context.insertSchema }, columns, context.prefix, matchMode),
    },
  ];
}

function referencedTablesForSelectAllColumns(context: SqlCompletionContext): SqlCompletionReferencedTable[] {
  if (!context.qualifier) return context.referencedTables;
  return matchingReferencedTablesForColumnQualifier(context);
}

function buildSelectAllColumnExpansion(columns: SqlCompletionColumn[], qualifier: string | undefined, qualifierAlreadyTyped: boolean, dialect?: SqlCompletionApplyDialect, databaseType?: DatabaseType, quoteIdentifiers?: boolean): string {
  return columns
    .map((column, index) => {
      const columnName = quoteSelectStarColumnIdentifier(column.name, dialect, databaseType, quoteIdentifiers);
      if (!qualifier || (qualifierAlreadyTyped && index === 0)) return columnName;
      return `${qualifier}.${columnName}`;
    })
    .join(", ");
}

function columnsForSelectAllReferencedTable(table: SqlCompletionReferencedTable, columnsByTable: Map<string, SqlCompletionColumn[]>): SqlCompletionColumn[] {
  const columns = columnsForReferencedTable(table, columnsByTable);
  if (columns.length > 0) return columns;
  if (!table.columns || table.columns.length === 0) return [];
  return table.columns.map((name) => ({ name, table: table.name, schema: table.schema }));
}

function uniqueColumnsByName(columns: SqlCompletionColumn[]): SqlCompletionColumn[] {
  const seen = new Set<string>();
  const unique: SqlCompletionColumn[] = [];
  for (const column of columns) {
    const key = normalizeIdentifierPart(column.name);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(column);
  }
  return unique;
}

function selectAllColumnItemMatchesPrefix(label: string, ref: SqlCompletionReferencedTable, columns: SqlCompletionColumn[], prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): boolean {
  if (!prefix) return true;
  if (matchesPrefix(label, prefix, matchMode) || matchesPrefix(ref.name, prefix, matchMode) || (!!ref.alias && matchesPrefix(ref.alias, prefix, matchMode))) return true;
  return columns.some((column) => matchesPrefix(column.name, prefix, matchMode));
}

function selectAllColumnItemPrefixBoost(label: string, ref: SqlCompletionReferencedTable, columns: SqlCompletionColumn[], prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): number {
  if (!prefix) return 0;
  const scores = [computeBoost(label, prefix, matchMode), computeBoost(ref.name, prefix, matchMode), ref.alias ? computeBoost(ref.alias, prefix, matchMode) : -1, ...columns.map((column) => computeBoost(column.name, prefix, matchMode))];
  return Math.min(Math.max(...scores, 0), 1000);
}

function buildComparisonValueItems(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>, t?: SqlCompletionTranslations, keywordCase?: SqlKeywordCase, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  const colName = context.comparisonLeftColumn!;
  const parts = colName.split(".");
  const unqualified = parts.length > 1 ? parts[parts.length - 1]! : colName;
  const qualifier = parts.length > 1 ? parts[0] : undefined;

  // Resolve alias to actual table name
  let resolvedTable: string | undefined;
  if (qualifier) {
    const ref = context.referencedTables.find((r) => r.alias?.toLowerCase() === qualifier.toLowerCase());
    resolvedTable = ref?.name?.toLowerCase();
  }

  // Find the column's data type
  let dataType: string | undefined;
  for (const [, cols] of columnsByTable) {
    for (const col of completionColumnPrefixCandidates(cols, unqualified, 256)) {
      if (col.name.toLowerCase() === unqualified.toLowerCase()) {
        if (qualifier) {
          const qualLower = qualifier.toLowerCase();
          if (col.table.toLowerCase() === qualLower || col.schema?.toLowerCase() === qualLower || col.table.toLowerCase() === resolvedTable) {
            dataType = col.dataType;
            break;
          }
        } else {
          dataType = col.dataType;
          break;
        }
      }
    }
    if (dataType) break;
  }

  const items: SqlCompletionItem[] = [];

  // NULL check — always useful
  items.push({
    label: applySqlKeywordCase("NULL", keywordCase),
    type: "keyword" as const,
    detail: t?.nullValue ?? "NULL value",
    boost: 1300,
  });
  items.push({
    label: applySqlKeywordCase("IS NULL", keywordCase),
    type: "keyword" as const,
    detail: t?.isNull ?? "Checks whether the value is NULL",
    boost: 1250,
  });
  items.push({
    label: applySqlKeywordCase("IS NOT NULL", keywordCase),
    type: "keyword" as const,
    detail: t?.isNotNull ?? "Checks whether the value is not NULL",
    boost: 1200,
  });

  if (!dataType) return items;

  const prefix = context.prefix;
  const dt = dataType.toLowerCase();

  // String-like types: suggest quoted string snippet
  if (dt.includes("char") || dt.includes("text") || dt === "varchar" || dt === "nvarchar" || dt === "ntext") {
    if (matchesPrefix("''", prefix, matchMode) || !prefix) {
      items.push({
        label: "''",
        type: "snippet" as const,
        detail: t?.stringLiteral ?? "String literal",
        apply: "'${value}'",
        boost: 1800,
      });
    }
  }

  // Numeric types: suggest number placeholder
  if (dt.includes("int") || dt.includes("decimal") || dt.includes("numeric") || dt.includes("float") || dt.includes("real") || dt.includes("money") || dt === "bigint" || dt === "smallint" || dt === "tinyint") {
    if (matchesPrefix("0", prefix, matchMode) || !prefix) {
      items.push({
        label: "0",
        type: "snippet" as const,
        detail: t?.numericLiteral ?? "Numeric literal",
        apply: "${1:value}",
        boost: 1750,
      });
    }
  }

  // Boolean-ish: tinyint or bit
  if (dt === "bit" || dt === "boolean" || dt === "bool") {
    items.push({ label: applySqlKeywordCase("TRUE", keywordCase), type: "keyword" as const, detail: t?.booleanValue ?? "Boolean value", boost: 1700 }, { label: applySqlKeywordCase("FALSE", keywordCase), type: "keyword" as const, detail: t?.booleanValue ?? "Boolean value", boost: 1650 });
  }

  return items;
}

function buildReferencedAliasItems(context: SqlCompletionContext, t?: SqlCompletionTranslations, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  const seen = new Set<string>();
  const items: SqlCompletionItem[] = [];
  for (const reference of context.referencedTables) {
    const alias = reference.alias?.trim();
    if (!alias || !matchesIdentifierSearch(alias, context.prefix, matchMode)) continue;
    const key = normalizeIdentifierPart(alias);
    if (seen.has(key)) continue;
    seen.add(key);
    const tableName = reference.schema ? `${reference.schema}.${reference.name}` : reference.name;
    items.push({
      label: alias,
      type: "text",
      detail: `${t?.tableAlias ?? "Table alias"} · ${tableName}`,
      apply: reference.aliasSql ?? alias,
      boost: 20_000 + identifierMatchScore(alias, context.prefix, matchMode) - items.length,
    });
  }
  return items;
}

function buildAliasItems(context: SqlCompletionContext, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  if (context.qualifier) return [];
  const inTableCompletion = context.suggestTables || context.exclusiveTableSuggestions;
  const items: SqlCompletionItem[] = [];
  const existingAliases = new Set(context.referencedTables.map((ref) => ref.alias?.toLowerCase()).filter((alias): alias is string => !!alias));
  const seen = new Set<string>(existingAliases);
  const targets = context.joinContinuation === "table" ? context.referencedTables.slice(-1) : context.referencedTables;
  for (const ref of targets) {
    if (ref.alias) continue;
    if (context.prefix && !matchesPrefix(ref.name, context.prefix, matchMode)) continue;
    const candidate = generateAlias(ref.name, seen);
    if (!candidate || seen.has(candidate.toLowerCase())) continue;
    // When the user is typing a table name, never suggest an alias snippet that would
    // replace the table name with an acronym (#13750).
    if (inTableCompletion && candidate.toLowerCase() !== context.prefix.toLowerCase()) continue;
    // A relation that is also offered as a table candidate must not duplicate
    // itself as a self-named alias snippet (CTEs and short table names);
    // half-typed relations without columns keep theirs.
    const offeredAsTable = (ref.columns?.length ?? 0) > 0 || ref.kind === "cte";
    if (offeredAsTable && candidate.toLowerCase() === ref.name.toLowerCase()) continue;
    seen.add(candidate.toLowerCase());
    items.push({
      label: candidate,
      type: "snippet" as const,
      detail: `alias for ${ref.name}`,
      apply: formatAliasCompletionApply(candidate),
      boost: 1600 - items.length,
    });
  }
  return items;
}

/**
 * Table aliases are always emitted in the implicit form (`orders o`).
 *
 * `AS` is not valid for table aliases on every engine: Oracle, and the Oracle-compatible profiles
 * (OceanBase Oracle, Kingbase in Oracle mode, ...), reject `FROM orders AS o`. The implicit form is
 * accepted by every dialect DBX supports, so generated SQL stays portable across
 * PostgreSQL / Oracle / Kingbase (issue #9525).
 */
function formatTableAliasApply(tableName: string, alias: string): string {
  if (!alias) return tableName;
  return `${tableName} ${alias}`;
}

function formatAliasCompletionApply(alias: string): string {
  return `${alias} `;
}

function generateAlias(tableName: string, existing = new Set<string>()): string {
  const candidates = buildAliasCandidates(tableName);

  for (const candidate of candidates.filter(Boolean)) {
    if (!aliasConflicts(candidate, existing)) return candidate;
  }

  const fallback = candidates.find(Boolean) ?? "tb";
  for (let index = 2; index < 100; index++) {
    const candidate = `${fallback}${index}`;
    if (!aliasConflicts(candidate, existing)) return candidate;
  }
  return fallback;
}

function generateTableCompletionAlias(tableName: string, existing: Set<string>, preferredAlias: string): string {
  const candidates = [preferredAlias, ...buildAliasCandidates(tableName)];

  for (const candidate of candidates.filter(Boolean)) {
    if (isUnsafeSqlAlias(candidate.toLowerCase())) continue;
    if (!existing.has(candidate.toLowerCase())) return candidate;
    for (let index = 2; index < 100; index++) {
      const numbered = `${candidate}${index}`;
      if (!aliasConflicts(numbered, existing)) return numbered;
    }
  }

  return generateAlias(tableName, existing);
}

function buildAliasCandidates(tableName: string): string[] {
  const parts = identifierWords(tableName);
  const candidates: string[] = [];

  if (parts.length > 1) {
    const initials = parts.map((part) => part[0]).join("");
    if (initials.length >= 2) candidates.push(initials);
    candidates.push(parts[0].slice(0, 2), parts[0].slice(0, 3));
  } else {
    const name = parts[0] ?? tableName.toLowerCase().replace(/[^a-z0-9]/g, "");
    const chars = [...name];
    const consonants = chars.slice(1).filter((ch) => /[a-z]/.test(ch) && !"aeiou".includes(ch));
    if (chars.length <= 3) candidates.push(name);
    if (chars.length >= 2 && consonants[0]) candidates.push(`${chars[0]}${consonants[0]}`);
    if (chars.length >= 2) candidates.push(chars.slice(0, 2).join(""));
    if (chars.length >= 3 && consonants.length >= 2) candidates.push(`${chars[0]}${consonants[0]}${consonants[1]}`);
    if (chars.length >= 3) candidates.push(chars.slice(0, 3).join(""));
  }

  return candidates;
}

function aliasConflicts(candidate: string, existing: Set<string>): boolean {
  const lower = candidate.toLowerCase();
  return existing.has(lower) || isUnsafeSqlAlias(lower);
}

function isUnsafeSqlAlias(candidate: string): boolean {
  return SQL_ALIAS_RESERVED_WORDS.has(candidate) || SQL_ALIAS_KEYWORD_WORDS.has(candidate);
}

function isFollowedByJoin(beforeToken: string): boolean {
  const words = beforeToken.trimEnd().split(/\s+/);
  const second = words[words.length - 2]?.toLowerCase();
  return second === "join" || JOIN_MODIFIERS.has(second ?? "");
}

function isInTableListContext(beforeToken: string, databaseType: DatabaseType | undefined, parameterOptions?: SqlBracedParameterOptions): boolean {
  if (isInOrderOrGroupByContext(beforeToken, databaseType)) return false;
  const cleaned = activeQueryBlockSql(maskSqlLiteralsAndComments(beforeToken, databaseType, parameterOptions).trimEnd());
  if (!/,\s*$/.test(cleaned)) return false;

  // Only commas in the active top-level table segment should continue table completion.
  const lastTableIntro = Math.max(lastTopLevelKeywordIndex(cleaned, "from"), lastTopLevelKeywordIndex(cleaned, "join"), lastTopLevelKeywordIndex(cleaned, "update"), lastTopLevelKeywordIndex(cleaned, "into"));
  if (lastTableIntro < 0) return false;

  const lastBoundary = Math.max(
    lastTopLevelKeywordIndex(cleaned, "values"),
    lastTopLevelKeywordIndex(cleaned, "where"),
    lastTopLevelKeywordIndex(cleaned, "set"),
    lastTopLevelKeywordIndex(cleaned, "group"),
    lastTopLevelKeywordIndex(cleaned, "order"),
    lastTopLevelKeywordIndex(cleaned, "having"),
    lastTopLevelKeywordIndex(cleaned, "limit"),
    lastTopLevelKeywordIndex(cleaned, "offset"),
    lastTopLevelKeywordIndex(cleaned, "union"),
    lastTopLevelKeywordIndex(cleaned, "intersect"),
    lastTopLevelKeywordIndex(cleaned, "except"),
  );
  return lastBoundary < lastTableIntro;
}

function activeQueryBlockSql(sql: string): string {
  let depth = 0;
  const selectIndexes = new Map<number, number>();
  const lower = sql.toLowerCase();

  for (let index = 0; index < lower.length; index += 1) {
    const ch = lower[index] ?? "";
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      selectIndexes.delete(depth);
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (lower.startsWith("select", index) && !isIdentifierPart(lower[index - 1]) && !isIdentifierPart(lower[index + 6])) {
      selectIndexes.set(depth, index);
      index += 5;
    }
  }

  // 函数参数的逗号不属于外层 FROM 列表，子查询只使用当前括号层级的 SELECT
  if (depth > 0 && !selectIndexes.has(depth)) return "";
  const activeSelectIndex = selectIndexes.get(depth);
  return activeSelectIndex == null ? sql : sql.slice(activeSelectIndex);
}

interface CompletionColumnSearchIndex {
  entries: Array<{ normalizedName: string; index: number }>;
}

const completionColumnSearchIndexes = new WeakMap<readonly SqlCompletionColumn[], CompletionColumnSearchIndex>();

function completionColumnSearchIndex(columns: readonly SqlCompletionColumn[]): CompletionColumnSearchIndex {
  const cached = completionColumnSearchIndexes.get(columns);
  if (cached) return cached;
  const index: CompletionColumnSearchIndex = {
    entries: columns.map((column, index) => ({ normalizedName: column.name.trim().toLowerCase(), index })).sort((left, right) => left.normalizedName.localeCompare(right.normalizedName) || left.index - right.index),
  };
  completionColumnSearchIndexes.set(columns, index);
  return index;
}

function completionColumnPrefixCandidates(columns: readonly SqlCompletionColumn[], prefix: string, limit = 256, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionColumn[] {
  if (!prefix) return [...columns];
  const normalizedPrefix = prefix.trim().toLowerCase();
  if (!normalizedPrefix) return [...columns];
  const index = completionColumnSearchIndex(columns).entries;
  let low = 0;
  let high = index.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((index[middle]?.normalizedName ?? "") < normalizedPrefix) low = middle + 1;
    else high = middle;
  }
  const candidates: SqlCompletionColumn[] = [];
  const seen = new Set<number>();
  for (let position = low; position < index.length && candidates.length < limit; position += 1) {
    const entry = index[position];
    if (!entry || !entry.normalizedName.startsWith(normalizedPrefix)) break;
    const column = columns[entry.index];
    if (column) {
      candidates.push(column);
      seen.add(entry.index);
    }
  }
  // Preserve fuzzy/substring matching when the prefix index has not filled
  // the bounded candidate pool, while avoiding a second scan for the common
  // case where a prefix already has enough results.
  if (candidates.length < limit) {
    for (let indexPosition = 0; indexPosition < columns.length && candidates.length < limit; indexPosition += 1) {
      if (seen.has(indexPosition)) continue;
      const column = columns[indexPosition];
      if (!column || !matchesColumnSearch(column, prefix, matchMode)) continue;
      candidates.push(column);
    }
  }
  return candidates;
}

function collectCompletionColumns(columnsByTable: Map<string, SqlCompletionColumn[]>, prefix = "", matchMode: SqlCompletionMatchMode = "fuzzy"): Array<SqlCompletionColumn & { key: string }> {
  const allColumns: Array<SqlCompletionColumn & { key: string }> = [];
  for (const [key, cols] of columnsByTable.entries()) {
    for (const col of completionColumnPrefixCandidates(cols, prefix, 256, matchMode)) {
      allColumns.push({ ...col, key });
    }
  }
  return allColumns;
}

function columnsForInsertTarget(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>, databaseType?: DatabaseType, currentSchema?: string): Array<SqlCompletionColumn & { key: string }> {
  if (!context.insertTable) return [];
  const tableKey = normalizeIdentifierPart(context.insertTable);
  const schemaKey = context.insertSchema ? normalizeIdentifierPart(context.insertSchema) : undefined;
  const databaseKey = context.insertDatabase ? normalizeIdentifierPart(context.insertDatabase) : undefined;
  const qualifiedKey = schemaKey ? normalizeCompletionKey(`${context.insertDatabase ? `${context.insertDatabase}.` : ""}${context.insertSchema}.${context.insertTable}`) : undefined;
  const reference = { name: context.insertTable, schema: context.insertSchema, nameQuoted: context.insertTableQuoted, schemaQuoted: context.insertSchemaQuoted };
  if (databaseType === "postgres") {
    const target = { ...reference, metadataName: postgresCompletionTableName(reference), metadataSchema: postgresCompletionSchema(reference) };
    return collectCompletionColumns(columnsByTable).filter((column) => columnMatchesReferencedTable(column, target));
  }
  const allColumns = collectCompletionColumns(columnsByTable);
  if (!schemaKey) {
    const exactKeys = new Set(referencedTableMetadataKeys({ name: context.insertTable }, currentSchema).map((key) => normalizeCompletionKey(key)));
    const exactMatches = allColumns.filter((column) => {
      const scopedMatch = matchesOceanBaseCompletionCacheKey(column.key, reference);
      if (scopedMatch !== undefined) return scopedMatch;
      return normalizeIdentifierPart(column.table) === tableKey && exactKeys.has(normalizeCompletionKey(column.key));
    });
    if (exactMatches.length > 0) return exactMatches;
  }
  return allColumns.filter((column) => {
    const scopedMatch = matchesOceanBaseCompletionCacheKey(column.key, reference);
    if (scopedMatch !== undefined) return scopedMatch;
    if (normalizeIdentifierPart(column.table) !== tableKey) return false;
    if (!schemaKey) return true;
    const keyParts = column.key.split(".").filter(Boolean);
    if (!databaseKey && keyParts.length < 3 && column.schema && normalizeIdentifierPart(column.schema) === schemaKey) return true;
    return !!qualifiedKey && normalizeCompletionKey(column.key) === qualifiedKey;
  });
}

const UNQUALIFIED_UPDATE_SET_LHS_DIALECTS = new Set(["postgres", "sqlite", "duckdb"]);

// PostgreSQL, SQLite, and DuckDB forbid table/alias qualifiers on UPDATE SET target columns
// (e.g. `UPDATE orders o SET o.status = ...` is a syntax error).
function requiresUnqualifiedUpdateSetTargetColumns(databaseType?: DatabaseType, dialect?: SqlCompletionApplyDialect): boolean {
  if (databaseType) {
    if (UNQUALIFIED_UPDATE_SET_LHS_DIALECTS.has(resolveSqlDialectId({ databaseType }))) return true;
    if (databaseType === "kwdb" || databaseType === "gbase8c") return true;
    if (databaseType === "kingbase") return dialect === "postgres";
    return false;
  }
  return dialect === "postgres";
}

/**
 * In T-SQL (`UPDATE o SET ... FROM orders o JOIN ...` or `UPDATE orders SET ... FROM orders o JOIN ...`),
 * the UPDATE target names the same table declared in FROM rather than an extra distinct table.
 */
export function normalizeUpdateReferencedTables(referencedTables: SqlCompletionReferencedTable[], isSqlServer: boolean): SqlCompletionReferencedTable[] {
  if (referencedTables.length < 2 || !isSqlServer) return referencedTables;
  const target = referencedTables[0];
  if (!target || target.alias) return referencedTables;
  const rest = referencedTables.slice(1);
  const targetKey = normalizeIdentifierPart(target.name);
  const targetSchemaKey = target.schema ? normalizeIdentifierPart(target.schema) : undefined;
  const matchesFromSource = rest.some((other) => {
    if (!targetSchemaKey && !target.database && other.alias && normalizeIdentifierPart(other.alias) === targetKey) return true;
    if (normalizeIdentifierPart(other.name) !== targetKey) return false;
    if (!targetSchemaKey || !other.schema) return true;
    return normalizeIdentifierPart(other.schema) === targetSchemaKey;
  });
  return matchesFromSource ? rest : referencedTables;
}

function columnsForUpdateTarget(
  context: SqlCompletionContext,
  allColumns: Array<SqlCompletionColumn & { key: string }>,
  databaseType?: DatabaseType,
  currentSchema?: string,
): Array<SqlCompletionColumn & { key: string; sourceTableRef?: Pick<SqlCompletionReferencedTable, "name" | "nameQuoted" | "alias" | "aliasSql"> }> {
  const target = context.updateTarget;
  if (!target) return [];
  if (databaseType === "postgres") {
    const ref = context.referencedTables.find((table) => table.metadataName === target.table && (!target.schema || table.metadataSchema === target.schema));
    return completionColumnsForReferencedTable(ref ?? { name: target.table, schema: target.schema, metadataName: target.table, metadataSchema: target.schema }, allColumns);
  }
  const targetTableKey = normalizeIdentifierPart(target.table);
  const targetSchemaKey = target.schema ? normalizeIdentifierPart(target.schema) : undefined;
  const targetRef = context.referencedTables.find((ref) => normalizeIdentifierPart(ref.name) === targetTableKey && (!targetSchemaKey || !ref.schema || normalizeIdentifierPart(ref.schema) === targetSchemaKey));
  if (targetRef) return completionColumnsForReferencedTable(targetRef, allColumns, currentSchema);
  return allColumns.filter((column) => normalizeIdentifierPart(column.table) === targetTableKey && (!targetSchemaKey || !column.schema || normalizeIdentifierPart(column.schema) === targetSchemaKey));
}

function shouldQualifyAllCompletionColumns(context: SqlCompletionContext, qualifyColumns: boolean, autoAliasTables: boolean): boolean {
  const references = context.referencedTables;
  const inSelectQuery = context.inSelectQuery ?? context.statementKind === "select";
  const hasSingleSelectAlias = autoAliasTables && inSelectQuery && references.length === 1 && !!references[0]?.alias;
  return qualifyColumns && !context.qualifier && !context.insertTable && (references.length > 1 || hasSingleSelectAlias);
}

function buildColumnItems(
  context: SqlCompletionContext,
  columnsByTable: Map<string, SqlCompletionColumn[]>,
  dialect?: SqlCompletionApplyDialect,
  databaseType?: DatabaseType,
  quoteIdentifiers?: boolean,
  matchMode: SqlCompletionMatchMode = "fuzzy",
  qualifyColumns = true,
  autoAliasTables = false,
  foreignKeysByTable?: Map<string, SqlCompletionForeignKey[]>,
  currentSchema?: string,
): SqlCompletionItem[] {
  // Build a bounded candidate pool before doing duplicate detection, ranking,
  // and completion object materialization. Canonical column arrays remain the
  // source of truth; the per-array prefix index is only a derived accelerator.
  const allColumns = collectCompletionColumns(columnsByTable, context.prefix, matchMode);
  const unqualifiedUpdateSetTarget = !!context.updateSetTargetColumn && !context.qualifier && requiresUnqualifiedUpdateSetTargetColumns(databaseType, dialect);

  // Handle INSERT column list and dialect-restricted UPDATE SET targets: filter to only the target table
  let relevantCols = allColumns;
  if (context.insertTable) {
    relevantCols = columnsForInsertTarget(context, columnsByTable, databaseType, currentSchema);
  } else if (unqualifiedUpdateSetTarget && context.updateTarget) {
    relevantCols = columnsForUpdateTarget(context, allColumns, databaseType, currentSchema);
  } else if (context.qualifier) {
    const qualifiedTarget = qualifiedTableTargetFromContext(context);
    const relatedTables = matchingReferencedTablesForColumnQualifier(context);
    relevantCols = relatedTables.flatMap((table) => completionColumnsForReferencedTable(table, allColumns, currentSchema));
    if (relatedTables.length === 0 && qualifiedTarget) {
      if (databaseType === "postgres") {
        if (!context.qualifierQuoted?.[context.qualifierQuoted.length - 2]) qualifiedTarget.schema = qualifiedTarget.schema.toLowerCase();
        if (!context.qualifierQuoted?.[context.qualifierQuoted.length - 1]) qualifiedTarget.table = qualifiedTarget.table.toLowerCase();
      }
      relevantCols = allColumns.filter((column) => {
        if (databaseType === "postgres") return column.table === qualifiedTarget.table && (column.schema ?? foreignKeyOwnerFromKey(column.key).schema) === qualifiedTarget.schema;
        return columnMatchesQualifiedTable(column, qualifiedTarget);
      });
    }
  } else if (context.referencedTables.length > 0) {
    relevantCols = context.referencedTables.flatMap((table) => completionColumnsForReferencedTable(table, allColumns, currentSchema));
  }

  // Count name frequencies to detect duplicates across tables
  const nameCount = new Map<string, number>();
  for (const c of relevantCols) {
    const nameKey = normalizeIdentifierPart(c.name);
    nameCount.set(nameKey, (nameCount.get(nameKey) || 0) + 1);
  }

  // Keep ambiguous names qualified even when optional table prefixes are disabled.
  const qualifyAllColumns = !unqualifiedUpdateSetTarget && shouldQualifyAllCompletionColumns(context, qualifyColumns, autoAliasTables);
  const seen = new Set<string>();
  const uniqueColumns: Array<SqlCompletionColumn & { key: string; displayLabel: string; sourceColumnName?: string; sourceTableRef?: Pick<SqlCompletionReferencedTable, "name" | "nameQuoted" | "alias" | "aliasSql"> }> = [];
  for (const c of relevantCols) {
    const count = nameCount.get(normalizeIdentifierPart(c.name)) || 0;
    if (!unqualifiedUpdateSetTarget && (count > 1 || qualifyAllColumns)) {
      const qualifier = c.sourceQualifierSql ?? c.sourceAlias ?? c.table;
      const qualifiedKey = `${qualifier}.${c.name}`;
      const normalizedQualifiedKey = databaseType === "postgres" ? qualifiedKey : normalizeCompletionKey(qualifiedKey);
      if (seen.has(normalizedQualifiedKey)) continue;
      seen.add(normalizedQualifiedKey);
      uniqueColumns.push({ ...c, key: c.key, displayLabel: `${qualifier}.${c.name}` });
    } else {
      const nameKey = normalizeIdentifierPart(c.name);
      if (seen.has(nameKey)) continue;
      seen.add(nameKey);
      uniqueColumns.push({ ...c, key: c.key, displayLabel: c.name });
    }
  }

  // When the query already references concrete tables (or we are after a
  // "table." qualifier / in an INSERT column list), the columns of those
  // tables are what the user is most likely picking — boost them above plain
  // keywords so they rank at the top instead of being interleaved.
  const relevanceBoost = context.referencedTables.length > 0 || !!context.qualifier || !!context.insertTable ? 2000 : 0;

  const rankedColumns = uniqueColumns
    .map((column, index) => ({ column, index }))
    .filter(({ column }) => matchesColumnSearch(column, context.prefix, matchMode) || matchesIdentifierSearch(column.displayLabel, context.prefix, matchMode))
    .map(({ column, index }) => {
      const keyBoost = isKeyColumn(column.name) ? 500 : 0;
      const matchScore = computeColumnBoost(column, column.displayLabel, context.prefix, matchMode);
      return { column, index, boost: matchScore + keyBoost + relevanceBoost };
    })
    .sort((left, right) => right.boost - left.boost || left.index - right.index)
    .slice(0, MAX_COLUMN_COMPLETION_ITEMS);

  const batchSelectionMode = context.insertTable ? "insert" : context.statementKind === "select" && context.selectListColumnContext ? "select" : undefined;
  const quoteBatchColumns = !!batchSelectionMode && quoteIdentifiers !== false && (databaseType === "mysql" || databaseType === "starrocks");
  // Compute once: every candidate of the same context repeats this qualifier.
  const batchSelectionQualifier = batchSelectionMode === "select" ? completionBatchSelectionQualifier(context, dialect) : undefined;

  return rankedColumns.flatMap(({ column, boost }): SqlCompletionItem[] => {
    const nameMatches = matchesIdentifierSearch(column.name, context.prefix, matchMode) || matchesIdentifierSearch(column.displayLabel, context.prefix, matchMode);
    const filterText = column.displayLabel !== column.name ? column.name : nameMatches ? undefined : column.comment?.trim() || context.prefix;
    const isForeignKey = foreignKeysByTable?.get(column.key)?.some((key) => key.column === (column.sourceColumnName ?? column.name)) ?? false;
    const item: SqlCompletionItem = {
      label: column.displayLabel,
      filterText,
      type: "column" as const,
      detail: buildColumnDetail(column, isForeignKey),
      info: buildColumnInfo(column, isForeignKey),
      apply: buildColumnApply(column, context, dialect),
      boost,
      batchSelectionMode,
      batchSelectionApply: quoteBatchColumns ? buildColumnApply(column, context, dialect, quoteTableIdentifier(databaseType, column.name)) : undefined,
      // The first selected column keeps the qualifier already present in the
      // document. Subsequent columns repeat that same user-typed qualifier,
      // not a referenced-table alias which may be different from it.
      batchSelectionQualifier,
      comment: column.comment?.trim() || undefined,
    };
    if (!context.mysqlWherePredicateStart || !/^(?:var)?char\b/i.test(column.dataType?.trim() ?? "") || !item.apply) return [item];
    return [item, { label: `${column.displayLabel} = ''`, filterText, type: "snippet", detail: item.detail, apply: `${item.apply} = '\${}'`, boost: boost - 100 }];
  });
}

function completionColumnsForReferencedTable<T extends SqlCompletionColumn & { key: string }>(
  table: SqlCompletionReferencedTable,
  columns: readonly T[],
  currentSchema?: string,
): Array<T & { sourceColumnName?: string; sourceTableRef?: Pick<SqlCompletionReferencedTable, "name" | "nameQuoted" | "alias" | "aliasSql"> }> {
  let matched: T[];
  if (table.kind === "cte") {
    const cteKey = cteColumnsKey(table);
    matched = columns.filter((column) => column.key === cteKey);
  } else if (!table.schema && table.metadataName === undefined) {
    const exactKeys = new Set(referencedTableMetadataKeys(table, currentSchema).map((key) => normalizeCompletionKey(key)));
    const exactMatches = columns.filter((column) => {
      const scopedMatch = matchesOceanBaseCompletionCacheKey(column.key, table);
      if (scopedMatch !== undefined) return scopedMatch;
      return normalizeIdentifierPart(column.table) === normalizeIdentifierPart(table.name) && exactKeys.has(normalizeCompletionKey(column.key));
    });
    matched = exactMatches.length > 0 ? exactMatches : columns.filter((column) => columnMatchesReferencedTable(column, table));
  } else {
    matched = columns.filter((column) => columnMatchesReferencedTable(column, table));
  }
  const aliasedColumns = applyReferencedColumnAliases(table, matched);
  const sourceTableRef = { name: table.name, nameQuoted: table.nameQuoted, alias: table.alias, aliasSql: table.aliasSql };
  return aliasedColumns.map((column, index) => ({
    ...column,
    ...(table.alias ? { sourceAlias: table.alias, sourceQualifierSql: table.aliasSql } : {}),
    sourceColumnName: matched[index]?.name,
    sourceTableRef,
  }));
}

function applyReferencedColumnAliases<T extends SqlCompletionColumn>(table: SqlCompletionReferencedTable, columns: readonly T[]): T[] {
  // CTE columns already include correlation aliases before prefix filtering.
  if (table.cteProjection || (table.kind === "cte" && table.columns?.length) || !table.columnAliases?.length) return [...columns];
  return columns.map((column, index) => {
    const alias = table.columnAliases?.[index];
    return alias ? { ...column, name: alias } : column;
  });
}

function hasMatchingReferencedColumnPrefix(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>, matchMode: SqlCompletionMatchMode = "fuzzy"): boolean {
  if (!context.suggestColumns || !context.prefix || context.referencedTables.length === 0) return false;
  return context.referencedTables.some((table) => completionColumnPrefixCandidates(columnsForReferencedTable(table, columnsByTable), context.prefix, 1, matchMode).length > 0);
}

function qualifiedTableTargetFromContext(context: SqlCompletionContext): { database?: string; schema: string; table: string } | null {
  const parts = context.qualifierParts ?? context.qualifier?.split(".").filter(Boolean) ?? [];
  if (parts.length < 2) return null;
  const table = parts[parts.length - 1];
  const schema = parts[parts.length - 2];
  if (!schema || !table) return null;
  const database = parts.length >= 3 ? parts[parts.length - 3] : undefined;
  return { database, schema, table };
}

function matchingReferencedTablesForColumnQualifier(context: SqlCompletionContext): SqlCompletionReferencedTable[] {
  if (!context.qualifier) return [];
  const qualifier = context.qualifier;
  const qualifierLower = qualifier.toLowerCase();
  const qualifiedTarget = qualifiedTableTargetFromContext(context);
  const rawRelatedTables = context.referencedTables.filter((table) => referencedTableMatchesColumnQualifier(table, qualifier, qualifierLower, qualifiedTarget, context.qualifierQuoted));
  if (!qualifiedTarget?.database) return rawRelatedTables;
  const exactDatabaseTables = rawRelatedTables.filter((table) => table.database && normalizeIdentifierPart(table.database) === normalizeIdentifierPart(qualifiedTarget.database!));
  return exactDatabaseTables.length > 0 ? exactDatabaseTables : rawRelatedTables;
}

function referencedTableMatchesColumnQualifier(table: SqlCompletionReferencedTable, qualifier: string, qualifierLower: string, qualifiedTarget: { database?: string; schema: string; table: string } | null, quoted?: boolean[]): boolean {
  if (table.metadataName !== undefined) {
    if (!qualifiedTarget) return postgresCompletionQualifierMatches(table, qualifier, quoted?.[0]);
    const name = quoted?.[quoted.length - 1] ? qualifiedTarget.table : qualifiedTarget.table.toLowerCase();
    const schema = quoted?.[quoted.length - 2] ? qualifiedTarget.schema : qualifiedTarget.schema.toLowerCase();
    return table.metadataName === name && table.metadataSchema === schema;
  }
  if (table.alias === qualifier || table.alias?.toLowerCase() === qualifierLower) return true;
  if (table.name === qualifier || table.name.toLowerCase() === qualifierLower) return true;
  if (!qualifiedTarget) return false;
  if (normalizeIdentifierPart(table.name) !== normalizeIdentifierPart(qualifiedTarget.table)) return false;
  if (table.database && qualifiedTarget.database && normalizeIdentifierPart(table.database) !== normalizeIdentifierPart(qualifiedTarget.database)) return false;
  return !table.schema || normalizeIdentifierPart(table.schema) === normalizeIdentifierPart(qualifiedTarget.schema);
}

function columnMatchesReferencedTable(column: SqlCompletionColumn & { key: string }, table: SqlCompletionReferencedTable): boolean {
  const scopedMatch = matchesOceanBaseCompletionCacheKey(column.key, table);
  if (scopedMatch !== undefined) return scopedMatch;
  if (table.metadataName !== undefined ? column.table !== table.metadataName : normalizeIdentifierPart(column.table) !== normalizeIdentifierPart(table.name)) return false;
  if (table.metadataSchema === null) return column.key === postgresCompletionCacheKey(table);
  if (table.metadataSchema) {
    const schema = column.schema ?? foreignKeyOwnerFromKey(column.key).schema;
    return schema ? schema === table.metadataSchema : !table.schema;
  }
  if (!table.schema) return true;
  return columnMatchesQualifiedTable(column, { database: table.database, schema: table.schema, table: table.name });
}

function columnMatchesQualifiedTable(column: SqlCompletionColumn & { key: string }, target: { database?: string; schema: string; table: string }): boolean {
  if (normalizeIdentifierPart(column.table) !== normalizeIdentifierPart(target.table)) return false;
  const keyParts = column.key.split(".").filter(Boolean);
  if (!target.database && keyParts.length < 3 && column.schema && normalizeIdentifierPart(column.schema) === normalizeIdentifierPart(target.schema)) return true;
  const key = `${target.database ? `${target.database}.` : ""}${target.schema}.${target.table}`;
  return normalizeCompletionKey(column.key) === normalizeCompletionKey(key);
}

function normalizeCompletionKey(key: string): string {
  return key
    .split(".")
    .filter(Boolean)
    .map((part) => normalizeIdentifierPart(part))
    .join(".");
}

function buildColumnApply(
  column: SqlCompletionColumn & { displayLabel: string; sourceTableRef?: Pick<SqlCompletionReferencedTable, "name" | "nameQuoted" | "alias" | "aliasSql"> },
  context: SqlCompletionContext,
  dialect?: SqlCompletionApplyDialect,
  columnName = quoteCompletionApplyIdentifier(column.name, dialect),
): string {
  if (context.qualifier || column.displayLabel === column.name || !column.displayLabel.includes(".")) {
    return columnName;
  }
  // Reuse the alias or bare table name as written in the document: quoting it
  // would change its meaning on folding dialects (Oracle `ta` -> TA,
  // `table_a` -> TABLE_A). Only metadata names or explicitly quoted references
  // need quoting (#11330, #15725).
  const qualifier = column.sourceTableRef ? referencedTableQualifierApplySql(column.sourceTableRef, dialect) : (column.sourceQualifierSql ?? column.sourceAlias ?? quoteCompletionApplyIdentifier(column.table, dialect));
  return `${qualifier}.${columnName}`;
}

function isKeyColumn(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "id" || lower.endsWith("_id");
}

function buildColumnDetail(column: SqlCompletionColumn, isForeignKey: boolean): string {
  const tableInfo = column.schema ? `${column.schema}.${column.table}` : column.table;
  const dataType = column.displayDataType ?? column.dataType;
  let detail = dataType ? `${tableInfo}  [${dataType}]` : tableInfo;
  if (column.isPrimaryKey) detail += "  PK";
  if (isForeignKey) detail += "  FK";
  if (column.isNullable === false) {
    detail += "  NOT NULL";
  }
  // Surface the column comment inline in the completion row (e.g. Chinese
  // field notes) so it shows without opening the side info panel. This was
  // dropped when qualified completion queries were optimized; keep it here.
  const comment = column.comment?.trim();
  if (comment) {
    detail += `  -- ${comment}`;
  }
  return detail;
}

function buildColumnInfo(column: SqlCompletionColumn, isForeignKey = false): string | undefined {
  const dataType = column.displayDataType ?? column.dataType;
  const hasDetails = !!dataType || column.isPrimaryKey || isForeignKey || column.isNullable !== undefined || !!column.comment?.trim();
  if (!hasDetails) return undefined;
  const title = column.schema ? `${column.schema}.${column.table}.${column.name}` : `${column.table}.${column.name}`;
  const details = [
    dataType ? `Type: ${dataType}` : undefined,
    column.isPrimaryKey ? "PK" : undefined,
    isForeignKey ? "FK" : undefined,
    column.isNullable === false ? "Nullable: no" : column.isNullable === true ? "Nullable: yes" : undefined,
    column.comment?.trim() ? `Comment: ${column.comment.trim()}` : undefined,
  ].filter((part): part is string => !!part);
  return [title, ...details].join("\n");
}

// Rank compatible shared columns ahead of single-column suggestions after `ON `
// (2000 + 180 type priority, or +500 for key columns), while keeping them below
// high-confidence key predicates so pre-ON completion only offers key joins.
const JOIN_SHARED_COLUMN_BOOST = 2650;
// Key-based predicates outrank unfiltered ID columns (2501 + type priority),
// while catalog foreign keys (3200+) remain ahead of inferred relationships.
const JOIN_SHARED_KEY_BOOST = 2700;
const JOIN_NAMED_KEY_BOOST = 2800;

function buildJoinConditionItems(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>, input: SqlCompletionProviderInput, dialect?: SqlCompletionApplyDialect): SqlCompletionItem[] {
  const { foreignKeysByTable, keywordCase, currentSchema, completionMatchMode: matchMode = "fuzzy" } = input;
  const refs = context.referencedTables;
  if (refs.length < 2) return [];

  let latest = refs[refs.length - 1]!;
  const previousRefs = refs.slice(0, -1);
  const items: SqlCompletionItem[] = [];
  const prefix = context.joinContinuation === "on" ? "" : context.prefix;
  let alias = "";
  if (context.joinContinuation === "table" && !latest.alias && input.autoAliasTables && supportsTableAliases(input.databaseType)) {
    const used = new Set(previousRefs.map((ref) => (ref.alias || ref.name).toLowerCase()));
    const preferred = normalizePreferredTableAlias(input.preferredTableAlias) || normalizePreferredTableAlias(latest.name[0]?.toLowerCase());
    alias = generateTableCompletionAlias(latest.name, used, preferred);
    latest = { ...latest, alias, aliasSql: alias };
  }
  const latestColumns = columnsForReferencedTable(latest, columnsByTable, currentSchema);
  for (const previous of previousRefs) {
    const previousColumns = columnsForReferencedTable(previous, columnsByTable, currentSchema);
    const foreignKeys = buildForeignKeyJoinConditionItemsForPair(previous, latest, foreignKeysByTable, prefix, dialect, keywordCase, currentSchema, matchMode);
    const catalogPredicates = foreignKeys.length ? new Set(foreignKeys.map((item) => item.apply)) : undefined;
    const inferred = buildJoinConditionItemsForPair(previous, previousColumns, latest, latestColumns, prefix, dialect, keywordCase, matchMode, catalogPredicates);
    items.push(...foreignKeys, ...(catalogPredicates ? inferred.filter((item) => item.boost >= JOIN_SHARED_KEY_BOOST || item.boost === JOIN_SHARED_COLUMN_BOOST) : inferred));
  }

  if (!context.joinContinuation || context.joinContinuation === "condition") return items;
  const lead = (alias ? alias + " " : "") + applySqlKeywordCase("ON", keywordCase) + " ";
  return items.filter((item) => item.boost >= JOIN_SHARED_KEY_BOOST).map((item) => ({ ...item, label: lead + item.label, apply: lead + item.apply }));
}

type CompletionCacheTableReference = { name: string; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean };

// SQL references explicitly carry nameQuoted=false for bare identifiers.
// Catalog entries have no quote flag and already contain the stored spelling.
export function postgresCompletionTableName(table: { name: string; nameQuoted?: boolean }): string {
  return table.nameQuoted === false ? table.name.toLowerCase() : table.name;
}

export function postgresCompletionQualifierMatches(table: SqlCompletionReferencedTable, qualifier: string, quoted?: boolean): boolean {
  const alias = table.aliasSql?.startsWith('"') ? table.alias : table.alias?.toLowerCase();
  return (alias ?? postgresCompletionTableName(table)) === (quoted ? qualifier : qualifier.toLowerCase());
}

export function postgresCompletionSchema(table: { schema?: string | null; schemaQuoted?: boolean }, currentSchema?: string | null) {
  // Only unquoted SQL identifiers fold. Selected and resolved schemas are physical names.
  return table.schema && table.schemaQuoted === false ? table.schema.toLowerCase() : (table.schema ?? currentSchema ?? undefined);
}

export function postgresCompletionCacheKey(table: CompletionCacheTableReference, currentSchema?: string | null): string {
  const schema = postgresCompletionSchema(table, currentSchema);
  const name = postgresCompletionTableName(table);
  const key = schema ? schema + "." + name : name;
  const schemaQuoted = table.schemaQuoted || (schema && schema !== schema.toLowerCase());
  const tableQuoted = table.nameQuoted ?? name !== name.toLowerCase();
  return schemaQuoted || tableQuoted ? key + ":quoted:s=" + (schemaQuoted ? "1" : "0") + ":t=" + (tableQuoted ? "1" : "0") : key;
}

export function oracleCompletionCacheKey(table: CompletionCacheTableReference, currentSchema?: string | null): string {
  // The selected schema is a catalog name. Only identifiers written in SQL fold to uppercase.
  const schema = table.schema ? (table.schemaQuoted ? table.schema : table.schema.toUpperCase()) : currentSchema;
  const name = table.nameQuoted ? table.name : table.name.toUpperCase();
  const keyPart = (identifier: string) => (/^[A-Z0-9_$#]+$/.test(identifier) ? identifier : JSON.stringify(identifier));
  return schema ? `${keyPart(schema)}.${keyPart(name)}` : keyPart(name);
}

function oceanBaseCompletionReferenceKey(table: CompletionCacheTableReference): string {
  const schema = table.schema ? (table.schemaQuoted ? table.schema : table.schema.toUpperCase()) : null;
  const name = table.nameQuoted ? table.name : table.name.toUpperCase();
  return `oceanbase-oracle:${JSON.stringify([schema, name, !!table.schemaQuoted, !!table.nameQuoted])}:`;
}

export function oceanBaseCompletionCacheKey(table: CompletionCacheTableReference, currentSchema?: string | null): string {
  return `${oceanBaseCompletionReferenceKey(table)}${JSON.stringify(currentSchema ?? null)}`;
}

export function matchesOceanBaseCompletionCacheKey(key: string, table: CompletionCacheTableReference, currentSchema?: string): boolean | undefined {
  if (!key.startsWith("oceanbase-oracle:[")) return undefined;
  return currentSchema === undefined ? key.startsWith(oceanBaseCompletionReferenceKey(table)) : key === oceanBaseCompletionCacheKey(table, currentSchema);
}

export function damengCompletionCacheKey(baseKey: string, table: CompletionCacheTableReference): string {
  if (!table.nameQuoted && !table.schemaQuoted) return baseKey;
  return `${baseKey}:quoted:s=${table.schemaQuoted ? "1" : "0"}:t=${table.nameQuoted ? "1" : "0"}`;
}

function columnsForReferencedTable(table: SqlCompletionReferencedTable, columnsByTable: Map<string, SqlCompletionColumn[]>, currentSchema?: string, databaseType?: DatabaseType): SqlCompletionColumn[] {
  if (table.kind === "cte") return applyReferencedColumnAliases(table, columnsByTable.get(cteColumnsKey(table)) ?? []);
  // Physical sources inside a CTE bypass the outer query's PostgreSQL metadata mapping.
  if (databaseType === "postgres" && table.metadataName === undefined) {
    table = { ...table, metadataName: postgresCompletionTableName(table), metadataSchema: postgresCompletionSchema(table, currentSchema) };
  }
  if (databaseType === "oracle") {
    const columns = columnsByTable.get(oracleCompletionCacheKey(table, currentSchema));
    if (columns || table.nameQuoted || table.schemaQuoted) return applyReferencedColumnAliases(table, columns ?? []);
  }
  const scopedColumns = [...columnsByTable].filter(([key]) => matchesOceanBaseCompletionCacheKey(key, table, currentSchema));
  if (scopedColumns.length > 0) return scopedColumns.length === 1 ? applyReferencedColumnAliases(table, scopedColumns[0]![1]) : [];
  for (const key of referencedTableMetadataKeys(table, currentSchema)) {
    const quoted = databaseType === "dameng" && (table.nameQuoted || table.schemaQuoted) ? columnsByTable.get(damengCompletionCacheKey(key, table)) : undefined;
    const columns = quoted ?? columnsByTable.get(key);
    if (table.metadataSchema && key === table.metadataName && columns?.some((column) => column.schema && column.schema !== table.metadataSchema)) continue;
    if (columns) return applyReferencedColumnAliases(table, columns);
  }
  if (table.metadataSchema === null || ((databaseType === "postgres" || databaseType === "dameng") && (table.nameQuoted || table.schemaQuoted))) return [];
  const columns = lookupUnambiguousTableMetadata(table, columnsByTable);
  return columns ? applyReferencedColumnAliases(table, columns) : [];
}

function foreignKeysForReferencedTable(table: SqlCompletionReferencedTable, foreignKeysByTable?: Map<string, SqlCompletionForeignKey[]>, currentSchema?: string): SqlCompletionForeignKey[] {
  if (!foreignKeysByTable) return [];
  const scopedKeys = [...foreignKeysByTable].filter(([key]) => matchesOceanBaseCompletionCacheKey(key, table));
  if (scopedKeys.length > 0) return scopedKeys.length === 1 ? scopedKeys[0]![1] : [];
  for (const key of referencedTableMetadataKeys(table, currentSchema)) {
    const foreignKeys = foreignKeysByTable.get(key);
    if (foreignKeys) return foreignKeys;
  }
  if (table.metadataSchema === null) return [];
  return lookupUnambiguousTableMetadata(table, foreignKeysByTable) ?? [];
}

// The editor keys metadata as `[database.]schema.table` and fills a schema the query left out from
// the editor scope, so an unqualified `users` is cached as `public.users`. Resolve it the way the
// database would: the current schema first, before falling back to the bare name.
function referencedTableMetadataKeys(table: SqlCompletionReferencedTable, currentSchema?: string): string[] {
  if (table.metadataName !== undefined) {
    const key = postgresCompletionCacheKey(table, table.metadataSchema);
    const plain = table.metadataSchema ? table.metadataSchema + "." + table.metadataName : table.metadataName;
    return [...new Set([key, plain, ...(!table.schema ? [table.metadataName] : [])])];
  }
  const schema = table.schema ?? currentSchema;
  if (!schema) return [table.name];
  if (table.database) return [`${table.database}.${schema}.${table.name}`];
  return [`${schema}.${table.name}`, table.name];
}

// Last resort when the cache scope schema is not the current schema: match by table name only while
// it is unambiguous, so same-named tables in two schemas never lend each other columns or foreign keys.
function lookupUnambiguousTableMetadata<T>(table: SqlCompletionReferencedTable, metadataByTable: Map<string, T>): T | undefined {
  const targetName = normalizeTableName(table.name);
  const tableSchema = table.metadataName !== undefined ? table.metadataSchema : table.schema ? normalizeIdentifierPart(table.schema) : undefined;
  const tableDatabase = table.database ? normalizeIdentifierPart(table.database) : undefined;
  if (tableDatabase && tableSchema) {
    const normalizedThreePartKey = normalizeCompletionKey(`${table.database}.${table.schema}.${table.name}`);
    for (const [key, value] of metadataByTable.entries()) {
      if (normalizeCompletionKey(key) === normalizedThreePartKey) return value;
    }
  }
  let match: T | undefined;
  let matchScope: string | undefined;
  for (const [key, value] of metadataByTable.entries()) {
    const owner = foreignKeyOwnerFromKey(key);
    if (table.metadataName !== undefined ? owner.name !== table.metadataName : normalizeIdentifierPart(owner.name) !== targetName) continue;
    if (table.metadataSchema && owner.schema !== table.metadataSchema) continue;
    const ownerSchema = table.metadataName !== undefined ? owner.schema : owner.schema ? normalizeIdentifierPart(owner.schema) : undefined;
    const ownerDatabase = owner.database ? normalizeIdentifierPart(owner.database) : undefined;
    if (tableSchema && ownerSchema && ownerSchema !== tableSchema) continue;
    if (tableDatabase && (!ownerDatabase || ownerDatabase !== tableDatabase)) continue;
    const ownerScope = `${ownerDatabase ?? ""}.${ownerSchema ?? ""}`;
    if (match === undefined) {
      match = value;
      matchScope = ownerScope;
    } else if (ownerScope !== matchScope) {
      return undefined;
    }
  }
  return match;
}

function buildForeignKeyJoinConditionItemsForPair(
  left: SqlCompletionReferencedTable,
  right: SqlCompletionReferencedTable,
  foreignKeysByTable?: Map<string, SqlCompletionForeignKey[]>,
  prefix = "",
  dialect?: SqlCompletionApplyDialect,
  keywordCase?: SqlKeywordCase,
  currentSchema?: string,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  if (!foreignKeysByTable) return [];
  return [
    ...buildDirectionalForeignKeyJoinConditionItems(left, right, foreignKeysForReferencedTable(left, foreignKeysByTable, currentSchema), prefix, dialect, keywordCase, matchMode),
    ...buildDirectionalForeignKeyJoinConditionItems(right, left, foreignKeysForReferencedTable(right, foreignKeysByTable, currentSchema), prefix, dialect, keywordCase, matchMode),
  ];
}

function buildDirectionalForeignKeyJoinConditionItems(
  owner: SqlCompletionReferencedTable,
  referenced: SqlCompletionReferencedTable,
  foreignKeys: SqlCompletionForeignKey[],
  prefix: string,
  dialect?: SqlCompletionApplyDialect,
  keywordCase?: SqlKeywordCase,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  const matchingForeignKeys = foreignKeys.filter((foreignKey) => referencedTableMatchesName(referenced, foreignKey.ref_table, foreignKey.ref_schema));
  const groups = groupForeignKeysByConstraint(matchingForeignKeys);
  const items: SqlCompletionItem[] = [];

  for (const group of groups) {
    const parts = group.map((foreignKey) => buildJoinConditionPart(owner, foreignKey.column, referenced, foreignKey.ref_column, dialect));
    const joiner = keywordJoiner(keywordCase);
    const label = parts.map((part) => part.label).join(joiner);
    if (!label || (prefix && !matchesPrefix(label, prefix, matchMode))) continue;
    const apply = parts.map((part) => part.apply).join(joiner);
    items.push({
      label,
      type: "snippet",
      detail: group.length > 1 ? "JOIN condition from composite foreign key" : "JOIN condition from foreign key",
      apply,
      boost: 3200 + group.length,
    });
  }

  return items;
}

function buildJoinConditionPart(owner: SqlCompletionReferencedTable, ownerColumn: string, referenced: SqlCompletionReferencedTable, referencedColumn: string, dialect?: SqlCompletionApplyDialect): { label: string; apply: string } {
  const ownerRef = owner.alias || owner.name;
  const referencedRef = referenced.alias || referenced.name;
  const ownerApplyRef = referencedTableQualifierApplySql(owner, dialect);
  const referencedApplyRef = referencedTableQualifierApplySql(referenced, dialect);
  return {
    label: `${ownerRef}.${ownerColumn} = ${referencedRef}.${referencedColumn}`,
    apply: `${ownerApplyRef}.${quoteCompletionApplyIdentifier(ownerColumn, dialect)} = ${referencedApplyRef}.${quoteCompletionApplyIdentifier(referencedColumn, dialect)}`,
  };
}

function groupForeignKeysByConstraint(foreignKeys: SqlCompletionForeignKey[]): SqlCompletionForeignKey[][] {
  const groups = new Map<string, SqlCompletionForeignKey[]>();
  for (const foreignKey of foreignKeys) {
    const key = `${foreignKey.name || `${foreignKey.column}->${foreignKey.ref_table}.${foreignKey.ref_column}`}:${foreignKey.ref_table}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(foreignKey);
  }
  return [...groups.values()];
}

function referencedTableMatchesName(table: SqlCompletionReferencedTable, candidate: string, candidateSchema?: string | null): boolean {
  if (table.metadataName !== undefined ? table.metadataName !== candidate : normalizeTableName(table.name) !== normalizeTableName(candidate)) return false;
  if (candidateSchema && table.metadataSchema !== undefined) return table.metadataSchema === candidateSchema;
  if (!candidateSchema || !table.schema) return true;
  return normalizeIdentifierPart(table.schema) === normalizeIdentifierPart(candidateSchema);
}

function normalizeTableName(name: string): string {
  return name
    .split(".")
    .filter(Boolean)
    .pop()!
    .replace(/^["`[]|["`\]]$/g, "")
    .toLowerCase();
}

export function normalizeIdentifierPart(name: string): string {
  return name.replace(/^["`[]|["`\]]$/g, "").toLowerCase();
}

function buildJoinConditionItemsForPair(
  left: SqlCompletionReferencedTable,
  leftColumns: SqlCompletionColumn[],
  right: SqlCompletionReferencedTable,
  rightColumns: SqlCompletionColumn[],
  prefix: string,
  dialect?: SqlCompletionApplyDialect,
  keywordCase?: SqlKeywordCase,
  matchMode: SqlCompletionMatchMode = "fuzzy",
  catalogPredicates?: ReadonlySet<string | undefined>,
): SqlCompletionItem[] {
  const items: SqlCompletionItem[] = [];
  const leftRef = left.alias || left.name;
  const rightRef = right.alias || right.name;
  const leftApplyRef = referencedTableQualifierApplySql(left, dialect);
  const rightApplyRef = referencedTableQualifierApplySql(right, dialect);
  const leftTableKey = singularTableName(left.name);
  const rightTableKey = singularTableName(right.name);

  const leftByName = indexColumnsByLowerName(leftColumns);
  const rightByName = indexColumnsByLowerName(rightColumns);
  const emittedPairs = new Set<string>();

  const addPair = (leftColumn: SqlCompletionColumn | undefined, rightColumn: SqlCompletionColumn | undefined, boost: number) => {
    if (!leftColumn || !rightColumn || !areJoinColumnTypesCompatible(leftColumn, rightColumn)) return;
    const key = `${leftColumn.name.toLowerCase()}:${rightColumn.name.toLowerCase()}`;
    if (emittedPairs.has(key)) return;
    emittedPairs.add(key);
    const label = `${leftRef}.${leftColumn.name} = ${rightRef}.${rightColumn.name}`;
    if (prefix && !matchesPrefix(label, prefix, matchMode)) return;
    const leftOperand = `${leftApplyRef}.${quoteCompletionApplyIdentifier(leftColumn.name, dialect)}`;
    const rightOperand = `${rightApplyRef}.${quoteCompletionApplyIdentifier(rightColumn.name, dialect)}`;
    const apply = `${leftOperand} = ${rightOperand}`;
    if (boost === JOIN_SHARED_COLUMN_BOOST && (catalogPredicates?.has(apply) || catalogPredicates?.has(`${rightOperand} = ${leftOperand}`))) return;
    items.push({
      label,
      type: "snippet",
      detail: "JOIN condition",
      apply,
      boost,
    });
  };

  const leftId = leftByName.get("id")?.[0];
  const rightId = rightByName.get("id")?.[0];

  // Pattern 1: a.id = b.{singular_a}_id  (e.g., users.id = orders.user_id)
  addPair(leftId, rightByName.get(`${leftTableKey}_id`)?.[0], JOIN_NAMED_KEY_BOOST);
  // Pattern 2: a.{singular_b}_id = b.id  (e.g., orders.user_id = users.id)
  addPair(leftByName.get(`${rightTableKey}_id`)?.[0], rightId, JOIN_NAMED_KEY_BOOST);

  // Pattern 3/4: same-name columns, with FK-looking names above generic shared columns.
  for (const [name, leftMatches] of leftByName.entries()) {
    if (name === "id") continue;
    const rightMatches = rightByName.get(name);
    if (!rightMatches?.length) continue;
    addPair(leftMatches[0], rightMatches[0], name.endsWith("_id") ? JOIN_SHARED_KEY_BOOST : JOIN_SHARED_COLUMN_BOOST);
  }

  // Pattern 5: parent_id -> id (self-referencing / hierarchical)
  if (leftTableKey === rightTableKey) {
    addPair(leftByName.get("parent_id")?.[0], rightId, 2100);
    addPair(leftId, rightByName.get("parent_id")?.[0], 2100);
  }

  // Pattern 6: created_by / modified_by / owned_by -> users.id
  for (const auditColumnName of ["created_by", "modified_by", "owned_by"]) {
    addPair(leftId, rightByName.get(auditColumnName)?.[0], 1800);
    addPair(leftByName.get(auditColumnName)?.[0], rightId, 1800);
  }

  // Pattern 7: Generic FK column -> id when table names do not reveal the relationship.
  if (!items.some((item) => item.boost >= JOIN_SHARED_KEY_BOOST)) {
    for (const leftColumn of leftColumns) {
      const leftName = leftColumn.name.toLowerCase();
      if (leftName !== "id" && leftName.endsWith("_id")) addPair(leftColumn, rightId, 1650);
    }
    for (const rightColumn of rightColumns) {
      const rightName = rightColumn.name.toLowerCase();
      if (rightName !== "id" && rightName.endsWith("_id")) addPair(leftId, rightColumn, 1650);
    }
  }
  items.push(...buildCompositeHeuristicJoinConditionItems(left, leftColumns, right, leftByName, rightByName, prefix, dialect, keywordCase, matchMode));

  return items;
}

function indexColumnsByLowerName(columns: SqlCompletionColumn[]): Map<string, SqlCompletionColumn[]> {
  const index = new Map<string, SqlCompletionColumn[]>();
  for (const column of columns) {
    const key = column.name.toLowerCase();
    const existing = index.get(key);
    if (existing) existing.push(column);
    else index.set(key, [column]);
  }
  return index;
}

function buildCompositeHeuristicJoinConditionItems(
  left: SqlCompletionReferencedTable,
  leftColumns: SqlCompletionColumn[],
  right: SqlCompletionReferencedTable,
  leftByName: Map<string, SqlCompletionColumn[]>,
  rightByName: Map<string, SqlCompletionColumn[]>,
  prefix: string,
  dialect?: SqlCompletionApplyDialect,
  keywordCase?: SqlKeywordCase,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  const leftId = leftByName.get("id")?.[0];
  const rightId = rightByName.get("id")?.[0];
  const leftTableKey = singularTableName(left.name);
  const rightTableKey = singularTableName(right.name);
  const candidates: Array<{ parent: "left" | "right"; parentId: SqlCompletionColumn; childFk: SqlCompletionColumn }> = [];
  const rightNamedFk = rightByName.get(`${leftTableKey}_id`)?.[0];
  const leftNamedFk = leftByName.get(`${rightTableKey}_id`)?.[0];
  if (leftId && rightNamedFk && areJoinColumnTypesCompatible(leftId, rightNamedFk)) {
    candidates.push({ parent: "left", parentId: leftId, childFk: rightNamedFk });
  }
  if (rightId && leftNamedFk && areJoinColumnTypesCompatible(leftNamedFk, rightId)) {
    candidates.push({ parent: "right", parentId: rightId, childFk: leftNamedFk });
  }
  if (candidates.length === 0) return [];

  const sharedScopeColumns = leftColumns
    .map((leftColumn) => {
      const name = leftColumn.name.toLowerCase();
      const rightColumn = rightByName.get(name)?.[0];
      if (!rightColumn || candidates.some((candidate) => candidate.childFk.name.toLowerCase() === name) || !isLikelyScopeColumnName(name) || !areJoinColumnTypesCompatible(leftColumn, rightColumn)) {
        return null;
      }
      return { leftColumn, rightColumn };
    })
    .filter((value): value is { leftColumn: SqlCompletionColumn; rightColumn: SqlCompletionColumn } => !!value)
    .slice(0, 2);
  if (sharedScopeColumns.length === 0) return [];

  const leftRef = left.alias || left.name;
  const rightRef = right.alias || right.name;
  const leftApplyRef = referencedTableQualifierApplySql(left, dialect);
  const rightApplyRef = referencedTableQualifierApplySql(right, dialect);
  const items: SqlCompletionItem[] = [];

  for (const candidate of candidates.slice(0, 2)) {
    const parts = sharedScopeColumns.map(({ leftColumn, rightColumn }) => buildHeuristicJoinConditionPart(leftRef, leftApplyRef, leftColumn, rightRef, rightApplyRef, rightColumn, dialect));
    if (candidate.parent === "left") {
      parts.push(buildHeuristicJoinConditionPart(leftRef, leftApplyRef, candidate.parentId, rightRef, rightApplyRef, candidate.childFk, dialect));
    } else {
      parts.push(buildHeuristicJoinConditionPart(leftRef, leftApplyRef, candidate.childFk, rightRef, rightApplyRef, candidate.parentId, dialect));
    }
    const joiner = keywordJoiner(keywordCase);
    const label = parts.map((part) => part.label).join(joiner);
    if (prefix && !matchesPrefix(label, prefix, matchMode)) continue;
    items.push({
      label,
      type: "snippet",
      detail: "Likely composite JOIN condition",
      apply: parts.map((part) => part.apply).join(joiner),
      boost: 2900 + parts.length,
    });
  }

  return items;
}

function buildHeuristicJoinConditionPart(leftRef: string, leftApplyRef: string, leftColumn: SqlCompletionColumn, rightRef: string, rightApplyRef: string, rightColumn: SqlCompletionColumn, dialect?: SqlCompletionApplyDialect): { label: string; apply: string } {
  return {
    label: `${leftRef}.${leftColumn.name} = ${rightRef}.${rightColumn.name}`,
    apply: `${leftApplyRef}.${quoteCompletionApplyIdentifier(leftColumn.name, dialect)} = ${rightApplyRef}.${quoteCompletionApplyIdentifier(rightColumn.name, dialect)}`,
  };
}

function isLikelyScopeColumnName(name: string): boolean {
  return name !== "id" && (name.endsWith("_id") || name === "tenant" || name === "tenant_id" || name === "account_id" || name === "workspace_id" || name === "organization_id" || name === "org_id");
}

function areJoinColumnTypesCompatible(left: SqlCompletionColumn, right: SqlCompletionColumn): boolean {
  const leftType = normalizeJoinType(left.dataType);
  const rightType = normalizeJoinType(right.dataType);
  if (!leftType || !rightType) return true;
  return leftType === rightType;
}

function normalizeJoinType(dataType?: string): string | null {
  if (!dataType) return null;
  const type = dataType.toLowerCase();
  if (/\b(uuid|uniqueidentifier)\b/.test(type)) return "uuid";
  if (/\b(bigint|int8|integer|int|int4|smallint|int2|tinyint|serial|bigserial|number|numeric|decimal)\b/.test(type)) {
    return "number";
  }
  if (/\b(char|text|clob|string|varchar|nvarchar|nchar|uuid)\b/.test(type)) return "text";
  if (/\b(bool|boolean|bit)\b/.test(type)) return "boolean";
  if (/\b(date|time|timestamp|datetime)\b/.test(type)) return "temporal";
  return type.replace(/\(.+\)/, "").trim() || null;
}

function singularTableName(name: string): string {
  const lower = name.toLowerCase();
  // Irregular plurals
  if (lower.endsWith("ies") && lower.length > 3) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith("ives") && lower.length > 4) return `${lower.slice(0, -4)}f`; // lives → life
  if (lower.endsWith("ves") && lower.length > 3) {
    const stem = lower.slice(0, -3);
    if (stem.endsWith("el") || stem.endsWith("lf")) return `${stem}fe`; // shelves → shelf, halves → half
    return `${stem}f`; // calves → calf
  }
  if (lower.endsWith("ses") && lower.length > 3) {
    const stem = lower.slice(0, -2); // statuses → status, buses → bus
    if (stem.endsWith("s") || stem.endsWith("x") || stem.endsWith("z") || stem.endsWith("ch") || stem.endsWith("sh")) {
      return stem;
    }
  }
  if (lower.endsWith("xes") && lower.length > 3) return lower.slice(0, -2); // boxes → box
  if (lower.endsWith("ches") && lower.length > 4) return lower.slice(0, -2); // matches → match
  if (lower.endsWith("shes") && lower.length > 4) return lower.slice(0, -2); // dishes → dish
  if (lower.endsWith("ices") && lower.length > 4) {
    const stem = lower.slice(0, -4);
    if (stem === "ind") return "index";
    if (stem === "append") return "appendix";
    return `${stem}ex`; // matrices → matrix
  }
  if (lower.endsWith("men") && lower.length > 3) return `${lower}um`; // children → child... no, that's wrong
  if (lower === "children") return "child";
  if (lower === "people") return "person";
  if (lower === "data") return lower; // data is already singular-ish
  if (lower.endsWith("s") && !lower.endsWith("ss") && lower.length > 1) return lower.slice(0, -1);
  return lower;
}

export function buildSnippetItemsForTest(prefix: string, snippets: SqlSnippet[], keywordCase?: SqlKeywordCase, databaseType?: DatabaseType): SqlCompletionItem[] {
  return buildSnippetItems(prefix, snippets, keywordCase, databaseType);
}

/** Match scores at or above this are prefix-tier or better; pinyin substring and subsequence matches stay below it (see computeMatchScore). */
const SNIPPET_BASE_BOOST_MIN_MATCH_SCORE = 1900;

export function buildSnippetItems(prefix: string, snippets: SqlSnippet[], keywordCase?: SqlKeywordCase, databaseType?: DatabaseType, matchMode: SqlCompletionMatchMode = "fuzzy", singleLine = false): SqlCompletionItem[] {
  if (!prefix) return [];
  return snippets
    .filter((snippet) => {
      if (snippet.enabled === false) return false;
      const matchesSnippetPrefix = matchesPrefix(snippet.prefix, prefix, matchMode);
      const matchesSnippetLabel = prefix.length > snippet.prefix.length && matchesPrefix(snippet.label, prefix, matchMode);
      return matchesSnippetPrefix || matchesSnippetLabel;
    })
    .map((snippet) => {
      const boostByPrefix = computeBoost(snippet.prefix, prefix, matchMode);
      const boostByLabel = computeBoost(snippet.label, prefix, matchMode);
      const matchesByPrefix = matchesPrefix(snippet.prefix, prefix, matchMode);
      const isExactCustomTrigger = !shouldFormatBuiltinSnippet(snippet) && snippet.prefix.toLowerCase() === prefix.toLowerCase();
      // When the user types past the snippet prefix (e.g. "sele" vs prefix "sel"),
      // they are likely typing the actual keyword — reduce the base boost so
      // the real keyword can rank higher.
      //
      // Only a literal, initials or pinyin-prefix match earns the base boost. A loose
      // match (e.g. `wh` hitting the pinyin initials of `企微活码数据`) must not
      // outrank a real keyword such as WHERE (#15292).
      const baseBoost = matchesByPrefix && boostByPrefix >= SNIPPET_BASE_BOOST_MIN_MATCH_SCORE ? 4000 : 0;
      // Placeholder replacement runs on the original (UPPER-case) body first,
      // then keyword casing is applied to both variants uniformly.
      const resolvedBody = resolveSqlSnippetBodyForDatabase(snippet, databaseType, singleLine);
      const body = applyBuiltinSnippetKeywordCase(snippet, resolvedBody, keywordCase);
      const apply = finalizeSnippetCursor(applyBuiltinSnippetKeywordCase(snippet, applyBuiltinSnippetPlaceholders(snippet, resolvedBody), keywordCase));
      return {
        label: snippet.label,
        filterText: snippet.prefix,
        type: "snippet" as const,
        detail: body,
        apply,
        exactMatch: isExactCustomTrigger || undefined,
        boost: Math.max(boostByPrefix, boostByLabel) + baseBoost + (isExactCustomTrigger ? EXACT_CUSTOM_SNIPPET_TRIGGER_BOOST : 0),
      };
    });
}

function activeFunctionSignatures(databaseType?: DatabaseType, driverProfile?: string): Map<string, string[]> {
  const commonFunctionNames = databaseType === "cloudflare-d1" ? CLOUDFLARE_D1_COMMON_FUNCTION_NAMES : COMMON_SQL_FUNCTION_NAMES;
  const signatures = databaseType ? new Map(Array.from(SQL_FUNCTION_SIGNATURES.entries()).filter(([name]) => commonFunctionNames.has(name))) : new Map(SQL_FUNCTION_SIGNATURES);
  const databaseSignatures = databaseType ? DATABASE_FUNCTION_SIGNATURES[databaseType] : undefined;
  if (databaseSignatures) {
    for (const [name, parameters] of databaseSignatures) signatures.set(name, parameters);
  }
  for (const [name, parameters] of driverProfileFunctionSignatures(driverProfile)) signatures.set(name, parameters);
  return signatures;
}

const DORIS_FUNCTION_DESCRIPTIONS = new Map(DORIS_FUNCTION_DOCS);
const STARROCKS_FUNCTION_DESCRIPTIONS = new Map([...DORIS_FUNCTION_DOCS, ...STARROCKS_FUNCTION_DOCS]);
const EMPTY_FUNCTION_DESCRIPTIONS = new Map<string, string>();

function activeFunctionDescriptions(databaseType?: DatabaseType): Map<string, string> {
  if (databaseType === "starrocks") return STARROCKS_FUNCTION_DESCRIPTIONS;
  return databaseType === "doris" ? DORIS_FUNCTION_DESCRIPTIONS : EMPTY_FUNCTION_DESCRIPTIONS;
}

function formatFunctionSignatureApply(definition: ClickHouseFunctionDefinition, omitOpeningParen: boolean, includeParams = true): string {
  if (omitOpeningParen) return definition.name;
  const signature = definition.signatures[definition.preferredSignature ?? 0];
  if (!includeParams) {
    const hasParams = signature.parameterGroups.some((group) => group.filter((parameter) => !parameter.endsWith("?")).length > 0);
    return hasParams ? `${definition.name}(\${})` : `${definition.name}()`;
  }
  return (
    definition.name +
    signature.parameterGroups
      .map(
        (group) =>
          `(${group
            .filter((parameter) => !parameter.endsWith("?"))
            .map((parameter) => `\${${parameter}}`)
            .join(", ")})`,
      )
      .join("")
  );
}

function clickHouseFunctionDetail(definition: ClickHouseFunctionDefinition): string {
  const status = definition.status && definition.status !== "stable" ? ` · ${definition.status}` : "";
  const overloads = definition.signatures.length > 1 ? ` · ${definition.signatures.length} overloads` : "";
  return `ClickHouse · ${definition.category}${overloads}${status}`;
}

function buildClickHouseFunctionItems(prefix: string, omitOpeningParen: boolean, kind?: ClickHouseFunctionKind, includeParams = true, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return searchClickHouseFunctions(prefix, 200, kind, matchMode).map((definition) => {
    const statusPenalty = definition.status === "deprecated" ? -600 : definition.status === "experimental" ? -300 : 0;
    const generatedPenalty = definition.generated ? -75 : 0;
    return {
      label: definition.name,
      type: "function" as const,
      detail: clickHouseFunctionDetail(definition),
      info: definition.description,
      apply: formatFunctionSignatureApply(definition, omitOpeningParen, includeParams),
      boost: computeBoost(definition.name, prefix, matchMode) + 300 + statusPenalty + generatedPenalty,
    };
  });
}

function buildFunctionSnippetItems(
  prefix: string,
  functionDescriptions: Map<string, string>,
  databaseType?: DatabaseType,
  omitOpeningParen = false,
  keywordCase?: SqlKeywordCase,
  functionCase?: SqlKeywordCase,
  includeParams = true,
  driverProfile?: string,
  matchMode: SqlCompletionMatchMode = "fuzzy",
): SqlCompletionItem[] {
  if (databaseType === "clickhouse") return buildClickHouseFunctionItems(prefix, omitOpeningParen, undefined, includeParams, matchMode);
  const items: SqlCompletionItem[] = [];

  for (const [name, parameters] of activeFunctionSignatures(databaseType, driverProfile).entries()) {
    if (!matchesPrefix(name, prefix, matchMode)) continue;
    const functionName = applySqlFunctionCase(name, functionCase);
    const paramStr = parameters.length > 0 ? parameters.map((p) => `\${${applyGeneratedSqlTemplateKeywordCase(p, keywordCase)}}`).join(", ") : "";
    const applyTemplate = functionApplyTemplate(databaseType, name);
    let apply: string;
    if (omitOpeningParen) {
      apply = functionName;
    } else if (!includeParams) {
      apply = parameters.length > 0 ? `${functionName}(\${})` : `${functionName}()`;
    } else if (applyTemplate) {
      apply = `${functionName}${applyGeneratedSqlTemplateKeywordCase(applyTemplate.slice(name.length), keywordCase)}`;
    } else {
      apply = `${functionName}(${paramStr})`;
    }
    items.push({
      label: functionName,
      type: "function" as const,
      detail: activeFunctionDescriptions(databaseType).get(name) ?? functionDescriptions.get(name) ?? "function",
      apply,
      boost: computeBoost(name, prefix, matchMode) + 300,
    });
  }

  // Window functions — complete with OVER() clause
  for (const name of WINDOW_FUNCTIONS) {
    if (!matchesPrefix(name, prefix, matchMode)) continue;
    const functionName = applySqlFunctionCase(name, functionCase);
    const requiredParams = WINDOW_FUNCTION_REQUIRED_PARAMS.get(name) ?? [];
    const paramStr = requiredParams.map((p) => `\${${p}}`).join(", ");
    const callPrefix = !includeParams ? (requiredParams.length > 0 ? `${functionName}(\${})` : `${functionName}()`) : `${functionName}(${paramStr})`;
    const apply = omitOpeningParen ? functionName : includeParams ? applyGeneratedSqlTemplateKeywordCase(`${callPrefix} OVER (PARTITION BY \${col} ORDER BY \${col})`, keywordCase) : applyGeneratedSqlTemplateKeywordCase(`${callPrefix} OVER (\${})`, keywordCase);
    items.push({
      label: functionName,
      type: "function" as const,
      detail: "window function",
      apply,
      boost: computeBoost(name, prefix, matchMode) + 250,
    });
  }

  return items;
}

function buildOracleSystemValueItems(prefix: string, keywordCase?: SqlKeywordCase, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return ORACLE_SYSTEM_VALUE_NAMES.filter((name) => matchesPrefix(name, prefix, matchMode)).map((name) => {
    const label = applySqlKeywordCase(name, keywordCase);
    return {
      label,
      type: "function" as const,
      detail: "Oracle system value",
      apply: label,
      boost: computeBoost(name, prefix, matchMode) + 300,
    };
  });
}

function mongoCompletionItemToSqlCompletionItem(item: MongoCompletionItem): SqlCompletionItem {
  return {
    label: item.label,
    type: item.type,
    detail: item.detail,
    info: item.info,
    apply: item.apply,
    boost: item.boost,
  };
}

function buildSelectAliasItems(context: SqlCompletionContext, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  return context.selectAliases
    .filter((alias) => matchesPrefix(alias, context.prefix, matchMode))
    .map((alias, index) => ({
      label: alias,
      type: "column" as const,
      detail: "SELECT alias",
      boost: computeBoost(alias, context.prefix, matchMode) + 3500 - index,
    }));
}

function buildGroupByAllSelectAliasItem(
  context: SqlCompletionContext,
  selectAliasItems: SqlCompletionItem[],
  columnsByTable: Map<string, SqlCompletionColumn[]>,
  dialect?: SqlCompletionApplyDialect,
  matchMode: SqlCompletionMatchMode = "fuzzy",
  qualifyColumns = true,
  autoAliasTables = false,
): SqlCompletionItem | null {
  const nonAggregatedAliases = new Set(context.nonAggregatedSelectColumns.map((column) => column.toLowerCase()));
  const nonAggregatedItems = buildNonAggregatedColumnItems(context, columnsByTable, dialect, matchMode, qualifyColumns, autoAliasTables);
  const columnApplyCounts = new Map<string, number>();
  const columnApplyByName = new Map<string, string>();
  for (const item of nonAggregatedItems) {
    const bareName = (item.filterText ?? item.label).toLowerCase();
    const count = (columnApplyCounts.get(bareName) ?? 0) + 1;
    columnApplyCounts.set(bareName, count);
    if (count === 1) columnApplyByName.set(bareName, item.apply ?? item.label);
    else columnApplyByName.delete(bareName);
  }
  const seen = new Set<string>();
  const safeAliasItems = selectAliasItems.filter((item) => {
    const key = item.label.toLowerCase();
    if (!nonAggregatedAliases.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (safeAliasItems.length < 2) return null;

  return {
    label: safeAliasItems.map((item) => item.label).join(", "),
    type: "snippet",
    detail: "All non-aggregated SELECT aliases",
    apply: safeAliasItems.map((item) => columnApplyByName.get(item.label.toLowerCase()) ?? item.apply ?? item.label).join(", "),
    boost: 3650,
    dedupeKey: "group-by-all-select-aliases",
  };
}

function buildNonAggregatedColumnItems(context: SqlCompletionContext, columnsByTable: Map<string, SqlCompletionColumn[]>, dialect?: SqlCompletionApplyDialect, matchMode: SqlCompletionMatchMode = "fuzzy", qualifyColumns = true, autoAliasTables = false): SqlCompletionItem[] {
  const exactTableNames = context.referencedTables.some((ref) => ref.metadataName !== undefined);
  const nonAggSet = new Set(context.nonAggregatedSelectColumns.map((c) => c.toLowerCase()));
  const allColumns = collectCompletionColumns(columnsByTable, context.prefix, matchMode);
  const relevantCols: Array<SqlCompletionColumn & { key: string; sourceTableRef?: Pick<SqlCompletionReferencedTable, "name" | "nameQuoted" | "alias" | "aliasSql"> }> =
    context.referencedTables.length > 0 ? context.referencedTables.flatMap((table) => completionColumnsForReferencedTable(table, allColumns)) : allColumns;

  const nameCount = new Map<string, number>();
  for (const col of relevantCols) {
    const nameKey = normalizeIdentifierPart(col.name);
    nameCount.set(nameKey, (nameCount.get(nameKey) || 0) + 1);
  }

  const qualifyAllColumns = shouldQualifyAllCompletionColumns(context, qualifyColumns, autoAliasTables);
  const seen = new Set<string>();
  const items: SqlCompletionItem[] = [];

  for (const col of relevantCols) {
    const key = col.name.toLowerCase();
    if (!nonAggSet.has(key)) continue;
    const count = nameCount.get(normalizeIdentifierPart(col.name)) || 0;
    const qualify = count > 1 || qualifyAllColumns;
    const qualifier = qualify ? (col.sourceQualifierSql ?? col.sourceAlias ?? col.table) : undefined;
    const displayLabel = qualifier ? `${qualifier}.${col.name}` : col.name;
    const dedupeKey = qualifier ? (exactTableNames ? displayLabel : normalizeCompletionKey(displayLabel)) : normalizeIdentifierPart(col.name);
    if (seen.has(dedupeKey)) continue;
    if (context.prefix && !matchesColumnSearch(col, context.prefix, matchMode) && !matchesIdentifierSearch(displayLabel, context.prefix, matchMode)) continue;
    seen.add(dedupeKey);
    const columnWithLabel = { ...col, displayLabel };
    items.push({
      label: displayLabel,
      filterText: displayLabel !== col.name ? col.name : undefined,
      type: "column" as const,
      detail: "non-aggregated column — required in GROUP BY",
      apply: qualify ? buildColumnApply(columnWithLabel, context, dialect) : quoteCompletionApplyIdentifier(col.name, dialect),
      boost: 2800 - items.length,
      comment: col.comment?.trim() || undefined,
    });
  }

  return items;
}

function activeSqlKeywords(databaseType?: DatabaseType, driverProfile?: string): string[] {
  if (databaseType === "mongodb") return [];
  const databaseKeywords = databaseType ? DATABASE_SQL_KEYWORDS[databaseType] : undefined;
  const profileKeywords = driverProfileSqlKeywords(driverProfile);
  const keywords = databaseType ? Array.from(new Set([...COMMON_SQL_KEYWORDS, ...(databaseKeywords ?? []), ...profileKeywords])) : Array.from(new Set([...SQL_KEYWORDS, ...profileKeywords]));
  return isOracleLikeDatabase(databaseType) ? keywords.filter((keyword) => !NON_ORACLE_COMPLETION_WORDS.has(keyword)) : keywords;
}

function isOracleLikeDatabase(databaseType?: DatabaseType): boolean {
  return isOracleCompletionDatabase(databaseType);
}

// CQL has no table alias syntax, so Cassandra must never receive `table alias`
// or standalone alias suggestions.
function supportsTableAliases(databaseType?: DatabaseType): boolean {
  return databaseType !== "cassandra";
}

function buildJoinModifierKeywordItems(prefix: string, keywordCase?: SqlKeywordCase, followingKeyword?: string, matchMode: SqlCompletionMatchMode = "fuzzy", boostPrefixMatches = false): SqlCompletionItem[] {
  if (!prefix) return [];
  const normalizedPrefix = prefix.toLowerCase();
  const phrases = followingKeyword === "JOIN" ? JOIN_MODIFIER_KEYWORD_PHRASES.filter((keyword) => keyword.endsWith(" JOIN")).map((keyword) => keyword.slice(0, -" JOIN".length)) : JOIN_MODIFIER_KEYWORD_PHRASES;

  return phrases
    .filter((keyword) => matchesPrefix(keyword, prefix, matchMode))
    .map((keyword) => {
      const label = applySqlKeywordCase(keyword, keywordCase);
      const clauseBoost = boostPrefixMatches && keyword.toLowerCase().startsWith(normalizedPrefix) ? TABLE_REFERENCE_CLAUSE_KEYWORD_BOOST : 0;
      return {
        label,
        type: "keyword" as const,
        apply: followingKeyword === "JOIN" ? undefined : `${label} `,
        detail: "join keyword",
        boost: computeBoost(keyword, prefix, matchMode) + 1300 + clauseBoost,
      };
    });
}

function isPendingJoinKeywordContext(context: SqlCompletionContext): boolean {
  return !context.prefix && context.preferredKeywords.includes("JOIN") && !!context.tableTriggerWord && JOIN_MODIFIERS.has(context.tableTriggerWord);
}

function isTableReferenceClauseKeywordContext(context: SqlCompletionContext): boolean {
  return !!context.prefix && !context.suggestTables && (!!context.afterTableReference || !!context.afterJoinCondition);
}

function isClauseKeywordExpectedContext(context: SqlCompletionContext): boolean {
  return isTableReferenceClauseKeywordContext(context) || (!!context.prefix && !context.suggestTables && !!context.afterConditionExpression);
}

function buildKeywordItems(prefix: string, context: SqlCompletionContext, databaseType?: DatabaseType, keywordCase?: SqlKeywordCase, driverProfile?: string, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  const isDml = context.statementKind === "select" || context.statementKind === "insert" || context.statementKind === "update" || context.statementKind === "delete";
  const showDdl = !isDml || context.suggestTables || context.dataTypeContext;
  const functionSignatures = activeFunctionSignatures(databaseType, driverProfile);
  // After `FROM t`, a routine or scalar function cannot come next, but a clause keyword can.
  // Without this, initials/exact matches on functions and routines pushed
  // WHERE / ORDER BY / GROUP BY / LEFT JOIN down the list (#13120, #16951).
  // `afterJoinCondition` implies a finished predicate, so `suggestColumns` being
  // true there only reflects the `=` the predicate already used.
  const tableClauseKeywordExpected = isTableReferenceClauseKeywordContext(context);
  const postConditionClauseKeywordExpected = !tableClauseKeywordExpected && !!prefix && !context.suggestTables && !!context.afterConditionExpression;
  const boostedClauseKeywords = tableClauseKeywordExpected ? TABLE_REFERENCE_CLAUSE_KEYWORDS : postConditionClauseKeywordExpected ? POST_CONDITION_CLAUSE_KEYWORDS : undefined;
  const normalizedPrefix = prefix.toLowerCase();
  const profileDataTypes = driverProfileDataTypes(driverProfile);
  const dataTypeKeywords = profileDataTypes.length > 0 ? new Set([...DATA_TYPE_KEYWORDS, ...profileDataTypes]) : DATA_TYPE_KEYWORDS;

  return activeSqlKeywords(databaseType, driverProfile)
    .filter((keyword) => {
      if (functionSignatures.has(keyword) && !dataTypeKeywords.has(keyword) && !DUAL_ROLE_SQL_KEYWORDS.has(keyword)) return false;
      if (WINDOW_FUNCTIONS.has(keyword)) return false;
      if (MYSQL_INDEX_HINT_KEYWORDS.has(keyword) && context.preferredKeywords.includes("INDEX")) return false;
      if (!matchesPrefix(keyword, prefix, matchMode)) return false;
      if (!showDdl && isDml && (DDL_ONLY_KEYWORDS.has(keyword) || dataTypeKeywords.has(keyword))) return false;
      if (context.followingKeyword && keyword.includes(" ") && keyword.toUpperCase().endsWith(` ${context.followingKeyword}`)) return false;
      return true;
    })
    .map((keyword) => {
      const base = computeBoost(keyword, prefix, matchMode);
      const isDataType = dataTypeKeywords.has(keyword);
      const freqBoost = !context.dataTypeContext && HIGH_FREQUENCY_KEYWORDS.has(keyword) ? 100 : 0;
      const typeBoost = context.dataTypeContext && isDataType ? 2500 : 0;
      const followingBoost = context.followingKeyword && isPairPrefixKeywordForFollowing(keyword, context.followingKeyword) ? 1300 : 0;
      const clauseBoost = boostedClauseKeywords?.has(keyword) && keyword.toLowerCase().startsWith(normalizedPrefix) ? TABLE_REFERENCE_CLAUSE_KEYWORD_BOOST : 0;
      return {
        label: applySqlKeywordCase(keyword, keywordCase),
        type: "keyword" as const,
        detail: isDataType ? "data type" : undefined,
        boost: base + freqBoost + typeBoost + followingBoost + clauseBoost,
      };
    });
}

// MySQL index hints that follow a table reference (#14431, #14598).
const MYSQL_INDEX_HINT_KEYWORDS = new Set(["FORCE INDEX", "IGNORE INDEX", "USE INDEX"]);
const SELECT_TABLE_CLAUSE_KEYWORDS = ["WHERE", "GROUP", "GROUP BY", "ORDER", "ORDER BY", "HAVING", "UNION", "INTERSECT", "EXCEPT"];
const POST_CONDITION_CLAUSE_KEYWORDS = new Set(["GROUP", "GROUP BY", "ORDER", "ORDER BY", "HAVING", "OFFSET", "FETCH", "UNION", "INTERSECT", "EXCEPT", "WINDOW", "QUALIFY", "FOR UPDATE"]);
const TABLE_REFERENCE_CLAUSE_KEYWORDS = new Set([...SELECT_TABLE_CLAUSE_KEYWORDS, "JOIN", "LEFT", "RIGHT", "INNER", "CROSS", "FULL", "NATURAL", "OFFSET", "FETCH", "WINDOW", "QUALIFY", "FOR UPDATE", "START WITH", "CONNECT BY", "ORDER SIBLINGS BY", ...MYSQL_INDEX_HINT_KEYWORDS]);
const SQLSERVER_TABLE_REFERENCE_CONTINUATIONS = ["AS", "JOIN", ...JOIN_MODIFIER_KEYWORD_PHRASES.filter((keyword) => keyword !== "NATURAL JOIN"), "CROSS APPLY", "OUTER APPLY", "ON", "WITH", "TABLESAMPLE", "PIVOT", "UNPIVOT", "FOR", "OPTION", ...SELECT_TABLE_CLAUSE_KEYWORDS];
// Enough to outrank a routine's initials match plus the procedure type boost.
const TABLE_REFERENCE_CLAUSE_KEYWORD_BOOST = 3000;
const TABLE_REFERENCE_FUNCTION_PENALTY = 1000;

function shouldOfferKeywordPrefixContinuations(context: SqlCompletionContext, pendingJoinKeyword: boolean): boolean {
  return !!context.prefix && !pendingJoinKeyword && !context.qualifier && !context.exclusiveTableSuggestions && !context.exclusiveColumnSuggestions;
}

function buildKeywordPrefixContinuationItems(prefix: string, context: SqlCompletionContext, databaseType?: DatabaseType, keywordCase?: SqlKeywordCase, driverProfile?: string, matchMode: SqlCompletionMatchMode = "fuzzy"): SqlCompletionItem[] {
  const normalizedPrefix = prefix.toLowerCase();
  return buildKeywordItems(prefix, context, databaseType, keywordCase, driverProfile, matchMode).filter((item) => {
    const normalizedLabel = item.label.toLowerCase();
    return (normalizedLabel.length > normalizedPrefix.length && normalizedLabel.startsWith(normalizedPrefix)) || (normalizedLabel === normalizedPrefix && item.label !== prefix);
  });
}

function matchesPrefix(candidate: string, prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): boolean {
  if (!prefix) return true;
  return computeMatchScore(candidate, prefix, matchMode) >= 0;
}

/**
 * Score how well `prefix` matches `candidate`.
 * Returns -1 for no match, or a positive score where higher = better match.
 *
 * Scoring tiers:
 *   Exact match:    3000 - len
 *   Initials match: 2400 + exactInitialsBonus - len
 *   Pinyin initials: 2300 + exactInitialsBonus - len  (ASCII query vs Han candidate, e.g. "zzj" → 总租金)
 *   Pinyin subsequence: 1600 - penalties - len  (ordered initials, e.g. "zj" → 总租金)
 *   Prefix match:   2000 - len
 *   Substring:      900 + boundaryBonus - len
 *   Tight fuzzy:    1500 - gapPenalty + earlyMatchBonus - len  (gaps < prefix length)
 *   Loose fuzzy:     500 + partialEarlyBonus - gapPenalty - len (gaps >= prefix length)
 */
function computeMatchScore(candidate: string, prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): number {
  if (!prefix) return 1;
  const c = candidate.toLowerCase();
  const p = prefix.toLowerCase();

  // Exact match
  if (c === p) return 3000 - c.length;

  // Prefix match
  if (c.startsWith(p)) return 2000 - c.length;

  if (matchMode === "fuzzy") {
    const initials = identifierInitials(candidate);
    if (initials && initials.startsWith(p)) {
      const exactInitialsBonus = initials === p ? 400 : 0;
      return 2400 + exactInitialsBonus - c.length;
    }
  }

  // DataGrip-style pinyin initials: an ASCII query matches the first pinyin
  // letters of Han characters — as a prefix ("zz" → 总租金) or as an ordered
  // subsequence ("zj" → 总租金, "j" → 总租金).
  if (/^[a-z0-9]+$/.test(p) && containsHan(c)) {
    const pinyinInitials = pinyinFirstLetters(c);
    if (pinyinInitials.startsWith(p)) {
      const exactInitialsBonus = pinyinInitials === p ? 300 : 0;
      return 2300 + exactInitialsBonus - c.length;
    }
    const pinyinSub = pinyinInitials.indexOf(p);
    if (pinyinSub >= 0) {
      return 1800 - pinyinSub * 20 - c.length;
    }
    const subsequence = orderedSubsequenceSpan(pinyinInitials, p);
    if (subsequence) {
      return 1600 - subsequence.first * 30 - (subsequence.span - p.length) * 10 - c.length;
    }
  }

  const substringIndex = c.indexOf(p);
  if (substringIndex >= 0) {
    const boundaryBonus = isIdentifierBoundary(candidate, substringIndex) ? 400 : Math.max(0, 180 - substringIndex * 12);
    return 900 + boundaryBonus - c.length;
  }

  if (matchMode === "contains") {
    return -1;
  }

  // Fuzzy match: chars must appear in order (allows gaps for typos/abbrevs)
  let ci = 0;
  let totalGap = 0;
  let firstMatchPos = -1;
  let boundaryBonus = 0;
  for (let pi = 0; pi < p.length; pi++) {
    const ch = p[pi];
    const nextPos = c.indexOf(ch, ci);
    if (nextPos === -1) {
      return -1;
    }
    if (firstMatchPos === -1) firstMatchPos = nextPos;
    if (isIdentifierBoundary(candidate, nextPos)) boundaryBonus += 40;
    totalGap += nextPos - ci;
    ci = nextPos + 1;
  }

  const earlyMatchBonus = Math.max(0, 700 - firstMatchPos * 35) + boundaryBonus;

  if (totalGap >= p.length) {
    // Too many gaps — low-confidence fuzzy match
    return 400 + earlyMatchBonus * 0.3 - totalGap * 20 - c.length;
  }

  const gapPenalty = totalGap * 10;
  return 1200 + earlyMatchBonus - gapPenalty - c.length;
}

function identifierWords(candidate: string): string[] {
  return candidate
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function identifierInitials(candidate: string): string {
  return identifierWords(candidate)
    .map((part) => part[0])
    .join("");
}

function isIdentifierBoundary(candidate: string, index: number): boolean {
  if (index <= 0) return true;
  const previous = candidate[index - 1] ?? "";
  const current = candidate[index] ?? "";
  return /[^A-Za-z0-9]/.test(previous) || (/[a-z0-9]/.test(previous) && /[A-Z]/.test(current));
}

function computeBoost(candidate: string, prefix: string, matchMode: SqlCompletionMatchMode = "fuzzy"): number {
  return computeMatchScore(candidate, prefix, matchMode);
}

// --- History-based ranking ---
const COMPLETION_STATS_MAX_ENTRIES = 512;
const completionStats = new Map<string, number>();

/** Record a user selection to boost future rankings. */
export function recordCompletionSelection(label: string, type: string): void {
  const key = `${type}:${label}`;
  const count = completionStats.get(key) || 0;
  completionStats.delete(key);
  completionStats.set(key, count + 1);
  while (completionStats.size > COMPLETION_STATS_MAX_ENTRIES) {
    const oldest = completionStats.keys().next().value;
    if (oldest === undefined) break;
    completionStats.delete(oldest);
  }
}

function getHistoryBoost(label: string, type: string): number {
  const count = completionStats.get(`${type}:${label}`);
  if (!count) return 0;
  // Diminishing returns: first selection gives biggest boost
  return Math.min(count * 80, 500);
}

function dedupeAndSort(items: SqlCompletionItem[], context?: SqlCompletionContext): SqlCompletionItem[] {
  const seen = new Set<string>();
  return items
    .sort((left, right) => compareCompletionItems(left, right, context))
    .filter((item) => {
      const key = `${item.type}:${item.dedupeKey ?? item.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function compareCompletionItems(left: SqlCompletionItem, right: SqlCompletionItem, context?: SqlCompletionContext): number {
  const columnsExpected = !!context && context.suggestColumns && context.referencedTables.length > 0;
  // An exact match on what the user typed has to win before the "surfaces first"
  // rule below: sequences (and variables) pin themselves to the top of the list
  // whenever no columns are expected, so on Oracle-family connections typing the
  // `sel` snippet trigger listed every `SEL*` sequence above `select *` and Tab
  // expanded a sequence instead of the snippet (#13115).
  if (!left.exactMatch !== !right.exactMatch) return left.exactMatch ? -1 : 1;
  const leftSurfacesFirst = left.type === "variable" || (!columnsExpected && left.type === "sequence");
  const rightSurfacesFirst = right.type === "variable" || (!columnsExpected && right.type === "sequence");
  if (leftSurfacesFirst !== rightSurfacesFirst) return leftSurfacesFirst ? -1 : 1;
  const leftBonus = getHistoryBoost(left.label, left.type);
  const rightBonus = getHistoryBoost(right.label, right.type);
  return right.boost + rightBonus + getTypePriorityBoost(right.type, columnsExpected) - (left.boost + leftBonus + getTypePriorityBoost(left.type, columnsExpected));
}

function getTypePriorityBoost(type: SqlCompletionItem["type"], columnsExpected = false): number {
  switch (type) {
    case "column":
      return 180;
    case "table":
      return 160;
    case "schema":
      return 120;
    case "variable":
      return 220;
    case "sequence":
      return columnsExpected ? 80 : 220;
    case "text":
      return 220;
    case "function":
      return 90;
    case "snippet":
      return 40;
    case "keyword":
      return 0;
  }
}

interface ActiveFunctionCall {
  name: string;
  activeGroup: number;
  groupText: string;
}

function findActiveFunctionCall(sqlBeforeCursor: string, truncatedPrefix = false): ActiveFunctionCall | null {
  const activeOpenParen = findActiveFunctionOpenParen(sqlBeforeCursor, truncatedPrefix);
  if (activeOpenParen == null) return null;

  const beforeActiveGroup = sqlBeforeCursor.slice(0, activeOpenParen).trimEnd();
  const ordinaryName = /([A-Za-z_][\w$]*)$/.exec(beforeActiveGroup)?.[1];
  if (ordinaryName) {
    return {
      name: ordinaryName,
      activeGroup: 0,
      groupText: sqlBeforeCursor.slice(activeOpenParen + 1),
    };
  }

  if (!beforeActiveGroup.endsWith(")")) return null;
  const firstGroupOpenParen = findMatchingOpenParen(beforeActiveGroup, beforeActiveGroup.length - 1);
  if (firstGroupOpenParen == null) return null;
  const parametricName = /([A-Za-z_][\w$]*)$/.exec(beforeActiveGroup.slice(0, firstGroupOpenParen).trimEnd())?.[1];
  if (!parametricName) return null;
  return {
    name: parametricName,
    activeGroup: 1,
    groupText: sqlBeforeCursor.slice(activeOpenParen + 1),
  };
}

function findMatchingOpenParen(text: string, closeParenIndex: number): number | null {
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  for (let index = closeParenIndex; index >= 0; index -= 1) {
    const character = text[index];
    if (character === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (character === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (inSingleQuote || inDoubleQuote) continue;
    if (character === ")") depth += 1;
    else if (character === "(") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
}

/**
 * Backward signature scans stop after this many characters: no human-authored
 * argument group is worth a longer scan, and generated SQL can embed
 * megabyte-long value lists inside a single call.
 */
const SQL_SIGNATURE_SCAN_LIMIT_CHARS = 100_000;

function findActiveFunctionOpenParen(sqlBeforeCursor: string, truncatedPrefix = false): number | null {
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  // With a truncated window the scan must not trust index 0: an "unmatched"
  // open paren sitting exactly on the window edge may have its match before
  // the window, which would fabricate a signature tooltip.
  const floorIndex = Math.max(truncatedPrefix ? 1 : 0, sqlBeforeCursor.length - SQL_SIGNATURE_SCAN_LIMIT_CHARS);

  for (let i = sqlBeforeCursor.length - 1; i >= floorIndex; i--) {
    const ch = sqlBeforeCursor[i];
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (inSingleQuote || inDoubleQuote) continue;

    if (ch === ")") {
      depth++;
    } else if (ch === "(") {
      if (depth === 0) return i;
      depth--;
    }
  }

  return null;
}

function countTopLevelCommas(text: string): number {
  let count = 0;
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (inSingleQuote || inDoubleQuote) continue;

    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) count++;
  }

  return count;
}
