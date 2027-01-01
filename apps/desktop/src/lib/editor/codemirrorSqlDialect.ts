import { styleTags, tags } from "@lezer/highlight";
import type { SQLDialect } from "@codemirror/lang-sql";
import { SQL_REGION_DOLLAR_QUOTES, SQL_REGION_IDENTIFIER_POLICIES, SQL_REGION_IDENTIFIER_SPECS, SQL_REGION_COMMENT_SPECS, SQL_REGION_STRING_POLICIES, SQL_REGION_STRING_SPECS, resolveSqlRegionCommentPolicy, type SqlRegionDialectSpec } from "./sqlRegionDialectPolicy";
import type { DatabaseType } from "@/types/database";
import { driverProfileSqlBuiltinTerms } from "@/lib/database/driverProfileExtensions";
import { withSqlParameterHighlighting } from "./codemirrorSqlParameters";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";

// In SQL, quoted identifiers (e.g. `col`, "col", [col]) represent column, table,
// and schema names — not string literals (#12122). CodeMirror's SQL grammar tags
// QuotedIdentifier as special(string) by default, which themes highlight as a
// string literal. We retag QuotedIdentifier as tags.name so all themes (both DBX
// custom/IDE themes and standard third-party themes) highlight quoted identifiers
// identically to unquoted identifiers.
const SQL_DIALECT_LANGUAGE_PROPS = [styleTags({ QuotedIdentifier: tags.name })];

export type CodeMirrorSqlDialectName = "mysql" | "postgres" | "sqlserver" | "oracle" | "clickhouse" | "soql";

export function supportsQueryEditorSqlLanguage(databaseType?: DatabaseType): boolean {
  return databaseType !== "qdrant";
}

export type CodeMirrorSqlLanguageModule = Pick<typeof import("@codemirror/lang-sql"), "Cassandra" | "MSSQL" | "MySQL" | "PLSQL" | "PostgreSQL" | "SQLite" | "SQLDialect" | "StandardSQL">;

const MYSQL_CODEMIRROR_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "doris", "starrocks", "manticoresearch", "goldendb", "gbase"]);
const POSTGRES_CODEMIRROR_DATABASE_TYPES = new Set<DatabaseType>(["postgres", "redshift", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "opengauss", "questdb"]);
const ORACLE_CODEMIRROR_DATABASE_TYPES = new Set<DatabaseType>(["oracle", "dameng", "yashandb", "oscar", "oceanbase-oracle"]);
const SQLITE_CODEMIRROR_DATABASE_TYPES = new Set<DatabaseType>(["sqlite", "rqlite", "turso", "cloudflare-d1"]);
// SQL*Plus console commands the backend executes client-side; enabled for the
// supported client families (mirrors CONSOLE_COMMAND_DATABASES in
// lib/sql/sqlStatementRanges.ts). Highlighting only — parsing and dispatch
// live in dbx-sql-core.
const SQLPLUS_CONSOLE_CODEMIRROR_DATABASE_TYPES = new Set<DatabaseType>(["oracle", "yashandb", "dameng"]);
const SQLPLUS_CONSOLE_KEYWORDS = "describe prompt show spool quit";
// Non-MySQL-wire dialects whose servers still interpret backslash escapes in string
// literals; the mysql-family types are covered by isMysql at the define() site. Mirrors
// BACKSLASH_ESCAPE_STRING_DIALECTS in lib/sql/sqlStatementRanges.ts so the editor
// tokenizer and the statement splitter agree on escape semantics per dialect.
const BACKSLASH_ESCAPE_CODEMIRROR_DATABASE_TYPES = new Set<DatabaseType>(["hive", "argo", "transwarp", "impala", "spark", "databend"]);

const CODEMIRROR_SQLITE_EXTENSION_KEYWORDS = new Set("abort analyze attach autoincrement conflict database detach exclusive fail glob ignore index indexed instead isnull notnull offset plan pragma query raise regexp reindex rename replace temp vacuum virtual".split(" "));
const STANDARD_SQL_TYPES = "array binary bit boolean char character clob date decimal double float int integer interval large national nchar nclob numeric object precision real smallint time timestamp varchar varying";

const DBX_COMMON_SQL_KEYWORDS = [
  "PIVOT",
  "UNPIVOT",
  "EXCLUDE",
  "REPLACE",
  "QUALIFY",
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
  "UNNEST",
  "LATERAL",
  "FILTER",
  "RECURSIVE",
  "SUMMARIZE",
  "MATERIALIZED",
  "PRAGMA",
  "READ_CSV",
  "READ_PARQUET",
  "READ_JSON",
  "DESCRIBE",
  "SHOW",
  "COPY",
  "EXPORT",
  "IMPORT",
].join(" ");

const POSTGRES_PLPGSQL_KEYWORDS = "PERFORM";
const POSTGRES_PLPGSQL_TYPES = "RECORD JSON JSONB";
const POSTGRES_PLPGSQL_BUILTIN = "SQLERRM TG_NAME TG_WHEN TG_LEVEL TG_OP TG_RELID TG_RELNAME TG_TABLE_NAME TG_TABLE_SCHEMA TG_NARGS TG_ARGV";
const POSTGRES_IDENTIFIER_LIKE_KEYWORDS = new Set("COMMENT COUNT DATA DAY HOUR ID KEY LEVEL MINUTE MONTH NAME OWNER PASSWORD POSITION ROLE SECOND TYPE USER VALUE YEAR".split(" "));

const DAMENG_KEYWORDS = "auto_increment identity_insert";
const DAMENG_TYPES = "bigint byte datetime image tinyint varbinary";
const DAMENG_BUILTINS = "add_days add_weeks bigdatediff dateadd datediff datepart";

// SQL Server table-valued parameters require READONLY in procedure/function declarations.
const SQLSERVER_KEYWORDS = "readonly";

// CodeMirror's MSSQL builtin list registers a few T-SQL clause words as functions:
// `set` arrives with the query hint terms, while `next`/`for` come from the
// `NEXT VALUE FOR` sequence expression being split into single words. Builtin terms are
// applied after keywords when the dialect vocabulary is built, so those entries shadow the
// reserved-keyword highlighting for statements like `UPDATE ... SET` and `SET NOCOUNT ON`.
// None of them is callable on its own, so drop them and let the keyword classification win.
const SQLSERVER_NON_FUNCTION_BUILTIN_TERMS = new Set(["set", "next", "for"]);

export function sqlServerBuiltinSyntaxTerms(builtin: string): string {
  return builtin
    .split(/\s+/)
    .filter((term) => term && !SQLSERVER_NON_FUNCTION_BUILTIN_TERMS.has(term.toLowerCase()))
    .join(" ");
}

const CLICKHOUSE_KEYWORDS = [
  "ATTACH",
  "DETACH",
  "OPTIMIZE",
  "SYSTEM",
  "KILL",
  "ENGINE",
  "PARTITION",
  "PRIMARY",
  "SAMPLE",
  "PREWHERE",
  "ARRAY",
  "GLOBAL",
  "FINAL",
  "TOTALS",
  "ROLLUP",
  "CUBE",
  "LIMIT",
  "BY",
  "INTO",
  "OUTFILE",
  "COMPRESSION",
  "FORMAT",
  "SETTINGS",
  "TTL",
  "CODEC",
  "MATERIALIZED",
  "ALIAS",
  "PROJECTION",
  "INDEX",
  "GRANULARITY",
]
  .join(" ")
  .toLowerCase();

const CLICKHOUSE_TYPES = [
  "Bool",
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
  "Float32",
  "Float64",
  "Decimal",
  "Decimal32",
  "Decimal64",
  "Decimal128",
  "Decimal256",
  "String",
  "FixedString",
  "Date",
  "Date32",
  "DateTime",
  "DateTime64",
  "Time",
  "Time64",
  "Enum8",
  "Enum16",
  "UUID",
  "IPv4",
  "IPv6",
  "Array",
  "Tuple",
  "Map",
  "Nested",
  "Nullable",
  "LowCardinality",
  "AggregateFunction",
  "SimpleAggregateFunction",
  "JSON",
  "Object",
  "Variant",
  "Dynamic",
  "Nothing",
]
  .join(" ")
  .toLowerCase();

const CLICKHOUSE_BUILTINS = ["now", "today", "toDate", "toDateTime", "toDateTime64", "toYYYYMM", "count", "sum", "avg", "min", "max", "uniq", "uniqExact", "argMin", "argMax", "groupArray", "arrayJoin", "mapKeys", "mapValues", "JSONExtract", "JSONExtractString", "mapFilter", "mapContains"]
  .join(" ")
  .toLowerCase();

// Salesforce SOQL is a distinct query language: no JOINs, no DDL/DML keywords, no
// identifier quoting, single-quoted strings only, and its own clause/operator set.
// CodeMirror's tokenizer lowercases each word before lookup (lang-sql keywords()),
// so every entry below is stored lowercase to guarantee a match. true/false/null are
// omitted on purpose — lang-sql pre-registers them as Bool/Null tokens.
const SOQL_KEYWORDS = [
  // Clauses & query structure
  "select",
  "from",
  "where",
  "and",
  "or",
  "not",
  "in",
  "like",
  "includes",
  "excludes",
  "order",
  "by",
  "group",
  "having",
  "limit",
  "offset",
  "asc",
  "desc",
  "nulls",
  "first",
  "last",
  "all",
  "distinct",
  // TYPEOF (polymorphic field selection)
  "typeof",
  "when",
  "then",
  "else",
  "end",
  // WITH clauses
  "with",
  "security_enforced",
  "user_mode",
  "system_mode",
  "fields",
  "standard",
  "custom",
  "data",
  "category",
  "using",
  "scope",
  "above",
  "below",
  "above_or_below",
  // FOR clauses (tracking / viewstat)
  "for",
  "view",
  "reference",
  "update",
  "tracking",
  "viewstat",
  // Date literals (the non-parameterized forms; :n variants highlight the stem)
  "yesterday",
  "today",
  "tomorrow",
  "last_week",
  "this_week",
  "next_week",
  "last_month",
  "this_month",
  "next_month",
  "last_90_days",
  "next_90_days",
  "last_n_days",
  "next_n_days",
  "last_quarter",
  "this_quarter",
  "next_quarter",
  "last_n_quarters",
  "next_n_quarters",
  "last_year",
  "this_year",
  "next_year",
  "last_n_years",
  "next_n_years",
  "last_fiscal_quarter",
  "this_fiscal_quarter",
  "next_fiscal_quarter",
  "last_n_fiscal_quarters",
  "next_n_fiscal_quarters",
  "last_fiscal_year",
  "this_fiscal_year",
  "next_fiscal_year",
  "last_n_fiscal_years",
  "next_n_fiscal_years",
].join(" ");

// SOQL aggregate + date/convert functions. Highlighted as builtins (callable names).
const SOQL_BUILTINS = [
  "count",
  "count_distinct",
  "sum",
  "avg",
  "min",
  "max",
  "grouping",
  "convertcurrency",
  "converttimezone",
  "tolabel",
  "format",
  "calendar_month",
  "calendar_quarter",
  "calendar_year",
  "day_in_month",
  "day_in_week",
  "day_in_year",
  "day_only",
  "fiscal_month",
  "fiscal_quarter",
  "fiscal_year",
  "hour_in_day",
  "week_in_month",
  "week_only",
  "month_in_year",
].join(" ");

// COUNT is stripped from Postgres keywords by postgresKeywordSyntaxTerms() (it's a
// valid Postgres identifier name), so it's re-added here as a builtin function instead.
const POSTGRES_BUILTINS = [
  "count",
  "coalesce",
  "nullif",
  "greatest",
  "least",
  "to_char",
  "to_date",
  "to_number",
  "to_timestamp",
  "extract",
  "date_trunc",
  "date_part",
  "now",
  "current_date",
  "current_timestamp",
  "array_agg",
  "string_agg",
  "lower",
  "upper",
  "length",
  "substring",
  "trim",
  "concat",
].join(" ");

const MYSQL_BUILTINS = ["ifnull", "date_format", "str_to_date", "date_add", "date_sub", "curdate", "curtime", "unix_timestamp", "from_unixtime", "group_concat", "concat_ws"].join(" ");

export function postgresKeywordSyntaxTerms(keywords: string): string {
  return keywords
    .split(/\s+/)
    .filter((keyword) => keyword && !POSTGRES_IDENTIFIER_LIKE_KEYWORDS.has(keyword.toUpperCase()))
    .join(" ");
}

function standardSqlKeywordSyntaxTerms(langSql: CodeMirrorSqlLanguageModule): string {
  // CodeMirror keeps StandardSQL's default vocabulary internal and exposes an
  // empty StandardSQL.spec. SQLite is its smallest public standard-SQL
  // superset, so remove SQLite-only terms to retain the standard vocabulary.
  return (langSql.SQLite.spec.keywords || "")
    .split(/\s+/)
    .filter((keyword) => keyword && !CODEMIRROR_SQLITE_EXTENSION_KEYWORDS.has(keyword))
    .join(" ");
}

export function codeMirrorBaseDialect(langSql: CodeMirrorSqlLanguageModule, dialectName: CodeMirrorSqlDialectName, databaseType?: DatabaseType): SQLDialect {
  if (databaseType) {
    if (databaseType === "kingbase") {
      if (dialectName === "oracle") return langSql.PLSQL;
      if (dialectName === "mysql") return langSql.MySQL;
      if (dialectName === "sqlserver") return langSql.MSSQL;
      return langSql.PostgreSQL;
    }
    if (databaseType === "clickhouse") return langSql.StandardSQL;
    if (MYSQL_CODEMIRROR_DATABASE_TYPES.has(databaseType)) return langSql.MySQL;
    if (POSTGRES_CODEMIRROR_DATABASE_TYPES.has(databaseType)) return langSql.PostgreSQL;
    if (ORACLE_CODEMIRROR_DATABASE_TYPES.has(databaseType)) return langSql.PLSQL;
    if (SQLITE_CODEMIRROR_DATABASE_TYPES.has(databaseType)) return langSql.SQLite;
    if (databaseType === "sqlserver") return langSql.MSSQL;
    if (databaseType === "cassandra") return langSql.Cassandra;
    if (databaseType === "jdbc" && dialectName === "sqlserver") return langSql.MSSQL;
    return langSql.StandardSQL;
  }
  if (dialectName === "clickhouse") return langSql.StandardSQL;
  if (dialectName === "oracle") return langSql.PLSQL;
  return dialectName === "postgres" ? langSql.PostgreSQL : dialectName === "sqlserver" ? langSql.MSSQL : langSql.MySQL;
}

// Kingbase keeps its physical connection type while its lexer follows the selected mode.
function sqlPolicyDatabaseType(dialectName: CodeMirrorSqlDialectName, databaseType?: DatabaseType): DatabaseType | undefined {
  if (databaseType !== "kingbase") return databaseType;
  if (dialectName === "mysql" || dialectName === "sqlserver" || dialectName === "postgres") return dialectName;
  return dialectName === "oracle" ? "gaussdb" : databaseType;
}

// Share the nesting decision between the syntax tree and custom region scanner.
function sqlCommentDialectSpec(dialectName: CodeMirrorSqlDialectName, databaseType?: DatabaseType) {
  const resolvedCommentPolicy = resolveSqlRegionCommentPolicy(databaseType, dialectName) ?? "mysql";
  return SQL_REGION_COMMENT_SPECS[resolvedCommentPolicy];
}

/** Preserve literal boundaries for regions even when highlighting parses routine bodies as SQL. */
export function sqlRegionDialectSpec(dialect: SQLDialect, dialectName: CodeMirrorSqlDialectName = "mysql", databaseType?: DatabaseType): SqlRegionDialectSpec {
  databaseType = sqlPolicyDatabaseType(dialectName, databaseType);
  const policy = databaseType ? SQL_REGION_DOLLAR_QUOTES[databaseType] : "dialect";
  const regionDollarQuotes = policy === "dialect" ? (dialectName === "postgres" || dialectName === "clickhouse" ? "tagged" : "none") : policy;
  return {
    ...dialect.spec,
    regionDollarQuotes: dialectName === "soql" ? "none" : regionDollarQuotes,
    ...(databaseType ? SQL_REGION_STRING_SPECS[SQL_REGION_STRING_POLICIES[databaseType]] : {}),
    // Generic PostgreSQL editors have no concrete database policy.
    ...(!databaseType || databaseType === "jdbc" ? { regionEscapeStrings: dialectName === "postgres" } : {}),
    ...((!databaseType || databaseType === "jdbc") && dialectName === "clickhouse" ? SQL_REGION_STRING_SPECS.clickhouse : {}),
    ...sqlCommentDialectSpec(dialectName, databaseType),
    ...(databaseType ? SQL_REGION_IDENTIFIER_SPECS[SQL_REGION_IDENTIFIER_POLICIES[databaseType]] : {}),
  };
}

export function createDbxCodeMirrorSqlDialect(langSql: CodeMirrorSqlLanguageModule, dialectName: CodeMirrorSqlDialectName = "mysql", databaseType?: DatabaseType, driverProfile?: string, parameterOptions?: SqlParameterOptions): SQLDialect {
  // SOQL is its own language, not a SQL superset: define it from a precise keyword
  // set with no identifier quoting, single-quoted strings, and backslash escapes.
  if (databaseType === "salesforce" || dialectName === "soql") {
    return langSql.SQLDialect.define({
      keywords: SOQL_KEYWORDS,
      builtin: [SOQL_BUILTINS, driverProfileSqlBuiltinTerms(driverProfile)].filter(Boolean).join(" ") || undefined,
      backslashEscapes: true,
      doubleQuotedStrings: false,
      caseInsensitiveIdentifiers: true,
      identifierQuotes: "",
      doubleDollarQuotedStrings: false,
    }).configureLanguage({
      props: SQL_DIALECT_LANGUAGE_PROPS,
    });
  }
  const baseDialect = codeMirrorBaseDialect(langSql, dialectName, databaseType);
  const isPostgres = baseDialect === langSql.PostgreSQL;
  const isMysql = baseDialect === langSql.MySQL;
  const isSqlServer = baseDialect === langSql.MSSQL;
  const isPlsql = baseDialect === langSql.PLSQL;
  const isDameng = databaseType === "dameng";
  const isClickHouse = databaseType === "clickhouse" || dialectName === "clickhouse";
  // StandardSQL.spec exposes no vocabulary, so every StandardSQL-based dialect
  // (generic JDBC, IRIS/Caché, H2, DB2, …) needs the reconstructed standard
  // keyword set — without it SELECT/WHERE/AND highlight as plain identifiers.
  const isStandardSql = isClickHouse || baseDialect === langSql.StandardSQL;
  const baseKeywords = isStandardSql ? standardSqlKeywordSyntaxTerms(langSql) : isPostgres ? postgresKeywordSyntaxTerms(baseDialect.spec.keywords || "") : baseDialect.spec.keywords || "";
  const baseTypes = isStandardSql ? STANDARD_SQL_TYPES : baseDialect.spec.types || "";
  const commonKeywords = isClickHouse ? DBX_COMMON_SQL_KEYWORDS.toLowerCase() : DBX_COMMON_SQL_KEYWORDS;
  const baseBuiltin = isSqlServer ? sqlServerBuiltinSyntaxTerms(baseDialect.spec.builtin || "") : baseDialect.spec.builtin || "";

  const policyDatabaseType = sqlPolicyDatabaseType(dialectName, databaseType);
  const commentSpec = sqlCommentDialectSpec(dialectName, policyDatabaseType);
  const identifierSpec = policyDatabaseType ? SQL_REGION_IDENTIFIER_SPECS[SQL_REGION_IDENTIFIER_POLICIES[policyDatabaseType]] : {};
  const dialect = langSql.SQLDialect.define({
    ...baseDialect.spec,
    // Use the same supported delimiters and line comments as region scanning.
    ...(identifierSpec.identifierQuotes !== undefined ? { identifierQuotes: identifierSpec.identifierQuotes } : {}),
    ...(commentSpec.hashComments !== undefined ? { hashComments: commentSpec.hashComments } : {}),
    ...(commentSpec.slashComments !== undefined ? { slashComments: commentSpec.slashComments } : {}),
    clickHouseHashComments: commentSpec.regionClickHouseHashComments ?? false,
    // The patched tokenizer defaults to nesting; flat dialects close at the first */.
    nestedBlockComments: commentSpec.regionNestedBlockComments ?? true,
    keywords: [
      baseKeywords,
      commonKeywords,
      isClickHouse ? CLICKHOUSE_KEYWORDS : "",
      isPostgres ? POSTGRES_PLPGSQL_KEYWORDS : "",
      isSqlServer ? SQLSERVER_KEYWORDS : "",
      isDameng ? DAMENG_KEYWORDS : "",
      isPlsql && databaseType && SQLPLUS_CONSOLE_CODEMIRROR_DATABASE_TYPES.has(databaseType) ? SQLPLUS_CONSOLE_KEYWORDS : "",
    ]
      .filter(Boolean)
      .join(" "),
    types: [baseTypes, isClickHouse ? CLICKHOUSE_TYPES : "", isPostgres ? POSTGRES_PLPGSQL_TYPES : "", isDameng ? DAMENG_TYPES : ""].filter(Boolean).join(" ") || undefined,
    builtin: [baseBuiltin, isClickHouse ? CLICKHOUSE_BUILTINS : "", isPostgres ? `${POSTGRES_BUILTINS} ${POSTGRES_PLPGSQL_BUILTIN}` : "", isMysql ? MYSQL_BUILTINS : "", isDameng ? DAMENG_BUILTINS : "", driverProfileSqlBuiltinTerms(driverProfile)].filter(Boolean).join(" ") || undefined,
    // T-SQL temp tables (#local / ##global) otherwise tokenize the leading
    // `#` as a parser error, breaking highlighting for the whole name. The
    // specialVar scanner natively handles the doubled prefix and already
    // covers @@variables, so # joins the same channel for SQL Server (#8267).
    ...(isSqlServer ? { specialVar: `${baseDialect.spec.specialVar ?? ""}#` } : {}),
    ...(isClickHouse
      ? {
          identifierQuotes: '"`',
          backslashEscapes: true,
          spaceAfterDashes: false,
        }
      : {}),
    ...(isMysql || (databaseType && BACKSLASH_ESCAPE_CODEMIRROR_DATABASE_TYPES.has(databaseType))
      ? {
          backslashEscapes: true,
        }
      : {}),
    ...(isPlsql ? { doubleQuotedStrings: false } : {}),
    doubleDollarQuotedStrings: false,
  }).configureLanguage({
    props: SQL_DIALECT_LANGUAGE_PROPS,
  });
  return withSqlParameterHighlighting(dialect, parameterOptions);
}
