import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { exportSavedSqlFileContent, savedSqlExportFileName } from "@/lib/savedSql/savedSqlExport";
import { stripSqlExtension } from "@/lib/savedSql/savedSqlFileName";
import { getSqlFileDefaultSaveDirectory } from "@/lib/sqlFile/sqlFileUiState";
import { createsSourceRoutine } from "@/lib/table/objectSourceEditor";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { isOraclePlSqlStatement, splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import type { DatabaseType, ObjectSourceKind, QueryTab } from "@/types/database";

export interface ObjectSourceExportDescriptor {
  name: string;
  objectType: ObjectSourceKind;
  schema?: string;
  signature?: string;
}

export interface ObjectSourceSavePayload extends ObjectSourceExportDescriptor {
  connectionId: string;
  database: string;
  catalog?: string;
  sql: string;
  databaseType?: DatabaseType;
  identifierQuote?: string;
}

export interface BuildReplayableObjectSourceSqlInput {
  databaseType?: DatabaseType;
  objectType?: ObjectSourceKind;
  schema?: string | null;
  name?: string;
  source: string;
  identifierQuote?: string;
}

const ORACLE_PLSQL_SCRIPT_DATABASES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "dameng"]);
const ORACLE_PLSQL_SCRIPT_KINDS = new Set<ObjectSourceKind>(["PACKAGE", "PACKAGE_BODY", "PROCEDURE", "FUNCTION", "TRIGGER", "TYPE", "TYPE_BODY"]);
const OPENGAUSS_PROCEDURE_DATABASES = new Set<DatabaseType>(["opengauss", "gaussdb", "vastbase", "kingbase"]);
const BACKTICK_IDENTIFIER_DATABASES = new Set<DatabaseType>(["mysql", "goldendb", "doris", "starrocks"]);
const CREATE_ONLY_VIEW_DATABASES = new Set<DatabaseType>(["sqlite", "rqlite", "turso", "cloudflare-d1", "sqlserver", "informix", "gbase8s"]);

const BARE_ORACLE_PLSQL_HEADER_RE = /^(?:PACKAGE(?:\s+BODY)?|PROCEDURE|FUNCTION|TRIGGER|TYPE(?:\s+BODY)?)\b/i;
const CREATE_OR_ALTER_HEADER_RE = /^(?:CREATE|ALTER)\s+/i;

/**
 * Resolves object source metadata for any object source query tab (editable,
 * loading, or read-only source view), excluding table DDL viewer tabs.
 */
export function resolveObjectSourceTabTarget(tab: Pick<QueryTab, "mode" | "ddlViewer" | "objectSource" | "objectDetails" | "sourceLoad" | "sourceView" | "schema" | "database"> | undefined | null): ObjectSourceExportDescriptor | undefined {
  if (!tab || tab.mode !== "query" || tab.ddlViewer) return undefined;
  if (tab.objectSource) {
    return {
      name: tab.objectSource.name,
      objectType: tab.objectSource.objectType,
      schema: tab.objectSource.schema || tab.schema || tab.database,
      signature: tab.objectSource.signature,
    };
  }
  if (tab.sourceLoad) {
    return {
      name: tab.sourceLoad.request.name,
      objectType: tab.sourceLoad.request.objectType,
      schema: tab.schema || tab.database,
      signature: tab.sourceLoad.request.signature,
    };
  }
  if (tab.sourceView && tab.objectDetails) {
    return {
      name: tab.objectDetails.name,
      objectType: tab.objectDetails.objectType,
      schema: tab.objectDetails.schema || tab.schema || tab.database,
    };
  }
  return undefined;
}

/**
 * Default `.sql` export filename for a database object source.
 * Package bodies and type bodies use `<name>.body.sql` to avoid colliding with
 * their specification `<name>.sql` files.
 */
export function objectSourceExportFileName(name: string, objectType?: ObjectSourceKind | string): string {
  const normalizedKind = objectType
    ?.trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  const isBody = normalizedKind === "PACKAGE_BODY" || normalizedKind === "TYPE_BODY";
  let base = stripSqlExtension(name.trim()).trim();
  if (isBody) base = base.replace(/\.body$/i, "").trim();
  if (!base) base = "untitled";
  return savedSqlExportFileName(isBody ? `${base}.body.sql` : `${base}.sql`);
}

function tokenizeForDatabase(sql: string, databaseType?: DatabaseType): SqlSemanticToken[] {
  const dialectId = databaseType ? resolveSqlDialectId({ databaseType }) : "generic";
  const mysqlLike = !!databaseType && BACKTICK_IDENTIFIER_DATABASES.has(databaseType);
  return tokenizeSqlSemantic(sql, dialectId, {
    mysqlBackslashEscape: mysqlLike,
    mysqlDashCommentRequiresWhitespace: mysqlLike,
  });
}

function firstExecutableTokenStart(sql: string, databaseType?: DatabaseType): number | undefined {
  return tokenizeForDatabase(sql, databaseType).find((token) => token.kind !== "comment")?.span.start;
}

function stripStandaloneTrailingSlash(sql: string): string {
  let text = sql.trimEnd();
  while (text.endsWith("/")) {
    const before = text.slice(0, -1);
    if (before.length === 0) return "";
    const lineStart = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1;
    if (before.slice(lineStart).trim().length > 0) break;
    text = before.trimEnd();
  }
  return text;
}

function isStandaloneTokenOnLine(text: string, span: { start: number; end: number }, requirePrecedingNewline = false): boolean {
  let sawNewline = false;
  for (let i = span.start - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") {
      sawNewline = true;
      break;
    }
    if (ch !== " " && ch !== "\t") return false;
  }
  if (requirePrecedingNewline && !sawNewline) return false;
  for (let i = span.end; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") break;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function eolAt(text: string, index: number, fallback = "\n"): string {
  if (text[index] === "\r" && text[index + 1] === "\n") return "\r\n";
  if (text[index] === "\n") return "\n";
  if (text[index] === "\r") return "\r";
  return fallback;
}

function findFirstTopLevelNewline(text: string, tokens: readonly SqlSemanticToken[]): number {
  let tokenIndex = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "\n" && ch !== "\r") continue;
    while (tokenIndex < tokens.length && tokens[tokenIndex]!.span.end <= i) tokenIndex += 1;
    const token = tokens[tokenIndex];
    if (token && token.span.start < i && i < token.span.end) continue;
    return i;
  }
  return -1;
}

function detectTopLevelLineEnding(sql: string, databaseType?: DatabaseType): string {
  const tokens = tokenizeForDatabase(sql, databaseType);
  const newlinePos = findFirstTopLevelNewline(sql, tokens);
  return newlinePos >= 0 ? eolAt(sql, newlinePos, "\n") : "\n";
}

function isLineCommentToken(token: SqlSemanticToken, mysqlLike: boolean): boolean {
  if (token.kind !== "comment") return false;
  return token.text.startsWith("--") || (mysqlLike && token.text.startsWith("#"));
}

function gapHasStandaloneSqlServerGo(gap: string): boolean {
  const tokens = tokenizeForDatabase(gap, "sqlserver");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "word" || token.normalized !== "go") continue;
    const next = tokens[i + 1];
    const end = next && next.kind === "number" && !/[\r\n]/.test(gap.slice(token.span.end, next.span.start)) ? next.span.end : token.span.end;
    if (isStandaloneTokenOnLine(gap, { start: token.span.start, end }, true)) return true;
  }
  return false;
}

function isOracleSlashTerminatedStatement(statementSql: string, databaseType: DatabaseType): boolean {
  if (isOraclePlSqlStatement(statementSql, databaseType)) return true;
  const words = tokenizeForDatabase(statementSql, databaseType)
    .filter((token) => token.kind !== "comment")
    .map((token) => token.normalized);
  if (words[0] !== "create") return false;
  let index = 1;
  if (words[index] === "or" && words[index + 1] === "replace") index += 2;
  while (words[index] === "editionable" || words[index] === "noneditionable" || words[index] === "force" || words[index] === "noforce") {
    index += 1;
  }
  return words[index] === "type";
}

function terminateOraclePlsqlGap(gap: string, isLast: boolean, databaseType: DatabaseType, fallbackEol: string): string {
  const tokens = tokenizeForDatabase(gap, databaseType);
  if (tokens.some((token) => token.kind === "operator" && token.text === "/" && isStandaloneTokenOnLine(gap, token.span, true))) {
    return gap;
  }
  const newlinePos = findFirstTopLevelNewline(gap, tokens);
  if (newlinePos >= 0) {
    const eol = eolAt(gap, newlinePos, fallbackEol);
    const before = gap.slice(0, newlinePos).trimEnd();
    const after = gap.slice(newlinePos);
    return `${before}${eol}/${after}`;
  }
  const trimmedGap = gap.trimEnd();
  return isLast ? `${trimmedGap}${fallbackEol}/` : `${trimmedGap}${fallbackEol}/${fallbackEol}`;
}

function terminateStatementGap(statementSql: string, gap: string, databaseType?: DatabaseType, fallbackEol = "\n"): string {
  const mysqlLike = !!databaseType && BACKTICK_IDENTIFIER_DATABASES.has(databaseType);
  const tokens = tokenizeForDatabase(gap, databaseType);
  if (tokens.some((token) => token.kind === "punctuation" && token.text === ";")) return gap;
  if (databaseType === "sqlserver" && gapHasStandaloneSqlServerGo(gap)) return gap;
  if (databaseType && ORACLE_PLSQL_SCRIPT_DATABASES.has(databaseType) && tokens.some((token) => token.kind === "operator" && token.text === "/" && isStandaloneTokenOnLine(gap, token.span, true))) {
    return gap;
  }
  if (statementSql.endsWith(";")) {
    const stmtTokens = tokenizeForDatabase(statementSql, databaseType);
    let lastCodeIndex = stmtTokens.length - 1;
    while (lastCodeIndex >= 0 && stmtTokens[lastCodeIndex]!.kind === "comment") lastCodeIndex -= 1;
    if (lastCodeIndex >= 0 && stmtTokens[lastCodeIndex]!.kind === "punctuation" && stmtTokens[lastCodeIndex]!.text === ";") {
      return gap;
    }
  }
  if (mysqlLike && tokens.some((token) => token.kind === "word" && token.normalized === "delimiter")) {
    return gap;
  }
  const newlinePos = findFirstTopLevelNewline(gap, tokens);
  if (newlinePos >= 0 && !gap.slice(0, newlinePos).trim()) return `;${gap.slice(newlinePos)}`;
  const lastToken = tokens[tokens.length - 1];
  if (lastToken && isLineCommentToken(lastToken, mysqlLike)) {
    if (newlinePos > 0) {
      const eol = eolAt(gap, newlinePos, fallbackEol);
      return `${gap.slice(0, newlinePos)}${eol};${gap.slice(newlinePos)}`;
    }
    return `${gap}${fallbackEol};`;
  }
  return `${gap};`;
}

function buildOraclePlsqlReplayableSql(source: string, databaseType: DatabaseType): string {
  const trimmed = source.trim();
  if (!trimmed) return "";
  const statementStart = firstExecutableTokenStart(trimmed, databaseType);
  if (statementStart === undefined) return trimmed;
  const leading = trimmed.slice(0, statementStart);
  const executable = trimmed.slice(statementStart);
  const unit = BARE_ORACLE_PLSQL_HEADER_RE.test(executable) ? `${leading}CREATE OR REPLACE ${executable}` : trimmed;

  const ranges = splitSqlStatementRanges(unit, databaseType);
  if (ranges.length === 0) {
    const hasOnlySlashes = tokenizeForDatabase(unit, databaseType).every((token) => token.kind === "comment" || (token.kind === "operator" && token.text === "/"));
    return hasOnlySlashes ? "" : unit;
  }

  const fallbackEol = detectTopLevelLineEnding(unit, databaseType);
  let script = unit.slice(0, ranges[0]!.from);
  for (let i = 0; i < ranges.length; i += 1) {
    const current = ranges[i]!;
    const isLast = i === ranges.length - 1;
    const nextFrom = isLast ? unit.length : ranges[i + 1]!.from;
    const gap = unit.slice(current.to, nextFrom);
    script += current.sql;
    script += isOracleSlashTerminatedStatement(current.sql, databaseType) ? terminateOraclePlsqlGap(gap, isLast, databaseType, fallbackEol) : terminateStatementGap(current.sql, gap, databaseType, fallbackEol);
  }
  return script;
}

function ensureStatementTerminated(sql: string, databaseType?: DatabaseType): string {
  const trimmed = sql.trimEnd();
  if (!trimmed) return "";
  const ranges = splitSqlStatementRanges(trimmed, databaseType);
  const lastRange = ranges[ranges.length - 1];
  if (!lastRange) return trimmed;
  const fallbackEol = detectTopLevelLineEnding(trimmed, databaseType);
  const trailingGap = trimmed.slice(lastRange.to);
  return `${trimmed.slice(0, lastRange.to)}${terminateStatementGap(lastRange.sql, trailingGap, databaseType, fallbackEol)}`;
}

function quoteObjectIdentifier(identifier: string, useBacktick: boolean): string {
  if (useBacktick) return `\`${identifier.replaceAll("`", "``")}\``;
  return `"${identifier.replaceAll('"', '""')}"`;
}

function formatQualifiedObjectName(schema: string | null | undefined, name: string, databaseType?: DatabaseType, identifierQuote?: string): string {
  const useBacktick = identifierQuote === "`" || (!identifierQuote && !!databaseType && BACKTICK_IDENTIFIER_DATABASES.has(databaseType));
  if (schema) return `${quoteObjectIdentifier(schema, useBacktick)}.${quoteObjectIdentifier(name, useBacktick)}`;
  return quoteObjectIdentifier(name, useBacktick);
}

/**
 * Normalizes an object source document into complete, replayable DDL suitable
 * for saving to a local `.sql` file or the SQL Library.
 *
 * Pure local transformation: preserves literal/identifier bytes verbatim and
 * never talks to the database or triggers compilation.
 */
export function buildReplayableObjectSourceSql(input: BuildReplayableObjectSourceSqlInput): string {
  const trimmed = input.source.trim();
  if (!trimmed) return "";

  const { databaseType, objectType } = input;
  if (databaseType && objectType && ORACLE_PLSQL_SCRIPT_DATABASES.has(databaseType) && ORACLE_PLSQL_SCRIPT_KINDS.has(objectType)) {
    return buildOraclePlsqlReplayableSql(trimmed, databaseType);
  }

  let text = trimmed;
  if (databaseType && objectType === "PROCEDURE" && OPENGAUSS_PROCEDURE_DATABASES.has(databaseType)) {
    text = stripStandaloneTrailingSlash(text);
    if (!text.trim()) return "";
  }

  if (objectType === "VIEW" && input.name) {
    const start = firstExecutableTokenStart(text, databaseType);
    const executable = start === undefined ? "" : text.slice(start);
    if (executable && !CREATE_OR_ALTER_HEADER_RE.test(executable)) {
      const qualifiedName = formatQualifiedObjectName(input.schema, input.name, databaseType, input.identifierQuote);
      const createPrefix = databaseType && CREATE_ONLY_VIEW_DATABASES.has(databaseType) ? "CREATE VIEW" : "CREATE OR REPLACE VIEW";
      const eol = detectTopLevelLineEnding(text, databaseType);
      return `${createPrefix} ${qualifiedName} AS${eol}${ensureStatementTerminated(text, databaseType)}`;
    }
  }

  return ensureStatementTerminated(text, databaseType);
}

/** Build an explicit replacement script for the same existing MySQL routine. */
export function buildMysqlRoutineReplacementSql(input: BuildReplayableObjectSourceSqlInput): string {
  const { schema, name, databaseType, objectType, source } = input;
  if (databaseType !== "mysql" || !schema || !name || (objectType !== "PROCEDURE" && objectType !== "FUNCTION")) return "";

  const statements = splitSqlStatementRanges(source, databaseType);
  if (statements.length !== 1) return "";
  const definition = statements[0].sql;
  const start = firstExecutableTokenStart(definition, databaseType);
  if (start === undefined || !createsSourceRoutine(objectType, name, definition.slice(start))) return "";

  let delimiter = "$$";
  for (let index = 1; definition.includes(delimiter); index++) delimiter = `$DBX_${index}$`;
  const qualifiedName = formatQualifiedObjectName(schema, name, databaseType);
  return [`USE ${quoteObjectIdentifier(schema, true)};`, `DROP ${objectType} IF EXISTS ${qualifiedName};`, "", `DELIMITER ${delimiter}`, definition.trimEnd(), delimiter, "DELIMITER ;"].join("\n");
}

/**
 * Saves an object source snapshot directly to a local `.sql` file without
 * mutating the open tab or writing anything to the database.
 */
export async function saveObjectSourceToLocalFile(options: { connectionId?: string; fileName: string; sql: string }): Promise<"saved" | "cancelled"> {
  const defaultFileName = savedSqlExportFileName(options.fileName);
  const content = options.sql.endsWith("\n") ? options.sql : `${options.sql}\n`;
  if (isTauriRuntime()) {
    const defaultDirectory = options.connectionId ? getSqlFileDefaultSaveDirectory(options.connectionId) : undefined;
    const saved = await api.saveExternalSqlFile(defaultFileName, content, "sql", "utf8", defaultDirectory);
    return saved ? "saved" : "cancelled";
  }
  return exportSavedSqlFileContent(content, defaultFileName);
}
