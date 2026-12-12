import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { exportSavedSqlFileContent, savedSqlExportFileName } from "@/lib/savedSql/savedSqlExport";
import { stripSqlExtension } from "@/lib/savedSql/savedSqlFileName";
import { getSqlFileDefaultSaveDirectory } from "@/lib/sqlFile/sqlFileUiState";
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
const CREATE_ORACLE_PLSQL_UNIT_RE = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:NON)?EDITIONABLE\s+)?(?:PACKAGE(?:\s+BODY)?|PROCEDURE|FUNCTION|TRIGGER|TYPE(?:\s+BODY)?)\b/i;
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

function skipLeadingSqlCommentsAndWhitespace(sql: string): number {
  let index = 0;
  while (index < sql.length) {
    while (index < sql.length && /\s/.test(sql[index]!)) index += 1;
    if (sql.startsWith("--", index)) {
      const nl = sql.indexOf("\n", index + 2);
      index = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (sql.startsWith("/*", index)) {
      const close = sql.indexOf("*/", index + 2);
      index = close < 0 ? sql.length : close + 2;
      continue;
    }
    break;
  }
  return index;
}

function readOracleAlternativeQuoteEnd(sql: string, start: number): number | undefined {
  const ch = sql[start];
  let quotePos = start + 1;
  if ((ch === "n" || ch === "N") && (sql[quotePos] === "q" || sql[quotePos] === "Q")) quotePos += 1;
  if (sql[quotePos] !== "'") return undefined;
  const opener = sql[quotePos + 1];
  if (!opener || /\s/.test(opener)) return undefined;
  const closerMap: Record<string, string> = { "[": "]", "{": "}", "(": ")", "<": ">" };
  const closer = closerMap[opener] ?? opener;
  const close = sql.indexOf(`${closer}'`, quotePos + 2);
  return close < 0 ? sql.length : close + 2;
}

/**
 * Finds line-start offsets of top-level `CREATE [OR REPLACE] ...` PL/SQL units
 * outside comments and quoted literals so multi-unit package exports receive `/`
 * separators without splitting dynamic SQL strings.
 */
function findTopLevelOraclePlsqlUnitStarts(sql: string, firstStatementStart: number): number[] {
  const starts: number[] = [];
  let index = 0;
  let atLineStart = true;

  while (index < sql.length) {
    const ch = sql[index]!;
    if (ch === "\n") {
      atLineStart = true;
      index += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      index += 1;
      continue;
    }
    if (sql.startsWith("--", index)) {
      const nl = sql.indexOf("\n", index + 2);
      index = nl < 0 ? sql.length : nl;
      atLineStart = false;
      continue;
    }
    if (sql.startsWith("/*", index)) {
      const close = sql.indexOf("*/", index + 2);
      index = close < 0 ? sql.length : close + 2;
      atLineStart = false;
      continue;
    }
    if ((ch === "q" || ch === "Q" || ch === "n" || ch === "N") && (sql[index + 1] === "'" || ((sql[index + 1] === "q" || sql[index + 1] === "Q") && sql[index + 2] === "'"))) {
      const altEnd = readOracleAlternativeQuoteEnd(sql, index);
      if (altEnd !== undefined) {
        index = altEnd;
        atLineStart = false;
        continue;
      }
    }
    if (ch === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      atLineStart = false;
      continue;
    }
    if (ch === '"') {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') {
          index += 2;
          continue;
        }
        if (sql[index] === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      atLineStart = false;
      continue;
    }

    if (atLineStart && index > firstStatementStart && CREATE_ORACLE_PLSQL_UNIT_RE.test(sql.slice(index))) {
      starts.push(index);
    }
    atLineStart = false;
    index += 1;
  }

  return starts;
}

function lastLineOf(text: string): string {
  const nl = text.lastIndexOf("\n");
  return nl < 0 ? text : text.slice(nl + 1);
}

function buildOraclePlsqlReplayableSql(source: string): string {
  const withoutTrailingSlash = stripStandaloneTrailingSlash(source);
  if (!withoutTrailingSlash.trim()) return "";
  const statementStart = skipLeadingSqlCommentsAndWhitespace(withoutTrailingSlash);
  const leading = withoutTrailingSlash.slice(0, statementStart);
  const executable = withoutTrailingSlash.slice(statementStart);
  const unit = BARE_ORACLE_PLSQL_HEADER_RE.test(executable) ? `${leading}CREATE OR REPLACE ${executable}` : withoutTrailingSlash;

  const extraStarts = findTopLevelOraclePlsqlUnitStarts(unit, statementStart);
  let script = "";
  let previous = 0;
  for (const next of extraStarts) {
    const previousUnit = unit.slice(previous, next).trimEnd();
    script += previousUnit;
    const lastLine = lastLineOf(previousUnit).trim();
    script += lastLine === "/" ? "\n" : "\n/\n";
    previous = next;
  }
  script += unit.slice(previous).trimEnd();
  return `${script}\n/`;
}

function endsWithTrailingLineComment(sql: string, databaseType?: DatabaseType): boolean {
  const lastLine = lastLineOf(sql);
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  const allowHashComment = !!databaseType && BACKTICK_IDENTIFIER_DATABASES.has(databaseType);
  for (let i = 0; i < lastLine.length; i += 1) {
    const ch = lastLine[i]!;
    if (inSingle) {
      if (ch === "'" && lastLine[i + 1] === "'") i += 1;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && lastLine[i + 1] === '"') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`" && lastLine[i + 1] === "`") i += 1;
      else if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inBacktick = true;
    else if (ch === "-" && lastLine[i + 1] === "-") return true;
    else if (allowHashComment && ch === "#") return true;
  }
  return false;
}

function ensureStatementTerminated(sql: string, databaseType?: DatabaseType): string {
  const trimmed = sql.trimEnd();
  if (!trimmed) return "";
  const lastLine = lastLineOf(trimmed).trim();
  if (trimmed.endsWith(";")) return trimmed;
  if (databaseType === "sqlserver" && /^GO$/i.test(lastLine)) return trimmed;
  if (databaseType && BACKTICK_IDENTIFIER_DATABASES.has(databaseType) && /^DELIMITER\s+;/i.test(lastLine)) return trimmed;
  if (databaseType && ORACLE_PLSQL_SCRIPT_DATABASES.has(databaseType) && lastLine === "/") return trimmed;
  if (endsWithTrailingLineComment(trimmed, databaseType)) return `${trimmed}\n;`;
  return `${trimmed};`;
}

function quoteObjectIdentifier(identifier: string, useBacktick: boolean): string {
  if (useBacktick) return `\`${identifier.replaceAll("`", "``")}\``;
  return `"${identifier.replaceAll('"', '""')}"`;
}

function formatQualifiedObjectName(schema: string | null | undefined, name: string, databaseType?: DatabaseType, identifierQuote?: string): string {
  const useBacktick = identifierQuote === "`" || (!identifierQuote && !!databaseType && BACKTICK_IDENTIFIER_DATABASES.has(databaseType));
  const cleanSchema = schema?.trim();
  const cleanName = name.trim();
  if (cleanSchema) return `${quoteObjectIdentifier(cleanSchema, useBacktick)}.${quoteObjectIdentifier(cleanName, useBacktick)}`;
  return quoteObjectIdentifier(cleanName, useBacktick);
}

/**
 * Normalizes an object source document into complete, replayable DDL suitable
 * for saving to a local `.sql` file or the SQL Library.
 *
 * Pure local transformation: never talks to the database or triggers compilation.
 */
export function buildReplayableObjectSourceSql(input: BuildReplayableObjectSourceSqlInput): string {
  const normalized = input.source.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";

  const { databaseType, objectType } = input;
  if (databaseType && objectType && ORACLE_PLSQL_SCRIPT_DATABASES.has(databaseType) && ORACLE_PLSQL_SCRIPT_KINDS.has(objectType)) {
    return buildOraclePlsqlReplayableSql(normalized);
  }

  let text = normalized;
  if (databaseType && objectType === "PROCEDURE" && OPENGAUSS_PROCEDURE_DATABASES.has(databaseType)) {
    text = stripStandaloneTrailingSlash(text);
    if (!text.trim()) return "";
  }

  if (objectType === "VIEW" && input.name?.trim()) {
    const start = skipLeadingSqlCommentsAndWhitespace(text);
    const executable = text.slice(start);
    if (!CREATE_OR_ALTER_HEADER_RE.test(executable)) {
      const qualifiedName = formatQualifiedObjectName(input.schema, input.name, databaseType, input.identifierQuote);
      const createPrefix = databaseType && CREATE_ONLY_VIEW_DATABASES.has(databaseType) ? "CREATE VIEW" : "CREATE OR REPLACE VIEW";
      return `${createPrefix} ${qualifiedName} AS\n${ensureStatementTerminated(text, databaseType)}`;
    }
  }

  return ensureStatementTerminated(text, databaseType);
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
