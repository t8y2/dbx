import { requiresClickhouseIdentifierQuote, requiresDamengIdentifierQuote, requiresMysqlIdentifierQuote, requiresOracleIdentifierQuote, requiresPostgresIdentifierQuote } from "@/lib/sql/sqlIdentifier";
import { tokenIsIdentifier, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { formatSqlForDisplay, sqlFormatDialectForDbType, type SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import { DEFAULT_SQL_FORMATTER_SETTINGS, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";
import { applyDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { applyDdlSchemaQualifier, applyDdlSpans, collectDdlQualifierRemoval, ddlStatementNameTargets, supportsDdlSchemaPreference, type DdlSpan } from "@/lib/sql/ddlSchema";
import { applyDdlTextPreferences, type DdlSchemaQualifierContext } from "@/lib/sql/ddlPreferences";
import type { DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import { compactDdlSql } from "@/lib/sql/ddlCompact";
import { formatStarRocksDdlForDisplay, formatStarRocksViewForDisplay } from "@/lib/sql/starrocksDdlDisplay";
import { dropsSchemaQualifier, quoteTableIdentifier } from "@/lib/table/tableSelectSql";
import { kingbaseSqlDatabaseType, quoteFoldingDatabaseTypeForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import type { DatabaseType } from "@/types/database";

const SIMPLE_SQLSERVER_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CREATE_TABLE_MODIFIERS = new Set(["external", "global", "local", "materialized", "or", "replace", "temp", "temporary", "transient", "unlogged", "volatile"]);
const TABLE_CONSTRAINT_NAMES = new Set(["check", "constraint", "exclude", "foreign", "fulltext", "index", "key", "period", "primary", "spatial", "unique"]);

type DdlColumnLine = {
  lineIndex: number;
  nameStart: number;
  nameEnd: number;
  typeStart: number;
  typeWords: SqlSemanticToken[];
  attributes: DdlColumnAttributePositions;
};

type DdlColumnAttributePositions = {
  nullable?: number;
  default?: number;
  identity?: number;
  onUpdate?: number;
  unique?: number;
  references?: number;
  comment?: number;
};

function canRenderUnquoted(identifier: string, dialect: SqlFormatDialect): boolean {
  switch (dialect) {
    case "mysql":
    // TDengine quotes identifiers with backticks like MySQL.
    case "tdengine":
      return !requiresMysqlIdentifierQuote(identifier);
    case "clickhouse":
      return !requiresClickhouseIdentifierQuote(identifier);
    case "postgres":
    case "sqlite":
    case "duckdb":
    case "generic":
      return !requiresPostgresIdentifierQuote(identifier);
    case "dameng":
      return !requiresDamengIdentifierQuote(identifier);
    case "oracle":
      return !requiresOracleIdentifierQuote(identifier);
    case "sqlserver":
      return SIMPLE_SQLSERVER_IDENTIFIER.test(identifier) && !requiresMysqlIdentifierQuote(identifier.toLowerCase());
    default:
      return false;
  }
}

/**
 * Resolve the dialect used to read and rewrite DDL text. Callers that only
 * know the connection's syntax-highlighting dialect (which collapses every
 * Oracle-like database onto MySQL) must not have that value decide identifier
 * quoting rules: a case-sensitive Oracle/Dameng name such as `"cName"` would
 * lose its quotes. The effective database type wins, the highlighting dialect
 * stays as the fallback for unmapped types.
 */
export function ddlFormatDialectFor(options: { formatDialect?: SqlFormatDialect; databaseType?: DatabaseType; highlightDialect?: SqlFormatDialect }): SqlFormatDialect {
  if (options.formatDialect) return options.formatDialect;
  const fromDatabaseType = options.databaseType ? sqlFormatDialectForDbType(options.databaseType) : undefined;
  if (fromDatabaseType && fromDatabaseType !== "generic") return fromDatabaseType;
  return options.highlightDialect ?? fromDatabaseType ?? "generic";
}

/**
 * Resolve the identifier-folding dialect used when removing optional identifier
 * quotes (#17260). A Kingbase compatibility mode decides how bare names fold,
 * so it must win over a caller-supplied formatter dialect computed from the
 * physical connection type (`kingbase` → `postgres`); every other connection
 * keeps the formatter dialect it was given.
 */
export function ddlQuoteFoldingDialectFor(options: { connection?: JdbcDialectConnection; formatDialect?: SqlFormatDialect; databaseType?: DatabaseType; highlightDialect?: SqlFormatDialect }): SqlFormatDialect {
  const kingbaseType = kingbaseSqlDatabaseType(options.connection);
  if (kingbaseType) return sqlFormatDialectForDbType(kingbaseType);
  return ddlFormatDialectFor({
    formatDialect: options.formatDialect,
    databaseType: quoteFoldingDatabaseTypeForConnection(options.connection) ?? options.databaseType,
    highlightDialect: options.highlightDialect,
  });
}

/** Removes dialect identifier quotes from safe names while preserving strings, comments, and unsafe names. */
export function omitDdlIdentifierQuotes(sql: string, dialect: SqlFormatDialect): string {
  const tokens = tokenizeSqlSemantic(sql, dialect === "sqlserver" ? "sqlserver" : dialect);
  const replacements: Array<{ start: number; end: number; value: string }> = [];

  for (const token of tokens) {
    if (token.kind !== "quoted_identifier") continue;
    const identifier = unquoteSqlSemanticIdentifier(token);
    if (canRenderUnquoted(identifier, dialect)) replacements.push({ start: token.span.start, end: token.span.end, value: identifier });
  }

  let result = sql;
  for (let index = replacements.length - 1; index >= 0; index -= 1) {
    const replacement = replacements[index]!;
    result = `${result.slice(0, replacement.start)}${replacement.value}${result.slice(replacement.end)}`;
  }
  return result;
}

const SIMPLE_ORACLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$#]*$/;

export interface GeneratedDdlIdentifierQuoteOptions {
  databaseType?: DatabaseType;
  /**
   * Set by structure editors whose edited table already stores a lowercase or
   * mixed-case identifier. Oracle folds bare identifiers to uppercase, so
   * unquoting `"cName"` turns the statement into `CNAME` — a different column,
   * which fails with ORA-00904 or silently creates a differently-cased column.
   * Preserving the case keeps quotes on every name that would change identity
   * while plain names keep the folding behaviour requested in #8997.
   */
  preserveCaseSensitiveIdentifiers?: boolean;
}

/**
 * Applies the identifier-quoting preference to SQL generated by a structure
 * editor. Oracle folds bare identifiers to uppercase, so safe quoted names
 * are uppercased before their quotes are removed. Dameng keeps its stricter
 * case-sensitive identifier rules through omitDdlIdentifierQuotes instead.
 */
export function formatGeneratedDdlIdentifierQuotes(sql: string, dialect: SqlFormatDialect, quoteIdentifiers: boolean, options: GeneratedDdlIdentifierQuoteOptions = {}): string {
  if (quoteIdentifiers) return sql;
  // Kingbase uses Oracle folding rules, but quoted names still identify exact objects.
  if (dialect !== "oracle" || options.databaseType === "kingbase") return omitDdlIdentifierQuotes(sql, dialect);

  const preserveCaseSensitive = options.preserveCaseSensitiveIdentifiers === true;
  const tokens = tokenizeSqlSemantic(sql, dialect);
  const replacements: Array<{ start: number; end: number; value: string }> = [];

  for (const token of tokens) {
    if (token.kind !== "quoted_identifier") continue;
    const identifier = unquoteSqlSemanticIdentifier(token);
    if (!SIMPLE_ORACLE_IDENTIFIER.test(identifier) || requiresOracleIdentifierQuote(identifier.toUpperCase())) continue;
    if (preserveCaseSensitive && identifier !== identifier.toUpperCase()) continue;
    replacements.push({ start: token.span.start, end: token.span.end, value: identifier.toUpperCase() });
  }

  let result = sql;
  for (let index = replacements.length - 1; index >= 0; index -= 1) {
    const replacement = replacements[index]!;
    result = `${result.slice(0, replacement.start)}${replacement.value}${result.slice(replacement.end)}`;
  }
  return result;
}

/** Engines whose fully qualified table name is `database.table`. */
const DDL_DATABASE_PREFIXED_TYPES = new Set<DatabaseType>(["mysql", "goldendb", "clickhouse"]);
/** Engines whose fully qualified table name is `database.schema.table`. */
const DDL_DATABASE_SCHEMA_PREFIXED_TYPES = new Set<DatabaseType>(["sqlserver"]);

/**
 * Number of parts a fully qualified target name has on this engine, or
 * `undefined` when the engine cannot take a leading database segment (then the
 * DDL stays untouched in both directions).
 */
function ddlQualifiedPartCount(databaseType: DatabaseType | undefined, catalog?: string): number | undefined {
  if (databaseType === undefined) return undefined;
  if (DDL_DATABASE_SCHEMA_PREFIXED_TYPES.has(databaseType)) return 3;
  if (DDL_DATABASE_PREFIXED_TYPES.has(databaseType)) return 2;
  if (databaseType === "doris" || databaseType === "starrocks") {
    // An external catalog already supplies the leading segment
    // (`catalog.database.table`), so the DDL must not grow a second one.
    const external = catalog?.trim();
    return !external || external === "internal" ? 2 : undefined;
  }
  return undefined;
}

/**
 * Applies the "Include database name in generated SQL" preference to the target
 * object of DDL statements (`CREATE/ALTER/DROP TABLE`, `CREATE INDEX ... ON`,
 * `COMMENT ON ...`, `TRUNCATE TABLE`, `USING INDEX`, triggers), the same way
 * generated SELECT and copy-as-INSERT SQL honor it.
 *
 * With the preference off the schema/database qualifier is dropped (#9421).
 * With it on, engines whose server never returns the database — MySQL's
 * `SHOW CREATE TABLE` cannot include it — and SQL Server, whose generated DDL
 * stops at `schema.table`, get the leading `database` segment inserted, so a
 * SQL Server table reads `[dbx].[dbo].[t]` (#9262). Schema-aware engines also
 * qualify unqualified targets when `schema` is supplied (#15020). Databases
 * whose objects cannot be addressed without their qualifier keep it, mirroring
 * `dropsSchemaQualifier`.
 */
export function applyDdlDatabaseQualifier(sql: string, dialect: SqlFormatDialect, databaseType: DatabaseType | undefined, includeDatabaseName: boolean, database?: string, catalog?: string, schema?: string, quoteIdentifiers?: boolean, identifierQuote?: string): string {
  if (includeDatabaseName) {
    const qualifiedParts = ddlQualifiedPartCount(databaseType, catalog);
    if (qualifiedParts !== undefined) {
      const databaseName = database?.trim();
      if (!databaseName) return sql;
      const parsed = ddlStatementNameTargets(sql, dialect);
      if (!parsed) return sql;
      const prefix = `${quoteTableIdentifier(databaseType, databaseName)}.`;
      const insertions: Array<DdlSpan & { text: string }> = [];
      for (const target of parsed.targets) {
        // Only a table-like target can be completed: adding a segment to a bare
        // or half-qualified name would invent a namespace the DDL never named,
        // and a `COMMENT ON COLUMN t.c` target is not a database-addressable
        // object.
        if (!target.qualifiable || target.keep !== 1 || target.parts.length !== qualifiedParts - 1) continue;
        const at = parsed.tokens[target.parts[0]!]!.span.start;
        insertions.push({ start: at, end: at, text: prefix });
      }
      if (insertions.length === 0) return sql;
      return applyDdlSpans(sql, insertions);
    }
    if (supportsDdlSchemaPreference(databaseType) && schema?.trim()) {
      return applyDdlSchemaQualifier(sql, { dialect, databaseType, includeSchema: true, schema, quoteIdentifiers, identifierQuote });
    }
    return sql;
  }

  if (!dropsSchemaQualifier(databaseType, includeDatabaseName, catalog)) return sql;
  const parsed = ddlStatementNameTargets(sql, dialect);
  if (!parsed) return sql;

  const removals: DdlSpan[] = [];
  for (const target of parsed.targets) collectDdlQualifierRemoval(parsed.tokens, target.parts, target.keep, removals);
  if (removals.length === 0) return sql;

  return applyDdlSpans(sql, removals);
}

function findLineIndex(lineStarts: number[], position: number): number {
  let low = 0;
  let high = lineStarts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (lineStarts[middle]! <= position) low = middle;
    else high = middle;
  }
  return low;
}

function findCreateTableBody(tokens: readonly SqlSemanticToken[]): DdlSpan | undefined {
  const createIndex = tokens.findIndex((token) => token.kind === "word" && token.normalized === "create");
  if (createIndex < 0) return undefined;

  let tableIndex = createIndex + 1;
  while (tableIndex < tokens.length && tokens[tableIndex]?.kind === "word" && CREATE_TABLE_MODIFIERS.has(tokens[tableIndex]!.normalized)) tableIndex += 1;
  if (tokens[tableIndex]?.kind !== "word" || tokens[tableIndex]?.normalized !== "table") return undefined;

  let openingIndex = -1;
  for (let index = tableIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.kind === "punctuation" && token.text === ";") break;
    if (token.depth === 0 && token.kind === "word" && token.normalized === "as") break;
    if (token.depth === 0 && token.kind === "punctuation" && token.text === "(") {
      openingIndex = index;
      break;
    }
  }
  if (openingIndex < 0) return undefined;
  const opening = tokens[openingIndex]!;
  const closing = tokens.find((token, index) => index > openingIndex && token.kind === "punctuation" && token.text === ")" && token.depth === opening.depth);
  if (!closing) return undefined;
  return { start: opening.span.end, end: closing.span.start };
}

/** Removes only the table counter from a MySQL CREATE TABLE statement. */
export function mysqlDdlWithoutAutoIncrementValue(sql: string): string | undefined {
  const tokens = tokenizeSqlSemantic(sql, "mysql", { mysqlDashCommentRequiresWhitespace: true, mysqlBackslashEscape: true });
  if (tokens.some((token) => token.closed === false)) return undefined;
  const body = findCreateTableBody(tokens);
  if (!body) return undefined;

  for (let index = 0; index < tokens.length; index += 1) {
    const option = tokens[index]!;
    if (option.span.start <= body.end || option.depth !== 0) continue;
    if (option.text === ";" || (option.kind === "word" && ["partition", "as", "select"].includes(option.normalized))) break;
    if (option.kind !== "word" || option.normalized !== "auto_increment") continue;
    const equals = tokens[index + 1];
    const value = tokens[index + 2];
    if (equals?.text !== "=" || value?.kind !== "number" || !/^\d+$/.test(value.text)) continue;
    // Only consume horizontal separation before the option, keeping newlines that end comments.
    let start = option.span.start;
    while (start > 0 && (sql[start - 1] === " " || sql[start - 1] === "\t")) start -= 1;
    return sql.slice(0, start) + sql.slice(value.span.end);
  }
  return undefined;
}

function findColumnAttributePositions(tokens: readonly SqlSemanticToken[], lineStart: number): DdlColumnAttributePositions {
  const words = tokens.filter((token) => token.kind === "word" && token.depth === 1);
  const findWord = (value: string) => words.find((token) => token.normalized === value);
  const defaultToken = findWord("default");
  let nullableToken = words.find((token, index) => token.normalized === "not" && words[index + 1]?.normalized === "null");
  if (!nullableToken) {
    nullableToken = words.find((token) => token.normalized === "null" && (!defaultToken || token.span.start < defaultToken.span.start));
  }

  const identityToken = words.find((token) => token.normalized === "auto_increment" || token.normalized === "identity");
  const onToken = words.find((token, index) => token.normalized === "on" && words[index + 1]?.normalized === "update");
  const uniqueToken = findWord("unique");
  const referencesToken = findWord("references");
  const commentToken = findWord("comment");

  return {
    ...(nullableToken ? { nullable: nullableToken.span.start - lineStart } : {}),
    ...(defaultToken ? { default: defaultToken.span.start - lineStart } : {}),
    ...(identityToken ? { identity: identityToken.span.start - lineStart } : {}),
    ...(onToken ? { onUpdate: onToken.span.start - lineStart } : {}),
    ...(uniqueToken ? { unique: uniqueToken.span.start - lineStart } : {}),
    ...(referencesToken ? { references: referencesToken.span.start - lineStart } : {}),
    ...(commentToken ? { comment: commentToken.span.start - lineStart } : {}),
  };
}

function computeLineStarts(lines: readonly string[]): number[] {
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  return lineStarts;
}

function normalizeMultilineCreateTableBody(sql: string, tokens: readonly SqlSemanticToken[], body: DdlSpan): string {
  const lines = sql.split("\n");
  const lineStarts = computeLineStarts(lines);
  const openLine = findLineIndex(lineStarts, body.start);
  const closeLine = findLineIndex(lineStarts, body.end);
  if (openLine === closeLine) return sql;

  const openLineText = lines[openLine]!;
  const openLineEnd = lineStarts[openLine]! + openLineText.replace(/\r$/, "").length;
  const openRest = sql.slice(body.start, openLineEnd);
  const openLineHasCode = tokens.some((token) => token.kind !== "comment" && token.span.end > body.start && token.span.start < openLineEnd);
  const needsOpenBreak = openLineHasCode && openRest.trim().length > 0;

  const closeLineStart = lineStarts[closeLine]!;
  const closeBefore = sql.slice(closeLineStart, body.end);
  const closeLineHasCode = tokens.some((token) => token.kind !== "comment" && token.span.end > closeLineStart && token.span.start < body.end);
  const needsCloseBreak = closeLineHasCode && closeBefore.trim().length > 0;

  if (!needsOpenBreak && !needsCloseBreak) return sql;

  const eol = sql.includes("\r\n") ? "\r\n" : "\n";
  const tableIndent = openLineText.match(/^[ \t]*/)?.[0] ?? "";
  const columnIndent = `${tableIndent}  `;
  const spans: Array<DdlSpan & { text: string }> = [];

  if (needsOpenBreak) {
    const leadingWs = openRest.match(/^[ \t]*/)?.[0].length ?? 0;
    spans.push({ start: body.start, end: body.start + leadingWs, text: `${eol}${columnIndent}` });
    const lastNormalizedLine = needsCloseBreak ? closeLine : closeLine - 1;
    for (let lineIndex = openLine + 1; lineIndex <= lastNormalizedLine; lineIndex += 1) {
      const line = lines[lineIndex]!;
      const lineStart = lineStarts[lineIndex]!;
      const contentStart = lineStart + (line.match(/^[ \t]*/)?.[0].length ?? 0);
      const token = tokens.find((candidate) => candidate.span.start === contentStart);
      // Only re-indent lines starting at a top-level definition token so multiline
      // string literals and block comments keep their internal whitespace intact.
      if (!token || token.depth !== 1) continue;
      spans.push({ start: lineStart, end: contentStart, text: columnIndent });
    }
  }

  if (needsCloseBreak) {
    const trailingWs = closeBefore.match(/[ \t]*$/)?.[0].length ?? 0;
    spans.push({ start: body.end - trailingWs, end: body.end, text: `${eol}${tableIndent}` });
  }

  return applyDdlSpans(sql, spans);
}

function readNormalizedDdlColumnLines(sql: string, dialect: SqlFormatDialect): { sql: string; lines: string[]; columns: DdlColumnLine[] } | undefined {
  const initialTokens = tokenizeSqlSemantic(sql, dialect);
  const initialBody = findCreateTableBody(initialTokens);
  if (!initialBody) return undefined;

  const normalizedSql = normalizeMultilineCreateTableBody(sql, initialTokens, initialBody);
  const tokens = normalizedSql === sql ? initialTokens : tokenizeSqlSemantic(normalizedSql, dialect);
  const body = normalizedSql === sql ? initialBody : findCreateTableBody(tokens);
  if (!body) return undefined;

  const lines = normalizedSql.split("\n");
  const lineStarts = computeLineStarts(lines);
  const firstBodyLine = findLineIndex(lineStarts, body.start) + 1;
  const lastBodyLine = findLineIndex(lineStarts, body.end);
  const columns: DdlColumnLine[] = [];

  // Read column starts from the whole statement so literal and comment
  // continuations cannot be mistaken for column definitions.
  for (const [index, delimiter] of tokens.entries()) {
    if (delimiter.span.start >= body.end) break;
    if (delimiter.span.end !== body.start && !(delimiter.span.start > body.start && delimiter.depth === 1 && delimiter.kind === "punctuation" && delimiter.text === ",")) continue;
    let nameIndex = index + 1;
    while (tokens[nameIndex]?.kind === "comment") nameIndex += 1;
    const name = tokens[nameIndex];
    const dataType = tokens[nameIndex + 1];
    if (!tokenIsIdentifier(name) || !tokenIsIdentifier(dataType) || TABLE_CONSTRAINT_NAMES.has(name.normalized)) continue;

    const lineIndex = findLineIndex(lineStarts, name.span.start);
    if (lineIndex < firstBodyLine || lineIndex >= lastBodyLine) continue;
    const lineStart = lineStarts[lineIndex]!;
    const lineEnd = lineStarts[lineIndex + 1]! - 1;
    if (dataType.span.end > lineEnd || !/^[ \t]*$/.test(normalizedSql.slice(lineStart, name.span.start))) continue;

    let end = nameIndex + 2;
    for (; end < tokens.length; end += 1) {
      const token = tokens[end]!;
      if (token.span.start >= lineEnd || (token.depth === 1 && token.kind === "punctuation" && token.text === ",")) break;
    }
    const remaining = tokens.slice(nameIndex + 2, end);
    const attributes = findColumnAttributePositions(remaining, lineStart);
    const firstAttribute = Math.min(lineEnd, ...Object.values(attributes).map((position) => lineStart + position));
    columns.push({
      lineIndex,
      nameStart: name.span.start - lineStart,
      nameEnd: name.span.end - lineStart,
      typeStart: dataType.span.start - lineStart,
      typeWords: dataType.kind === "word" ? [dataType, ...remaining.filter((token) => token.kind === "word" && token.span.start < firstAttribute)] : [],
      attributes,
    });
  }

  return { sql: normalizedSql, lines, columns };
}

export function uppercaseDdlColumnTypes(sql: string, dialect: SqlFormatDialect): string {
  const resolved = readNormalizedDdlColumnLines(sql, dialect);
  if (!resolved) return sql;

  const spans: Array<DdlSpan & { text: string }> = [];
  for (const column of resolved.columns) {
    for (const token of column.typeWords) {
      const upper = token.text.toUpperCase();
      if (token.text !== upper) spans.push({ ...token.span, text: upper });
    }
  }
  return applyDdlSpans(resolved.sql, spans);
}

function shiftColumnAttributes(positions: DdlColumnAttributePositions, start: number, offset: number) {
  for (const attribute of Object.keys(positions) as Array<keyof DdlColumnAttributePositions>) {
    const position = positions[attribute];
    if (position !== undefined && position >= start) positions[attribute] = position + offset;
  }
}

function alignColumnAttribute(lines: string[], columns: DdlColumnLine[], attribute: keyof DdlColumnAttributePositions) {
  const target = Math.max(-1, ...columns.map(({ attributes }) => attributes[attribute] ?? -1));
  if (target < 0) return;

  for (const { lineIndex, attributes } of columns) {
    const position = attributes[attribute];
    if (position === undefined || position >= target) continue;
    const line = lines[lineIndex]!;
    lines[lineIndex] = line.slice(0, position) + " ".repeat(target - position) + line.slice(position);
    shiftColumnAttributes(attributes, position, target - position);
  }
}

/**
 * DBMS_METADATA can leave a bare NOCOMPRESS after removing segment attributes.
 * Restrict this extra display cleanup to a sole option on a heap table. The
 * storage transform used by migration scripts and editable DDL stays intact.
 */
export function applyDdlViewerTextPreferences(ddl: string, databaseType: DatabaseType | undefined, preferences: Parameters<typeof applyDdlTextPreferences>[2], schemaContext?: DdlSchemaQualifierContext): string {
  const sql = applyDdlTextPreferences(ddl, databaseType, preferences, schemaContext);
  if (databaseType !== "oracle" || preferences.includeDdlStorage !== false || !/\bnocompress\b/i.test(sql)) return sql;
  const tokens = tokenizeSqlSemantic(sql, "oracle");
  if (tokens.some((token) => token.closed === false)) return sql;
  const body = findCreateTableBody(tokens);
  if (!body) return sql;
  const closing = tokens.findIndex((token) => token.span.start === body.end);
  const option = tokens[closing + 1];
  if (closing < 0 || option?.kind !== "word" || option.normalized !== "nocompress") return sql;
  const next = tokens[closing + 2];
  if (next && next.text !== ";") return sql;
  return sql.slice(0, tokens[closing]!.span.end) + sql.slice(option.span.end);
}

// Oracle 返回的首列可能紧跟左括号，且后面带有独立索引和注释。预览只调整列名两侧的空白，保留原始语句
export function applyTableDdlPreviewPreferences(ddl: string, databaseType: DatabaseType | undefined, preferences: DdlTextPreferences, schemaContext?: DdlSchemaQualifierContext, purpose: "display" | "export" = "display"): string {
  const apply = purpose === "display" ? applyDdlViewerTextPreferences : applyDdlTextPreferences;
  const sql = apply(ddl, databaseType, preferences, schemaContext);
  if (preferences.compactDdlSql || (databaseType !== "oracle" && databaseType !== "oceanbase-oracle")) return sql;

  const tokens = tokenizeSqlSemantic(sql, "oracle");
  const body = findCreateTableBody(tokens);
  if (!body) return sql;

  const columns: { start: number; name: string; end: number }[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.span.start >= body.end) break;
    if (token.span.end < body.start || (token.span.end !== body.start && !(token.depth === 1 && token.text === ","))) continue;
    const name = tokens[index + 1];
    const type = tokens[index + 2];
    if (!tokenIsIdentifier(name) || !tokenIsIdentifier(type) || TABLE_CONSTRAINT_NAMES.has(name.normalized)) continue;
    if (!/^\s*$/.test(sql.slice(token.span.end, name.span.start)) || !/^[ \t]+$/.test(sql.slice(name.span.end, type.span.start))) continue;
    columns.push({ start: token.span.end, name: name.text, end: type.span.start });
  }
  if (columns.length < 2) return sql;

  const newline = sql.includes("\r\n") ? "\r\n" : "\n";
  const indent = sql.slice(0, body.start - 1).match(/(?:^|[\r\n])([ \t]*)$/)?.[1] ?? "";
  // 等宽排版中按两格估算汉字宽度，只调整列名后的空格。
  const widths = columns.map(({ name }) => name.replace(/\p{Script=Han}/gu, "  ").length);
  const width = Math.max(...widths) + 2;
  const spans = columns.map(({ start, name, end }, index) => ({ start, end, text: newline + indent + "  " + name + " ".repeat(width - widths[index]!) }));
  if (!/[\r\n]\s*$/.test(sql.slice(body.start, body.end))) spans.push({ start: body.end, end: body.end, text: newline + indent });
  return applyDdlSpans(sql, spans);
}

export function alignDdlColumnDefinitions(sql: string, dialect: SqlFormatDialect): string {
  const resolved = readNormalizedDdlColumnLines(sql, dialect);
  if (!resolved) return sql;

  const { columns, lines } = resolved;
  if (columns.length < 2) return resolved.sql;

  const maxNameWidth = Math.max(...columns.map(({ nameStart, nameEnd }) => nameEnd - nameStart));
  for (const { lineIndex, nameStart, nameEnd, typeStart, attributes } of columns) {
    const line = lines[lineIndex]!;
    const padding = maxNameWidth + 2 - (nameEnd - nameStart);
    lines[lineIndex] = line.slice(0, nameEnd) + " ".repeat(padding) + line.slice(typeStart);
    shiftColumnAttributes(attributes, typeStart, nameEnd + padding - typeStart);
  }

  const initialPositions = columns.map(({ attributes }) => attributes);
  const defaultBeforeNullable = initialPositions.filter((positions) => positions.default !== undefined && positions.nullable !== undefined && positions.default < positions.nullable).length;
  const nullableBeforeDefault = initialPositions.filter((positions) => positions.default !== undefined && positions.nullable !== undefined && positions.nullable < positions.default).length;
  const attributeOrder: Array<keyof DdlColumnAttributePositions> = defaultBeforeNullable > nullableBeforeDefault ? ["default", "nullable", "identity", "onUpdate", "unique", "references", "comment"] : ["nullable", "default", "identity", "onUpdate", "unique", "references", "comment"];
  for (const attribute of attributeOrder) alignColumnAttribute(lines, columns, attribute);

  return lines.join("\n");
}

export interface DdlDisplayFormatOptions {
  dialect: SqlFormatDialect;
  /** Effective type from effectiveDatabaseTypeForConnection, including MySQL driver profiles. */
  databaseType?: DatabaseType;
  database?: string;
  catalog?: string;
  schema?: string;
  identifierQuote?: string;
  includeDatabaseName: boolean;
  quoteIdentifiers: boolean;
  /**
   * Identifier-folding dialect for removing optional quotes when
   * `quoteIdentifiers` is false (e.g. Kingbase Oracle compatibility mode folds
   * bare names to uppercase, #17260). Defaults to `dialect`.
   */
  quoteFoldingDialect?: SqlFormatDialect;
  /**
   * Storage-clause filtering for surfaces that bake the text once (DDL viewer
   * tabs store plain SQL). The dialog and the structure editor keep it off and
   * re-filter on read instead, so toggling the preference updates them without
   * reloading the DDL.
   */
  excludeDdlStorage?: boolean;
  compactDdlSql?: boolean;
}

/**
 * Shared preference tail of the read-only DDL display pipeline: applies the
 * database-name qualifier, the identifier-quoting preference, and the column
 * type casing/alignment to already-formatted DDL. Use {@link formatDdlForDisplay}
 * unless the input is formatted separately.
 */
export function applyDdlDisplayPreferences(sql: string, options: DdlDisplayFormatOptions): string {
  const qualified = applyDdlDatabaseQualifier(sql, options.dialect, options.databaseType, options.includeDatabaseName, options.database, options.catalog, options.schema, options.quoteIdentifiers, options.identifierQuote);
  const quoted = options.quoteIdentifiers ? qualified : omitDdlIdentifierQuotes(qualified, options.quoteFoldingDialect ?? options.dialect);
  const aligned = options.databaseType === "starrocks" ? formatStarRocksDdlForDisplay(quoted) : alignDdlColumnDefinitions(uppercaseDdlColumnTypes(quoted, options.dialect), options.dialect);
  const filtered = options.excludeDdlStorage ? applyDdlStoragePreference(aligned, options.databaseType) : aligned;
  return options.compactDdlSql ? compactDdlSql(filtered, options.databaseType) : filtered;
}

/**
 * Canonical read-only DDL display pipeline shared by the DDL dialog, DDL viewer
 * tabs, and the structure editor's DDL tab: format the statement, apply the
 * SQL-editor preferences, and align the column definitions. Callers feed the
 * result of the object DDL fetch straight through it.
 */
export async function formatDdlForDisplay(ddl: string, options: DdlDisplayFormatOptions, formatter: Partial<SqlFormatterSettings> = DEFAULT_SQL_FORMATTER_SETTINGS): Promise<string> {
  const formatted = options.databaseType === "starrocks" ? await formatStarRocksViewForDisplay(ddl, formatter) : await formatSqlForDisplay(ddl, options.dialect, formatter);
  return applyDdlDisplayPreferences(formatted, options);
}
