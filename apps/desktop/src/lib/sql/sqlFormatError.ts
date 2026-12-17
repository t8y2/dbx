export type SqlFormatErrorKind = "unexpected-character" | "unexpected-token" | "unexpected-eof" | "too-large" | "invalid-sql" | "generic";

export interface SqlFormatErrorDetail {
  /** Raw error message preserved for diagnostics and existing consumers. */
  rawMessage: string;
  /** Categorized failure reason for localized user-facing feedback. */
  kind: SqlFormatErrorKind;
  /** 1-based line number in the document or source text, when available. */
  line?: number;
  /** 1-based column number in the document or source text, when available. */
  column?: number;
  /** Concise offending character, snippet, or token (single line, bounded). */
  token?: string;
  /** Concise single-line fallback detail for generic errors. */
  detail?: string;
}

export interface SqlFormatErrorOffset {
  /** 0-based line offset (startLineNumber - 1) when formatting a selection. */
  lineOffset: number;
  /** 0-based column offset on the selection's first line (from - startLine.from). */
  firstLineColumnOffset: number;
}

type TranslateFn = (key: string, params?: Record<string, unknown>) => string;

const LEXER_ERROR_RE = /^Parse error: Unexpected "([\s\S]*?)" at line (\d+) column (\d+)\./;
const PARSER_TOKEN_ERROR_RE = /^Parse error at token: ([^\r\n]+) at line (\d+) column (\d+)/;
const TOO_LARGE_ERROR_RE = /is too large to format safely\.?$/i;
const FULL_WIDTH_PUNCTUATION_RE = /^[\uFF01-\uFF5E\u3001-\u303F\u2018-\u201F]$/u;
const NON_ASCII_SYMBOL_RE = /^[\p{P}\p{S}]$/u;

const MAX_SNIPPET_LENGTH = 24;
const MAX_TOKEN_LENGTH = 32;
const MAX_GENERIC_DETAIL_LENGTH = 140;

function adjustLocation(line: number, column: number, offset?: SqlFormatErrorOffset): { line: number; column: number } {
  if (!offset) return { line, column };
  const adjustedLine = line + offset.lineOffset;
  const adjustedColumn = line === 1 ? column + offset.firstLineColumnOffset : column;
  return { line: adjustedLine, column: adjustedColumn };
}

function truncateText(value: string, maxLength: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxLength) return value;
  return `${chars.slice(0, maxLength - 1).join("")}…`;
}

export function isFullWidthPunctuation(value: string): boolean {
  return FULL_WIDTH_PUNCTUATION_RE.test(value);
}

function extractUnexpectedSnippet(rawSnippet: string): string {
  if (!rawSnippet) return "";
  const firstChar = Array.from(rawSnippet)[0] ?? "";
  // TokenizerEngine slices up to 10 chars from the failing index (e.g. `，\n       d`
  // or `（a, b） FRO`). When the failing char itself is a non-ASCII symbol or
  // full-width punctuation, isolate that single character so users see the exact
  // culprit without trailing code noise.
  if (firstChar && (firstChar.codePointAt(0) ?? 0) > 0x7f && NON_ASCII_SYMBOL_RE.test(firstChar)) {
    return firstChar;
  }
  const firstLine = rawSnippet.split(/\r\n|\r|\n/, 1)[0] ?? "";
  const cleaned = firstLine.trimEnd();
  if (cleaned) return truncateText(cleaned, MAX_SNIPPET_LENGTH);
  return truncateText(firstChar || rawSnippet.trim(), MAX_SNIPPET_LENGTH);
}

function extractGenericDetail(rawMessage: string): string {
  const firstLine = rawMessage
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  return truncateText(firstLine.replace(/\s+/g, " "), MAX_GENERIC_DETAIL_LENGTH);
}

/**
 * Parses a SQL formatter exception into a compact, user-actionable diagnostic.
 *
 * Strips sql-formatter's verbose Nearley state-machine dumps and dialect hints,
 * isolates full-width/unexpected characters cleanly, and optionally maps
 * selection-relative positions back to 1-based document line and column numbers.
 */
export function parseSqlFormatError(error: unknown, offset?: SqlFormatErrorOffset): SqlFormatErrorDetail {
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");

  const lexerMatch = LEXER_ERROR_RE.exec(rawMessage);
  if (lexerMatch) {
    const token = extractUnexpectedSnippet(lexerMatch[1]);
    const location = adjustLocation(Number(lexerMatch[2]), Number(lexerMatch[3]), offset);
    return {
      rawMessage,
      kind: "unexpected-character",
      ...(token ? { token } : {}),
      ...location,
    };
  }

  const tokenMatch = PARSER_TOKEN_ERROR_RE.exec(rawMessage);
  if (tokenMatch) {
    const rawToken = tokenMatch[1].trim();
    const location = adjustLocation(Number(tokenMatch[2]), Number(tokenMatch[3]), offset);
    if (rawToken === "«EOF»") {
      return {
        rawMessage,
        kind: "unexpected-eof",
        ...location,
      };
    }
    return {
      rawMessage,
      kind: "unexpected-token",
      token: truncateText(rawToken, MAX_TOKEN_LENGTH),
      ...location,
    };
  }

  if (TOO_LARGE_ERROR_RE.test(rawMessage.trim())) {
    return {
      rawMessage,
      kind: "too-large",
    };
  }

  if (rawMessage.startsWith("Parse error: Invalid SQL") || rawMessage.startsWith("Parse error: Ambiguous grammar")) {
    return {
      rawMessage,
      kind: "invalid-sql",
    };
  }

  const detail = extractGenericDetail(rawMessage);
  return {
    rawMessage,
    kind: "generic",
    ...(detail ? { detail } : {}),
  };
}

function localizedReason(detail: SqlFormatErrorDetail, t: TranslateFn): string {
  switch (detail.kind) {
    case "unexpected-character":
      if (!detail.token) return t("toolbar.formatSqlErrorInvalidSql");
      if (isFullWidthPunctuation(detail.token)) {
        return t("toolbar.formatSqlErrorUnexpectedFullWidth", { token: detail.token });
      }
      return t("toolbar.formatSqlErrorUnexpected", { token: detail.token });
    case "unexpected-token":
      return detail.token ? t("toolbar.formatSqlErrorUnexpectedToken", { token: detail.token }) : t("toolbar.formatSqlErrorInvalidSql");
    case "unexpected-eof":
      return t("toolbar.formatSqlErrorUnexpectedEof");
    case "too-large":
      return t("toolbar.formatSqlErrorTooLarge");
    case "invalid-sql":
      return t("toolbar.formatSqlErrorInvalidSql");
    case "generic":
      return detail.detail ?? "";
  }
}

/**
 * Formats a concise localized reason (with line/column when known) suitable for
 * embedding inside a message that already carries its own "Failed..." prefix.
 */
export function formatSqlFormatErrorReason(detail: SqlFormatErrorDetail, t: TranslateFn): string {
  const reason = localizedReason(detail, t);
  if (detail.line !== undefined && detail.column !== undefined && reason) {
    return t("toolbar.formatSqlErrorLocationSummary", { line: detail.line, column: detail.column, reason });
  }
  return reason || t("toolbar.formatSqlFailed");
}

/**
 * Formats a full localized toast message for SQL formatting failures.
 */
export function formatSqlFormatErrorToast(detail: SqlFormatErrorDetail, t: TranslateFn): string {
  const reason = localizedReason(detail, t);
  if (detail.line !== undefined && detail.column !== undefined && reason) {
    return t("toolbar.formatSqlFailedAtLocation", { line: detail.line, column: detail.column, reason });
  }
  if (reason) {
    return t("toolbar.formatSqlFailedWithReason", { reason });
  }
  return t("toolbar.formatSqlFailed");
}
