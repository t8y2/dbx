import type { DatabaseType } from "@/types/database";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

export interface SqlErrorLocation {
  line: number;
  column: number;
}

export interface SqlErrorRange {
  from: number;
  to: number;
}

function normalizeSqlForComparison(sql: string): string {
  return sql.trim().replace(/;\s*$/u, "").replace(/\s+/gu, " ").trim().toLowerCase();
}

function removeDbxPagination(sql: string): string {
  return sql.replace(/\s+(?:limit\s+\d+(?:\s+offset\s+\d+)?|offset\s+\d+\s+rows?(?:\s+fetch\s+(?:next|first)\s+\d+\s+rows?(?:\s+only)?)?|fetch\s+(?:first|next)\s+\d+\s+rows?\s+only)\s*;?\s*$/iu, "").trim();
}

/**
 * Pagination is appended to the SQL sent to the database, so an execution
 * error can refer to a SQL string that differs from the editor by only that
 * generated suffix. Keep error highlighting disabled for unrelated stale
 * errors while allowing this known DBX rewrite.
 */
export function sqlErrorSqlMatchesEditor(editorSql: string, executedSql: string): boolean {
  if (editorSql === executedSql) return true;
  const norm = (sql: string) => normalizeSqlForComparison(sql);
  if (norm(executedSql) === norm(editorSql)) return true;
  return norm(removeDbxPagination(executedSql)) === norm(removeDbxPagination(editorSql));
}

function toZeroBased(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return null;
  return parsed - 1;
}

function parseMysqlSyntaxError(message: string): { excerpt: string; line: number } | null {
  // The excerpt may itself contain quotes and "at line N". Use the last
  // closing quote followed by a line number for a MySQL syntax error.
  const match = /\b(?:ERROR\s+1064|ER_PARSE_ERROR)\b[\s\S]*?\bnear\s+'([\s\S]*)'\s+at\s+line\s+(\d+)\b/i.exec(message);
  const line = toZeroBased(match?.[2]);
  return match && line != null ? { excerpt: match[1], line } : null;
}

export function parseSqlErrorLocation(message: string): SqlErrorLocation | null {
  const mysqlError = parseMysqlSyntaxError(message);
  if (mysqlError) return { line: mysqlError.line, column: 0 };

  const lineColumn = /\bline\s+(\d+)\s*[,:\s]\s*column\s+(\d+)\b/i.exec(message) ?? /\bline\s+(\d+)\b[\s\S]{0,80}?\bcol(?:umn)?\s+(\d+)\b/i.exec(message);
  if (lineColumn) {
    const line = toZeroBased(lineColumn[1]);
    const column = toZeroBased(lineColumn[2]);
    if (line != null && column != null) return { line, column };
  }

  const lines = message.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const lineMatch = /^LINE\s+(\d+):/i.exec(lines[index] ?? "");
    if (!lineMatch) continue;
    const caretLine = lines.slice(index + 1).find((line) => line.includes("^"));
    const line = toZeroBased(lineMatch[1]);
    const caretIndex = caretLine?.indexOf("^") ?? -1;
    if (line != null && caretIndex >= 0) return { line, column: caretIndex };
  }

  // MySQL commonly reports only "at line N" for syntax errors. With no
  // column information available, point at the beginning of that line.
  const lineOnly = /\bline\s+(\d+)\b/i.exec(message);
  if (lineOnly) {
    const line = toZeroBased(lineOnly[1]);
    if (line != null) return { line, column: 0 };
  }

  return null;
}

/**
 * Convert a 1-based line/column counted in Unicode scalar values into a UTF-16
 * offset. Lines beyond the text are clamped to its end (the position is always
 * relative to `text`, so this only guards malformed/edge input).
 */
export function scalarPositionToUtf16Offset(text: string, line: number, column: number): number {
  // Stay independent of the tab/store graph so parser workers can use this
  // conversion. Scan only through the requested column, without a scalar array.
  let offset = 0;
  for (let current = 1; current < line; current++) {
    const newline = text.indexOf("\n", offset);
    if (newline < 0) return text.length;
    offset = newline + 1;
  }
  for (let current = 1; current < column && offset < text.length && text[offset] !== "\n"; current++) {
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return offset;
}

export function lineColumnToOffset(sql: string, location: SqlErrorLocation): number | null {
  if (location.line < 0) return null;

  let offset = 0;
  for (let index = 0; index < location.line; index++) {
    const nextNewline = sql.indexOf("\n", offset);
    if (nextNewline === -1) return null;
    offset = nextNewline + 1;
  }

  const nextNewline = sql.indexOf("\n", offset);
  const rawLineEnd = nextNewline === -1 ? sql.length : nextNewline;
  const lineEnd = rawLineEnd > offset && sql.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
  const lineLength = lineEnd - offset;

  return Math.min(offset + Math.max(0, location.column), offset + lineLength);
}

function oracleInvalidIdentifierRange(sql: string, message: string, position: number): SqlErrorRange | null {
  const identifierMatch = /\bORA-00904:\s*"((?:""|[^"])*)"\s*:\s*invalid identifier\b/i.exec(message);
  if (!identifierMatch?.[1]) return null;

  const reportedIdentifier = identifierMatch[1].replace(/""/g, '"');
  const identifierPattern = /"(?:""|[^"])*"|[\p{L}_][\p{L}\p{N}_$#]*/gu;
  let bestRange: SqlErrorRange | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const match of sql.matchAll(identifierPattern)) {
    const token = match[0];
    const tokenStart = match.index;
    const quoted = token.startsWith('"');
    const identifier = quoted ? token.slice(1, -1).replace(/""/g, '"') : token;
    if (quoted ? identifier !== reportedIdentifier : identifier.toUpperCase() !== reportedIdentifier.toUpperCase()) continue;

    const from = tokenStart + (quoted ? 1 : 0);
    const to = tokenStart + token.length - (quoted ? 1 : 0);
    const distance = position < from ? from - position : position > to ? position - to : 0;
    if (distance >= bestDistance) continue;
    bestDistance = distance;
    bestRange = { from, to };
  }

  return bestRange;
}

/**
 * A position a driver reported in its error text, without needing the SQL it
 * refers to. Engines that do not attach a typed position to their error
 * envelope (Oracle) still name one in the message.
 */
export type SqlErrorMessagePosition = { kind: "location"; location: SqlErrorLocation } | { kind: "offset"; offset: number };

const ORACLE_AGENT_POSITION_PATTERN = /\berror\s+occur(?:red)?\s+at\s+position\s*:\s*(\d+)\b/i;
// PostgreSQL-compatible servers, including KingbaseES, report a 1-based
// character cursor as `Position: N` in the diagnostic fields. JDBC/native
// adapters may expose that field as message text instead of a typed envelope.
const SQL_POSITION_FIELD_PATTERN = /(?:^|[\r\n])\s*(?:position|位置)\s*:\s*(\d+)\b/im;

/**
 * Parse the position carried by a driver error message.
 *
 * Textual locations (`line N, column M`, `LINE N:` with a `^` caret, and the
 * line-only form MySQL emits) win over the Oracle Agent's absolute offset, the
 * same precedence {@link sqlErrorDecorationRange} has always used.
 */
export function sqlErrorMessagePosition(message: string): SqlErrorMessagePosition | null {
  const location = parseSqlErrorLocation(message);
  if (location) return { kind: "location", location };

  // Oracle Agent reports a zero-based absolute offset into the statement text.
  const positionMatch = ORACLE_AGENT_POSITION_PATTERN.exec(message);
  if (positionMatch?.[1]) {
    const offset = Number.parseInt(positionMatch[1], 10);
    if (Number.isSafeInteger(offset) && offset >= 0) return { kind: "offset", offset };
  }

  // PostgreSQL's Position field is a 1-based character cursor. Convert it to
  // the zero-based scalar offset used by the editor diagnostics.
  const sqlPositionMatch = SQL_POSITION_FIELD_PATTERN.exec(message);
  if (!sqlPositionMatch?.[1]) return null;
  const cursor = Number.parseInt(sqlPositionMatch[1], 10);
  if (!Number.isSafeInteger(cursor) || cursor < 1) return null;
  return { kind: "offset", offset: cursor - 1 };
}

function oracleMissingObjectRange(sql: string, offset: number): SqlErrorRange | null {
  const tokens = tokenizeSqlSemantic(sql, "oracle");
  const identifier = (index: number) => {
    const token = tokens[index];
    return token?.kind === "word" || (token?.kind === "quoted_identifier" && token.quote === '"' && token.closed === true);
  };
  let index = tokens.findIndex((token) => token.span.start <= offset && offset < token.span.end);
  if (index < 0) index = tokens.findIndex((token, candidate) => token.span.end === offset && identifier(candidate));
  if (tokens[index]?.text === "." && identifier(index - 1) && identifier(index + 1)) index -= 1;
  if (!identifier(index)) return null;
  // An Oracle object reference is a single name or `schema.table`; stop there
  // instead of walking a column access (`hr.emp.empno`) or a longer chain.
  let first = index;
  let last = index;
  if (tokens[first - 1]?.text === "." && identifier(first - 2)) {
    first -= 2;
  } else if (tokens[last + 1]?.text === "." && identifier(last + 2)) {
    last += 2;
  }
  return { from: tokens[first].span.start, to: tokens[last].span.end };
}

function mysqlSyntaxErrorExcerptRange(sql: string, message: string, location: SqlErrorLocation): SqlErrorRange | null {
  // MySQL 1064 gives a line number and an excerpt starting at the offending token.
  const excerpt = parseMysqlSyntaxError(message)?.excerpt;
  if (excerpt === undefined) return null;
  if (excerpt === "") {
    // MySQL reports an empty excerpt when the parser reached the end of input.
    // Point at the final visible character so the caret and underline agree.
    const end = sql.trimEnd().length;
    if (end === 0) return null;
    const width = (sql.codePointAt(end - 2) ?? 0) > 0xffff ? 2 : 1;
    return { from: end - width, to: end };
  }
  const lineStart = lineColumnToOffset(sql, { line: location.line, column: 0 });
  if (lineStart == null) return null;
  const lineEnd = sql.indexOf("\n", lineStart);
  const limit = lineEnd < 0 ? sql.length : lineEnd;
  const from = sql.indexOf(excerpt, lineStart);
  if (from < 0 || from >= limit) return null;
  const duplicate = sql.indexOf(excerpt, from + 1);
  if (duplicate >= 0 && duplicate < limit) return null;
  const token = tokenizeSqlSemantic(excerpt, "mysql")[0];
  return token ? { from: from + token.span.start, to: from + token.span.end } : null;
}

export function sqlErrorDecorationRange(sql: string, message: string, databaseType?: DatabaseType): SqlErrorRange | null {
  const position = sqlErrorMessagePosition(message);
  if (!position) return null;

  if (position.kind === "location") {
    if (databaseType === "mysql" && position.location.column === 0) {
      const excerpt = mysqlSyntaxErrorExcerptRange(sql, message, position.location);
      if (excerpt) return excerpt;
    }
    const offset = lineColumnToOffset(sql, position.location);
    if (offset == null || offset >= sql.length) return null;
    return { from: offset, to: offset + 1 };
  }

  let { offset } = position;
  if (databaseType === "oracle") {
    let bytes = 0;
    let utf16 = 0;
    for (const character of sql) {
      if (bytes >= offset) break;
      const point = character.codePointAt(0)!;
      bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
      utf16 += character.length;
    }
    if (bytes !== offset) return null;
    offset = utf16;
  }
  // An Oracle Agent offset is a byte offset only for Oracle itself; other
  // engines that happen to emit ORA-00942 keep their own position units.
  if (databaseType === "oracle" && /\bORA-00942\b/i.test(message)) {
    const object = oracleMissingObjectRange(sql, offset);
    if (object) return object;
  }
  if (offset >= sql.length) return null;
  // For qualified invalid identifiers the offset can point later in the
  // selector, so prefer the named token.
  return oracleInvalidIdentifierRange(sql, message, offset) ?? { from: offset, to: offset + 1 };
}
