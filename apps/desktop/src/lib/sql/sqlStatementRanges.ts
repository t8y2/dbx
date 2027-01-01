import { sqlBlockCommentEnd, sqlSupportsNestedBlockComments, sqlStartsSlashLineComment } from "./sqlBlockComments";
import type { SqlExecutionCandidate } from "@/lib/sql/sqlExecutionTarget";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { isSqlIdentifierPart } from "@/lib/sql/sqlIdentifierCharacters";
import { cursorBelongsToTrailingStatementDelimiter } from "@/lib/sql/statementDelimiter";
import { sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import { matchDollarQuoteTag, tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { splitMongoCommandRanges } from "@/lib/mongo/mongoShellCommand";
import { isRedisCommentLine } from "@/lib/redis/redisCommandTokenizer";
import { readSqlBracedParameterAt, type SqlParameterOptions } from "@/lib/sql/sqlParameters";
import { readOracleAlternativeQuoteEnd } from "@/lib/sql/sqlRisk";
import { isCouchDbDatabaseType, isElasticsearchCompatibleDatabaseType, isMeilisearchDatabaseType, isSolrDatabaseType, type DatabaseType } from "@/types/database";

/**
 * A contiguous range of SQL text expressed as document offsets plus the
 * extracted (original) substring.
 */
export interface SqlTextRange {
  from: number;
  to: number;
  sql: string;
}

export interface MysqlDelimiterCommand {
  from: number;
  to: number;
  delimiter: string;
}

export function mysqlDelimiterAt(commands: readonly MysqlDelimiterCommand[] | undefined, position: number): string {
  if (commands) {
    for (let index = commands.length - 1; index >= 0; index -= 1) {
      const command = commands[index];
      if (command.to <= position) return command.delimiter;
    }
  }
  return ";";
}

export function mysqlDelimiterPrefixAt(commands: readonly MysqlDelimiterCommand[] | undefined, position: number): string {
  const delimiter = mysqlDelimiterAt(commands, position);
  return delimiter === ";" ? "" : `DELIMITER ${delimiter}\n`;
}

const ELASTICSEARCH_REST_REQUEST = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+\S+/i;

function isHttpJsonRestDatabaseType(databaseType?: DatabaseType): boolean {
  return isElasticsearchCompatibleDatabaseType(databaseType) || isMeilisearchDatabaseType(databaseType) || isSolrDatabaseType(databaseType) || isCouchDbDatabaseType(databaseType);
}

export function elasticsearchRestRequestRanges(sql: string, databaseType?: DatabaseType): SqlTextRange[] {
  if (!isHttpJsonRestDatabaseType(databaseType)) return [];
  const requests = splitSqlStatementRanges(sql, databaseType);
  return requests.length > 0 && requests.every((request) => ELASTICSEARCH_REST_REQUEST.test(request.sql)) ? requests : [];
}

const NON_SQL_EXECUTION_TARGET_TYPES: ReadonlySet<DatabaseType> = new Set(["mongodb", "elasticsearch", "easysearch", "meilisearch", "solr", "couchdb", "qdrant", "milvus", "weaviate", "chromadb", "etcd", "zookeeper", "consul", "mq", "neo4j", "nebula", "victoriametrics", "salesforce"]);

export function supportsExecutionTargetPicker(databaseType?: DatabaseType): boolean {
  return !!databaseType && (databaseType === "redis" || isHttpJsonRestDatabaseType(databaseType) || !NON_SQL_EXECUTION_TARGET_TYPES.has(databaseType));
}

/** Remove the MySQL CLI's trailing vertical-output command before execution. */
export function stripMysqlClientDisplayCommand(sql: string): string {
  const trimmed = sql.trimEnd();
  const hasTrailingSemicolon = trimmed.endsWith(";");
  const withoutTrailingSemicolon = hasTrailingSemicolon ? trimmed.slice(0, -1).trimEnd() : trimmed;
  if (!withoutTrailingSemicolon.endsWith("\\G") && !withoutTrailingSemicolon.endsWith("\\g")) return sql;

  const markerStart = withoutTrailingSemicolon.length - 2;
  const lineStart = withoutTrailingSemicolon.lastIndexOf("\n", markerStart - 1) + 1;
  const linePrefix = withoutTrailingSemicolon.slice(lineStart, markerStart);
  if (linePrefix.includes("--") || linePrefix.includes("#")) return sql;

  const executableSql = withoutTrailingSemicolon.slice(0, markerStart).trimEnd();
  return `${executableSql}${hasTrailingSemicolon ? ";" : ""}${sql.slice(trimmed.length)}`;
}

export function hasMultipleExecutionTargets(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  if (databaseType === "redis") {
    return redisExecutableCommandCount(sql) > 1;
  }
  if (mayDeclareSqlServerVariables(sql, statementParsingDatabaseType(databaseType, parameterOptions))) {
    return executableStatementRanges(sql, databaseType, parameterOptions).length > 1;
  }
  return splitSqlStatementRanges(sql, databaseType, parameterOptions).length > 1;
}

export type SoftStatementRanges = Map<RawStatement, RawStatement[]>;

export interface RawStatement {
  /** Start offset (inclusive) of whitespace that can still target this statement. */
  hitFrom: number;
  /** Start offset (inclusive) of the statement's first non-whitespace char. */
  from: number;
  /** End offset (exclusive) — up to and excluding the terminating semicolon. */
  to: number;
  /** The statement text, sliced from the source document. */
  sql: string;
}

interface ElasticsearchRequestLine {
  from: number;
  to: number;
  text: string;
}

interface ElasticsearchRequestLineCandidate {
  lineIndex: number;
  from: number;
}

export interface ElasticsearchRestRequestTarget {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  path: string;
}

const ELASTICSEARCH_REST_REQUEST_LINE = /^\s*(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+\S+/i;

function leadingElasticsearchPreambleEnd(value: string): number {
  let offset = 0;
  while (offset < value.length) {
    while (offset < value.length && /\s/.test(value[offset] ?? "")) offset += 1;
    if (offset >= value.length) return offset;

    if (value[offset] === "#" || value.startsWith("//", offset)) {
      const newline = value.indexOf("\n", offset);
      offset = newline < 0 ? value.length : newline + 1;
      continue;
    }

    if (value.startsWith("/*", offset)) {
      const close = value.indexOf("*/", offset + 2);
      offset = close < 0 ? value.length : close + 2;
      continue;
    }

    break;
  }
  return offset;
}

export function stripLeadingElasticsearchComments(value: string): string {
  return value.slice(leadingElasticsearchPreambleEnd(value)).trimStart();
}

function isElasticsearchRequestPreamble(value: string): boolean {
  return leadingElasticsearchPreambleEnd(value) === value.length;
}

function elasticsearchRequestLines(sql: string): ElasticsearchRequestLine[] {
  const lines: ElasticsearchRequestLine[] = [];
  let from = 0;
  while (from <= sql.length) {
    const newline = sql.indexOf("\n", from);
    const to = newline >= 0 ? newline : sql.length;
    lines.push({ from, to, text: sql.slice(from, to) });
    if (newline < 0) break;
    from = newline + 1;
  }
  return lines;
}

function elasticsearchRequestLineCandidates(lines: ElasticsearchRequestLine[]): ElasticsearchRequestLineCandidate[] {
  const candidates: ElasticsearchRequestLineCandidate[] = [];
  let inBlockComment = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    let offset = 0;

    while (offset < line.text.length) {
      if (inBlockComment) {
        const close = line.text.indexOf("*/", offset);
        if (close < 0) break;
        inBlockComment = false;
        offset = close + 2;
        continue;
      }

      while (offset < line.text.length && /\s/.test(line.text[offset] ?? "")) offset += 1;
      if (offset >= line.text.length) break;
      if (line.text.startsWith("/*", offset)) {
        inBlockComment = true;
        offset += 2;
        continue;
      }
      if (line.text[offset] === "#" || line.text.startsWith("//", offset)) break;
      if (ELASTICSEARCH_REST_REQUEST_LINE.test(line.text.slice(offset))) {
        candidates.push({ lineIndex, from: line.from + offset });
      }
      break;
    }
  }

  return candidates;
}

export function parseElasticsearchRestRequestTarget(value: string): ElasticsearchRestRequestTarget | null {
  const requestLine = stripLeadingElasticsearchComments(value).split("\n", 1)[0]?.trim() ?? "";
  const match = requestLine.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\S+)/i);
  if (!match) return null;
  return {
    method: match[1].toUpperCase() as ElasticsearchRestRequestTarget["method"],
    path: match[2].startsWith("/") ? match[2] : `/${match[2]}`,
  };
}

export function isElasticsearchRestRequestText(value: string): boolean {
  return parseElasticsearchRestRequestTarget(value) !== null;
}

function splitElasticsearchRestRequestRanges(sql: string): RawStatement[] | undefined {
  const lines = elasticsearchRequestLines(sql);
  const candidates = elasticsearchRequestLineCandidates(lines);
  const firstRequestIndex = candidates.findIndex((candidate) => isElasticsearchRequestPreamble(sql.slice(0, candidate.from)));
  if (firstRequestIndex < 0) return undefined;
  const requests = candidates.slice(firstRequestIndex);

  const hitFroms = requests.map((request, requestIndex) => {
    const previousRequestLine = requestIndex > 0 ? requests[requestIndex - 1].lineIndex : -1;
    let hitFrom = request.from;
    for (let preambleLine = previousRequestLine + 1; preambleLine < request.lineIndex; preambleLine += 1) {
      const candidateFrom = lines[preambleLine].from;
      if (isElasticsearchRequestPreamble(sql.slice(candidateFrom, request.from))) {
        hitFrom = candidateFrom;
        break;
      }
    }
    return hitFrom;
  });

  return requests.map((request, requestIndex) => {
    const from = request.from;
    const rawTo = requestIndex + 1 < requests.length ? hitFroms[requestIndex + 1] : sql.length;
    const to = trimRangeEnd(sql, from, rawTo);
    return {
      hitFrom: hitFroms[requestIndex],
      from,
      to,
      sql: sql.slice(from, to),
    };
  });
}

type QuoteState = "none" | "single" | "double" | "backtick" | "bracket" | "dollar";

function usesBracketIdentifierQuotes(databaseType?: DatabaseType): boolean {
  // IRIS uses `[` as its Contains operator, with no matching `]`.
  return databaseType !== "doris" && databaseType !== "starrocks" && databaseType !== "iris";
}

const COMMON_SOFT_STATEMENT_START_KEYWORDS = [
  "SELECT",
  "WITH",
  "CREATE",
  "ALTER",
  "DROP",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "REPLACE",
  "TRUNCATE",
  "GRANT",
  "REVOKE",
  "COMMENT",
  "EXPLAIN",
  "SHOW",
  "DESCRIBE",
  "DESC",
  "USE",
  "SET",
  "CALL",
  "EXEC",
  "EXECUTE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "DECLARE",
  "ANALYZE",
  "VACUUM",
  "PRAGMA",
  "REFRESH",
  "COPY",
] as const;

const SOFT_STATEMENT_FUNCTION_KEYWORDS = new Set(["REPLACE", "TRUNCATE"]);

const DATABASE_SOFT_STATEMENT_KEYWORDS: Partial<Record<DatabaseType, readonly string[]>> = {
  mysql: ["HANDLER", "LOAD", "OPTIMIZE", "REPAIR"],
  postgres: ["DO", "LISTEN", "NOTIFY", "UNLISTEN"],
  sqlite: ["ATTACH", "DETACH", "REINDEX"],
  duckdb: ["ATTACH", "DETACH", "EXPORT", "IMPORT", "INSTALL", "LOAD"],
  clickhouse: ["ATTACH", "CHECK", "DETACH", "EXCHANGE", "KILL", "OPTIMIZE", "SYSTEM"],
  // IF/WHILE are line-oriented control-flow guards: their body is the following
  // statement, so the guard line has to be able to open its own range (#15717).
  sqlserver: ["BACKUP", "DBCC", "DENY", "IF", "KILL", "RESTORE", "WHILE"],
  saphana: ["DO"],
  oracle: ["FLASHBACK", "LOCK", "PURGE"],
  dameng: ["FLASHBACK", "LOCK", "PURGE"],
  gaussdb: ["DO", "LOCK"],
  "oceanbase-oracle": ["FLASHBACK", "LOCK", "PURGE"],
  firebird: ["RECREATE"],
  redis: [],
  mongodb: [],
  elasticsearch: [],
  easysearch: [],
  solr: [],
  couchdb: [],
  qdrant: [],
  milvus: [],
  weaviate: [],
  chromadb: [],
  mq: [],
  etcd: [],
  zookeeper: [],
};

const WITH_MAIN_STATEMENT_KEYWORDS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE"]);
const EXPLAIN_STATEMENT_KEYWORDS = new Set(["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE", "CREATE", "ALTER", "DROP", "VALUES", "EXECUTE"]);
const EXPLAIN_OPTION_KEYWORDS = new Set([
  "ANALYZE",
  "ANALYSE",
  "VERBOSE",
  "COSTS",
  "BUFFERS",
  "TIMING",
  "SUMMARY",
  "FORMAT",
  "SETTINGS",
  "GENERIC_PLAN",
  "WAL",
  "MEMORY",
  "SERIALIZE",
  "TEXT",
  "XML",
  "JSON",
  "YAML",
  "TREE",
  "TRADITIONAL",
  "EXTENDED",
  "PARTITIONS",
  "QUERY",
  "PLAN",
  "FOR",
  "SET",
  "STATEMENT_ID",
  "INTO",
  "AST",
  "SYNTAX",
  "PIPELINE",
  "ESTIMATE",
  "TABLE",
  "OVERRIDE",
  "TRUE",
  "FALSE",
  "ON",
  "OFF",
]);
const CREATE_BODY_KEYWORDS = new Set(["SELECT", "WITH", "BEGIN", "DECLARE"]);
const STARROCKS_CREATE_MATERIALIZED_VIEW_REFRESH_MODIFIERS = new Set(["ASYNC", "MANUAL", "SCHEDULE", "DEFERRED", "IMMEDIATE"]);
const INSERT_BODY_KEYWORDS = new Set(["SELECT", "WITH"]);
const ALTER_BODY_KEYWORDS = new Set(["ADD", "ALTER", "COMMENT", "DROP", "MODIFY", "RENAME", "SET"]);
const CLICKHOUSE_ALTER_TABLE_HEADER = /^ALTER\s+TABLE\s+(?:(?:[A-Za-z_][\w$]*|`(?:``|[^`])+`|"(?:""|[^"])+")\s*\.\s*)?(?:[A-Za-z_][\w$]*|`(?:``|[^`])+`|"(?:""|[^"])+")(?:\s+ON\s+CLUSTER\s+(?:[A-Za-z_][\w$]*|`(?:``|[^`])+`|"(?:""|[^"])+"|'(?:''|[^'])+'))?\s*$/i;
const SET_OPERATION_KEYWORDS = new Set(["UNION", "INTERSECT", "EXCEPT", "MINUS"]);
const SET_OPERATION_MODIFIER_KEYWORDS = new Set(["ALL", "DISTINCT"]);
// Mirrors the backend list in dbx-core/src/sql.rs is_oracle_like_database — keep both
// in sync. ArgoDB (Transwarp Hive/Inceptor fork) ships a PL/SQL-compatible procedure
// language (`CREATE [OR REPLACE] PROCEDURE ... IS BEGIN ... END;`), so its statement
// ranges must stay whole instead of splitting at every body semicolon.
const ORACLE_LIKE_PL_SQL_DATABASES: ReadonlySet<DatabaseType> = new Set(["oracle", "dameng", "gaussdb", "yashandb", "oscar", "oceanbase-oracle", "xugu", "argo", "transwarp"]);
// Mirrors line_console_family in dbx-sql (dbx-sql-core/src/sql.rs)
// — keep both in sync. SQL*Plus/yasql and DM8 disql commands are
// line-terminated and execute client-side.
const CONSOLE_COMMAND_DATABASES: ReadonlySet<DatabaseType> = new Set(["oracle", "yashandb", "dameng"]);
// Console verbs the backend recognizes (dbx-sql-core/src/console_command.rs),
// including the ones it only acknowledges-and-skips. A word outside this set
// never starts a console line, so ordinary SQL is unaffected.
const CONSOLE_COMMAND_VERBS = new Set([
  "DESC",
  "DESCR",
  "DESCRIBE",
  "EXEC",
  "EXECUTE",
  "SHO",
  "SHOW",
  "PRO",
  "PROMPT",
  "SET",
  "EXIT",
  "QUIT",
  "RUN",
  "APPEND",
  "ARCHIVE",
  "BREAK",
  "BTITLE",
  "CHANGE",
  "CLEAR",
  "COLUMN",
  "COMPUTE",
  "CONNECT",
  "DEFINE",
  "DEL",
  "DISCONNECT",
  "EDIT",
  "HOST",
  "INPUT",
  "LIST",
  "PASSWORD",
  "PAUSE",
  "PRINT",
  "RECOVER",
  "REMARK",
  "SHUTDOWN",
  "SPOOL",
  "START",
  "STARTUP",
  "STORE",
  "TTITLE",
  "UNDEFINE",
  "VARIABLE",
  "WHENEVER",
  "XQUERY",
]);
// `SET TRANSACTION|ROLE|CONSTRAINT[S]` is server SQL, not a console command.
const CONSOLE_SET_SERVER_SQL_FOLLOWERS = new Set(["TRANSACTION", "ROLE", "CONSTRAINT", "CONSTRAINTS"]);
// Disql client options only; every other SET stays native DM8 SQL.
const DISQL_SET_CLIENT_OPTIONS = new Set([
  "ANSWER",
  "APPINFO",
  "ARRAY",
  "ARRAYSIZE",
  "AUTOCOMMIT",
  "AUTOPRINT",
  "AUTORECOVERY",
  "AUTOTRACE",
  "BLOCKTERMINATOR",
  "BTITLE",
  "BUFFER",
  "CMDSEP",
  "COLSEP",
  "COMPATIBILITY",
  "CONCAT",
  "COPYCOMMIT",
  "COPYTYPECHECK",
  "DEFINE",
  "DESCRIBE",
  "ECHO",
  "EDITFILE",
  "EMBEDDED",
  "ESCAPE",
  "FEEDBACK",
  "FLAGGER",
  "FLUSH",
  "HEADING",
  "HEADSEP",
  "LINESIZE",
  "LOBOFFSET",
  "LONG",
  "LONGCHUNKSIZE",
  "MARKUP",
  "NEWPAGE",
  "NULL",
  "NUMFORMAT",
  "NUMWIDTH",
  "PAGESIZE",
  "PAUSE",
  "RECSEP",
  "RECSEPCHAR",
  "SERVEROUTPUT",
  "SHIFTINOUT",
  "SHOWMODE",
  "SILENT",
  "SPOOL",
  "SQLBLANKLINES",
  "SQLCASE",
  "SQLCODE",
  "SQLCONTINUE",
  "SQLNUMBER",
  "SQLPREFIX",
  "SQLPROMPT",
  "SQLTERMINATOR",
  "SUFFIX",
  "TAB",
  "TERMOUT",
  "TIME",
  "TIMING",
  "TRIMOUT",
  "TRIMSPOOL",
  "UNDERLINE",
  "VERIFY",
  "WRAP",
]);

export function isConsoleCommandDatabaseType(databaseType?: DatabaseType): boolean {
  return !!databaseType && CONSOLE_COMMAND_DATABASES.has(databaseType);
}

// Mirrors supports_psql_control_commands in dbx-sql — keep both in sync.
// psql console commands the backend executes client-side (`\d`, `\dt`).
const PSQL_CONSOLE_DATABASES: ReadonlySet<DatabaseType> = new Set(["postgres", "opengauss", "gaussdb"]);

/**
 * Whether the line starting at `index` is an executable psql console command
 * (`\d [object]`, `\dt [pattern]`), mirroring the backend splitter. Other
 * backslash commands (including ignorable controls like `\timing`) are left
 * to the backend's existing handling.
 */
function startsPsqlConsoleCommandLine(sql: string, index: number): boolean {
  const lineEnd = findLineEnd(sql, index);
  const line = sql.slice(index, lineEnd).trim();
  return /^\\d\+?(?:\s|$)/.test(line) || /^\\dt\+?(?:\s|$)/.test(line);
}

/**
 * psql control lines the backend preprocessor blanks ( `\echo`, `\timing`,
 * `\set ON_ERROR_STOP/VERBOSITY`). Skipping them here keeps statement ranges
 * in sync with the backend, which ignores them before splitting.
 */
function isIgnorablePsqlControlLine(sql: string, index: number): boolean {
  const lineEnd = findLineEnd(sql, index);
  const line = sql.slice(index, lineEnd).trim();
  return /^\\echo\b/.test(line) || /^\\timing\b/.test(line) || /^\\set\s+(ON_ERROR_STOP|VERBOSITY)\b/i.test(line);
}

/**
 * Whether the line starting at `index` is a SQL*Plus console command line
 * (verb-first, line-terminated). Mirrors the backend splitter: the verb must
 * be followed by whitespace, `;` or end of line (`EXEC(` stays SQL), and no
 * executable statement may be pending from previous lines.
 */
function startsConsoleCommandLine(sql: string, index: number, databaseType?: DatabaseType): boolean {
  const lineEnd = findLineEnd(sql, index);
  const line = sql.slice(index, lineEnd).trim();
  if (!line) return false;
  // `@script.sql` is START shorthand.
  if (line.startsWith("@") && line.length > 1) return true;
  const word = /^[^\s(;]+/.exec(line)?.[0] ?? "";
  if (!CONSOLE_COMMAND_VERBS.has(word.toUpperCase())) return false;
  const after = line[word.length];
  if (after !== undefined && after !== ";" && !/\s/.test(after)) return false;
  // `prompt;` is ordinary SQL, matching the Oracle-mode PROMPT directive rule.
  if (word.toUpperCase() === "PROMPT" && after === ";") return false;
  if (word.toUpperCase() === "SET") {
    const follower = /^[^\s(;]+/.exec(line.slice(word.length).trimStart())?.[0]?.toUpperCase() ?? "";
    if (CONSOLE_SET_SERVER_SQL_FOLLOWERS.has(follower)) return false;
    if (databaseType === "dameng" && !DISQL_SET_CLIENT_OPTIONS.has(follower)) return false;
    if (databaseType === "dameng" && follower === "TIME" && !/^TIME\s+(?:ON|OFF)(?:\s|$)/i.test(line.slice(word.length).trimStart().replace(/;\s*$/, ""))) return false;
  }
  return true;
}

export function isConsoleCommandLine(line: string, databaseType?: DatabaseType): boolean {
  const text = line.trim();
  if (!text || text.includes("\n")) return false;
  return isConsoleCommandDatabaseType(databaseType) ? startsConsoleCommandLine(text, 0, databaseType) : !!databaseType && PSQL_CONSOLE_DATABASES.has(databaseType) && startsPsqlConsoleCommandLine(text, 0);
}

const MYSQL_ROUTINE_BLOCK_DATABASES: ReadonlySet<DatabaseType> = new Set(["mysql", "doris", "starrocks", "manticoresearch", "goldendb"]);
// PostgreSQL/openGauss are also the connection types users pick for GaussDB/openGauss instances
// running in Oracle (A) compatibility mode, where a routine body is written in Oracle style
// (`CREATE PROCEDURE p AS DECLARE ... BEGIN ... END;`) and closed by a standalone `/` line.
// Mirrors SqlDialectProfile::postgres_family in dbx-sql — keep both in sync.
const POSTGRES_FAMILY_DATABASES: ReadonlySet<DatabaseType> = new Set(["postgres", "opengauss"]);
// Backslash escaping inside '...'/"..." strings is a MySQL-family extension; in standard SQL '\'
// is a complete one-char string and quotes are escaped by doubling (''). Treating backslash as an
// escape unconditionally makes ESCAPE '\' swallow its closing quote and the following statement
// boundary, so the next statement loses its run button (#8189). Gate it by dialect, matching the
// tokenizer/completion side.
export const BACKSLASH_ESCAPE_STRING_DIALECTS: ReadonlySet<DatabaseType> = new Set(["mysql", "doris", "starrocks", "clickhouse", "hive", "argo", "transwarp", "impala", "spark", "databend"]);
function allowsBackslashStringEscape(databaseType?: DatabaseType): boolean {
  return !!databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(databaseType);
}
const POSTGRES_ESCAPE_STRING_DIALECTS: ReadonlySet<DatabaseType> = new Set(["postgres", "opengauss", "gaussdb", "vastbase", "kingbase", "highgo", "uxdb", "kwdb", "duckdb"]);
function startsPostgresEscapeString(sql: string, quoteIndex: number, databaseType?: DatabaseType): boolean {
  if (!databaseType || !POSTGRES_ESCAPE_STRING_DIALECTS.has(databaseType)) return false;
  const prefixIndex = quoteIndex - 1;
  if (sql[prefixIndex] !== "E" && sql[prefixIndex] !== "e") return false;
  const beforePrefix = sql[prefixIndex - 1];
  return beforePrefix === undefined || !/[A-Za-z0-9_$]/.test(beforePrefix);
}
const MYSQL_CREATE_TABLE_OPTION_DATABASES: ReadonlySet<DatabaseType> = new Set(["mysql", "doris", "starrocks", "manticoresearch", "goldendb", "gbase"]);
const MYSQL_ROUTINE_OBJECT_TYPES = new Set(["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"]);
const MYSQL_NON_ROUTINE_CREATE_TYPES = new Set(["DATABASE", "INDEX", "LOGFILE", "ROLE", "SCHEMA", "SERVER", "SPATIAL", "TABLE", "TEMPORARY", "UNIQUE", "USER", "VIEW"]);
const MYSQL_CONTROL_BLOCK_SUFFIXES = new Set(["IF", "LOOP", "CASE", "REPEAT", "WHILE"]);
const ORACLE_PL_SQL_BLOCK_STARTERS = new Set(["DECLARE", "BEGIN"]);
// Plain CREATE TYPE ... AS OBJECT (...); ends with ");" and is not a PL/SQL block.
// Only PACKAGE (spec), PACKAGE/TYPE BODY, and routine/trigger objects are PL/SQL blocks.
const ORACLE_PL_SQL_CREATE_OBJECT_TYPES = new Set(["FUNCTION", "PROCEDURE", "TRIGGER", "PACKAGE"]);
const ORACLE_PL_SQL_TERMINATORS = new Set(["IF", "LOOP", "CASE"]);
// The main query that follows Oracle's `WITH [FUNCTION|PROCEDURE ... END;]` inline PL/SQL
// declaration section. Only a top-level `;` once one of these starts is the statement terminator.
const ORACLE_WITH_FUNCTION_MAIN_QUERY_KEYWORDS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "WITH"]);
const SAP_HANA_SCRIPT_BLOCK_TERMINATORS = new Set(["IF", "FOR", "WHILE"]);

/**
 * XML/HTML character references (`&lt;`, `&gt;`, `&amp;`, `&quot;`, `&apos;`,
 * `&#39;`, `&#x27;`) end with `;`. MyBatis XML writes comparison operators
 * this way (`&gt;= #{param}`), so that `;` must not be read as a statement
 * terminator — otherwise one query is split into fragments, its run buttons
 * multiply, and parameters in later fragments vanish (#11699). Only the five
 * predefined XML names plus numeric references are recognized, so a plain
 * bitwise `a&b;` still splits at its real terminator.
 */
const XML_ENTITY_REFERENCE_NAMES = new Set(["lt", "gt", "amp", "quot", "apos"]);

function isXmlEntityReferenceSemicolon(sql: string, semicolonIndex: number): boolean {
  let start = semicolonIndex;
  while (start > 0 && isAsciiAlphanumeric(sql[start - 1] ?? "")) start -= 1;
  if (start > 0 && sql[start - 1] === "#") start -= 1;
  if (start === 0 || sql[start - 1] !== "&") return false;
  const name = sql.slice(start, semicolonIndex);
  if (name.startsWith("#")) return /^#(?:[xX][0-9A-Fa-f]+|[0-9]+)$/.test(name);
  return XML_ENTITY_REFERENCE_NAMES.has(name);
}

function isAsciiAlphanumeric(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9");
}

type SqlLineCommentOptions = SqlParameterOptions & {
  hashLineComments?: boolean;
  dashCommentAt?: (input: string, index: number) => boolean;
};

/**
 * Parse the SQL document into top-level statement ranges delimited by `;`.
 *
 * Delimiters inside string literals, double/backtick/bracket quoted
 * identifiers, dollar-quoted bodies (Postgres), line comments (`--`, `#`) and
 * block comments are ignored, mirroring the backend splitter in
 * `dbx-core/src/sql.rs`. Ranges are returned as `[from, to)` offsets covering
 * only the statement text (the trailing semicolon and inter-statement
 * whitespace are excluded so editor highlights stay tight).
 */
type SqlStatementRangeOptions = SqlLineCommentOptions & {
  dollarQuoteTagAt?: typeof matchDollarQuoteTag;
  backslashEscapes?: boolean;
  bracketIdentifiers?: boolean;
};

export function splitSqlStatementRanges(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlStatementRangeOptions, mysqlDelimiterCommands?: MysqlDelimiterCommand[]): RawStatement[] {
  return scanSqlStatementRanges(sql, databaseType, parameterOptions, mysqlDelimiterCommands).statements;
}

/** Interactive input must end outside quotes/comments/blocks at a client delimiter. */
export function isSqlInputComplete(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlStatementRangeOptions): boolean {
  return scanSqlStatementRanges(sql, databaseType, parameterOptions).complete;
}

function scanSqlStatementRanges(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlStatementRangeOptions, mysqlDelimiterCommands?: MysqlDelimiterCommand[]): { statements: RawStatement[]; complete: boolean } {
  databaseType = statementParsingDatabaseType(databaseType, parameterOptions);
  if (isHttpJsonRestDatabaseType(databaseType)) {
    const requests = splitElasticsearchRestRequestRanges(sql);
    if (requests) return { statements: requests, complete: requests.length > 0 };
  }

  const statements: RawStatement[] = [];
  const len = sql.length;
  const supportsDelimiterCommands = databaseType === "mysql";
  const backslashEscapes = parameterOptions?.backslashEscapes ?? allowsBackslashStringEscape(databaseType);

  let statementStart = -1;
  let statementEnd = -1;
  let statementHitStart = 0;
  let pendingHintStart = -1;
  let pendingMysqlDirectiveStart = -1;
  let pendingMysqlDirectiveLineEnd = -1;
  let customDelimiter: string | null = null;
  let state: QuoteState = "none";
  let singleQuoteBackslashEscapes = false;
  let dollarTag = "";
  let postgresDollarQuotedRoutine = false;
  let sqlServerModuleBatch = false;
  let oraclePlSqlStatementEnd: number | null | undefined;
  let unterminatedBlockComment = false;
  let awaitingSlash = false;
  let i = 0;

  // Incremental cache for the MySQL routine-block check below: without it, every
  // semicolon inside a CREATE PROCEDURE/FUNCTION/TRIGGER body (which, unlike a
  // DELIMITER-wrapped body, still contains ordinary internal semicolons) would
  // re-tokenize the whole prefix back to statementStart from scratch, and re-walk
  // the whole BEGIN/CASE/END nesting from scratch, turning a single edit to an
  // N-statement routine body into O(N^2) work (see mysqlRoutineBlockCompleteness).
  let mysqlRoutineScan: {
    from: number;
    scannedTo: number;
    lexState: MysqlRoutineLexState;
    blockDepth: number;
    tokens: MysqlRoutineToken[];
    completeness: MysqlRoutineBlockCompleteness;
  } | null = null;
  const mysqlRoutineTokensUpTo = (to: number): MysqlRoutineToken[] => {
    if (!mysqlRoutineScan || mysqlRoutineScan.from !== statementStart) {
      mysqlRoutineScan = { from: statementStart, scannedTo: statementStart, lexState: "none", blockDepth: 0, tokens: [], completeness: newMysqlRoutineBlockCompleteness() };
    }
    if (to > mysqlRoutineScan.scannedTo) {
      const { tokens: newTokens, endState, blockDepth } = mysqlRoutineTokens(sql, parameterOptions, mysqlRoutineScan.scannedTo, to, mysqlRoutineScan.lexState, databaseType, mysqlRoutineScan.blockDepth);
      mysqlRoutineScan.tokens.push(...newTokens);
      mysqlRoutineScan.lexState = endState;
      mysqlRoutineScan.blockDepth = blockDepth;
      mysqlRoutineScan.scannedTo = to;
    }
    return mysqlRoutineScan.tokens;
  };
  const mysqlRoutineBlockIsCompleteUpTo = (to: number): boolean => {
    const tokens = mysqlRoutineTokensUpTo(to);
    return advanceMysqlRoutineBlockCompleteness(mysqlRoutineScan!.completeness, tokens);
  };

  // Incremental cache for the DB2 routine-block check below: without it, every
  // semicolon inside a CREATE PROCEDURE/FUNCTION/TRIGGER body would re-tokenize the
  // whole prefix back to statementStart from scratch, and re-walk the whole
  // BEGIN/CASE/IF/LOOP/WHILE nesting from scratch, turning a single edit to an
  // N-statement routine body into O(N^2) work (see advanceDb2RoutineBlockCompleteness).
  let db2RoutineScan: {
    from: number;
    scannedTo: number;
    lexState: Db2RoutineLexState;
    tokens: Db2RoutineToken[];
    completeness: Db2RoutineBlockCompleteness;
  } | null = null;
  const db2RoutineTokensUpTo = (to: number): Db2RoutineToken[] => {
    if (!db2RoutineScan || db2RoutineScan.from !== statementStart) {
      db2RoutineScan = { from: statementStart, scannedTo: statementStart, lexState: "none", tokens: [], completeness: newDb2RoutineBlockCompleteness() };
    }
    if (to > db2RoutineScan.scannedTo) {
      const { tokens: newTokens, endState } = db2RoutineTokens(sql, db2RoutineScan.scannedTo, to, db2RoutineScan.lexState);
      db2RoutineScan.tokens.push(...newTokens);
      db2RoutineScan.lexState = endState;
      db2RoutineScan.scannedTo = to;
    }
    return db2RoutineScan.tokens;
  };
  const db2RoutineBlockIsCompleteUpTo = (to: number): boolean => {
    const tokens = db2RoutineTokensUpTo(to);
    return advanceDb2RoutineBlockCompleteness(db2RoutineScan!.completeness, tokens, sql);
  };
  // `startsWithDb2RoutineBlock` inspects only the statement's opening words plus the
  // presence of a `BEGIN`, so its verdict cannot change while the statement grows:
  // the first `;` decides and later `;` of the same statement reuse it.
  let db2RoutineBlockStart: { from: number; value: boolean } | null = null;
  const db2RoutineBlockStartsUpTo = (to: number): boolean => {
    if (!db2RoutineBlockStart || db2RoutineBlockStart.from !== statementStart) {
      db2RoutineBlockStart = { from: statementStart, value: startsWithDb2RoutineBlock(sql.slice(statementStart, to)) };
    }
    return db2RoutineBlockStart.value;
  };

  const isWhitespace = (ch: string) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
  const markContent = (pos: number) => {
    if (statementStart === -1) {
      // TDSQL accepts arbitrary leading block directives on the SQL line. The
      // exact /*proxy*/ directive also keeps its historical multiline support.
      const directiveStart = pendingMysqlDirectiveStart !== -1 && (sql.startsWith("/*proxy*/", pendingMysqlDirectiveStart) || pos < pendingMysqlDirectiveLineEnd) ? pendingMysqlDirectiveStart : -1;
      statementStart = directiveStart !== -1 ? directiveStart : pendingHintStart === -1 ? pos : pendingHintStart;
      sqlServerModuleBatch = databaseType === "sqlserver" && startsWithSqlServerModuleDdl(sql, pos, parameterOptions);
      if (sqlServerModuleBatch) {
        // SQL Server stores the module's leading comments in its definition.
        statementStart = statementHitStart;
        while (isWhitespace(sql[statementStart])) statementStart += 1;
      }
      pendingHintStart = -1;
      pendingMysqlDirectiveStart = -1;
      pendingMysqlDirectiveLineEnd = -1;
    }
    statementEnd = pos + 1;
  };

  const flush = (to = statementEnd) => {
    if (statementStart === -1) {
      statementEnd = -1;
      pendingHintStart = -1;
      pendingMysqlDirectiveStart = -1;
      pendingMysqlDirectiveLineEnd = -1;
      postgresDollarQuotedRoutine = false;
      sqlServerModuleBatch = false;
      oraclePlSqlStatementEnd = undefined;
      return;
    }
    const trimmedTo = trimRangeEnd(sql, statementStart, to);
    if (trimmedTo > statementStart) {
      statements.push({ hitFrom: statementHitStart, from: statementStart, to: trimmedTo, sql: sql.slice(statementStart, trimmedTo) });
    }
    statementStart = -1;
    statementEnd = -1;
    pendingHintStart = -1;
    pendingMysqlDirectiveStart = -1;
    pendingMysqlDirectiveLineEnd = -1;
    postgresDollarQuotedRoutine = false;
    sqlServerModuleBatch = false;
    oraclePlSqlStatementEnd = undefined;
    mysqlRoutineScan = null;
    db2RoutineScan = null;
    db2RoutineBlockStart = null;
  };

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (state === "dollar") {
      // Inside a Postgres dollar-quoted body; look for the closing $tag$.
      if (ch === "$") {
        const closingTag = `$${dollarTag}$`;
        if (sql.startsWith(closingTag, i)) {
          markContent(i);
          for (let k = 0; k < closingTag.length; k += 1) {
            markContent(i + k);
          }
          i += closingTag.length;
          state = "none";
          dollarTag = "";
          continue;
        }
      }
      markContent(i);
      i += 1;
      continue;
    }

    if (state === "single") {
      markContent(i);
      // Only MySQL-family dialects treat backslash as an escape inside '...' (see
      // BACKSLASH_ESCAPE_STRING_DIALECTS); in standard SQL '\' is a literal char and must not
      // consume the next char, otherwise the closing quote is swallowed (#8189).
      if (ch === "\\" && next && singleQuoteBackslashEscapes) {
        i += 2;
        continue;
      }
      if (ch === "'") {
        // Doubled single quote '' is an escaped quote, not a terminator.
        if (next === "'") {
          i += 2;
          continue;
        }
        state = "none";
        singleQuoteBackslashEscapes = false;
      }
      i += 1;
      continue;
    }

    if (state === "double") {
      markContent(i);
      if (parameterOptions?.backslashEscapes && ch === "\\" && next) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "backtick") {
      markContent(i);
      if (ch === "`") {
        if (next === "`") {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "bracket") {
      markContent(i);
      if (ch === "]") {
        if (databaseType === "sqlserver" && next === "]") {
          markContent(i + 1);
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    // state === "none"
    // SQL*Plus console command lines (Oracle, YashanDB) are line-terminated:
    // cut them here, before `;`/quote interpretation, so their text stays one
    // statement — mirroring the backend splitter. Only at a line start with no
    // pending statement (a console verb never continues an unterminated SQL
    // statement).
    if (isConsoleCommandDatabaseType(databaseType) && statementStart === -1 && isAtLineStart(sql, i) && startsConsoleCommandLine(sql, i, databaseType)) {
      // Non-console input treats SQL*Plus PROMPT lines as script display
      // directives (skipped below); the command console executes them as
      // client commands that produce output.
      if (parameterOptions?.consoleCommands || !isOraclePromptDirectiveLine(sql, i)) {
        const lineEnd = findLineEnd(sql, i);
        let consoleFrom = i;
        while (consoleFrom < lineEnd && isWhitespace(sql[consoleFrom])) consoleFrom += 1;
        let consoleTo = lineEnd;
        while (consoleTo > consoleFrom && isWhitespace(sql[consoleTo - 1])) consoleTo -= 1;
        if (consoleTo > consoleFrom) {
          statements.push({ hitFrom: consoleFrom, from: consoleFrom, to: consoleTo, sql: sql.slice(consoleFrom, consoleTo) });
        }
        i = nextLineStart(sql, lineEnd);
        statementHitStart = i;
        continue;
      }
    }
    // Ignorable psql control lines are blanked by the backend preprocessor;
    // skip them here so the pending statement does not absorb them.
    if (!!databaseType && PSQL_CONSOLE_DATABASES.has(databaseType) && statementStart === -1 && isAtLineStart(sql, i) && isIgnorablePsqlControlLine(sql, i)) {
      const lineEnd = findLineEnd(sql, i);
      i = nextLineStart(sql, lineEnd);
      statementHitStart = i;
      continue;
    }
    // Executable psql console commands (`\d emp`, `\dt`) are line-terminated
    // as well; mirror of the backend psql handling.
    if (!!databaseType && PSQL_CONSOLE_DATABASES.has(databaseType) && statementStart === -1 && isAtLineStart(sql, i) && startsPsqlConsoleCommandLine(sql, i)) {
      const lineEnd = findLineEnd(sql, i);
      let consoleFrom = i;
      while (consoleFrom < lineEnd && isWhitespace(sql[consoleFrom])) consoleFrom += 1;
      let consoleTo = lineEnd;
      while (consoleTo > consoleFrom && isWhitespace(sql[consoleTo - 1])) consoleTo -= 1;
      if (consoleTo > consoleFrom) {
        statements.push({ hitFrom: consoleFrom, from: consoleFrom, to: consoleTo, sql: sql.slice(consoleFrom, consoleTo) });
      }
      i = nextLineStart(sql, lineEnd);
      statementHitStart = i;
      continue;
    }
    if (supportsDelimiterCommands && isAtLineStart(sql, i) && startsDelimiterCommand(sql, i)) {
      const lineEnd = findLineEnd(sql, i);
      const delimiter = parseDelimiterCommand(sql.slice(i, lineEnd));
      if (delimiter !== null) {
        flush();
        mysqlDelimiterCommands?.push({ from: i, to: lineEnd, delimiter });
        customDelimiter = delimiter === ";" ? null : delimiter;
        i = nextLineStart(sql, lineEnd);
        statementHitStart = i;
        continue;
      }
    }
    if ((isOracleLikeDatabase(databaseType, parameterOptions) || isPostgresFamilyDatabase(databaseType)) && isAtLineStart(sql, i) && isSlashLine(sql, i)) {
      const lineEnd = findLineEnd(sql, i);
      flush(i);
      awaitingSlash = false;
      i = nextLineStart(sql, lineEnd);
      statementHitStart = i;
      continue;
    }
    if (isOracleLikeDatabase(databaseType, parameterOptions) && !customDelimiter && statementStart === -1 && isAtLineStart(sql, i) && isOraclePromptCommandLine(sql, i)) {
      const lineEnd = findLineEnd(sql, i);
      i = nextLineStart(sql, lineEnd);
      statementHitStart = i;
      pendingHintStart = -1;
      continue;
    }

    // Line comments consume up to (and including) the newline.
    if (startsLineComment(sql, i, databaseType, parameterOptions)) {
      pendingMysqlDirectiveStart = -1;
      pendingMysqlDirectiveLineEnd = -1;
      i = nextLineStart(sql, findLineEnd(sql, i));
      continue;
    }
    // Consume the complete comment, including nested blocks in supporting dialects.
    if (ch === "/" && next === "*") {
      const hintMarker = sql[i + 2];
      if (statementStart === -1 && pendingHintStart === -1 && (hintMarker === "+" || hintMarker === "@" || hintMarker === "&")) pendingHintStart = i;
      const close = sqlBlockCommentEnd(sql, i, databaseType, parameterOptions?.syntaxDialect);
      unterminatedBlockComment = close === -1;
      if (statementStart === -1) {
        if (databaseType === "mysql") {
          if (pendingMysqlDirectiveStart === -1 || i > pendingMysqlDirectiveLineEnd) {
            pendingMysqlDirectiveStart = i;
            pendingMysqlDirectiveLineEnd = findLineEnd(sql, i);
          }
        } else {
          pendingMysqlDirectiveStart = -1;
          pendingMysqlDirectiveLineEnd = -1;
        }
      }
      i = close === -1 ? len : close + 2;
      continue;
    }

    if (supportsSqlServerGoCommands(databaseType) && isAtLineStart(sql, i) && isSqlServerGoLine(sql, i)) {
      const lineEnd = findLineEnd(sql, i);
      flush(i);
      i = nextLineStart(sql, lineEnd);
      statementHitStart = i;
      continue;
    }

    if ((databaseType === "firebird" || isOracleLikeDatabase(databaseType, parameterOptions)) && (ch === "q" || ch === "Q" || ch === "n" || ch === "N")) {
      const altEnd = readOracleAlternativeQuoteEnd(sql, i);
      if (altEnd !== undefined) {
        markContent(i);
        statementEnd = altEnd;
        i = altEnd;
        continue;
      }
    }
    if (ch === "'") {
      markContent(i);
      state = "single";
      singleQuoteBackslashEscapes = backslashEscapes || startsPostgresEscapeString(sql, i, databaseType);
      i += 1;
      continue;
    }
    if (ch === '"') {
      markContent(i);
      state = "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      markContent(i);
      state = "backtick";
      i += 1;
      continue;
    }
    if (ch === "[" && parameterOptions?.bracketIdentifiers !== false && usesBracketIdentifierQuotes(databaseType)) {
      markContent(i);
      state = "bracket";
      i += 1;
      continue;
    }
    // Postgres dollar quoting: $tag$ ... $tag$ (tag may be empty, i.e. $$)
    if (!customDelimiter && ch === "$") {
      const tagMatch = (parameterOptions?.dollarQuoteTagAt ?? matchDollarQuoteTag)(sql, i);
      if (tagMatch) {
        markContent(i);
        if ((databaseType === "gaussdb" || isOpenGaussOracleCompatibility(databaseType, parameterOptions)) && statementStart !== -1 && startsWithPostgresDollarQuotedRoutinePrefix(sql.slice(statementStart, i), databaseType)) {
          postgresDollarQuotedRoutine = true;
        }
        dollarTag = tagMatch.slice(1, -1);
        i += tagMatch.length;
        state = "dollar";
        continue;
      }
    }

    if (customDelimiter) {
      if (sql.startsWith(customDelimiter, i)) {
        flush(i);
        i += customDelimiter.length;
        statementHitStart = i;
        continue;
      }
    } else if (ch === ";" && !isXmlEntityReferenceSemicolon(sql, i)) {
      if (sqlServerModuleBatch) {
        markContent(i);
        i += 1;
        continue;
      }
      const routineTokensBeforeSemicolon = isMysqlRoutineBlockDatabase(databaseType) && statementStart !== -1 ? mysqlRoutineTokensUpTo(i) : null;
      const isMysqlRoutineBlock = routineTokensBeforeSemicolon !== null && isMysqlRoutineDdlStartFromWords(mysqlRoutineDdlStartWords(routineTokensBeforeSemicolon)) && mysqlRoutineTokensContainBegin(routineTokensBeforeSemicolon);
      if (isMysqlRoutineBlock) {
        if (!mysqlRoutineBlockIsCompleteUpTo(i + 1)) {
          markContent(i);
          i += 1;
          continue;
        }
        // The final semicolon is the client-side statement delimiter.
        // Internal semicolons remain part of the routine body.
        flush();
      } else {
        if (oraclePlSqlStatementEnd === undefined && !postgresDollarQuotedRoutine && statementStart !== -1 && keepsOracleStyleBlockTogether(sql.slice(statementStart, i), databaseType, parameterOptions)) {
          const statementSoFar = sql.slice(statementStart, i);
          oraclePlSqlStatementEnd = startsWithOraclePlSqlBlock(statementSoFar, databaseType) ? statementStart + (oraclePlSqlBlockEnd(sql.slice(statementStart), databaseType) ?? sql.length - statementStart) : null;
        }
        const resolvedOraclePlSqlStatementEnd = oraclePlSqlStatementEnd;
        const isOraclePlSql = typeof resolvedOraclePlSqlStatementEnd === "number";
        const isSapHanaScriptBlock = isSapHanaScriptBlockDatabase(databaseType) && statementStart !== -1 && startsWithSapHanaScriptBlock(sql.slice(statementStart, i), databaseType);
        const isFirebirdRoutineBlock = isFirebirdRoutineBlockDatabase(databaseType) && statementStart !== -1 && startsWithFirebirdRoutineBlock(sql.slice(statementStart, i));
        const isSqliteTriggerBlock = isSqliteTriggerBlockDatabase(databaseType) && statementStart !== -1 && startsWithSqliteTriggerBlock(sql.slice(statementStart, i));
        const isDb2RoutineBlock = isDb2RoutineBlockDatabase(databaseType) && statementStart !== -1 && db2RoutineBlockStartsUpTo(i);
        if (isOraclePlSql || isSapHanaScriptBlock || isFirebirdRoutineBlock || isSqliteTriggerBlock || isDb2RoutineBlock) {
          markContent(i);
          if (isOraclePlSql && i + 1 < resolvedOraclePlSqlStatementEnd) {
            i += 1;
            continue;
          }
          if (isSapHanaScriptBlock && !sapHanaScriptBlockIsComplete(sql.slice(statementStart, i + 1), databaseType)) {
            i += 1;
            continue;
          }
          if (isFirebirdRoutineBlock && !firebirdRoutineBlockIsComplete(sql.slice(statementStart, i + 1))) {
            i += 1;
            continue;
          }
          if (isSqliteTriggerBlock && !sqliteTriggerBlockIsComplete(sql.slice(statementStart, i + 1))) {
            i += 1;
            continue;
          }
          awaitingSlash = isOraclePlSql;
          if (isDb2RoutineBlock && !db2RoutineBlockIsCompleteUpTo(i + 1)) {
            i += 1;
            continue;
          }
          flush(i + 1);
        } else {
          flush();
        }
      }
      statementHitStart = i + 1;
      i += 1;
      continue;
    }

    if (!isWhitespace(ch)) {
      markContent(i);
    }
    i += 1;
  }

  const complete = statements.length > 0 && statementStart === -1 && state === "none" && !unterminatedBlockComment && !awaitingSlash;
  // Editors still expose unfinished statements; interactive execution does not.
  flush();

  return { statements: databaseType === "sqlserver" ? mergeSqlServerControlFlowBatches(sql, statements, databaseType, parameterOptions) : statements, complete };
}

/** Upper bound in a list sorted by statement start. */
export function firstStatementStartingAfter(ranges: readonly { from: number }[], pos: number): number {
  let lo = 0,
    hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].from <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Returns the statement that contains `cursorPos`, or `null` when the cursor
 * sits on a blank line or no statement can be resolved.
 *
 * The returned range covers only the statement's own text (no trailing `;`),
 * which lets the editor highlight a tight preview range.
 */
export function statementRangeAtCursor(sql: string, cursorPos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, parsed?: RawStatement[], cachedSoftRanges?: SoftStatementRanges): SqlTextRange | null {
  databaseType = statementParsingDatabaseType(databaseType, parameterOptions);
  const pos = clampCursor(sql, cursorPos);
  if (isCursorOnBlankLine(sql, pos)) return null;

  const statements = parsed ?? splitSqlStatementRanges(sql, databaseType, parameterOptions);
  if (!cachedSoftRanges && mayDeclareSqlServerVariables(sql, databaseType)) {
    cachedSoftRanges = new Map();
    executableRangesFromStatements(sql, statements, databaseType, parameterOptions, cachedSoftRanges);
  }
  // Only the preceding statement and its successor can own a gap.
  const start = Math.max(0, firstStatementStartingAfter(statements, pos) - 1);
  for (let index = start; index < statements.length && index <= start + 1; index += 1) {
    const statement = statements[index];
    const softRanges = cachedSoftRanges?.get(statement) ?? splitStatementRangeAtSoftStarts(sql, statement, databaseType, parameterOptions);
    // Cursor inside the statement body, including the exact start/end.
    if (pos >= statement.from && pos <= statement.to) {
      return rangeForCursorInSoftRanges(sql, softRanges, pos) ?? rangeFor(statement, sql);
    }
    const next = statements[index + 1];
    // A caret after a statement's semicolon still belongs to that statement
    // until the next statement's text begins.
    if (pos > statement.to && (!next || pos < next.from) && isCursorInTrailingDelimiterGap(sql, statement.to, pos)) {
      return rangeForCursorInSoftRanges(sql, softRanges, pos) ?? rangeFor(softRanges[softRanges.length - 1] ?? statement, sql);
    }

    // Cursor in indentation or inter-statement whitespace immediately before
    // the statement should still target that statement, while the returned
    // execution range remains tight around the SQL text itself.
    if (pos >= statement.hitFrom && pos < statement.from && (sql.slice(pos, statement.from).trim() === "" || (isHttpJsonRestDatabaseType(databaseType) && isElasticsearchRequestPreamble(sql.slice(statement.hitFrom, statement.from))))) {
      const previous = statements[index - 1];
      if (previous && isCursorInTrailingDelimiterGap(sql, previous.to, pos)) {
        const previousSoftRanges = cachedSoftRanges?.get(previous) ?? splitStatementRangeAtSoftStarts(sql, previous, databaseType, parameterOptions);
        return rangeForCursorInSoftRanges(sql, previousSoftRanges, pos) ?? rangeFor(previousSoftRanges[previousSoftRanges.length - 1] ?? previous, sql);
      }
      return rangeForCursorInSoftRanges(sql, softRanges, pos) ?? rangeFor(statement, sql);
    }

    if (pos > statement.to && (!next || pos < next.hitFrom)) {
      const softRange = rangeForCursorInSoftRanges(sql, softRanges, pos);
      if (softRange) return softRange;
      if (isCursorOnRangeEndLine(sql, pos, statement)) return rangeFor(statement, sql);
    }
  }

  // A MySQL `delimiter X` line is a client directive, not executable SQL, so it
  // never forms a statement range of its own. When the caret rests on such a
  // line, target the statement the directive introduces (or the closest
  // preceding statement when the directive ends the script) instead of
  // reporting that there is nothing to run. See issue #9485.
  const directiveRange = mysqlDelimiterDirectiveCursorRange(sql, pos, databaseType, parameterOptions, statements);
  if (directiveRange) return directiveRange;

  return null;
}

export function mongoCommandRangeAtCursor(sql: string, cursorPos: number): SqlTextRange | null {
  const pos = clampCursor(sql, cursorPos);
  if (isCursorOnBlankLine(sql, pos)) return null;

  const commands = splitMongoCommandRanges(sql);
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index];
    const range = { from: command.from, to: command.to, sql: command.text };

    if (pos >= command.from && pos <= command.to) return range;

    const next = commands[index + 1];
    if (pos > command.to && (!next || pos < next.from) && isCursorInTrailingDelimiterGap(sql, command.to, pos)) return range;

    if (pos < command.from && sql.slice(pos, command.from).trim() === "" && isCursorOnStatementLine(sql, pos, command)) return range;
  }

  return null;
}

function isCursorInTrailingDelimiterGap(sql: string, previousStatementEnd: number, cursorPos: number): boolean {
  return cursorBelongsToTrailingStatementDelimiter(sql, previousStatementEnd, cursorPos);
}

function rangeForCursorInSoftRanges(sql: string, ranges: RawStatement[], pos: number): SqlTextRange | null {
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index];
    if (pos >= range.from && pos <= range.to) {
      return rangeFor(range, sql);
    }
    if (pos >= range.hitFrom && pos < range.from && sql.slice(pos, range.from).trim() === "") {
      return rangeFor(range, sql);
    }

    const next = ranges[index + 1];
    if (pos > range.to && (!next || pos < next.hitFrom) && isCursorOnRangeEndLine(sql, pos, range)) {
      return rangeFor(range, sql);
    }
  }

  return null;
}

interface SoftStatementStart {
  hitFrom: number;
  from: number;
  keyword: string;
  /** A guarded T-SQL statement starts at IF/WHILE, but its clauses belong to the inner DML. */
  guardBody?: { from: number; keyword: string };
}

interface SoftStatementRangeOptions {
  sqlServerImplicitBatch?: boolean;
}

function splitStatementRangeAtSoftStarts(sql: string, statement: RawStatement, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, options?: SoftStatementRangeOptions): RawStatement[] {
  if (keepsOracleStyleBlockTogether(statement.sql, databaseType, parameterOptions)) return [statement];
  if (isSapHanaScriptBlockStatement(statement.sql, databaseType)) return [statement];
  if (isFirebirdRoutineBlockStatement(statement.sql, databaseType)) return [statement];
  if (isSqliteTriggerBlockDatabase(databaseType) && startsWithSqliteTriggerBlock(statement.sql)) return [statement];
  if (isDb2RoutineBlockStatement(statement.sql, databaseType)) return [statement];
  // Routine bodies contain top-level-looking SET/INSERT/SELECT lines that are not independent statements.
  if (isMysqlRoutineBlockDatabase(databaseType) && startsWithMysqlRoutineBlock(statement.sql, parameterOptions, databaseType)) return [statement];
  if (databaseType === "sqlserver" && startsWithSqlServerModuleDdl(sql, statement.from, parameterOptions)) return [statement];
  // SQL Server control-flow batches use line-oriented BEGIN/EXEC tokens inside one IF/ELSE statement.
  if (isSqlServerControlFlowBatch(sql, statement, databaseType, parameterOptions)) return [statement];

  let candidates = topLevelSoftStatementStarts(sql, statement, databaseType, parameterOptions, options?.sqlServerImplicitBatch);
  if (candidates.length <= 1) return [statement];

  // Fold guards before applying continuation rules so an inline body such as
  // IF ... UPDATE t owns its following SET. Result attribution needs the inner
  // starts to detect conditional SELECTs and must keep them separate.
  if (databaseType === "sqlserver" && !options?.sqlServerImplicitBatch) {
    candidates = mergeSqlServerGuardBodies(statement, candidates, parameterOptions);
  }
  const boundaries: SoftStatementStart[] = [];
  const first = candidates[0]?.from === statement.from ? candidates[0] : undefined;
  let currentKeyword = softStatementKeywordAt(sql, statement.from, databaseType, parameterOptions);
  let currentExplain = parseExplainLikePrefixAt(sql, statement.from, databaseType, parameterOptions);
  let currentExplainTargetKeyword = currentExplain.targetKeyword;
  let currentBodyKeyword = first?.guardBody?.keyword ?? currentExplainTargetKeyword ?? currentKeyword;
  let consumedWithMainStatement = false;
  let consumedExplainStatement = currentExplainTargetKeyword !== null || (currentKeyword === "EXPLAIN" && !currentExplain.isPendingPrefix);

  boundaries.push({ hitFrom: statement.hitFrom, from: statement.from, keyword: currentKeyword ?? "", guardBody: first?.guardBody });

  let previousCandidateFrom = statement.from;
  for (const candidate of candidates) {
    if (candidate.from <= statement.from) continue;

    // SQL Server SELECT batches only need the preceding interval. Keep the
    // editor's full context for incomplete constructs such as EXPLAIN options.
    const precedingFrom = options?.sqlServerImplicitBatch ? previousCandidateFrom : statement.from;
    previousCandidateFrom = candidate.from;

    if (currentBodyKeyword === "WITH" && !consumedWithMainStatement && WITH_MAIN_STATEMENT_KEYWORDS.has(candidate.keyword)) {
      consumedWithMainStatement = true;
      // The CTE main statement also satisfies a pending EXPLAIN target, and its
      // own body rules (e.g. UPDATE ... SET) must take over from here.
      consumedExplainStatement = true;
      currentBodyKeyword = candidate.keyword;
      continue;
    }

    if (isSetOperationQueryContinuation(sql, precedingFrom, candidate.from, candidate.keyword, databaseType, parameterOptions, options)) {
      continue;
    }

    if (!consumedExplainStatement && EXPLAIN_STATEMENT_KEYWORDS.has(candidate.keyword) && (currentKeyword === "EXPLAIN" || currentExplainTargetKeyword !== null)) {
      consumedExplainStatement = true;
      currentBodyKeyword = candidate.keyword;
      continue;
    }

    const guardBody = boundaries[boundaries.length - 1]!.guardBody;
    if (currentBodyKeyword === "CREATE" && !guardBody && CREATE_BODY_KEYWORDS.has(candidate.keyword)) {
      continue;
    }

    if (currentBodyKeyword === "CREATE" && isStarRocksCreateMaterializedViewRefreshContinuation(sql, statement.from, candidate.from, candidate.keyword, databaseType, parameterOptions)) {
      continue;
    }

    if (currentBodyKeyword === "CREATE" && isMysqlCreateTableOptionContinuation(sql, statement.from, candidate.from, candidate.keyword, databaseType)) {
      continue;
    }

    if (currentBodyKeyword === "INSERT" && INSERT_BODY_KEYWORDS.has(candidate.keyword)) {
      // T-SQL can omit the terminator after an INSERT source. Only the
      // first source belongs to this INSERT, including when it starts inline.
      const hasSource = guardBody
        ? topLevelWordsInRange(sql, guardBody.from, candidate.from, databaseType, parameterOptions).words.some((word) => word === "VALUES" || word === "SELECT" || word === "EXEC" || word === "EXECUTE")
        : options?.sqlServerImplicitBatch && topLevelWordsInRange(sql, precedingFrom, candidate.from, databaseType, parameterOptions).words.includes("VALUES");
      if (!hasSource) {
        // Hand over to the source query's own rules so only its continuations
        // (CTE main statement, set operations) stay attached to the INSERT.
        currentBodyKeyword = candidate.keyword;
        if (candidate.keyword === "WITH") consumedWithMainStatement = false;
        continue;
      }
    }

    if (currentBodyKeyword === "UPDATE" && candidate.keyword === "SET") {
      // A second T-SQL SET starts an independent statement.
      if (!guardBody || !topLevelWordsInRange(sql, guardBody.from, candidate.from, databaseType, parameterOptions).words.includes("SET")) continue;
    }

    if (currentBodyKeyword === "MERGE" && isMergeActionContinuation(sql, statement.from, candidate.from, candidate.keyword, databaseType, parameterOptions)) {
      continue;
    }

    if (isInsertUpsertActionContinuation(sql, boundaries[boundaries.length - 1].from, candidate.from, candidate.keyword, databaseType, parameterOptions)) {
      continue;
    }

    if (currentBodyKeyword === "ALTER" && isClickHouseAlterTableUpdateContinuation(sql, boundaries[boundaries.length - 1].from, candidate.from, candidate.keyword, databaseType)) {
      // ClickHouse mutations use UPDATE as the first ALTER TABLE action, not as
      // a standalone statement. Keep this dialect-specific to preserve soft boundaries elsewhere.
      continue;
    }

    if (currentBodyKeyword === "ALTER" && isMysqlAlterTableTruncatePartitionContinuation(sql, boundaries[boundaries.length - 1].from, candidate.from, candidate.keyword, databaseType)) {
      continue;
    }

    if (currentBodyKeyword === "ALTER" && isAlterTableReplaceContinuation(sql, boundaries[boundaries.length - 1].from, candidate.from, candidate.keyword, databaseType)) {
      continue;
    }

    if (currentBodyKeyword === "ALTER" && ALTER_BODY_KEYWORDS.has(candidate.keyword)) {
      continue;
    }

    boundaries.push(candidate);
    currentKeyword = candidate.keyword;
    currentExplain = parseExplainLikePrefixAt(sql, candidate.from, databaseType, parameterOptions);
    currentExplainTargetKeyword = currentExplain.targetKeyword;
    currentBodyKeyword = candidate.guardBody?.keyword ?? currentExplainTargetKeyword ?? currentKeyword;
    consumedWithMainStatement = false;
    consumedExplainStatement = currentExplainTargetKeyword !== null || (currentKeyword === "EXPLAIN" && !currentExplain.isPendingPrefix);
  }

  if (boundaries.length <= 1) return [statement];

  const ranges: RawStatement[] = [];
  for (let index = 0; index < boundaries.length; index += 1) {
    const boundary = boundaries[index];
    const next = boundaries[index + 1];
    const to = next ? trimRangeEndBeforeNextBoundary(sql, boundary.from, next.from, databaseType, parameterOptions) : trimRangeEnd(sql, boundary.from, statement.to);
    if (to > boundary.from) {
      ranges.push({
        hitFrom: boundary.hitFrom,
        from: boundary.from,
        to,
        sql: sql.slice(boundary.from, to),
      });
    }
  }

  return ranges.length > 0 ? ranges : [statement];
}

// `BEGIN` opens a control-flow block only when it does not start a transaction or a
// conversation (`BEGIN TRAN`, `BEGIN DISTRIBUTED TRANSACTION`, `BEGIN DIALOG
// CONVERSATION`); those have no matching `END`.
const SQLSERVER_NON_BLOCK_BEGIN_KEYWORDS = new Set(["TRANSACTION", "TRAN", "DISTRIBUTED", "DIALOG", "CONVERSATION"]);
// `END CONVERSATION`/`END DIALOG` close a conversation instead of a BEGIN/CASE block.
const SQLSERVER_NON_BLOCK_END_KEYWORDS = new Set(["CONVERSATION", "DIALOG"]);

interface SqlServerControlFlowScan {
  /** BEGIN/CASE blocks left open at the end of the scanned fragment. */
  openBlocks: number;
  /** Offset just after the token that closed the block carried into this
   *  fragment, when the carried depth reached zero inside it. `null` when the
   *  fragment was scanned from depth 0 or leaves the carried block open. */
  closedAt: number | null;
  /** First top-level word after the closing token (`""` when nothing follows),
   *  so the caller can tell `END ELSE ...` (same IF) from `END <next statement>`. */
  wordAfterClose: string;
  /** A top-level `BEGIN` that really opens a block was seen. */
  sawBlockBegin: boolean;
  /** A top-level `ELSE` belonging to the enclosing `IF` (not to a `CASE`) was seen. */
  hasControlFlowElse: boolean;
}

/**
 * Collect the control-flow facts of a T-SQL fragment: how many BEGIN/CASE blocks
 * it leaves open and whether it contains an `IF`-level `ELSE`. Tokens inside
 * parentheses, string literals and comments are ignored, and `CASE ... END`
 * nesting keeps a `CASE`'s own `ELSE` from looking like an `IF` branch.
 *
 * `initialOpenBlocks` is the depth the previous fragment of the same statement
 * left open. Scanning with the carried depth (instead of every fragment
 * restarting from zero) is what lets a fragment that begins by closing the
 * previous block — `END ELSE BEGIN SELECT 2`, or `END` followed by the next
 * statement — report where the block actually ends.
 */
function scanSqlServerControlFlow(sql: string, from: number, to: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, initialOpenBlocks = 0): SqlServerControlFlowScan {
  const { words, ends } = topLevelWordsInRange(sql, from, to, databaseType, parameterOptions);
  let openBlocks = initialOpenBlocks;
  let closedAt: number | null = null;
  let wordAfterClose = "";
  let sawBlockBegin = false;
  let hasControlFlowElse = false;

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const next = words[index + 1];
    if (word === "BEGIN") {
      if (next !== undefined && SQLSERVER_NON_BLOCK_BEGIN_KEYWORDS.has(next)) continue;
      sawBlockBegin = true;
      openBlocks += 1;
      continue;
    }
    if (word === "CASE") {
      openBlocks += 1;
      continue;
    }
    if (word === "END") {
      if (next !== undefined && SQLSERVER_NON_BLOCK_END_KEYWORDS.has(next)) continue;
      openBlocks -= 1;
      // `END TRY` must be followed by `BEGIN CATCH` within the same batch
      // (#13051): when the carried TRY block closes right where a CATCH block
      // opens, the batch continues instead of ending at the pair — the
      // following `BEGIN` re-opens the depth in its own branch below.
      if (initialOpenBlocks > 0 && openBlocks === 0 && next === "TRY" && words[index + 2] === "BEGIN" && words[index + 3] === "CATCH") {
        continue;
      }
      // Only the closure of the *carried* block is a statement boundary: a
      // block opened and closed inside this fragment (`IF ... BEGIN ... END`
      // in one piece) belongs to the statement that contains it. A closure
      // followed by `ELSE` only continues the same IF, so a later closure in
      // the same fragment (the ELSE branch's own `END`, reachable when the
      // branch tail carries no semicolon) must still be able to replace it;
      // a closure followed by anything else is final.
      if (initialOpenBlocks > 0 && openBlocks === 0 && (closedAt === null || wordAfterClose === "ELSE")) {
        // `END TRY`/`END CATCH` are two-token closers; the statement boundary
        // sits after the pair, not between `END` and its keyword.
        const closesPairedKeyword = next === "TRY" || next === "CATCH";
        closedAt = closesPairedKeyword ? (ends[index + 1] ?? ends[index]) : ends[index];
        wordAfterClose = (closesPairedKeyword ? words[index + 2] : next) ?? "";
      }
      continue;
    }
    if (word === "ELSE" && openBlocks === 0) {
      hasControlFlowElse = true;
    }
  }

  return { openBlocks, closedAt, wordAfterClose, sawBlockBegin, hasControlFlowElse };
}

function startsWithSqlServerModuleDdl(sql: string, from: number, parameterOptions?: SqlParameterOptions): boolean {
  const operation = nextSqlWordToken(sql, from, "sqlserver", parameterOptions);
  if (operation?.word !== "CREATE" && operation?.word !== "ALTER") return false;
  let kind = nextSqlWordToken(sql, operation.end, "sqlserver", parameterOptions);
  if (operation.word === "CREATE" && kind?.word === "OR") {
    const alter = nextSqlWordToken(sql, kind.end, "sqlserver", parameterOptions);
    if (alter?.word !== "ALTER") return false;
    kind = nextSqlWordToken(sql, alter.end, "sqlserver", parameterOptions);
  }
  return kind != null && ["PROC", "PROCEDURE", "FUNCTION", "TRIGGER", "VIEW"].includes(kind.word);
}

/**
 * True when the first word is `BEGIN` followed by a keyword that opens a real
 * block — a plain `BEGIN ... END`, `BEGIN TRY`, `BEGIN CATCH` — rather than a
 * transaction or conversation, which has no matching `END` (#13051).
 */
function opensSqlServerTopLevelBlock(sql: string, from: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  const firstToken = nextSqlWordToken(sql, from, databaseType, parameterOptions);
  if (firstToken?.word !== "BEGIN") return false;
  const secondToken = nextSqlWordToken(sql, firstToken.end, databaseType, parameterOptions);
  return secondToken != null && !SQLSERVER_NON_BLOCK_BEGIN_KEYWORDS.has(secondToken.word);
}

/**
 * True when `statement` is a whole T-SQL control-flow batch: an `IF`/`WHILE`
 * whose body is a `BEGIN ... END` block or whose branches are plain statements
 * with an `ELSE`, or a top-level block statement (`BEGIN ... END`, `BEGIN TRY
 * ... END TRY BEGIN CATCH ... END CATCH`). Such a batch contains no
 * independent statements, so it must stay one execution range instead of
 * being split at the line-oriented `BEGIN`/`EXEC`/`END` tokens.
 */
function isSqlServerControlFlowBatch(sql: string, statement: RawStatement, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  if (databaseType !== "sqlserver") return false;
  const firstWord = nextSqlWordToken(sql, statement.from, databaseType, parameterOptions)?.word;
  const opensTopLevelBlock = opensSqlServerTopLevelBlock(sql, statement.from, databaseType, parameterOptions);
  if (firstWord !== "IF" && firstWord !== "WHILE" && !opensTopLevelBlock) return false;

  const scan = scanSqlServerControlFlow(sql, statement.from, statement.to, databaseType, parameterOptions);
  if (firstWord === "IF" || firstWord === "WHILE") {
    return scan.hasControlFlowElse || (scan.sawBlockBegin && scan.openBlocks === 0);
  }
  // A top-level `BEGIN` block is one batch by itself: keep it whole whether
  // the block is balanced or still open mid-typing. `BEGIN TRAN[SACTION]` and
  // friends never reach this branch.
  return true;
}

/**
 * T-SQL does not end a `BEGIN ... END` block at a semicolon, so splitting on
 * every top-level `;` cuts `IF ... BEGIN ... ; ... END` batches into fragments
 * whose `BEGIN`/`EXEC`/`END` lines then look like independent statements
 * (#9336). Top-level block statements — a plain `BEGIN ... END`, `BEGIN TRY
 * ... END TRY` plus its mandatory `BEGIN CATCH ... END CATCH` — hit the same
 * split and are re-joined here too (#13051); only `BEGIN` keywords that start
 * a transaction or conversation (`BEGIN TRAN[SACTION]`, `BEGIN DISTRIBUTED
 * TRANSACTION`, `BEGIN DIALOG CONVERSATION`) have no matching `END` and stay
 * split.
 */
function mergeSqlServerControlFlowBatches(sql: string, statements: RawStatement[], databaseType: DatabaseType, parameterOptions?: SqlParameterOptions): RawStatement[] {
  const merged: RawStatement[] = [];
  const pending = [...statements];

  while (pending.length > 0) {
    const first = pending.shift()!;
    const firstToken = nextSqlWordToken(sql, first.from, databaseType, parameterOptions);
    const secondToken = firstToken ? nextSqlWordToken(sql, firstToken.end, databaseType, parameterOptions) : null;
    const firstWord = firstToken?.word;
    const opensTopLevelBlock = firstWord === "BEGIN" && secondToken != null && !SQLSERVER_NON_BLOCK_BEGIN_KEYWORDS.has(secondToken.word);
    if (firstWord !== "IF" && firstWord !== "WHILE" && !opensTopLevelBlock) {
      merged.push(first);
      continue;
    }

    // Thread the block depth through the fragments instead of summing
    // independently scanned contributions: `END ELSE BEGIN SELECT 2` closes the
    // block the previous fragment opened (net 0) and `END` closes it outright
    // (net -1), so a per-fragment depth restarted at zero would keep the batch
    // open forever and swallow every following statement.
    let last = first;
    let openBlocks = scanSqlServerControlFlow(sql, first.from, first.to, databaseType, parameterOptions).openBlocks;
    let closedAt: number | null = null;
    while (openBlocks > 0 && pending.length > 0) {
      const fragment = pending.shift()!;
      const scan = scanSqlServerControlFlow(sql, fragment.from, fragment.to, databaseType, parameterOptions, openBlocks);
      openBlocks = scan.openBlocks;
      last = fragment;
      // `END ELSE ...` continues the same IF, so only a closure that is *not*
      // followed by ELSE ends the batch — and anything the fragment still holds
      // after that point starts the next statement.
      if (scan.closedAt !== null && scan.wordAfterClose !== "ELSE") {
        closedAt = scan.closedAt;
        break;
      }
    }

    const to = closedAt ?? last.to;
    if (to > first.from) {
      merged.push({ hitFrom: first.hitFrom, from: first.from, to, sql: sql.slice(first.from, to) });
    } else {
      merged.push(first);
    }
    if (closedAt !== null) {
      const remainderFrom = skipSqlTrivia(sql, closedAt, last.to, databaseType, parameterOptions);
      if (remainderFrom < last.to) {
        pending.unshift({ hitFrom: closedAt, from: remainderFrom, to: last.to, sql: sql.slice(remainderFrom, last.to) });
      }
    }
  }

  return merged;
}

// Find the end of the search condition, not the beginning of a known statement.
// At this boundary OPEN is just as valid a body as SELECT, and UPDATE(col)
// is a predicate, not the first token of an UPDATE statement (#15717).
const SQLSERVER_PREDICATE_CONNECTORS = new Set(["and", "or", "not", "between", "in", "is", "like", "escape", "collate"]);

function sqlServerGuardBodyIndex(tokens: readonly SqlSemanticToken[], guard: number): number {
  let i = guard + 1;
  while (i < tokens.length) {
    // Unary NOT, signs and the extra characters of multi-character operators.
    while (tokens[i]?.normalized === "not" || tokens[i]?.kind === "operator") i++;
    const term = tokens[i];
    if (!term) break;

    if (term.normalized === "case") {
      let nesting = 1;
      while (++i < tokens.length) {
        if (tokens[i].normalized === "case") nesting++;
        if (tokens[i].normalized === "end" && --nesting === 0) break;
      }
      i++;
    } else if (term.text !== "(") {
      i++;
      // The shared lexer emits N'x', .5, 0xFF and 1e-3 as adjacent tokens.
      const suffix = tokens[i];
      if (suffix?.span.start === term.span.end && ((term.normalized === "n" && suffix.kind === "string") || (term.text === "." && suffix.kind === "number") || (term.kind === "number" && /^(?:x[0-9a-f]+|e[0-9]*)$/i.test(suffix.text)))) i++;
    }
    // Parenthesized expressions, function calls and subqueries are opaque here.
    while (tokens[i]?.text === "(") {
      const depth = tokens[i++].depth;
      while (i < tokens.length && !(tokens[i].text === ")" && tokens[i].depth === depth)) i++;
      if (i < tokens.length) i++;
    }
    const op = tokens[i];
    if (!op) break;
    if (op.normalized === "at" && tokens[i + 1]?.normalized === "time" && tokens[i + 2]?.normalized === "zone") i += 3;
    else if (op.normalized === "is" && tokens[i + (tokens[i + 1]?.normalized === "not" ? 2 : 1)]?.normalized === "distinct") {
      i += tokens[i + 1]?.normalized === "not" ? 3 : 2;
      if (tokens[i]?.normalized === "from") i++;
    } else if (op.kind === "operator" || op.text === "." || op.text === "*" || SQLSERVER_PREDICATE_CONNECTORS.has(op.normalized)) {
      i++;
      if (op.normalized === "not" && ["in", "like", "between"].includes(tokens[i]?.normalized)) i++;
    } else break; // Adjacent terms with no operator: the second starts the body.
  }
  return i;
}

function mergeSqlServerGuardBodies(statement: RawStatement, starts: SoftStatementStart[], parameterOptions?: SqlParameterOptions): SoftStatementStart[] {
  if (!starts.some(({ keyword }) => keyword === "IF" || keyword === "WHILE")) return starts;
  const tokens = tokenizeSqlSemantic(statement.sql, "sqlserver", { parameterOptions }).filter((token) => token.kind !== "comment");
  const merged: SoftStatementStart[] = [];
  let token = 0;
  for (let i = 0; i < starts.length; i++) {
    const first = starts[i];
    if (first.keyword !== "IF" && first.keyword !== "WHILE") {
      merged.push(first);
      continue;
    }
    while (token < tokens.length && statement.from + tokens[token].span.start < first.from) token++;
    // Walk nested guards to the innermost statement. Skip soft starts in the
    // condition itself, e.g. the UPDATE predicate of a trigger.
    do {
      token = sqlServerGuardBodyIndex(tokens, token);
    } while (tokens[token]?.normalized === "if" || tokens[token]?.normalized === "while");
    const body = tokens[token];
    const bodyFrom = body ? statement.from + body.span.start : statement.to;
    while (i + 1 < starts.length && starts[i + 1].from <= bodyFrom) i++;
    merged.push(body ? { ...first, guardBody: { from: bodyFrom, keyword: body.normalized.toUpperCase() } } : first);
  }
  return merged;
}

/**
 * First offset in `sql[from, to)` that is neither whitespace nor a comment,
 * clamped to `to`. The `;`-split path keeps the comment between two statements
 * out of both of them; the control-flow remainder re-queue must do the same so
 * a comment after a closing `END` is not glued onto the next statement's range.
 */
function skipSqlTrivia(sql: string, from: number, to: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): number {
  let index = from;
  for (;;) {
    while (index < to && isSqlWhitespace(sql[index])) index += 1;
    if (index >= to) return index;
    if (startsLineComment(sql, index, databaseType, parameterOptions)) {
      while (index < to && sql[index] !== "\n") index += 1;
      continue;
    }
    if (startsBlockComment(sql, index)) {
      const close = sqlBlockCommentEnd(sql, index, databaseType, parameterOptions?.syntaxDialect);
      if (close === -1 || close + 2 > to) return to;
      index = close + 2;
      continue;
    }
    return index;
  }
}

// Recognize T-SQL commands that can follow a SELECT without a semicolon.
// WITH and FETCH also occur inside queries. THROW requires a preceding
// semicolon and can appear as an unquoted alias within a SELECT.
const SQLSERVER_INLINE_STATEMENT_KEYWORDS = new Set([
  "SELECT",
  "ALTER",
  "BACKUP",
  "BEGIN",
  "COMMIT",
  "CREATE",
  "DBCC",
  "DECLARE",
  "DELETE",
  "DROP",
  "EXEC",
  "EXECUTE",
  "IF",
  "INSERT",
  "MERGE",
  "PRINT",
  "RAISERROR",
  "RESTORE",
  "RETURN",
  "ROLLBACK",
  "SET",
  "TRUNCATE",
  "UPDATE",
  "USE",
  "WAITFOR",
  "WHILE",
]);
const SQLSERVER_LINE_STATEMENT_KEYWORDS = new Set(["DENY", "GRANT", "KILL", "REVOKE"]);
const SQLSERVER_WITH_CONTINUATIONS = new Set(["CHECK", "CUBE", "ROLLUP", "TIES"]);
const SQLSERVER_WORD = /[\p{ID_Start}_@$#][\p{ID_Continue}@$#]*/uy;

function sqlServerWordAt(sql: string, pos: number): string | undefined {
  SQLSERVER_WORD.lastIndex = pos;
  return SQLSERVER_WORD.exec(sql)?.[0];
}

function sqlServerInlineStatementKeywordAt(sql: string, pos: number): string | undefined {
  const previous = sql[pos - 1];
  if (isSqlIdentifierPart(previous) || previous === "." || previous === ":") return;
  const keyword = sqlServerWordAt(sql, pos)?.toUpperCase();
  return keyword && SQLSERVER_INLINE_STATEMENT_KEYWORDS.has(keyword) ? keyword : undefined;
}

function sqlServerLineStatementKeywordAt(sql: string, pos: number, end: number, parameterOptions?: SqlParameterOptions): string | undefined {
  const keyword = sqlServerWordAt(sql, pos)?.toUpperCase();
  if (!keyword) return;
  if (SQLSERVER_INLINE_STATEMENT_KEYWORDS.has(keyword) || SQLSERVER_LINE_STATEMENT_KEYWORDS.has(keyword)) return keyword;
  if (keyword !== "WITH") return;
  const next = skipSqlTrivia(sql, pos + keyword.length, end, "sqlserver", parameterOptions);
  const nextWord = sqlServerWordAt(sql, next)?.toUpperCase();
  if (next < end && sql[next] !== "(" && (!nextWord || !SQLSERVER_WITH_CONTINUATIONS.has(nextWord))) return keyword;
}

function topLevelSoftStatementStarts(sql: string, statement: RawStatement, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, allowInlineSqlServerStatements = false): SoftStatementStart[] {
  const starts: SoftStatementStart[] = [];
  const len = statement.to;
  const explainOptionsStart = explainOptionsParenAt(sql, statement.from);
  // Recover soft statement boundaries while the user is still typing an
  // EXPLAIN option list; otherwise its unmatched opener hides every later line.
  const unclosedExplainOptionsStart = explainOptionsStart !== null && skipBalancedParens(sql, explainOptionsStart, databaseType, parameterOptions) === null ? explainOptionsStart : null;
  const backslashEscapes = allowsBackslashStringEscape(databaseType);
  let state: QuoteState | "lineComment" | "blockComment" = "none";
  let blockDepth = 0;
  const nestedComments = sqlSupportsNestedBlockComments(databaseType, parameterOptions?.syntaxDialect);
  let singleQuoteBackslashEscapes = false;
  let dollarTag = "";
  let parenDepth = 0;
  let lineStart = statement.from;
  let firstNonWhitespaceOnLine = -1;
  let i = statement.from;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (allowInlineSqlServerStatements && state === "none" && (ch === "$" || ch === "#") && next === "{") {
      const parameter = readSqlBracedParameterAt(sql, i, parameterOptions);
      if (parameter) {
        if (firstNonWhitespaceOnLine === -1) firstNonWhitespaceOnLine = i;
        i = parameter.end;
        continue;
      }
    }

    if (state === "none" && firstNonWhitespaceOnLine === -1 && ch !== "\n" && ch !== "\r" && !isSqlWhitespace(ch) && !startsLineComment(sql, i, databaseType, parameterOptions) && !startsBlockComment(sql, i)) {
      firstNonWhitespaceOnLine = i;
      if (parenDepth === 0) {
        const keyword = allowInlineSqlServerStatements ? sqlServerLineStatementKeywordAt(sql, i, len, parameterOptions) : softStatementKeywordAt(sql, i, databaseType, parameterOptions);
        if (keyword) {
          starts.push({ hitFrom: lineStart, from: i, keyword });
        }
      }
    } else if (allowInlineSqlServerStatements && state === "none" && parenDepth === 0 && /[A-Za-z_]/.test(ch)) {
      const keyword = sqlServerInlineStatementKeywordAt(sql, i);
      if (keyword) starts.push({ hitFrom: i, from: i, keyword });
    }

    if (ch === "\n") {
      if (state === "lineComment") state = "none";
      lineStart = i + 1;
      firstNonWhitespaceOnLine = -1;
      i += 1;
      continue;
    }

    if (state === "lineComment") {
      i += 1;
      continue;
    }

    if (state === "blockComment") {
      if (nestedComments && ch === "/" && next === "*") {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "*" && next === "/") {
        blockDepth -= 1;
        if (blockDepth === 0) state = "none";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (state === "dollar") {
      if (ch === "$") {
        const closingTag = `$${dollarTag}$`;
        if (sql.startsWith(closingTag, i)) {
          i += closingTag.length;
          state = "none";
          dollarTag = "";
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (state === "single") {
      if (ch === "\\" && next && singleQuoteBackslashEscapes) {
        i += 2;
        continue;
      }
      if (ch === "'") {
        if (next === "'") {
          i += 2;
          continue;
        }
        state = "none";
        singleQuoteBackslashEscapes = false;
      }
      i += 1;
      continue;
    }

    if (state === "double") {
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "backtick") {
      if (ch === "`") {
        if (next === "`") {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "bracket") {
      if (ch === "]") {
        if (databaseType === "sqlserver" && next === "]") {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    // state === "none"
    if ((ch === "-" && next === "-") || sqlStartsSlashLineComment(sql, i, databaseType, parameterOptions?.syntaxDialect)) {
      state = "lineComment";
      i += 2;
      continue;
    }
    if (startsHashLineComment(sql, i, databaseType, parameterOptions)) {
      state = "lineComment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      singleQuoteBackslashEscapes = backslashEscapes || startsPostgresEscapeString(sql, i, databaseType);
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      state = "backtick";
      i += 1;
      continue;
    }
    if (ch === "[" && usesBracketIdentifierQuotes(databaseType)) {
      state = "bracket";
      i += 1;
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (tagMatch) {
        dollarTag = tagMatch[0].slice(1, -1);
        i += tagMatch[0].length;
        state = "dollar";
        continue;
      }
    }
    if (ch === "(" && i !== unclosedExplainOptionsStart) {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    }
    i += 1;
  }

  return starts;
}

function softStatementKeywordAt(sql: string, pos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): string | null {
  const match = /^[A-Za-z_][\w$]*/.exec(sql.slice(pos));
  if (!match) return null;
  const keyword = match[0].toUpperCase();
  if (SOFT_STATEMENT_FUNCTION_KEYWORDS.has(keyword) && nextNonWhitespaceChar(sql, pos + match[0].length) === "(") return null;
  // COMMENT is also a common column name. Only COMMENT ON starts a standalone
  // SQL command; otherwise a line-start projection column must stay in SELECT.
  if (keyword === "COMMENT" && nextSqlWord(sql, pos + match[0].length, databaseType, parameterOptions) !== "ON") return null;
  // `WITH (` is a SQL Server table hint (`FROM t WITH (NOLOCK)`), not a CTE
  // opener — CTEs are always `WITH name AS (` / `WITH RECURSIVE name AS (`.
  // Formatters break table hints onto their own line; without this, the
  // following statement loses its run target (#10098).
  if (keyword === "WITH" && nextNonWhitespaceChar(sql, pos + match[0].length) === "(") return null;
  return softStatementStartKeywords(databaseType).has(keyword) ? keyword : null;
}

function softStatementStartKeywords(databaseType?: DatabaseType): Set<string> {
  return new Set([...COMMON_SOFT_STATEMENT_START_KEYWORDS, ...(databaseType ? (DATABASE_SOFT_STATEMENT_KEYWORDS[databaseType] ?? []) : [])]);
}

function isSetOperationQueryContinuation(sql: string, from: number, to: number, keyword: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, options?: SoftStatementRangeOptions): boolean {
  if (keyword !== "SELECT" && keyword !== "WITH") return false;
  const { words, ends } = topLevelWordsInRange(sql, from, to, databaseType, parameterOptions, 3);
  const last = words[words.length - 1];
  if (!last) return false;
  const previous = words[words.length - 2];
  const followsSetOperator = SET_OPERATION_KEYWORDS.has(last) || (SET_OPERATION_MODIFIER_KEYWORDS.has(last) && previous !== undefined && SET_OPERATION_KEYWORDS.has(previous));
  // A parenthesized operand is invisible to the word scan but still completes
  // the operator. An unparenthesized continuation can only follow trivia.
  return followsSetOperator && (!options?.sqlServerImplicitBatch || skipSqlTrivia(sql, ends[ends.length - 1]!, to, databaseType, parameterOptions) === to);
}

function isMysqlCreateTableOptionContinuation(sql: string, statementFrom: number, lineStartFrom: number, keyword: string, databaseType?: DatabaseType): boolean {
  if (databaseType && !MYSQL_CREATE_TABLE_OPTION_DATABASES.has(databaseType)) return false;
  if (keyword !== "COMMENT") return false;
  if (!startsWithMysqlCreateTable(sql, statementFrom)) return false;

  const next = nextNonWhitespaceChar(sql, lineStartFrom + keyword.length);
  return next === "=" || next === "'" || next === '"';
}

function isStarRocksCreateMaterializedViewRefreshContinuation(sql: string, statementFrom: number, lineStartFrom: number, keyword: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  if (databaseType !== "starrocks" || keyword !== "REFRESH") return false;
  if (!startsWithSqlWords(sql, statementFrom, ["CREATE", "MATERIALIZED", "VIEW"], databaseType, parameterOptions)) return false;

  const modifier = nextSqlWord(sql, lineStartFrom + keyword.length, databaseType, parameterOptions);
  return modifier !== null && STARROCKS_CREATE_MATERIALIZED_VIEW_REFRESH_MODIFIERS.has(modifier);
}

function isClickHouseAlterTableUpdateContinuation(sql: string, statementFrom: number, lineStartFrom: number, keyword: string, databaseType?: DatabaseType): boolean {
  if (databaseType !== "clickhouse" || keyword !== "UPDATE") return false;
  return CLICKHOUSE_ALTER_TABLE_HEADER.test(sql.slice(statementFrom, lineStartFrom));
}

function isMysqlAlterTableTruncatePartitionContinuation(sql: string, statementFrom: number, lineStartFrom: number, keyword: string, databaseType?: DatabaseType): boolean {
  if (databaseType !== "mysql" || keyword !== "TRUNCATE") return false;
  if (!startsWithSqlWords(sql, statementFrom, ["ALTER", "TABLE"], databaseType)) return false;
  return nextSqlWord(sql, lineStartFrom + keyword.length, databaseType) === "PARTITION";
}

function isAlterTableReplaceContinuation(sql: string, statementFrom: number, lineStartFrom: number, keyword: string, databaseType?: DatabaseType): boolean {
  if ((databaseType !== "doris" && databaseType !== "starrocks") || keyword !== "REPLACE") return false;
  if (!startsWithSqlWords(sql, statementFrom, ["ALTER", "TABLE"], databaseType)) return false;
  // `REPLACE INTO` stays a statement of its own. StarRocks swaps tables with `SWAP WITH`,
  // so only Doris has `REPLACE WITH`.
  const next = nextSqlWord(sql, lineStartFrom + keyword.length, databaseType);
  return next === "PARTITION" || (next === "WITH" && databaseType === "doris");
}

function isMergeActionContinuation(sql: string, statementFrom: number, lineStartFrom: number, keyword: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  // Oracle (and friends) allow each MERGE action on its own line after
  // `WHEN ... MATCHED THEN`, e.g. `UPDATE SET ...` (#9516); only INSERT was
  // recognized, so UPDATE/DELETE action lines split the statement in two.
  if (keyword !== "INSERT" && keyword !== "UPDATE" && keyword !== "DELETE" && keyword !== "SET") return false;
  if (!startsWithSqlWords(sql, statementFrom, ["MERGE"], databaseType, parameterOptions)) return false;
  const words = topLevelWordsInRange(sql, statementFrom, lineStartFrom, databaseType, parameterOptions).words;
  const actionWords = keyword === "SET" ? words.slice(0, -1) : words;
  if (keyword === "SET" && words[words.length - 1] !== "UPDATE") return false;
  if (actionWords[actionWords.length - 1] !== "THEN") return false;
  // A `WHEN MATCHED AND <condition> THEN` line can put arbitrary words between
  // MATCHED and THEN; find the WHEN clause that owns this THEN instead of
  // looking only at a fixed-size word window (#18048).
  for (let index = actionWords.length - 2; index >= 0; index -= 1) {
    if (actionWords[index] !== "WHEN") continue;
    if (actionWords[index + 1] === "MATCHED" || (actionWords[index + 1] === "NOT" && actionWords[index + 2] === "MATCHED")) return true;
  }
  return false;
}

function isInsertUpsertActionContinuation(sql: string, statementFrom: number, lineStartFrom: number, keyword: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  // INSERT ... ON CONFLICT / ON DUPLICATE KEY clauses may put SET/DO/UPDATE on
  // its own line; those lines are part of the INSERT, not a new statement (#17195).
  if (keyword !== "DO" && keyword !== "UPDATE" && keyword !== "SET") return false;
  if (!/\b(?:CONFLICT|DUPLICATE)\b/i.test(sql.slice(statementFrom, lineStartFrom))) return false;
  const { words, ends } = topLevelWordsInRange(sql, statementFrom, lineStartFrom, databaseType, parameterOptions);
  if (!words.includes("INSERT")) return false;

  let markerIndex = -1;
  let duplicateKey = false;
  for (let index = words.length - 1; index >= 0; index -= 1) {
    if (words[index] === "CONFLICT" && words[index - 1] === "ON") {
      // A JOIN predicate such as ON conflict.id = x.id has the same first
      // two words. Check the original tokens before suppressing a boundary.
      if (skipSqlTrivia(sql, ends[index - 1], ends[index], databaseType, parameterOptions) !== ends[index] - words[index].length) continue;
      const target = skipSqlTrivia(sql, ends[index], sql.length, databaseType, parameterOptions);
      if (sql[target] !== "(" && !startsWithSqlWords(sql, target, ["ON", "CONSTRAINT"], databaseType, parameterOptions) && !startsWithSqlWords(sql, target, ["DO", "NOTHING"], databaseType, parameterOptions) && !startsWithSqlWords(sql, target, ["DO", "UPDATE"], databaseType, parameterOptions))
        continue;
      markerIndex = index;
      break;
    }
    if (words[index] === "KEY" && words[index - 1] === "DUPLICATE" && words[index - 2] === "ON") {
      markerIndex = index;
      duplicateKey = true;
      break;
    }
  }
  if (markerIndex === -1) return false;

  const clauseWords = words.slice(markerIndex + 1);
  if (duplicateKey) return keyword === "UPDATE" && !clauseWords.includes("UPDATE");

  // Only the clause's own DO/UPDATE words advance the phase; identifiers in a
  // conflict-target WHERE predicate (e.g. `WHERE set IS TRUE`) are ignored.
  // A `DO` opens the action clause only when an action keyword follows it. The
  // segment that ends at the line break is not where the token stream ends, so
  // a bare trailing `DO` counts as the keyword only when the next line starts
  // with `UPDATE`/`NOTHING` (`ON CONFLICT (id) DO\nUPDATE SET ...`); otherwise
  // it is the last identifier of the predicate (`WHERE x = do\nDO NOTHING`, #17212).
  let phase: "target" | "do" | "do_update" | "nothing" = "target";
  let actionSetSeen = false;
  // A `SET` in the conflict clause counts only when it opens an assignment
  // (`SET col = ...`): the token scan crosses line breaks and comments, so a
  // predicate identifier named `set` never qualifies, and a trailing `set` is
  // judged by the next line's first token (#17212). A quoted or parenthesized
  // target list stays classified as the clause keyword as before, because
  // `identifier =` cannot be verified there without parsing the target.
  const opensAssignment = (clauseIndex: number): boolean => {
    const from = ends[markerIndex + 1 + clauseIndex];
    const next = nextNonWhitespaceChar(sql, from);
    if (next === "(" || next === '"' || next === "`" || next === "[") return true;
    const target = nextSqlWordToken(sql, from, databaseType, parameterOptions);
    return target !== null && nextNonWhitespaceChar(sql, target.end) === "=";
  };
  for (let index = 0; index < clauseWords.length; index += 1) {
    const word = clauseWords[index];
    if (phase === "target" && word === "DO") {
      const next = clauseWords[index + 1] ?? keyword;
      if (next === "UPDATE" || next === "NOTHING") phase = "do";
    } else if (phase === "do" && word === "UPDATE") phase = "do_update";
    else if (phase === "do" && word === "NOTHING") phase = "nothing";
    else if (phase === "do_update" && word === "SET") actionSetSeen = true;
    else if (phase === "target" && word === "SET" && opensAssignment(index)) actionSetSeen = true;
  }
  if (keyword === "DO") return phase === "target";
  if (keyword === "UPDATE") return phase === "do";
  if (phase === "do_update") return !actionSetSeen;
  return phase === "target" && !actionSetSeen;
}

function startsWithMysqlCreateTable(sql: string, statementFrom: number): boolean {
  const text = sql.slice(statementFrom, statementFrom + 256);
  return /^CREATE\s+(?:TEMPORARY\s+)?TABLE\b/i.test(text);
}

/** Top-level (paren-depth 0) keywords of `sql[from, to)`, in order, each paired
 *  with the offset just after it.
 *
 * `tailLimit` keeps only the last N words (callers that only look at the words
 * right before a position), so scanning a long fragment no longer allocates the
 * whole word list. */
function topLevelWordsInRange(sql: string, from: number, to: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, tailLimit?: number): { words: string[]; ends: number[] } {
  const words: string[] = [];
  const ends: number[] = [];
  const backslashEscapes = allowsBackslashStringEscape(databaseType);
  let state: QuoteState | "lineComment" | "blockComment" = "none";
  let blockDepth = 0;
  const nestedComments = sqlSupportsNestedBlockComments(databaseType, parameterOptions?.syntaxDialect);
  let singleQuoteBackslashEscapes = false;
  let dollarTag = "";
  let parenDepth = 0;
  let i = from;

  while (i < to) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (state === "lineComment") {
      if (ch === "\n") state = "none";
      i += 1;
      continue;
    }

    if (state === "blockComment") {
      if (nestedComments && ch === "/" && next === "*") {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "*" && next === "/") {
        blockDepth -= 1;
        if (blockDepth === 0) state = "none";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (state === "dollar") {
      if (ch === "$") {
        const closingTag = `$${dollarTag}$`;
        if (sql.startsWith(closingTag, i)) {
          i += closingTag.length;
          state = "none";
          dollarTag = "";
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (state === "single") {
      if (ch === "\\" && next && singleQuoteBackslashEscapes) {
        i += 2;
        continue;
      }
      if (ch === "'") {
        if (next === "'") {
          i += 2;
          continue;
        }
        state = "none";
        singleQuoteBackslashEscapes = false;
      }
      i += 1;
      continue;
    }

    if (state === "double") {
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "backtick") {
      if (ch === "`") {
        if (next === "`") {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "bracket") {
      if (ch === "]") {
        if (databaseType === "sqlserver" && next === "]") {
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if ((ch === "-" && next === "-") || sqlStartsSlashLineComment(sql, i, databaseType, parameterOptions?.syntaxDialect)) {
      state = "lineComment";
      i += 2;
      continue;
    }
    if (startsHashLineComment(sql, i, databaseType, parameterOptions)) {
      state = "lineComment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      singleQuoteBackslashEscapes = backslashEscapes || startsPostgresEscapeString(sql, i, databaseType);
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      state = "backtick";
      i += 1;
      continue;
    }
    if (ch === "[" && usesBracketIdentifierQuotes(databaseType)) {
      state = "bracket";
      i += 1;
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (tagMatch) {
        dollarTag = tagMatch[0].slice(1, -1);
        i += tagMatch[0].length;
        state = "dollar";
        continue;
      }
    }
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      i += 1;
      continue;
    }
    if (parenDepth === 0) {
      const word = databaseType === "sqlserver" ? sqlServerWordAt(sql, i) : /^[A-Za-z_][\w$]*/.exec(sql.slice(i))?.[0];
      if (word) {
        if (tailLimit !== undefined && words.length >= tailLimit) {
          words.shift();
          ends.shift();
        }
        words.push(word.toUpperCase());
        ends.push(i + word.length);
        i += word.length;
        continue;
      }
    }
    i += 1;
  }

  return { words, ends };
}

function nextNonWhitespaceChar(sql: string, pos: number): string | null {
  let i = pos;
  while (i < sql.length && isSqlWhitespace(sql[i])) i += 1;
  return i < sql.length ? sql[i] : null;
}

function nextSqlWord(sql: string, pos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): string | null {
  return nextSqlWordToken(sql, pos, databaseType, parameterOptions)?.word ?? null;
}

function startsWithSqlWords(sql: string, pos: number, expectedWords: readonly string[], databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  let i = pos;
  for (const expectedWord of expectedWords) {
    const token = nextSqlWordToken(sql, i, databaseType, parameterOptions);
    if (token?.word !== expectedWord) return false;
    i = token.end;
  }
  return true;
}

function nextSqlWordToken(sql: string, pos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): { word: string; end: number } | null {
  let i = pos;
  // SQL comments may legally appear anywhere whitespace can separate keywords.
  while (i < sql.length) {
    if (isSqlWhitespace(sql[i])) {
      i += 1;
      continue;
    }
    if ((sql[i] === "-" && sql[i + 1] === "-") || sqlStartsSlashLineComment(sql, i, databaseType, parameterOptions?.syntaxDialect)) {
      i += 2;
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      continue;
    }
    if (startsHashLineComment(sql, i, databaseType, parameterOptions)) {
      i += 1;
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      const commentEnd = sqlBlockCommentEnd(sql, i, databaseType, parameterOptions?.syntaxDialect);
      if (commentEnd < 0) return null;
      i = commentEnd + 2;
      continue;
    }
    break;
  }

  const match = /^[A-Za-z_][\w$]*/.exec(sql.slice(i));
  if (!match) return null;
  return { word: match[0].toUpperCase(), end: i + match[0].length };
}

function isExplainLikeKeyword(keyword: string | null): boolean {
  return keyword === "EXPLAIN" || keyword === "DESCRIBE" || keyword === "DESC";
}

function explainOptionsParenAt(sql: string, pos: number): number | null {
  const prefixMatch = /^[A-Za-z_][\w$]*/.exec(sql.slice(pos));
  if (prefixMatch?.[0]?.toUpperCase() !== "EXPLAIN") return null;

  let i = pos + prefixMatch[0].length;
  while (i < sql.length && isSqlWhitespace(sql[i])) i += 1;
  return sql[i] === "(" ? i : null;
}

function parseExplainLikePrefixAt(sql: string, pos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): { targetKeyword: string | null; isPendingPrefix: boolean } {
  const prefixMatch = /^[A-Za-z_][\w$]*/.exec(sql.slice(pos));
  const prefix = prefixMatch?.[0]?.toUpperCase();
  if (!isExplainLikeKeyword(prefix ?? null)) {
    return { targetKeyword: null, isPendingPrefix: false };
  }

  let i = pos + (prefixMatch?.[0].length ?? 0);

  const skipInlineWhitespaceAndComments = (): boolean => {
    while (i < sql.length) {
      if (sql[i] === " " || sql[i] === "\t") {
        i += 1;
        continue;
      }
      if (startsBlockComment(sql, i)) {
        const commentEnd = sqlBlockCommentEnd(sql, i, databaseType, parameterOptions?.syntaxDialect);
        if (commentEnd === -1) return false;
        i = commentEnd + 2;
        continue;
      }
      break;
    }
    return true;
  };

  if (!skipInlineWhitespaceAndComments()) {
    return { targetKeyword: null, isPendingPrefix: false };
  }

  // DESC and DESCRIBE take no options; the very next token is either the target
  // statement (e.g. `DESC UPDATE ...`) or a table/subquery (e.g. `DESC users`).
  if (prefix !== "EXPLAIN") {
    const targetMatch = /^[A-Za-z_][\w$]*/.exec(sql.slice(i));
    const targetKeyword = targetMatch?.[0]?.toUpperCase();
    return {
      targetKeyword: targetKeyword && EXPLAIN_STATEMENT_KEYWORDS.has(targetKeyword) ? targetKeyword : null,
      isPendingPrefix: false,
    };
  }

  // Scan EXPLAIN options and possible inline target statement keyword on the current line
  while (i < sql.length) {
    if (sql[i] === "\n" || sql[i] === "\r" || sql[i] === ";") break;
    if (startsLineComment(sql, i, databaseType, parameterOptions)) break;

    if (sql[i] === "(") {
      const optionsEnd = skipBalancedParens(sql, i, databaseType, parameterOptions);
      if (optionsEnd === null) return { targetKeyword: null, isPendingPrefix: true };
      i = optionsEnd;
      if (!skipInlineWhitespaceAndComments()) return { targetKeyword: null, isPendingPrefix: false };
      continue;
    }

    if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i];
      i += 1;
      while (i < sql.length && sql[i] !== quote && sql[i] !== "\n") i += 1;
      if (i < sql.length && sql[i] === quote) i += 1;
      if (!skipInlineWhitespaceAndComments()) return { targetKeyword: null, isPendingPrefix: false };
      continue;
    }

    if (sql[i] === "=" || sql[i] === ",") {
      i += 1;
      if (!skipInlineWhitespaceAndComments()) return { targetKeyword: null, isPendingPrefix: false };
      continue;
    }

    const digitMatch = /^\d+/.exec(sql.slice(i));
    if (digitMatch) {
      i += digitMatch[0].length;
      if (!skipInlineWhitespaceAndComments()) return { targetKeyword: null, isPendingPrefix: false };
      continue;
    }

    const tokenMatch = /^[A-Za-z_][\w$]*/.exec(sql.slice(i));
    if (!tokenMatch) {
      i += 1;
      continue;
    }

    const token = tokenMatch[0].toUpperCase();
    if (EXPLAIN_STATEMENT_KEYWORDS.has(token)) {
      return { targetKeyword: token, isPendingPrefix: false };
    }

    if (EXPLAIN_OPTION_KEYWORDS.has(token)) {
      i += tokenMatch[0].length;
      if (!skipInlineWhitespaceAndComments()) return { targetKeyword: null, isPendingPrefix: false };
      continue;
    }

    return { targetKeyword: null, isPendingPrefix: false };
  }

  return { targetKeyword: null, isPendingPrefix: true };
}

function skipBalancedParens(sql: string, pos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): number | null {
  let state: "none" | "single" | "double" | "lineComment" | "blockComment" = "none";
  let blockDepth = 0;
  const nestedComments = sqlSupportsNestedBlockComments(databaseType, parameterOptions?.syntaxDialect);
  let singleQuoteBackslashEscapes = false;
  let depth = 0;
  let i = pos;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (state === "lineComment") {
      if (ch === "\n") state = "none";
      i += 1;
      continue;
    }
    if (state === "blockComment") {
      if (nestedComments && ch === "/" && next === "*") {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "*" && next === "/") {
        blockDepth -= 1;
        if (blockDepth === 0) state = "none";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (state === "single") {
      if (ch === "\\" && next && singleQuoteBackslashEscapes) {
        i += 2;
        continue;
      }
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = "none";
        singleQuoteBackslashEscapes = false;
      }
      i += 1;
      continue;
    }
    if (state === "double") {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') state = "none";
      i += 1;
      continue;
    }

    if ((ch === "-" && next === "-") || sqlStartsSlashLineComment(sql, i, databaseType, parameterOptions?.syntaxDialect)) {
      state = "lineComment";
      i += 2;
      continue;
    }
    if (startsHashLineComment(sql, i, databaseType, parameterOptions)) {
      state = "lineComment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      singleQuoteBackslashEscapes = startsPostgresEscapeString(sql, i, databaseType);
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }

  return null;
}

export function startsLineComment(sql: string, pos: number, databaseType?: DatabaseType, parameterOptions?: SqlLineCommentOptions): boolean {
  return (
    (sql[pos] === "-" && sql[pos + 1] === "-" && (parameterOptions?.dashCommentAt?.(sql, pos) ?? true)) ||
    sqlStartsSlashLineComment(sql, pos, databaseType, parameterOptions?.syntaxDialect) ||
    (parameterOptions?.hashLineComments !== false && startsHashLineComment(sql, pos, databaseType, parameterOptions))
  );
}

export function startsHashLineComment(sql: string, pos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): boolean {
  const effectiveDatabaseType = statementParsingDatabaseType(databaseType, parameterOptions);
  if (effectiveDatabaseType === "clickhouse") return sql[pos] === "#" && (sql[pos + 1] === " " || sql[pos + 1] === "!");
  // Oracle/SQLServer allow # in identifiers; PG uses it in operators such as #>>.
  if ((effectiveDatabaseType !== undefined && (ORACLE_LIKE_PL_SQL_DATABASES.has(effectiveDatabaseType) || POSTGRES_FAMILY_DATABASES.has(effectiveDatabaseType))) || effectiveDatabaseType === "sqlserver" || sql[pos] !== "#") return false;
  return readSqlBracedParameterAt(sql, pos, parameterOptions)?.syntax !== "mybatis";
}

function startsBlockComment(sql: string, pos: number): boolean {
  return sql[pos] === "/" && sql[pos + 1] === "*";
}

export function findSqlBlockCommentEnd(sql: string, from: number, databaseType?: DatabaseType): number {
  return sqlBlockCommentEnd(sql, from, databaseType);
}

function trimRangeEnd(sql: string, from: number, to: number): number {
  let end = to;
  while (end > from && isSqlWhitespace(sql[end - 1])) {
    end -= 1;
  }
  return end;
}

function trimRangeEndBeforeNextBoundary(sql: string, from: number, nextBoundaryFrom: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): number {
  const backslashEscapes = allowsBackslashStringEscape(databaseType);
  let blockDepth = 0;
  const nestedComments = sqlSupportsNestedBlockComments(databaseType, parameterOptions?.syntaxDialect);
  let singleQuoteBackslashEscapes = false;
  let state: QuoteState | "lineComment" | "blockComment" = "none";
  let dollarTag = "";
  let lastContentEnd = from;
  let i = from;

  while (i < nextBoundaryFrom) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (state === "lineComment") {
      if (ch === "\n") state = "none";
      i += 1;
      continue;
    }

    if (state === "blockComment") {
      if (nestedComments && ch === "/" && next === "*") {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "*" && next === "/") {
        blockDepth -= 1;
        if (blockDepth === 0) state = "none";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (state === "dollar") {
      lastContentEnd = i + 1;
      if (ch === "$") {
        const closingTag = `$${dollarTag}$`;
        if (sql.startsWith(closingTag, i)) {
          i += closingTag.length;
          lastContentEnd = i;
          state = "none";
          dollarTag = "";
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (state === "single") {
      lastContentEnd = i + 1;
      if (ch === "\\" && next && singleQuoteBackslashEscapes) {
        i += 2;
        lastContentEnd = i;
        continue;
      }
      if (ch === "'") {
        if (next === "'") {
          i += 2;
          lastContentEnd = i;
          continue;
        }
        state = "none";
        singleQuoteBackslashEscapes = false;
      }
      i += 1;
      continue;
    }

    if (state === "double") {
      lastContentEnd = i + 1;
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          lastContentEnd = i;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "backtick") {
      lastContentEnd = i + 1;
      if (ch === "`") {
        if (next === "`") {
          i += 2;
          lastContentEnd = i;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if (state === "bracket") {
      lastContentEnd = i + 1;
      if (ch === "]") {
        if (databaseType === "sqlserver" && next === "]") {
          lastContentEnd = i + 2;
          i += 2;
          continue;
        }
        state = "none";
      }
      i += 1;
      continue;
    }

    if ((ch === "-" && next === "-") || sqlStartsSlashLineComment(sql, i, databaseType, parameterOptions?.syntaxDialect)) {
      state = "lineComment";
      i += 2;
      continue;
    }
    if (startsHashLineComment(sql, i, databaseType, parameterOptions)) {
      state = "lineComment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      singleQuoteBackslashEscapes = backslashEscapes || startsPostgresEscapeString(sql, i, databaseType);
      lastContentEnd = i + 1;
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      lastContentEnd = i + 1;
      i += 1;
      continue;
    }
    if (ch === "`") {
      state = "backtick";
      lastContentEnd = i + 1;
      i += 1;
      continue;
    }
    if (ch === "[" && usesBracketIdentifierQuotes(databaseType)) {
      state = "bracket";
      lastContentEnd = i + 1;
      i += 1;
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (tagMatch) {
        state = "dollar";
        dollarTag = tagMatch[0].slice(1, -1);
        i += tagMatch[0].length;
        lastContentEnd = i;
        continue;
      }
    }

    if (!isSqlWhitespace(ch)) {
      lastContentEnd = i + 1;
    }
    i += 1;
  }

  return trimRangeEnd(sql, from, lastContentEnd);
}

function isSqlWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isOpenGaussOracleCompatibility(databaseType?: DatabaseType, options?: SqlParameterOptions): boolean {
  if (databaseType !== "opengauss") return false;
  const mode = options?.compatibilityMode?.trim().toUpperCase();
  // Unknown mode is handled conservatively so an A-mode package is never
  // split into executable fragments before metadata loading finishes.
  return mode === undefined || mode === "A";
}

export function statementParsingDatabaseType(databaseType?: DatabaseType, options?: SqlParameterOptions): DatabaseType | undefined {
  if (options?.rangeDialect) return options.rangeDialect;
  if (databaseType === "jdbc") {
    switch (options?.syntaxDialect) {
      case "mysql":
        return "mysql";
      case "postgres":
        return "postgres";
      case "sqlserver":
        return "sqlserver";
      case "oracle":
        return "oracle";
      case "clickhouse":
        return "clickhouse";
      default:
        return databaseType;
    }
  }
  if (databaseType !== "kingbase") return databaseType;
  switch (options?.compatibilityMode?.trim().toLowerCase()) {
    case "oracle":
      return "gaussdb";
    case "mysql":
      return "mysql";
    case "sqlserver":
      return "sqlserver";
    case "pg":
    case "postgres":
    case "postgresql":
      return "postgres";
    default:
      return "kingbase";
  }
}

export function sqlStatementParameterOptionsForCompatibility(databaseType?: DatabaseType, compatibilityMode?: string): SqlParameterOptions | undefined {
  if (databaseType === "kingbase") return { compatibilityMode: compatibilityMode?.trim() };
  if (databaseType !== "opengauss") return undefined;
  // Keep the browser-side splitter aligned with the backend's conservative
  // behavior while the compatibility probe is still cold or unavailable.
  return { compatibilityMode: compatibilityMode?.trim() || "A" };
}

export function isOracleLikeDatabase(databaseType?: DatabaseType, options?: SqlParameterOptions): boolean {
  databaseType = statementParsingDatabaseType(databaseType, options);
  // An unresolved Kingbase mode keeps the legacy lexer, but must not split a
  // recognizable PL/SQL block before mode metadata arrives.
  return !!databaseType && (databaseType === "kingbase" || ORACLE_LIKE_PL_SQL_DATABASES.has(databaseType) || isOpenGaussOracleCompatibility(databaseType, options));
}

function isPostgresFamilyDatabase(databaseType?: DatabaseType): boolean {
  return !!databaseType && POSTGRES_FAMILY_DATABASES.has(databaseType);
}

function isOracleStyleRoutineDatabase(databaseType?: DatabaseType): boolean {
  return isPostgresFamilyDatabase(databaseType) || databaseType === "jdbc" || databaseType === "hive";
}

/**
 * Whether a statement must stay a single statement instead of being cut at its inner semicolons:
 * Oracle PL/SQL blocks on Oracle-like dialects, and the Oracle-style routine bodies that a
 * PostgreSQL-family connection reaches on a GaussDB/openGauss Oracle-compatibility server,
 * as well as generic JDBC and Hive drivers reaching ArgoDB/Inceptor procedure bodies (#12321).
 */
export function keepsOracleStyleBlockTogether(sql: string, databaseType?: DatabaseType, options?: SqlParameterOptions): boolean {
  if (isOraclePlSqlStatement(sql, databaseType, options)) return true;
  return isOracleStyleRoutineDatabase(databaseType) && startsWithOracleStyleRoutineBody(sql, databaseType);
}

export function isOraclePlSqlStatement(sql: string, databaseType?: DatabaseType, options?: SqlParameterOptions): boolean {
  return isOracleLikeDatabase(databaseType, options) && startsWithOraclePlSqlBlock(sql, databaseType);
}

function isSapHanaScriptBlockDatabase(databaseType?: DatabaseType): boolean {
  return databaseType === "saphana";
}

function isSapHanaScriptBlockStatement(sql: string, databaseType?: DatabaseType): boolean {
  return isSapHanaScriptBlockDatabase(databaseType) && startsWithSapHanaScriptBlock(sql, databaseType);
}

function isFirebirdRoutineBlockDatabase(databaseType?: DatabaseType): boolean {
  return databaseType === "firebird";
}

export function isSqliteTriggerBlockDatabase(databaseType?: DatabaseType): boolean {
  return databaseType === "sqlite" || databaseType === "rqlite" || databaseType === "turso" || databaseType === "cloudflare-d1";
}

function isFirebirdRoutineBlockStatement(sql: string, databaseType?: DatabaseType): boolean {
  return isFirebirdRoutineBlockDatabase(databaseType) && startsWithFirebirdRoutineBlock(sql);
}

export function isMysqlRoutineBlockDatabase(databaseType?: DatabaseType): boolean {
  return !!databaseType && MYSQL_ROUTINE_BLOCK_DATABASES.has(databaseType);
}

function startsWithMysqlRoutineBlock(sql: string, parameterOptions?: SqlParameterOptions, databaseType?: DatabaseType): boolean {
  return isMysqlRoutineDdlStart(sql, parameterOptions, databaseType) && mysqlRoutineTokensContainBegin(mysqlRoutineTokens(sql, parameterOptions, 0, sql.length, "none", databaseType).tokens);
}

function mysqlRoutineTokensContainBegin(tokens: readonly MysqlRoutineToken[]): boolean {
  return tokens.some((token) => token.kind === "word" && token.value === "BEGIN");
}

function isMysqlRoutineDdlStart(sql: string, parameterOptions?: SqlParameterOptions, databaseType?: DatabaseType): boolean {
  return isMysqlRoutineDdlStartFromWords(mysqlRoutineWords(sql, parameterOptions, databaseType).slice(0, 16));
}

/** First 16 word tokens, scanned without ever visiting the tail of `tokens` -
 * the routine-detection check only ever needs this small fixed-size prefix. */
function mysqlRoutineDdlStartWords(tokens: readonly MysqlRoutineToken[], limit = 16): string[] {
  const words: string[] = [];
  for (const token of tokens) {
    if (token.kind !== "word") continue;
    words.push(token.value);
    if (words.length >= limit) break;
  }
  return words;
}

function isMysqlRoutineDdlStartFromWords(words: readonly string[]): boolean {
  if (words[0] !== "CREATE") return false;

  for (const word of words.slice(1)) {
    if (MYSQL_ROUTINE_OBJECT_TYPES.has(word)) return true;
    if (MYSQL_NON_ROUTINE_CREATE_TYPES.has(word)) return false;
  }
  return false;
}

/**
 * Incremental, resumable equivalent of walking `mysqlRoutineTokens(...)` with a
 * fresh `blockStack`/`sawBegin` on every call. Driven token-by-token from
 * `mysqlRoutineBlockIsCompleteUpTo` in splitSqlStatementRanges, so a routine body
 * with N internal semicolons costs O(N) total instead of O(N^2) (re-walking the
 * whole BEGIN/CASE/END nesting from the top on every semicolon while typing).
 *
 * Semantics mirror the non-incremental token walk exactly: `lastWordToken` plays
 * the role of the previous word token (both reset to null once a semicolon is
 * crossed), and `pendingEndAwaitingSuffix` defers resolving an "END" token's
 * effect on `blockStack` until the following token arrives, which plays the role
 * of next-word lookahead without needing to revisit already-processed tokens.
 */
interface MysqlRoutineBlockCompleteness {
  processedTokenCount: number;
  blockStack: Array<"BEGIN" | "CASE">;
  sawBegin: boolean;
  lastWordToken: string | null;
  pendingEndAwaitingSuffix: boolean;
  lastTokenKind: "word" | "semicolon" | null;
}

function newMysqlRoutineBlockCompleteness(): MysqlRoutineBlockCompleteness {
  return { processedTokenCount: 0, blockStack: [], sawBegin: false, lastWordToken: null, pendingEndAwaitingSuffix: false, lastTokenKind: null };
}

/** Folds any `tokens` not yet seen into `state` and returns whether the routine body is complete so far. */
function advanceMysqlRoutineBlockCompleteness(state: MysqlRoutineBlockCompleteness, tokens: readonly MysqlRoutineToken[]): boolean {
  while (state.processedTokenCount < tokens.length) {
    const token = tokens[state.processedTokenCount];
    state.processedTokenCount += 1;

    if (token.kind === "semicolon") {
      if (state.pendingEndAwaitingSuffix) {
        state.blockStack.pop();
        state.pendingEndAwaitingSuffix = false;
      }
      state.lastWordToken = null;
      state.lastTokenKind = "semicolon";
      continue;
    }

    const value = token.value;
    if (state.pendingEndAwaitingSuffix) {
      if (value === "CASE") {
        if (state.blockStack[state.blockStack.length - 1] === "CASE") state.blockStack.pop();
      } else if (!MYSQL_CONTROL_BLOCK_SUFFIXES.has(value)) {
        state.blockStack.pop();
      }
      state.pendingEndAwaitingSuffix = false;
    }

    if (value === "BEGIN") {
      if (state.lastWordToken !== "END") {
        state.sawBegin = true;
        state.blockStack.push("BEGIN");
      }
    } else if (value === "CASE") {
      if (state.lastWordToken !== "END") {
        state.blockStack.push("CASE");
      }
    } else if (value === "END" && state.sawBegin) {
      state.pendingEndAwaitingSuffix = true;
    }
    state.lastWordToken = value;
    state.lastTokenKind = "word";
  }

  return state.sawBegin && state.blockStack.length === 0 && state.lastTokenKind === "semicolon";
}

function mysqlRoutineWords(sql: string, parameterOptions?: SqlParameterOptions, databaseType?: DatabaseType): string[] {
  return mysqlRoutineTokens(sql, parameterOptions, 0, sql.length, "none", databaseType)
    .tokens.filter((token): token is { kind: "word"; value: string } => token.kind === "word")
    .map((token) => token.value);
}

type MysqlRoutineToken = { kind: "word" | "semicolon"; value: string };
type MysqlRoutineLexState = QuoteState | "lineComment" | "blockComment";

const MYSQL_ROUTINE_WORD_RE = /[A-Za-z_][\w$]*/y;

/**
 * Tokenizes `sql` starting at `fromIndex` (resuming from `initialState`, the lexer
 * state left over from any earlier chunk) and stops at `toIndex`. Callers that
 * re-check an ever-growing prefix on every semicolon (see splitSqlStatementRanges)
 * rely on this being resumable so they only re-scan the newly typed suffix instead
 * of the whole prefix from scratch every time.
 */
function mysqlRoutineTokens(
  sql: string,
  parameterOptions?: SqlLineCommentOptions,
  fromIndex = 0,
  toIndex = sql.length,
  initialState: MysqlRoutineLexState = "none",
  databaseType?: DatabaseType,
  initialBlockDepth = 0,
): { tokens: MysqlRoutineToken[]; endState: MysqlRoutineLexState; blockDepth: number } {
  const tokens: MysqlRoutineToken[] = [];
  let state: MysqlRoutineLexState = initialState;
  let blockDepth = initialBlockDepth;
  const nestedComments = sqlSupportsNestedBlockComments(databaseType, parameterOptions?.syntaxDialect);
  let i = fromIndex;

  while (i < toIndex) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (state === "lineComment") {
      if (ch === "\n") state = "none";
      i += 1;
      continue;
    }
    if (state === "blockComment") {
      if (nestedComments && ch === "/" && next === "*") {
        blockDepth++;
        i += 2;
        continue;
      }
      if (ch === "*" && next === "/") {
        if (--blockDepth === 0) state = "none";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (state === "single") {
      // mysqlRoutineTokens runs only for MYSQL_ROUTINE_BLOCK_DATABASES (all MySQL-family), so
      // backslash escaping here (and in the double branch below) is unconditionally correct.
      if (ch === "\\" && next) {
        i += 2;
        continue;
      }
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") state = "none";
      i += 1;
      continue;
    }
    if (state === "double") {
      if (ch === "\\" && next) {
        i += 2;
        continue;
      }
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') state = "none";
      i += 1;
      continue;
    }
    if (state === "backtick") {
      if (ch === "`" && next === "`") {
        i += 2;
        continue;
      }
      if (ch === "`") state = "none";
      i += 1;
      continue;
    }

    // Use the outer scanner's comment policy so 1--1; cannot hide END.
    if (startsLineComment(sql, i, databaseType, parameterOptions)) {
      state = "lineComment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      state = "backtick";
      i += 1;
      continue;
    }
    if (ch === ";") {
      tokens.push({ kind: "semicolon", value: ";" });
      i += 1;
      continue;
    }

    MYSQL_ROUTINE_WORD_RE.lastIndex = i;
    const word = MYSQL_ROUTINE_WORD_RE.exec(sql)?.[0];
    if (word) {
      tokens.push({ kind: "word", value: word.toUpperCase() });
      i += word.length;
      continue;
    }
    i += 1;
  }

  return { tokens, endState: state, blockDepth };
}

function startsWithOraclePlSqlBlock(sql: string, databaseType?: DatabaseType): boolean {
  return startsWithOraclePlSqlBlockWords(oraclePlSqlWords(sql, databaseType));
}

/** Whether the statement opens with Oracle's `WITH [FUNCTION|PROCEDURE ...]` inline PL/SQL
 * declaration section (Oracle 12c `plsql_declarations`, also accepted by DM8 — issue #11275). */
function isOracleWithFunctionDeclaration(words: readonly string[]): boolean {
  return words[0] === "WITH" && (words[1] === "FUNCTION" || words[1] === "PROCEDURE");
}

function startsWithOraclePlSqlBlockWords(words: readonly string[]): boolean {
  const first = words[0];
  if (!first) return false;
  if (ORACLE_PL_SQL_BLOCK_STARTERS.has(first)) return first !== "BEGIN" || words[1] !== "TRANSACTION";
  if (first === "WITH") return isOracleWithFunctionDeclaration(words);
  if (first !== "CREATE") return false;

  const index = skipOraclePlSqlCreateModifiers(words, 1);
  // PACKAGE BODY / TYPE BODY are programmable blocks with an outer END.
  if (words[index] === "PACKAGE" && words[index + 1] === "BODY") return true;
  if (words[index] === "TYPE" && words[index + 1] === "BODY") return true;
  // Plain CREATE TYPE ... AS OBJECT (...); is ordinary SQL terminated by ';'.
  if (words[index] === "TYPE") return false;
  return ORACLE_PL_SQL_CREATE_OBJECT_TYPES.has(words[index] ?? "");
}

/**
 * Whether the statement is a routine whose body is written in Oracle PL/SQL syntax
 * (`CREATE [OR REPLACE] PROCEDURE|FUNCTION ... { AS | IS } { DECLARE | BEGIN }`, plus the
 * Oracle-only `PACKAGE BODY` / `TYPE BODY` forms).
 *
 * This is deliberately narrower than `startsWithOraclePlSqlBlock`: a PostgreSQL connection only
 * sees this shape when the server is a GaussDB/openGauss instance in Oracle (A) compatibility
 * mode, because PostgreSQL itself requires a dollar-quoted or string body (`AS $$ ... $$`,
 * `AS 'body'`) and has no `PACKAGE`/`TYPE BODY`.
 */
function startsWithOracleStyleRoutineBody(sql: string, databaseType?: DatabaseType): boolean {
  const words = oraclePlSqlWords(sql, databaseType);
  if (words[0] !== "CREATE") return false;

  const index = skipOraclePlSqlCreateModifiers(words, 1);
  if ((words[index] === "PACKAGE" || words[index] === "TYPE") && words[index + 1] === "BODY") return true;
  if (words[index] !== "FUNCTION" && words[index] !== "PROCEDURE") return false;
  return routineBodyStartsAtPlsqlKeyword(sql, databaseType);
}

/**
 * The body introducer of an Oracle-style routine has to be the DECLARE/BEGIN keyword itself.
 * Declarations may follow `AS`/`IS` with or without the optional `DECLARE`, while a PostgreSQL
 * body opens with `$$`, `$tag$` or a quoted string there, so only a bare identifier matches.
 */
function routineBodyStartsAtPlsqlKeyword(sql: string, databaseType?: DatabaseType): boolean {
  const tokens = oraclePlSqlTokens(sql, databaseType);
  for (const token of tokens) {
    if (token.kind !== "word" || (token.value !== "AS" && token.value !== "IS")) continue;
    return nextWordAtPlsqlBodyKeyword(sql, token.to, databaseType);
  }
  return false;
}

function nextWordAtPlsqlBodyKeyword(sql: string, from: number, databaseType?: DatabaseType): boolean {
  let i = from;
  while (i < sql.length) {
    const ch = sql[i];
    if (isSqlWhitespace(ch)) {
      i += 1;
      continue;
    }
    if ((ch === "-" && sql[i + 1] === "-") || sqlStartsSlashLineComment(sql, i, databaseType)) {
      const newline = sql.indexOf("\n", i);
      i = newline === -1 ? sql.length : newline + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const close = sqlBlockCommentEnd(sql, i, databaseType);
      i = close === -1 ? sql.length : close + 2;
      continue;
    }
    break;
  }
  const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i, i + 16))?.[0];
  const upper = word?.toUpperCase();
  return upper === "DECLARE" || upper === "BEGIN";
}

function startsWithPostgresDollarQuotedRoutinePrefix(sql: string, databaseType?: DatabaseType): boolean {
  const words = oraclePlSqlWords(sql, databaseType);
  if (words[0] !== "CREATE") return false;
  const objectIndex = skipOraclePlSqlCreateModifiers(words, 1);
  return (words[objectIndex] === "FUNCTION" || words[objectIndex] === "PROCEDURE") && words[words.length - 1] === "AS";
}

/** Skip OR REPLACE / FORCE / NOFORCE / EDITIONABLE modifiers after CREATE. */
function skipOraclePlSqlCreateModifiers(words: readonly string[], startIndex: number): number {
  let index = startIndex;
  while (index < words.length) {
    if (words[index] === "OR" && words[index + 1] === "REPLACE") {
      index += 2;
      continue;
    }
    if (["FORCE", "NOFORCE", "EDITIONABLE", "NONEDITIONABLE"].includes(words[index] ?? "")) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function startsWithSapHanaScriptBlock(sql: string, databaseType?: DatabaseType): boolean {
  const words = oraclePlSqlWords(sql, databaseType);
  if (words[0] === "DO") return true;
  let index = 1;
  if (words[0] === "CREATE" && words[index] === "OR" && words[index + 1] === "REPLACE") index += 2;
  if (words[0] !== "CREATE" && words[0] !== "ALTER") return false;
  if (!(["PROCEDURE", "FUNCTION", "TRIGGER"] as const).includes(words[index] as "PROCEDURE" | "FUNCTION" | "TRIGGER")) return false;
  // HANA also accepts ALTER PROCEDURE ... RECOMPILE. Require a SQLScript body
  // before treating it as a block so ordinary metadata ALTER statements still
  // terminate at their first semicolon.
  return words.includes("BEGIN");
}

function sapHanaScriptBlockIsComplete(sql: string, databaseType?: DatabaseType): boolean {
  if (!startsWithSapHanaScriptBlock(sql, databaseType)) return false;

  const lastNewline = sql.lastIndexOf("\n");
  if (
    lastNewline >= 0 &&
    !sql
      .slice(lastNewline + 1)
      .trimStart()
      .toUpperCase()
      .startsWith("END;")
  )
    return false;

  const tokens = oraclePlSqlTokens(sql, databaseType);
  let blockDepth = 0;
  let caseDepth = 0;
  let sawBegin = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "word") continue;

    if (token.value === "BEGIN") {
      if (previousAdjacentWord(sql, tokens, index) === "END") continue;
      blockDepth += 1;
      sawBegin = true;
      continue;
    }
    if (token.value === "CASE") {
      if (previousAdjacentWord(sql, tokens, index) !== "END") caseDepth += 1;
      continue;
    }
    if (token.value === "END") {
      const next = nextAdjacentWord(sql, tokens, index);
      if (SAP_HANA_SCRIPT_BLOCK_TERMINATORS.has(next ?? "")) continue;
      if (caseDepth > 0) {
        caseDepth -= 1;
      } else if (blockDepth > 0) {
        blockDepth -= 1;
      }
    }
  }

  return sawBegin && blockDepth === 0 && caseDepth === 0 && tokens[tokens.length - 1]?.kind === "semicolon";
}

const FIREBIRD_ROUTINE_OBJECT_TYPES = new Set(["PROCEDURE", "FUNCTION", "TRIGGER"]);

function startsWithFirebirdRoutineBlock(sql: string): boolean {
  const words = oraclePlSqlWords(sql);
  if (words.length === 0) return false;
  const first = words[0];
  if (first === "EXECUTE" && words[1] === "BLOCK") return true;
  if (first !== "CREATE" && first !== "RECREATE" && first !== "ALTER") return false;
  let index = 1;
  if (words[index] === "OR" && (words[index + 1] === "ALTER" || words[index + 1] === "REPLACE")) {
    index += 2;
  }
  const objectType = words[index];
  if (objectType === "PACKAGE") {
    if (words[index + 1] !== "BODY") return false;
  } else if (!objectType || !FIREBIRD_ROUTINE_OBJECT_TYPES.has(objectType)) {
    return false;
  }
  if (first === "ALTER") {
    // Firebird accepts `ALTER TRIGGER name ACTIVE/INACTIVE;`. Only treat ALTER
    // as a routine block when it defines a body via AS or BEGIN.
    return words.includes("AS") || words.includes("BEGIN");
  }
  return true;
}

function firebirdRoutineBlockIsComplete(sql: string): boolean {
  return startsWithFirebirdRoutineBlock(sql) && beginEndBlockIsClosed(sql);
}

/** SQLite `CREATE [TEMP | TEMPORARY] TRIGGER ...`; its body is `BEGIN ... END`. */
function startsWithSqliteTriggerBlock(sql: string): boolean {
  const [first, second, third] = oraclePlSqlWords(sql);
  if (first !== "CREATE") return false;
  return second === "TRIGGER" || ((second === "TEMP" || second === "TEMPORARY") && third === "TRIGGER");
}

function sqliteTriggerBlockIsComplete(sql: string): boolean {
  // Match sqlite3_complete(): a WHEN expression may end with CASE ... END just before BEGIN.
  const tokens = oraclePlSqlTokens(sql, undefined, true);
  const n = tokens.length;
  return tokens[n - 3]?.kind === "semicolon" && tokens[n - 2]?.value === "END" && tokens[n - 1]?.kind === "semicolon";
}

/** Whether a Firebird BEGIN ... END body (including CASE expressions) has closed. */
function beginEndBlockIsClosed(sql: string): boolean {
  const tokens = oraclePlSqlTokens(sql);
  let blockDepth = 0;
  let caseDepth = 0;
  let sawBegin = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "word") continue;

    if (token.value === "BEGIN") {
      if (previousAdjacentWord(sql, tokens, index) === "END") continue;
      blockDepth += 1;
      sawBegin = true;
      continue;
    }
    if (token.value === "CASE") {
      if (previousAdjacentWord(sql, tokens, index) !== "END") caseDepth += 1;
      continue;
    }
    if (token.value === "END") {
      if (caseDepth > 0) {
        caseDepth -= 1;
      } else if (blockDepth > 0) {
        blockDepth -= 1;
      }
    }
  }

  return sawBegin && blockDepth === 0 && caseDepth === 0 && tokens[tokens.length - 1]?.kind === "semicolon";
}

const DB2_ROUTINE_OBJECT_TYPES = new Set(["PROCEDURE", "FUNCTION", "TRIGGER"]);
// SQL PL control-flow openers tracked on the nesting stack. `FOR` is deliberately
// absent: it also appears in `SELECT ... FOR UPDATE` and `DECLARE ... HANDLER FOR`,
// so a `FOR ... DO` loop body is recognized by its `DO`. `REPEAT` is absent for the
// same reason (it is also a scalar function name); an unmatched `END REPEAT` closer
// is a harmless no-op on the stack.
const DB2_ROUTINE_BLOCK_OPENERS = new Set(["BEGIN", "CASE", "IF", "LOOP", "WHILE"]);
// Keywords that may directly follow `END` to name the block being closed. A bare
// `END` — optionally followed by the compound's label — closes the innermost block.
const DB2_ROUTINE_BLOCK_CLOSERS = new Set(["CASE", "FOR", "IF", "LOOP", "REPEAT", "WHILE"]);

function isDb2RoutineBlockDatabase(databaseType?: DatabaseType): boolean {
  return databaseType === "db2";
}

function isDb2RoutineBlockStatement(sql: string, databaseType?: DatabaseType): boolean {
  return isDb2RoutineBlockDatabase(databaseType) && startsWithDb2RoutineBlock(sql);
}

/**
 * DB2 SQL PL routines embed the body in the DDL text itself
 * (`CREATE [OR REPLACE] PROCEDURE|FUNCTION|TRIGGER ... BEGIN ... END`), so every
 * internal `;` must stay inside the statement instead of terminating it — otherwise
 * the first `DECLARE x DATE;` fragment already fails on the server with SQLCODE -104.
 * `CREATE FUNCTION ... RETURN <expr>;` has no `BEGIN` and keeps splitting normally.
 */
function startsWithDb2RoutineBlock(sql: string): boolean {
  const words = oraclePlSqlWords(sql);
  if (words[0] !== "CREATE") return false;
  let index = 1;
  if (words[index] === "OR" && words[index + 1] === "REPLACE") index += 2;
  if (!DB2_ROUTINE_OBJECT_TYPES.has(words[index] ?? "")) return false;
  return words.includes("BEGIN");
}

/**
 * Incremental, resumable equivalent of walking `db2RoutineTokens(...)` with a fresh
 * `blockStack`/`sawBegin` on every call (the former `db2RoutineBlockClosureIndex`
 * walk). Driven token-by-token from `db2RoutineBlockIsCompleteUpTo` in
 * splitSqlStatementRanges, so a routine body with N internal semicolons costs O(N)
 * total instead of O(N^2) (re-tokenizing the whole prefix and re-walking the whole
 * BEGIN/CASE/IF/LOOP/WHILE nesting from the top on every semicolon while typing).
 *
 * Semantics mirror the non-incremental token walk exactly: `lastToken` plays the role
 * of `previousAdjacentWord` (adjacency resolved from source positions), and
 * `pendingEndAwaitingSuffix` defers an "END" token's effect on `blockStack` until the
 * following token arrives, which plays the role of `nextAdjacentWord` lookahead without
 * needing to revisit already-processed tokens. `closed` records the walk's completion
 * marker (the `END` that closed the routine's outermost `BEGIN` has been consumed).
 */
interface Db2RoutineBlockCompleteness {
  processedTokenCount: number;
  blockStack: string[];
  sawBegin: boolean;
  closed: boolean;
  pendingEndAwaitingSuffix: boolean;
  /** `to` of the pending `END` token, for its lookahead adjacency check. */
  pendingEndTo: number;
  /** Raw previous token (`null` after a semicolon), playing `previousAdjacentWord`. */
  lastToken: Db2RoutineToken | null;
}

function newDb2RoutineBlockCompleteness(): Db2RoutineBlockCompleteness {
  return { processedTokenCount: 0, blockStack: [], sawBegin: false, closed: false, pendingEndAwaitingSuffix: false, pendingEndTo: 0, lastToken: null };
}

/** Folds any `tokens` not yet seen into `state` and returns whether the routine's outermost `BEGIN` has been closed by a final `END` so far. */
function advanceDb2RoutineBlockCompleteness(state: Db2RoutineBlockCompleteness, tokens: readonly Db2RoutineToken[], sql: string): boolean {
  while (state.processedTokenCount < tokens.length) {
    const token = tokens[state.processedTokenCount];
    state.processedTokenCount += 1;

    if (state.pendingEndAwaitingSuffix) {
      if (token.kind === "word" && isSourceAdjacentGap(sql, state.pendingEndTo, token.from) && DB2_ROUTINE_BLOCK_CLOSERS.has(token.value)) {
        // `END IF` / `END LOOP` / ... / `END FOR` closes the matching opener;
        // tolerate a mismatched stack instead of corrupting it further.
        const match = state.blockStack.lastIndexOf(token.value);
        if (match !== -1) state.blockStack.length = match;
      } else if (state.blockStack.length > 0) {
        // Bare `END` (optionally `END <label>`, or `END` right before `;`) closes the innermost block.
        state.blockStack.pop();
      }
      if (state.sawBegin && state.blockStack.length === 0 && !state.closed) state.closed = true;
      state.pendingEndAwaitingSuffix = false;
    }

    if (token.kind === "semicolon") {
      // Semicolons break adjacency scans in both directions.
      state.lastToken = null;
      continue;
    }

    const previousTokenIsEndWord = state.lastToken !== null && state.lastToken.value === "END" && isSourceAdjacentGap(sql, state.lastToken.to, token.from);
    state.lastToken = token;

    const value = token.value;
    if (value === "END") {
      // Defer this `END`'s stack effect until the next token arrives.
      state.pendingEndAwaitingSuffix = true;
      state.pendingEndTo = token.to;
      continue;
    }
    // The word right after a source-adjacent `END` (its closer or label) was already
    // consumed when the END resolved its stack effect.
    if (previousTokenIsEndWord) continue;
    if (value === "DO") {
      // `WHILE cond DO` already pushed WHILE; any other `DO` opens a FOR loop body.
      if (state.blockStack[state.blockStack.length - 1] !== "WHILE") state.blockStack.push("FOR");
      continue;
    }
    if (DB2_ROUTINE_BLOCK_OPENERS.has(value)) {
      state.blockStack.push(value);
      if (value === "BEGIN") state.sawBegin = true;
    }
  }

  return state.closed;
}

type Db2RoutineToken = { kind: "word" | "semicolon"; value: string; from: number; to: number };
type Db2RoutineLexState = "none" | "single" | "double" | "lineComment" | "blockComment";

/**
 * Tokenizes `sql` starting at `fromIndex` (resuming from `initialState`, the lexer
 * state left over from any earlier chunk) and stops at `toIndex`, with exactly the
 * string/identifier/comment rules of `oraclePlSqlTokens` so the produced token
 * stream matches it token for token. Callers that re-check an ever-growing prefix
 * on every semicolon (see splitSqlStatementRanges) rely on this being resumable so
 * they only scan the newly added suffix instead of the whole prefix from scratch
 * every time. DB2 follows the SQL standard: no backslash escaping inside quotes.
 */
function db2RoutineTokens(sql: string, fromIndex = 0, toIndex = sql.length, initialState: Db2RoutineLexState = "none"): { tokens: Db2RoutineToken[]; endState: Db2RoutineLexState } {
  const tokens: Db2RoutineToken[] = [];
  let state: Db2RoutineLexState = initialState;
  let i = fromIndex;

  while (i < toIndex) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (state === "lineComment") {
      if (ch === "\n") state = "none";
      i += 1;
      continue;
    }
    if (state === "blockComment") {
      if (ch === "*" && next === "/") {
        state = "none";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (state === "single") {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") state = "none";
      i += 1;
      continue;
    }
    if (state === "double") {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') state = "none";
      i += 1;
      continue;
    }

    if (ch === "-" && next === "-") {
      state = "lineComment";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }
    if (ch === ";") {
      tokens.push({ kind: "semicolon", value: ";", from: i, to: i + 1 });
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const from = i;
      i += 1;
      // Words are scanned on the full `sql` (like `oraclePlSqlTokens`): the callers'
      // chunk boundaries sit right after a `;`, so a word never straddles `toIndex`.
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i] ?? "")) i += 1;
      tokens.push({ kind: "word", value: sql.slice(from, i).toUpperCase(), from, to: i });
      continue;
    }
    i += 1;
  }

  return { tokens, endState: state };
}

function oraclePlSqlBlockEnd(sql: string, databaseType?: DatabaseType): number | null {
  const tokens = oraclePlSqlTokens(sql, databaseType);
  const words = oraclePlSqlWordValues(tokens);
  if (!startsWithOraclePlSqlBlockWords(words)) return null;
  const withFunctionDeclaration = isOracleWithFunctionDeclaration(words);

  // These objects own an outer END beyond any nested routine or trigger
  // timing section. Package specifications only have that outer END.
  const objectKind = oraclePlSqlCreateObjectKind(sql, tokens, words);
  const stack: string[] = objectKind === "body" ? ["OBJECT_BODY"] : objectKind === "spec" ? ["OBJECT_SPEC"] : [];
  const createType = words[skipOraclePlSqlCreateModifiers(words, 1)];
  let awaitingRoutineDeclarations = words[0] === "CREATE" && (createType === "PROCEDURE" || createType === "FUNCTION");
  let sawBegin = false;
  let inMainQuery = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind === "semicolon") {
      // Inside a `WITH FUNCTION ...` declaration section every top-level `;` — declaration
      // assignments, nested block ends, and the `END;` closing each declaration — stays part
      // of the statement. Only the main query's own terminator ends it (#11275).
      if (withFunctionDeclaration) {
        if (inMainQuery && stack.length === 0) return token.to;
        continue;
      }
      if (stack[stack.length - 1] === "ROUTINE_HEADER") stack.pop();
      const complete = objectKind !== null ? stack.length === 0 : sawBegin && stack.length === 0;
      if (complete) return token.to;
      continue;
    }
    if (token.kind !== "word") continue;

    if (withFunctionDeclaration && stack.length === 0 && index > 0 && ORACLE_WITH_FUNCTION_MAIN_QUERY_KEYWORDS.has(token.value)) {
      inMainQuery = true;
    }

    // A stored routine's own IS/AS opens its declaration scope. A local
    // subprogram's END must leave that scope open until the outer BEGIN.
    if (awaitingRoutineDeclarations && (token.value === "IS" || token.value === "AS")) {
      awaitingRoutineDeclarations = false;
      stack.push("DECLARATION");
      continue;
    }
    if (token.value === "DECLARE") {
      if (stack[stack.length - 1] !== "DECLARATION") stack.push("DECLARATION");
      continue;
    }
    // Local PROCEDURE/FUNCTION in a DECLARE section owns its own BEGIN..END.
    if ((token.value === "PROCEDURE" || token.value === "FUNCTION") && (stack[stack.length - 1] === "DECLARATION" || stack[stack.length - 1] === "ROUTINE")) {
      stack.push("ROUTINE_HEADER");
      continue;
    }
    if ((token.value === "IS" || token.value === "AS") && stack[stack.length - 1] === "ROUTINE_HEADER") {
      stack[stack.length - 1] = "ROUTINE";
      continue;
    }
    if (token.value === "BEGIN") {
      if (tokens[index - 1]?.kind === "word" && tokens[index - 1]?.value === "TRANSACTION") continue;
      const previous = previousAdjacentWord(sql, tokens, index);
      if (previous === "END") continue;
      sawBegin = true;
      if (stack[stack.length - 1] === "DECLARATION" || stack[stack.length - 1] === "ROUTINE") stack[stack.length - 1] = "BLOCK";
      else stack.push("BLOCK");
      continue;
    }
    if (token.value === "IF") {
      const previous = previousAdjacentWord(sql, tokens, index);
      if (previous !== "END" && previous !== "ELSIF") stack.push("IF");
      continue;
    }
    if (token.value === "LOOP") {
      if (previousAdjacentWord(sql, tokens, index) !== "END") stack.push("LOOP");
      continue;
    }
    if (token.value === "CASE") {
      // Both CASE statements and CASE expressions own an END. Only a source-adjacent
      // `END CASE` suffix is ignored — `end ), (case` must open a new CASE scope.
      if (previousAdjacentWord(sql, tokens, index) !== "END") stack.push("CASE");
      continue;
    }
    if (token.value === "END") {
      const top = stack[stack.length - 1];
      // CASE expressions close as END; while CASE statements close as END CASE;.
      // In either form, this END belongs to CASE rather than the surrounding block.
      if (top === "CASE") {
        stack.pop();
        continue;
      }
      const next = nextAdjacentWord(sql, tokens, index);
      const target = ORACLE_PL_SQL_TERMINATORS.has(next ?? "") ? next : top === "OBJECT_BODY" || top === "OBJECT_SPEC" ? top : "BLOCK";
      if (top === target || (target === "BLOCK" && top === "BLOCK")) stack.pop();
      continue;
    }
  }

  return null;
}

/**
 * Classify CREATE programmable objects:
 * - body: PACKAGE BODY, TYPE BODY, or a compound trigger
 * - spec: PACKAGE specification only (declarations + END, no BEGIN)
 * - null: ordinary SQL / other objects (including simple triggers)
 */
function oraclePlSqlCreateObjectKind(sql: string, tokens: readonly OraclePlSqlToken[], words: readonly string[]): "body" | "spec" | null {
  if (words[0] !== "CREATE") return null;

  const index = skipOraclePlSqlCreateModifiers(words, 1);
  if ((words[index] === "PACKAGE" || words[index] === "TYPE") && words[index + 1] === "BODY") {
    return "body";
  }
  // Only PACKAGE specs lack BEGIN; plain TYPE objects end with ");".
  if (words[index] === "PACKAGE") {
    return "spec";
  }
  if (words[index] === "TRIGGER") {
    // The compound marker is part of the CREATE header. Do not scan into
    // a simple trigger's body or across a statement boundary.
    for (let headerIndex = index + 1; headerIndex < tokens.length; headerIndex += 1) {
      const token = tokens[headerIndex];
      if (token.kind !== "word" || token.value === "DECLARE" || token.value === "BEGIN" || token.value === "CALL") break;
      if (token.value === "COMPOUND" && nextAdjacentWord(sql, tokens, headerIndex) === "TRIGGER") return "body";
    }
  }
  return null;
}

function oraclePlSqlWords(sql: string, databaseType?: DatabaseType): string[] {
  return oraclePlSqlWordValues(oraclePlSqlTokens(sql, databaseType));
}

interface OraclePlSqlToken {
  kind: "word" | "semicolon";
  value: string;
  from: number;
  to: number;
}

function oraclePlSqlWordValues(tokens: readonly OraclePlSqlToken[]): string[] {
  return tokens.filter((token) => token.kind === "word").map((token) => token.value);
}

function oraclePlSqlTokens(sql: string, databaseType?: DatabaseType, sqliteQuotes = false): OraclePlSqlToken[] {
  const tokens: OraclePlSqlToken[] = [];
  let state: QuoteState | "lineComment" = "none";
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (state === "lineComment") {
      if (ch === "\n") state = "none";
      i += 1;
      continue;
    }
    if (state === "single") {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") state = "none";
      i += 1;
      continue;
    }
    if (state === "double") {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') state = "none";
      i += 1;
      continue;
    }

    if ((ch === "-" && next === "-") || sqlStartsSlashLineComment(sql, i, databaseType)) {
      state = "lineComment";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = sqlBlockCommentEnd(sql, i, databaseType);
      i = close < 0 ? sql.length : close + 2;
      continue;
    }
    if (isOracleLikeDatabase(databaseType) && (ch === "q" || ch === "Q" || ch === "n" || ch === "N")) {
      const altEnd = readOracleAlternativeQuoteEnd(sql, i);
      if (altEnd !== undefined) {
        i = altEnd;
        continue;
      }
    }
    if (ch === "'") {
      state = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }
    if (sqliteQuotes && ch === "[") {
      const close = sql.indexOf("]", i + 1);
      i = close === -1 ? sql.length : close + 1;
      continue;
    }
    if (sqliteQuotes && ch === "`") {
      i += 1;
      while (i < sql.length && (sql[i] !== "`" || sql[i + 1] === "`")) i += sql[i] === "`" ? 2 : 1;
      i += 1;
      continue;
    }
    if (ch === ";") {
      tokens.push({ kind: "semicolon", value: ";", from: i, to: i + 1 });
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const from = i;
      i += 1;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i] ?? "")) i += 1;
      tokens.push({ kind: "word", value: sql.slice(from, i).toUpperCase(), from, to: i });
      continue;
    }
    i += 1;
  }

  return tokens;
}

/** True when `sql[from..to)` is only whitespace or comments (no punctuation / identifiers). */
function isSourceAdjacentGap(sql: string, from: number, to: number): boolean {
  let i = from;
  while (i < to) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < to && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < to && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(to, i + 2);
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Previous word only when nothing but whitespace/comments sits between it and `tokens[index]`
 * in the source. Prevents `end ), (case` from looking like PL/SQL `END CASE`.
 */
function previousAdjacentWord(sql: string, tokens: readonly OraclePlSqlToken[], index: number): string | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (tokens[i].kind === "semicolon") return null;
    if (tokens[i].kind === "word") {
      return isSourceAdjacentGap(sql, tokens[i].to, tokens[index].from) ? tokens[i].value : null;
    }
  }
  return null;
}

function nextAdjacentWord(sql: string, tokens: readonly OraclePlSqlToken[], index: number): string | null {
  for (let i = index + 1; i < tokens.length; i += 1) {
    if (tokens[i].kind === "semicolon") return null;
    if (tokens[i].kind === "word") {
      return isSourceAdjacentGap(sql, tokens[index].to, tokens[i].from) ? tokens[i].value : null;
    }
  }
  return null;
}

function isAtLineStart(sql: string, pos: number): boolean {
  for (let i = pos - 1; i >= 0; i -= 1) {
    const ch = sql[i];
    if (ch === "\n" || ch === "\r") return true;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function isSlashLine(sql: string, pos: number): boolean {
  const lineEnd = findLineEnd(sql, pos);
  return sql.slice(pos, lineEnd).trim() === "/";
}

function isOraclePromptCommandLine(sql: string, pos: number): boolean {
  if (sql.slice(pos, pos + 6).toLowerCase() !== "prompt") return false;
  const next = sql[pos + 6];
  return next === undefined || /\s/.test(next);
}

function isOraclePromptDirectiveLine(sql: string, pos: number): boolean {
  return /^prompt(?:\s|$)/i.test(sql.slice(pos, findLineEnd(sql, pos)).trim());
}

function supportsSqlServerGoCommands(databaseType?: DatabaseType): boolean {
  return databaseType === "sqlserver";
}

function isSqlServerGoLine(sql: string, pos: number): boolean {
  const lineEnd = findLineEnd(sql, pos);
  return /^go(?:\s+\d+)?$/i.test(sql.slice(pos, lineEnd).trim());
}

function startsDelimiterCommand(sql: string, pos: number): boolean {
  const prefix = sql.slice(pos, pos + 9);
  return prefix.toLowerCase() === "delimiter" && (sql[pos + 9] === " " || sql[pos + 9] === "\t" || sql[pos + 9] === ";");
}

function parseDelimiterCommand(line: string): string | null {
  const trimmed = line.trim();
  if (/^delimiter;$/i.test(trimmed)) return ";";
  const match = /^delimiter[ \t]+(.+)$/i.exec(trimmed);
  const delimiter = match?.[1]?.trim();
  return delimiter ? delimiter : null;
}

/**
 * Resolves a caret resting on a MySQL `delimiter X` client-directive line to
 * the nearest executable statement: the statement the directive introduces, or
 * the statement just before it when the directive has nothing after it.
 */
function mysqlDelimiterDirectiveCursorRange(sql: string, pos: number, databaseType: DatabaseType | undefined, parameterOptions: SqlParameterOptions | undefined, statements: RawStatement[]): SqlTextRange | null {
  if (databaseType !== "mysql" || statements.length === 0) return null;
  const lineStart = sql.lastIndexOf("\n", pos - 1) + 1;
  const lineEnd = findLineEnd(sql, pos);
  let directiveStart = lineStart;
  while (directiveStart < lineEnd && (sql[directiveStart] === " " || sql[directiveStart] === "\t")) directiveStart += 1;
  if (!startsDelimiterCommand(sql, directiveStart)) return null;
  if (parseDelimiterCommand(sql.slice(directiveStart, lineEnd)) === null) return null;

  const following = statements.find((statement) => statement.from >= lineEnd);
  if (following) {
    return rangeFor(splitStatementRangeAtSoftStarts(sql, following, databaseType, parameterOptions)[0] ?? following, sql);
  }
  const preceding = statements[statements.length - 1];
  const precedingSoftRanges = splitStatementRangeAtSoftStarts(sql, preceding, databaseType, parameterOptions);
  return rangeFor(precedingSoftRanges[precedingSoftRanges.length - 1] ?? preceding, sql);
}

function findLineEnd(sql: string, pos: number): number {
  for (let cursor = pos; cursor < sql.length; cursor += 1) {
    if (sql[cursor] === "\n" || sql[cursor] === "\r") return cursor;
  }
  return sql.length;
}

function nextLineStart(sql: string, lineEnd: number): number {
  if (sql[lineEnd] === "\r" && sql[lineEnd + 1] === "\n") return lineEnd + 2;
  if (sql[lineEnd] === "\n" || sql[lineEnd] === "\r") return lineEnd + 1;
  return lineEnd;
}

function rangeFor(statement: RawStatement, sql: string): SqlTextRange {
  return {
    from: statement.from,
    to: statement.to,
    sql: sql.slice(statement.from, statement.to),
  };
}

function clampCursor(sql: string, cursorPos: number): number {
  if (!Number.isFinite(cursorPos)) return 0;
  if (cursorPos < 0) return 0;
  if (cursorPos > sql.length) return sql.length;
  return cursorPos;
}

function isCursorOnBlankLine(sql: string, pos: number): boolean {
  const lineStart = sql.lastIndexOf("\n", pos - 1) + 1;
  let lineEnd = sql.indexOf("\n", pos);
  if (lineEnd === -1) lineEnd = sql.length;
  return sql.slice(lineStart, lineEnd).trim() === "";
}

function isCursorOnStatementLine(sql: string, pos: number, statement: Pick<RawStatement, "from">): boolean {
  const lineStart = sql.lastIndexOf("\n", pos - 1) + 1;
  let lineEnd = sql.indexOf("\n", pos);
  if (lineEnd === -1) lineEnd = sql.length;
  return statement.from >= lineStart && statement.from <= lineEnd;
}

function isCursorOnRangeEndLine(sql: string, pos: number, range: Pick<RawStatement, "to">): boolean {
  const lineStart = sql.lastIndexOf("\n", pos - 1) + 1;
  let lineEnd = sql.indexOf("\n", pos);
  if (lineEnd === -1) lineEnd = sql.length;
  return range.to >= lineStart && range.to <= lineEnd;
}

/**
 * Returns the full document as a range, or `null` when it is empty/whitespace.
 */
export function fullSqlRange(sql: string): SqlTextRange | null {
  const trimmed = sql.trim();
  if (!trimmed) return null;
  const from = sql.length - sql.trimStart().length;
  const to = from + trimmed.length;
  return { from, to, sql: sql.slice(from, to) };
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").replace(/;\s*$/, "").trim();
}

/**
 * Build the ordered list of execution candidates to show in the picker.
 *
 * Order is always `[cursor, all]` when both are available, except when the
 * cursor statement and the full document are effectively the same SQL — in
 * that case only a single candidate is returned to avoid duplicates.
 */
export function executableStatementRanges(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, mysqlDelimiterCommands?: MysqlDelimiterCommand[]): SqlTextRange[] {
  databaseType = statementParsingDatabaseType(databaseType, parameterOptions);
  if (databaseType === "redis") return redisExecutableCommandRanges(sql);
  if (databaseType === "mongodb") return splitMongoCommandRanges(sql).map(({ from, to, text }) => ({ from, to, sql: text }));
  return executableRangesFromStatements(sql, splitSqlStatementRanges(sql, databaseType, parameterOptions, mysqlDelimiterCommands), databaseType, parameterOptions);
}

export function executableRangesFromStatements(sql: string, statements: RawStatement[], databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, cache?: SoftStatementRanges): SqlTextRange[] {
  const split = (statement: RawStatement) => {
    const ranges = splitStatementRangeAtSoftStarts(sql, statement, databaseType, parameterOptions);
    cache?.set(statement, ranges);
    return ranges;
  };
  if (!mayDeclareSqlServerVariables(sql, databaseType)) return statements.flatMap((statement) => split(statement).map((range) => rangeFor(range, sql)));
  const soft = statements.flatMap(split);
  const execution = mergeSqlServerVariableRanges(sql, soft, parameterOptions);
  // A declaration and its uses can span several hard boundaries. The cached
  // picker still indexes by the original statements used for result mapping.
  if (cache && execution !== soft) {
    let index = 0;
    for (const statement of statements) {
      while (index < execution.length && execution[index].to <= statement.from) index++;
      let end = index;
      while (end < execution.length && execution[end].from < statement.to) end++;
      cache.set(statement, execution.slice(index, end));
    }
  }
  return execution.map((range) => rangeFor(range, sql));
}

/** Diagnostics need the complete GO batch for control flow. Check both hard
 * and line-based starts before DECLARE grouping can hide the guard. This is
 * deliberately separate from the cursor and execution range policy. */
export function sqlServerDiagnosticBatchRanges(sql: string): SqlTextRange[] {
  const parts = splitSqlStatementRanges(sql, "sqlserver").flatMap((statement) => splitStatementRangeAtSoftStarts(sql, statement, "sqlserver"));
  if (parts.length > 1 && parts.some((part) => sqlServerStatementNeedsBatchContext(part.sql))) {
    const from = parts[0].from;
    const to = parts[parts.length - 1].to;
    return [{ from, to, sql: sql.slice(from, to) }];
  }
  const ranges = mayDeclareSqlServerVariables(sql, "sqlserver") ? mergeSqlServerVariableRanges(sql, parts) : parts;
  return ranges.map((range) => rangeFor(range, sql));
}

function sqlServerStatementNeedsBatchContext(sql: string): boolean {
  return /^\s*(?:WHILE|BEGIN|END|IF|ELSE|TRY|CATCH)\b/i.test(sql) || /^\s*DECLARE\s+(?:\[[^\]]+\]|"[^"]+"|[A-Z_@#][\w@$#]*)\s+CURSOR\b/i.test(sql);
}

function mayDeclareSqlServerVariables(sql: string, databaseType?: DatabaseType): boolean {
  return databaseType === "sqlserver" && /\bdeclare\b/i.test(sql);
}

// Execution needs a declaration through its final use, without selecting
// unrelated statements after it. Keep the raw ranges for result attribution,
// DDL checks and explicit selections. GO ends the scope, even between uses.
function mergeSqlServerVariableRanges(sql: string, ranges: RawStatement[], parameterOptions?: SqlParameterOptions): RawStatement[] {
  if (ranges.length < 2) return ranges;
  const declarations = new Map<string, number>();
  const lastUse = new Map<number, number>();
  let index = 0;
  let declaring = false;
  let expectName = false;
  for (const token of tokenizeSqlSemantic(sql, "sqlserver", { parameterOptions })) {
    if (token.kind === "comment") continue;
    const pos = token.span.start;
    if (token.normalized === "go" && isAtLineStart(sql, pos) && isSqlServerGoLine(sql, pos)) {
      declarations.clear();
      continue;
    }
    while (index < ranges.length && ranges[index].to <= pos) {
      index++;
      declaring = expectName = false;
    }
    const range = ranges[index];
    if (!range) break;
    if (pos < range.from) continue;
    if (token.depth === 0 && token.normalized === "declare") {
      declaring = expectName = true;
      continue;
    }
    if (token.text === ";") declaring = false;
    if (declaring && token.depth === 0 && token.text === ",") {
      expectName = true;
      continue;
    }
    if (token.kind === "word" && /^@[^@]/.test(token.text)) {
      if (expectName) declarations.set(token.normalized, index);
      const owner = declarations.get(token.normalized);
      if (owner !== undefined && owner < index) lastUse.set(owner, index);
    }
    expectName = false;
  }
  if (lastUse.size === 0) return ranges;

  const merged: RawStatement[] = [];
  for (let i = 0; i < ranges.length; i++) {
    const first = ranges[i];
    let end = lastUse.get(i) ?? i;
    // Overlapping dependencies (DECLARE @y = @x) form a single execution.
    while (i < end) {
      i++;
      end = Math.max(end, lastUse.get(i) ?? i);
    }
    const to = ranges[end].to;
    merged.push(first.to === to ? first : { ...first, to, sql: sql.slice(first.from, to) });
  }
  return merged;
}

const SQLSERVER_RESULT_BATCH_KEYWORDS = ["SELECT", "PRINT", "SET", "USE"] as const;
type SqlServerBatchStatement = RawStatement & { keyword: (typeof SQLSERVER_RESULT_BATCH_KEYWORDS)[number] };

interface SqlServerResultBatch {
  statements?: SqlServerBatchStatement[];
  hasImplicitBoundary: boolean;
  hasOnlyLeadingUse?: boolean;
  leadingUse?: string;
}

function sqlServerResultBatchKeywordAt(sql: string, pos: number, parameterOptions?: SqlParameterOptions): SqlServerBatchStatement["keyword"] | undefined {
  const word = nextSqlWordToken(sql, pos, "sqlserver", parameterOptions)?.word;
  return SQLSERVER_RESULT_BATCH_KEYWORDS.find((keyword) => keyword === word);
}

/** Clearing a database sort executes the base SQL directly. A single range
 * can still be a control-flow block or a write returning rows via OUTPUT. */
export function isSqlServerSortableQuery(sql: string): boolean {
  const statements = splitSqlStatementRanges(sql, "sqlserver");
  if (statements.length !== 1) return false;
  const statement = statements[0]!;
  const keyword = nextSqlWord(sql, statement.from, "sqlserver");
  if (keyword !== "SELECT" && keyword !== "WITH") return false;
  if (splitStatementRangeAtSoftStarts(sql, statement, "sqlserver", undefined, { sqlServerImplicitBatch: true }).length !== 1) return false;
  const { words } = topLevelWordsInRange(sql, statement.from, statement.to, "sqlserver");
  return !words.includes("INTO") && words.find((word) => WITH_MAIN_STATEMENT_KEYWORDS.has(word)) === "SELECT";
}

// 结果归属需要原始语句边界，执行范围会合并 DECLARE 和后续引用它的查询。
export function sqlServerResultStatementRanges(sql: string, parameterOptions?: SqlParameterOptions): RawStatement[] {
  return splitSqlStatementRanges(sql, "sqlserver", parameterOptions).flatMap((statement) => splitStatementRangeAtSoftStarts(sql, statement, "sqlserver", parameterOptions, { sqlServerImplicitBatch: true }));
}

/** Detect implicit batches before rewriting and map sources when the statements allow it. */
export function sqlServerResultBatchRanges(sql: string, parameterOptions?: SqlParameterOptions): SqlServerResultBatch | undefined {
  const statements = splitSqlStatementRanges(sql, "sqlserver", parameterOptions);
  const ranges: SqlServerBatchStatement[] = [];
  let hasImplicitBoundary = false;
  let canMapResults = true;
  let selectCount = 0;
  for (const statement of statements) {
    const parts = splitStatementRangeAtSoftStarts(sql, statement, "sqlserver", parameterOptions, { sqlServerImplicitBatch: true });
    hasImplicitBoundary ||= parts.length > 1;
    for (const part of parts) {
      const keyword = sqlServerResultBatchKeywordAt(sql, part.from, parameterOptions);
      if (keyword === "SELECT") selectCount += 1;
      if (!canMapResults) continue;
      if (!keyword) {
        canMapResults = false;
        continue;
      }
      ranges.push({ ...part, keyword });
    }
  }
  // Only a SELECT yields a grid DBX paginates, sorts or attributes. A script
  // without any SELECT keeps the single-statement path it has always used.
  if (selectCount === 0) return undefined;
  if (canMapResults && selectCount > 1) return { statements: ranges, hasImplicitBoundary };
  // Setup statements do not consume a result. Only a pure USE prefix can
  // be separated from the SELECT for the existing pagination rewrite.
  if (canMapResults && ranges.length > 1 && ranges[ranges.length - 1]?.keyword === "SELECT") {
    const hasOnlyLeadingUse = ranges.slice(0, -1).every((range) => range.keyword === "USE");
    return { statements: ranges, hasImplicitBoundary, hasOnlyLeadingUse };
  }
  if (hasImplicitBoundary) {
    // Keep a known, unconditional USE prefix even when the rest of the
    // batch (e.g. IF ... SELECT) cannot be aligned with returned grids.
    let leadingUse: string | undefined;
    for (const range of ranges) {
      if (range.keyword !== "USE") break;
      leadingUse = range.sql;
    }
    return { hasImplicitBoundary, leadingUse };
  }
  return undefined;
}

export function currentExecutableStatementRange(sql: string, cursorPos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): SqlTextRange | null {
  if (databaseType === "redis") return redisCommandRangeAtCursor(sql, cursorPos);
  if (databaseType === "mongodb") return mongoCommandRangeAtCursor(sql, cursorPos);
  return statementRangeAtCursor(sql, cursorPos, databaseType, parameterOptions);
}

/**
 * Bracket groups whose first keyword starts a standalone-executable query
 * (SELECT / WITH / TABLE / VALUES) can run on their own once the wrapping
 * parentheses are stripped — these are the nested candidates the execution
 * target picker offers at the cursor position (#15213). Anything else is never
 * offered: peeling an INSERT/UPDATE body, a function argument list, or a
 * PL/SQL block would produce a fragment that no longer means what the author
 * wrote.
 */
const NESTED_QUERY_STARTERS = new Set(["select", "with", "table", "values"]);
const PL_SQL_BLOCK_STARTERS = new Set(["declare", "begin"]);

export function nestedQueryCandidateRanges(sql: string, cursorPos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): SqlTextRange[] {
  // Redis/Mongo commands are not SQL; their bracket groups mean nothing as
  // standalone queries, so the nested layer never applies to them.
  if (databaseType === "redis" || databaseType === "mongodb") return [];
  const statement = currentExecutableStatementRange(sql, cursorPos, databaseType, parameterOptions);
  if (!statement) return [];
  return nestedRangesInStatement(statement, cursorPos, databaseType);
}

function nestedRangesInStatement(statement: SqlTextRange, cursorPos: number, databaseType?: DatabaseType): SqlTextRange[] {
  // Oracle-style anonymous blocks mix procedural control flow with embedded
  // queries; a bracket peel there easily changes what actually runs, so the
  // whole class stays out of the picker.
  const dialect = sqlSemanticDialectFor({ databaseType });
  const tokens = tokenizeSqlSemantic(statement.sql, dialect.id, { mysqlBackslashEscape: dialect.id === "mysql", mysqlDashCommentRequiresWhitespace: dialect.id === "mysql" }).filter((token) => token.kind !== "comment");
  const firstWord = tokens.find((token) => token.kind === "word");
  if (!firstWord || PL_SQL_BLOCK_STARTERS.has(firstWord.normalized)) return [];

  const groups: SqlTextRange[] = [];
  const stack: Array<{ openEnd: number; firstWordStart?: number; firstWordNormalized?: string }> = [];
  const cursor = cursorPos;
  for (const token of tokens) {
    if (token.kind === "punctuation" && token.text === "(") {
      stack.push({ openEnd: statement.from + token.span.end });
      continue;
    }
    if (token.kind === "punctuation" && token.text === ")") {
      const open = stack.pop();
      if (!open || open.firstWordStart === undefined) continue;
      const closeStart = statement.from + token.span.start;
      // The cursor sits inside the group when it is at or after the first
      // character following the open paren (a cursor parked on the subquery's
      // own SELECT counts) and before or on the closing paren.
      if (cursor >= open.openEnd && cursor <= closeStart && NESTED_QUERY_STARTERS.has(open.firstWordNormalized ?? "")) {
        const from = open.firstWordStart;
        groups.push({ from, to: closeStart, sql: statement.sql.slice(from - statement.from, closeStart - statement.from) });
      }
      continue;
    }
    if (token.kind === "word" && stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.firstWordStart === undefined) {
        top.firstWordStart = statement.from + token.span.start;
        top.firstWordNormalized = token.normalized;
      }
    }
  }
  // Unterminated groups (cursor inside a half-typed subquery) never reach the
  // closing branch, so they are naturally excluded — nothing to clean up here.
  return groups;
}

export function buildExecutionCandidates(sql: string, cursorPos: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions, parsed?: RawStatement[], includeNested = true, cachedSoftRanges?: SoftStatementRanges): SqlExecutionCandidate[] {
  const full = fullSqlRange(sql);
  const command = databaseType === "redis" || databaseType === "mongodb";
  const cursorStatement = command ? currentExecutableStatementRange(sql, cursorPos, databaseType, parameterOptions) : statementRangeAtCursor(sql, cursorPos, databaseType, parameterOptions, parsed, cachedSoftRanges);

  if (!full && !cursorStatement) return [];
  // Nested queries sort innermost-first so the picker reads like DataGrip's
  // "statement at cursor" list: peel the innermost query, then its parent,
  // then the statement itself, then the whole document.
  const nestedCandidates =
    cursorStatement && includeNested && !command
      ? nestedRangesInStatement(cursorStatement, cursorPos, databaseType)
          .filter((range) => normalizeSql(range.sql) !== normalizeSql(cursorStatement.sql))
          .sort((a, b) => a.to - a.from - (b.to - b.from))
          .map((range, index) => ({ ...candidateFromRange(range, "nested", databaseType), level: index + 1 }))
      : [];
  if (!full) {
    return cursorStatement ? [...nestedCandidates, candidateFromRange(cursorStatement, "cursor", databaseType)] : [];
  }
  if (!cursorStatement) {
    return [candidateFromRange(full, "all", databaseType)];
  }

  // A proper SQL substring with other tokens before or after it cannot
  // normalize to the whole script. Commands may synthesize their own text.
  const sameContent = command ? normalizeSql(cursorStatement.sql) === normalizeSql(full.sql) : cursorStatement.from === full.from && (cursorStatement.to === full.to || (full.sql.endsWith(";") && !cursorStatement.sql.trimEnd().endsWith(";") && !sql.slice(cursorStatement.to, full.to - 1).trim()));
  if (sameContent) {
    return [...nestedCandidates, candidateFromRange(full, "all", databaseType, ["cursor", "all"])];
  }

  return [...nestedCandidates, candidateFromRange(cursorStatement, "cursor", databaseType), candidateFromRange(full, "all", databaseType)];
}

function candidateFromRange(range: SqlTextRange, kind: SqlExecutionCandidate["kind"], databaseType?: DatabaseType, supportedKinds: SqlExecutionCandidate["supportedKinds"] = [kind]): SqlExecutionCandidate {
  const isRedis = databaseType === "redis";
  const label = kind === "nested" ? "nestedStatement" : kind === "cursor" ? (isRedis ? "currentCommand" : "currentStatement") : isRedis ? "allCommands" : "allStatements";
  return {
    kind,
    supportedKinds,
    label,
    sql: range.sql,
    from: range.from,
    to: range.to,
  };
}

function redisExecutableCommandCount(sql: string): number {
  let count = 0;
  for (const range of redisExecutableCommandRanges(sql)) {
    if (!range.sql.trim()) continue;
    count += 1;
    if (count > 1) return count;
  }
  return count;
}

function redisExecutableCommandRanges(sql: string): SqlTextRange[] {
  const ranges: SqlTextRange[] = [];
  let lineStart = 0;
  while (lineStart <= sql.length) {
    let lineEnd = sql.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = sql.length;
    const rawLine = sql.slice(lineStart, lineEnd);
    const leadingWhitespace = rawLine.length - rawLine.trimStart().length;
    const trailingWhitespace = rawLine.length - rawLine.trimEnd().length;
    const trimmedLine = rawLine.trim();
    if (trimmedLine && !isRedisCommentLine(trimmedLine)) {
      const from = lineStart + leadingWhitespace;
      const to = lineStart + rawLine.length - trailingWhitespace;
      ranges.push({ from, to, sql: sql.slice(from, to) });
    }
    if (lineEnd >= sql.length) break;
    lineStart = lineEnd + 1;
  }
  return ranges;
}

function redisCommandRangeAtCursor(sql: string, cursorPos: number): SqlTextRange | null {
  const pos = clampCursor(sql, cursorPos);
  if (isCursorOnBlankLine(sql, pos)) return null;

  const lineStart = sql.lastIndexOf("\n", pos - 1) + 1;
  let lineEnd = sql.indexOf("\n", pos);
  if (lineEnd === -1) lineEnd = sql.length;

  const rawLine = sql.slice(lineStart, lineEnd);
  const leadingWhitespace = rawLine.length - rawLine.trimStart().length;
  const trimmedLine = rawLine.trim();
  if (!trimmedLine || isRedisCommentLine(trimmedLine)) return null;

  const from = lineStart + leadingWhitespace;
  const to = lineStart + rawLine.length - (rawLine.length - rawLine.trimEnd().length);
  return {
    from,
    to,
    sql: sql.slice(from, to),
  };
}
