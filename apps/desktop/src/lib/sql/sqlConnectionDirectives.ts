import { isSavedCredential } from "@/lib/security/passwordViewer";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { isMysqlRoutineBlockDatabase, isOracleLikeDatabase, isSqliteTriggerBlockDatabase, splitSqlStatementRanges, statementParsingDatabaseType } from "./sqlStatementRanges";
import { sqlSupportsNestedBlockComments } from "./sqlBlockComments";
import { matchDollarQuoteTag, tokenizeSqlSemantic } from "./semantic/tokens";
import { SQL_REGION_DOLLAR_QUOTES, SQL_REGION_IDENTIFIER_POLICIES, SQL_REGION_STRING_POLICIES } from "@/lib/editor/sqlRegionDialectPolicy";
import type { SqlStatementSyntaxDialect } from "./sqlParameters";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import type { ConnectionConfig, DatabaseType } from "@/types/database";
import { codeMirrorSqlDialectForConnection, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { normalizeSqlExecutionTarget, targetDefaultDatabase } from "@/lib/database/sqlExecutionTargetCapabilities";

interface SqlSection {
  name: string;
  sql: string;
  offset: number;
}

export interface SqlConnectionStep extends SqlSection {
  target: MultiDbExecutionTarget;
  identity: string;
}

export type SqlConnectionScript = { steps: SqlConnectionStep[]; error?: undefined } | { steps: []; error: string };

type ModeLookup = (connectionId: string, database: string) => string | undefined;

// openGauss mode belongs to a database. Kingbase reports it on the connection.
// Compare the resulting grammars so aliases such as pg/postgresql agree.
function compatibilityGrammar(config: ConnectionConfig | undefined, database: string, lookup?: ModeLookup): DatabaseType | undefined {
  const type = effectiveDatabaseTypeForConnection(config);
  if (!config) return;
  if (type === "jdbc") {
    if (codeMirrorSqlDialectForConnection(config) === "sqlserver") return "sqlserver";
    const url = config.connection_string?.trim();
    if ((!url || isSavedCredential(url)) && /^(?:dm\d*|dm6-custom)$/i.test(config.driver_profile?.trim() ?? "")) return "dameng";
  }
  if (type !== "opengauss" && type !== "kingbase") return;
  const info = config.database_info;
  if (type === "kingbase") {
    const grammar = statementParsingDatabaseType(type, { compatibilityMode: info?.compatibilityMode });
    return grammar === "kingbase" ? "gaussdb" : grammar;
  }
  const mode = lookup?.(config.id, database) ?? (database === (info?.currentDatabase ?? config.database) ? info?.compatibilityMode : undefined);
  return isOracleLikeDatabase(type, { compatibilityMode: mode?.trim() || undefined }) ? "gaussdb" : "postgres";
}

export function hasConnectionScript(sql: string | undefined, connection?: ConnectionConfig, database = connection?.database ?? "", lookup?: ModeLookup): boolean {
  if (!sql || !/--[ \t]*@dbx\b/i.test(sql)) return false;
  const profile = compatibilityGrammar(connection, database, lookup) ?? effectiveDatabaseTypeForConnection(connection);
  return parseConnectionSections(sql, codeMirrorSqlDialectForConnection(connection), profile) !== undefined;
}

// Match the file splitter. PostgreSQL permits high-bit bytes in both tags
// and unquoted identifiers, including characters outside Unicode ID_Continue.
const POSTGRES_TAG = /\$(?:[A-Za-z_\x80-\uFFFF][\w\x80-\uFFFF]*)?\$/y;
function postgresTagAt(sql: string, index: number) {
  if (index > 0 && /[\w$\x80-\uFFFF]/.test(sql[index - 1])) return;
  POSTGRES_TAG.lastIndex = index;
  return POSTGRES_TAG.exec(sql)?.[0];
}

// Use the real connection type whenever the editor only has a MySQL
// highlighter. An unidentified JDBC driver keeps its generic dollar tags.
function directiveProfile(databaseType: DatabaseType | undefined, dialect: SqlStatementSyntaxDialect): DatabaseType | undefined {
  const syntax = dialect === "soql" ? undefined : dialect;
  if (databaseType === "gbase") return "mysql";
  if (databaseType === "kingbase") return syntax === "oracle" ? "gaussdb" : syntax;
  if (databaseType === "jdbc" && syntax && syntax !== "mysql") return syntax;
  return databaseType ?? syntax;
}

function directiveParser(profile: DatabaseType | undefined, dialect: SqlStatementSyntaxDialect): DatabaseType | SqlStatementSyntaxDialect {
  if (!profile) return dialect;
  if (isOracleLikeDatabase(profile)) return profile === "gaussdb" || profile === "opengauss" ? "gaussdb" : "oracle";
  if (SQL_REGION_DOLLAR_QUOTES[profile] === "tagged" && SQL_REGION_STRING_POLICIES[profile] === "escape") return "postgres";
  if (profile === "redshift" || profile === "questdb") return profile;
  if (isSqliteTriggerBlockDatabase(profile) || profile === "firebird" || profile === "saphana" || profile === "db2" || profile === "influxdb3" || profile === "sqlserver" || profile === "clickhouse") return profile;
  return dialect;
}

// MySQL parses 1--1 as subtraction. Keep malformed --@dbx visible to
// the directive validator instead of silently executing it on the old target.
function mysqlDirectiveDashComment(input: string, index: number): boolean {
  const next = index + 2;
  return next === input.length || /[\s\p{Cc}]/u.test(input[next]!) || /^@dbx\b/i.test(input.slice(next, next + 5));
}

function connectionStatementSyntax(dialect: SqlStatementSyntaxDialect, databaseType?: DatabaseType) {
  const profile = directiveProfile(databaseType, dialect);
  const parser = directiveParser(profile, dialect);
  const postgresTags = profile && SQL_REGION_DOLLAR_QUOTES[profile] === "tagged";
  const oracle = parser === "oracle" || parser === "gaussdb";
  const backslashEscapes = parser === "mysql" || parser === "clickhouse" || parser === "saphana" || parser === "db2" || parser === "influxdb3" || parser === "redshift" || parser === "questdb";
  // A fallback MySQL highlighter must not turn DB2 names or HANA local
  // temporary tables into comments and hide the statement terminator.
  const mysql = isMysqlRoutineBlockDatabase(profile);
  const hashLineComments = parser === "clickhouse" || mysql;
  const dashCommentAt = mysql ? mysqlDirectiveDashComment : undefined;
  // Arrays can contain ']' as data. IRIS uses [ as a standalone Contains operator.
  const identifiers = profile && SQL_REGION_IDENTIFIER_POLICIES[profile];
  const bracketIdentifiers = identifiers === "sqlite" || identifiers === "sqlserver" || identifiers === "access";
  const squareBracketsAsDelimiters = !bracketIdentifiers && profile !== "iris";
  const disableDollarQuotes = profile === "firebird" || profile === "oceanbase-oracle" || isSqliteTriggerBlockDatabase(profile) || mysql;
  function dollarQuoteTagAt(input: string, index: number) {
    if (disableDollarQuotes) return;
    // An ASCII tag inside an identifier such as col$tag$ is ordinary text.
    if (!postgresTags && /[\p{Alphabetic}\p{N}_$#]$/u.test(input.slice(Math.max(0, index - 2), index))) return;
    return postgresTags ? postgresTagAt(input, index) : matchDollarQuoteTag(input, index);
  }
  const rangeDialect = parser === "soql" ? undefined : parser;
  const options = { rangeDialect, backslashEscapes, hashLineComments, dashCommentAt, bracketIdentifiers, dollarQuoteTagAt };
  return { parser, oracle, profile, squareBracketsAsDelimiters, options };
}

// Pagination and source mapping must use the preview's lexical rules. In
// particular a SELECT inside a quoted body must never get its own LIMIT.
export function connectionScriptStatementOptions(connection: ConnectionConfig, database: string, lookup?: ModeLookup) {
  const profile = compatibilityGrammar(connection, database, lookup) ?? effectiveDatabaseTypeForConnection(connection);
  return connectionStatementSyntax(codeMirrorSqlDialectForConnection(connection), profile).options;
}

function scanConnectionStatements(sql: string, dialect: SqlStatementSyntaxDialect, databaseType?: DatabaseType) {
  const { parser, oracle, profile, squareBracketsAsDelimiters, options } = connectionStatementSyntax(dialect, databaseType);
  const tags = new Map<number, string>();
  // A semicolon inside a stored routine is not a safe routing boundary.
  // Use the same dialect-aware statement ranges as the editor (including
  // MySQL DELIMITER and BEGIN/END bodies) and reject embedded directives.
  // Reuse only the opener offsets seen by that scan, so DELIMITER $$ and
  // custom terminators can never hide comments from the semantic tokenizer.
  const { rangeDialect } = options;
  const statements = splitSqlStatementRanges(sql, rangeDialect, {
    ...options,
    dollarQuoteTagAt(input, index) {
      const tag = options.dollarQuoteTagAt(input, index);
      if (!tag) return;
      tags.set(index, tag);
      return tag;
    },
  });
  const tokenize = () =>
    tokenizeSqlSemantic(sql, parser === "gaussdb" ? "postgres" : parser, {
      mysqlBackslashEscape: options.backslashEscapes,
      hashLineComments: options.hashLineComments,
      dashCommentAt: options.dashCommentAt,
      bracketIdentifiers: options.bracketIdentifiers,
      squareBracketsAsDelimiters,
      oracleQQuotes: oracle || profile === "firebird",
      nestedBlockComments: sqlSupportsNestedBlockComments(rangeDialect),
      dollarQuoteTagAt: (_, index) => tags.get(index),
    });
  return { parser, oracle, statements, tokenize };
}

// A manual transaction sends each statement separately. Apply the same
// dialect rules as the preview, including MySQL subtraction and dollar names.
export function splitConnectionScriptStatements(sql: string, connection: ConnectionConfig, database: string, lookup?: ModeLookup) {
  const profile = compatibilityGrammar(connection, database, lookup) ?? effectiveDatabaseTypeForConnection(connection);
  return scanConnectionStatements(sql, codeMirrorSqlDialectForConnection(connection), profile).statements;
}

// A directive is a standalone line comment, never a line inside a quoted
// literal, dollar body or block comment. Ordinary SQL avoids tokenization.
export function parseConnectionSections(sql: string, dialect: SqlStatementSyntaxDialect = "mysql", databaseType?: DatabaseType): SqlSection[] | "invalid" | undefined {
  if (!/--[ \t]*@dbx\b/i.test(sql)) return;
  const { parser, oracle, statements, tokenize } = scanConnectionStatements(sql, dialect, databaseType);
  let statementIndex = 0;
  let lastSqlEnd = 0;
  const sections: SqlSection[] = [];
  let marker: { name: string; end: number } | undefined;
  let terminated = false;
  let hasStatement = false;
  function finish(end: number) {
    if (!marker || !hasStatement) return false;
    const text = sql.slice(marker.end, end);
    sections.push({ name: marker.name, sql: text.trim(), offset: marker.end + text.length - text.trimStart().length });
    return true;
  }
  for (const token of tokenize()) {
    const { start, end } = token.span;
    while (statementIndex < statements.length && statements[statementIndex]!.to <= start) statementIndex++;
    if (token.kind !== "comment" || /^\/\*[!+]/.test(token.text)) {
      lastSqlEnd = end;
      // Only a separator excluded from executable statement ranges can end a
      // section. A GO identifier or division operator belongs to its statement.
      const separator = (parser === "sqlserver" && token.normalized === "go") || (oracle && token.text === "/");
      if (marker && separator && token.depth === 0 && (statements[statementIndex]?.from ?? sql.length) >= end) {
        // The SQL Server executor supports bare GO, not a repetition count.
        if (!hasStatement || (parser === "sqlserver" && /^[ \t]+\d/.test(sql.slice(end)))) return "invalid";
        terminated = true;
        continue;
      }
      terminated = token.text === ";";
      if (!terminated) hasStatement = true;
      continue;
    }
    if (!/^--[ \t]*@dbx\b/i.test(token.text)) continue;
    // T-SQL attaches leading comments to module definitions. Reject a change
    // inside the statement only once the batch contains executable text.
    const boundary = parser === "sqlserver" ? lastSqlEnd : start;
    if (statementIndex < statements.length && statements[statementIndex]!.from < boundary) return "invalid";
    let lineStart = start;
    while (lineStart > 0 && sql[lineStart - 1] !== "\n" && sql[lineStart - 1] !== "\r") lineStart--;
    const name = /^--[ \t]+@dbx[ \t]+connection[ \t]*=[ \t]*(.+)$/i.exec(token.text)?.[1].trim();
    if (!name || token.depth !== 0 || sql.slice(lineStart, start).trim()) return "invalid";
    // Never infer a target for a SQL prefix or change connections mid-statement.
    if (marker ? !terminated || !finish(start) : hasStatement) return "invalid";
    marker = { name, end };
    terminated = false;
    hasStatement = false;
  }
  if (!marker) return;
  return finish(sql.length) ? sections : "invalid";
}

// The regular connection fingerprint intentionally excludes some editor
// preferences. Include dialect and default schema because they affect routing.
export function scriptConnectionIdentity(config: ConnectionConfig, database = config.database ?? "", lookup?: ModeLookup): string {
  return JSON.stringify([connectionConfigFingerprint(config), effectiveDatabaseTypeForConnection(config), config.default_schema, config.jdbc_dialect, compatibilityGrammar(config, database, lookup)]);
}

export function planConnectionScript(sql: string, dialect: SqlStatementSyntaxDialect | undefined, connections: readonly ConnectionConfig[], databaseType: DatabaseType | undefined, source?: MultiDbExecutionTarget, lookup?: ModeLookup): SqlConnectionScript | undefined {
  const origin = source && connections.find((c) => c.id === source.connectionId);
  const grammar = compatibilityGrammar(origin, source?.database ?? "", lookup);
  // JDBC metadata can change after the dialog captured its initial syntax.
  const syntax = origin && databaseType === "jdbc" ? codeMirrorSqlDialectForConnection(origin) : dialect;
  const sections = parseConnectionSections(sql, syntax, grammar ?? databaseType);
  if (!sections) return;
  if (sections === "invalid") return { steps: [], error: "multiDbExecute.scriptInvalid" };
  const steps: SqlConnectionStep[] = [];
  for (const section of sections) {
    const matches = connections.filter((connection) => connection.name === section.name);
    const config = matches[0];
    if (matches.length !== 1 || !config) return { steps: [], error: "multiDbExecute.scriptConnection" };
    if (!databaseType || effectiveDatabaseTypeForConnection(config) !== databaseType) return { steps: [], error: "multiDbExecute.targetTypeMismatch" };
    const target = normalizeSqlExecutionTarget(config, source?.connectionId === config.id ? source : { connectionId: config.id, database: targetDefaultDatabase(config), schema: config.default_schema });
    if (origin && compatibilityGrammar(config, target.database, lookup) !== grammar) return { steps: [], error: "multiDbExecute.targetTypeMismatch" };
    steps.push({ ...section, target, identity: scriptConnectionIdentity(config, target.database, lookup) });
  }
  return { steps };
}
