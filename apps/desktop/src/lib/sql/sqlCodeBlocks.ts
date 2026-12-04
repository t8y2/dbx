import type { ChangeSpec, Text } from "@codemirror/state";
import { queryEditorLineCommentToken } from "@/lib/editor/queryEditorLineComment";
import { BACKSLASH_ESCAPE_STRING_DIALECTS, mysqlDelimiterPrefixAt, startsHashLineComment, statementParsingDatabaseType, type MysqlDelimiterCommand, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { DatabaseType } from "@/types/database";

export interface SqlCodeBlock {
  name: string;
  startLine: number;
  endLine: number;
  headerFrom: number;
  headerTo: number;
  footerFrom: number;
  footerTo: number;
  bodyFrom: number;
  bodyTo: number;
  depth: number;
}

export interface CodeBlockTextEdit {
  changes: ChangeSpec[];
  selection: { anchor: number; head: number };
}

export interface ExecutableCodeBlockRange {
  block: SqlCodeBlock;
  range: SqlTextRange;
  cursorFrom: number;
}

const POSTGRES_DOLLAR_QUOTE_DATABASES: ReadonlySet<DatabaseType> = new Set(["postgres", "gaussdb", "opengauss", "kingbase", "vastbase", "highgo", "uxdb", "gbase8c", "kwdb", "redshift", "duckdb"]);

const BACKTICK_IDENTIFIER_EXCLUDED_DATABASES: ReadonlySet<DatabaseType> = new Set(["postgres", "gaussdb", "opengauss", "kingbase", "vastbase", "highgo", "uxdb", "gbase8c", "kwdb", "redshift", "oracle", "oceanbase-oracle", "dameng", "sqlserver"]);

type LexerState = "none" | "single" | "double" | "backtick" | "bracket" | "dollar" | "blockComment";

interface OpenRegion {
  name: string;
  startLine: number;
  headerFrom: number;
  headerTo: number;
  headerNextLineStart: number;
}

interface RegionDirective {
  kind: "open" | "close";
  name: string;
}

const REGION_QUICK_RE = /region/i;

function matchRegionDirective(line: string, commentToken: string): RegionDirective | null {
  let index = 0;
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1;
  if (!line.startsWith(commentToken, index)) return null;
  index += commentToken.length;
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1;
  if (line[index] === "#") index += 1;

  const rest = line.slice(index);
  const openMatch = /^region(?:$|[ \t]+(.*))$/i.exec(rest);
  if (openMatch) {
    return { kind: "open", name: (openMatch[1] ?? "").trim() };
  }
  const closeMatch = /^endregion(?:$|[ \t].*)$/i.exec(rest);
  if (closeMatch) {
    return { kind: "close", name: "" };
  }
  return null;
}

function readDollarTag(line: string, start: number): string | null {
  if (line[start] !== "$") return null;
  let index = start + 1;
  if (index < line.length && line[index] === "$") return "$$";
  if (index >= line.length || !/[A-Za-z_]/.test(line[index]!)) return null;
  index += 1;
  while (index < line.length && /[A-Za-z0-9_]/.test(line[index]!)) index += 1;
  if (index < line.length && line[index] === "$") {
    return line.slice(start, index + 1);
  }
  return null;
}

function createCodeBlockLineScanner(databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions) {
  const effectiveDbType = statementParsingDatabaseType(databaseType, parameterOptions);
  const commentToken = queryEditorLineCommentToken(effectiveDbType);
  const backslashEscapes = effectiveDbType !== undefined && BACKSLASH_ESCAPE_STRING_DIALECTS.has(effectiveDbType);
  const supportsDollarQuotes = effectiveDbType !== undefined && POSTGRES_DOLLAR_QUOTE_DATABASES.has(effectiveDbType);
  const supportsBackticks = effectiveDbType === undefined || !BACKTICK_IDENTIFIER_EXCLUDED_DATABASES.has(effectiveDbType);
  const isSqlServer = effectiveDbType === "sqlserver";
  const usesSlashComment = commentToken === "//";

  let state: LexerState = "none";
  let singleBackslashEscapes = false;
  let dollarTag = "";
  let blockCommentDepth = 0;

  const openStack: OpenRegion[] = [];
  const blocks: SqlCodeBlock[] = [];
  let prevLineEnd = 0;

  function scanLine(line: string, lineNumber: number, lineFrom: number, lineTo: number, nextLineStart: number) {
    if (state === "none") {
      const directive = matchRegionDirective(line, commentToken);
      if (directive) {
        if (directive.kind === "open") {
          openStack.push({
            name: directive.name,
            startLine: lineNumber,
            headerFrom: lineFrom,
            headerTo: lineTo,
            headerNextLineStart: nextLineStart,
          });
        } else if (openStack.length > 0) {
          const opener = openStack.pop()!;
          const bodyFrom = Math.min(opener.headerNextLineStart, lineFrom);
          const bodyTo = Math.max(bodyFrom, prevLineEnd);
          blocks.push({
            name: opener.name,
            startLine: opener.startLine,
            endLine: lineNumber,
            headerFrom: opener.headerFrom,
            headerTo: opener.headerTo,
            footerFrom: lineFrom,
            footerTo: lineTo,
            bodyFrom,
            bodyTo,
            depth: openStack.length,
          });
        }
        prevLineEnd = lineTo;
        return;
      }
    }

    let i = 0;
    const len = line.length;
    while (i < len) {
      const ch = line[i]!;
      const next = i + 1 < len ? line[i + 1]! : "";

      if (state === "blockComment") {
        if (isSqlServer && ch === "/" && next === "*") {
          blockCommentDepth += 1;
          i += 2;
          continue;
        }
        if (ch === "*" && next === "/") {
          blockCommentDepth -= 1;
          if (blockCommentDepth <= 0) {
            state = "none";
            blockCommentDepth = 0;
          }
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      if (state === "single") {
        if (singleBackslashEscapes && ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "'") {
          if (next === "'") {
            i += 2;
            continue;
          }
          state = "none";
          singleBackslashEscapes = false;
        }
        i += 1;
        continue;
      }

      if (state === "double") {
        if (backslashEscapes && ch === "\\") {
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
          if (next === "]") {
            i += 2;
            continue;
          }
          state = "none";
        }
        i += 1;
        continue;
      }

      if (state === "dollar") {
        if (ch === "$" && line.startsWith(dollarTag, i)) {
          i += dollarTag.length;
          dollarTag = "";
          state = "none";
          continue;
        }
        i += 1;
        continue;
      }

      // state === "none"
      if (ch === "/" && next === "*") {
        state = "blockComment";
        blockCommentDepth = 1;
        i += 2;
        continue;
      }
      if (!usesSlashComment && ch === "-" && next === "-") {
        break;
      }
      if (usesSlashComment && ch === "/" && next === "/") {
        break;
      }
      if (ch === "#" && startsHashLineComment(line, i, effectiveDbType, parameterOptions)) {
        break;
      }
      if (ch === "'") {
        const prev = i > 0 ? line[i - 1]! : "";
        const beforePrev = i > 1 ? line[i - 2]! : "";
        const isPostgresEscapeString = supportsDollarQuotes && (prev === "e" || prev === "E") && !/[A-Za-z0-9_$]/.test(beforePrev);
        state = "single";
        singleBackslashEscapes = backslashEscapes || isPostgresEscapeString;
        i += 1;
        continue;
      }
      if (ch === '"') {
        state = "double";
        i += 1;
        continue;
      }
      if (supportsBackticks && ch === "`") {
        state = "backtick";
        i += 1;
        continue;
      }
      if (isSqlServer && ch === "[") {
        state = "bracket";
        i += 1;
        continue;
      }
      if (supportsDollarQuotes && ch === "$") {
        const tag = readDollarTag(line, i);
        if (tag) {
          state = "dollar";
          dollarTag = tag;
          i += tag.length;
          continue;
        }
      }
      i += 1;
    }

    prevLineEnd = lineTo;
  }

  return {
    scanLine,
    finish(): SqlCodeBlock[] {
      blocks.sort((a, b) => a.headerFrom - b.headerFrom);
      return blocks;
    },
  };
}

/**
 * Parse comment-delimited SQL code blocks (`-- region [name]` ... `-- endregion`,
 * also matching `-- #region` / `-- #endregion` and `// region` for shell dialects).
 */
export function parseSqlCodeBlocks(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): SqlCodeBlock[] {
  if (!REGION_QUICK_RE.test(sql)) return [];

  const scanner = createCodeBlockLineScanner(databaseType, parameterOptions);
  let lineNumber = 1;
  let lineFrom = 0;
  const len = sql.length;

  while (lineFrom <= len) {
    const lf = sql.indexOf("\n", lineFrom);
    let lineTo: number;
    let nextLineStart: number;
    if (lf < 0) {
      lineTo = len;
      nextLineStart = len;
    } else {
      lineTo = lf > lineFrom && sql[lf - 1] === "\r" ? lf - 1 : lf;
      nextLineStart = lf + 1;
    }

    scanner.scanLine(sql.slice(lineFrom, lineTo), lineNumber, lineFrom, lineTo, nextLineStart);
    if (lf < 0) break;
    lineFrom = nextLineStart;
    lineNumber += 1;
  }

  return scanner.finish();
}

/**
 * Parse code blocks directly from a CodeMirror `Text` without flattening it via `doc.toString()`.
 */
export function parseSqlCodeBlocksInDoc(doc: Text, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): SqlCodeBlock[] {
  let hasRegionKeyword = false;
  for (const iter = doc.iterLines(); !iter.next().done;) {
    if (REGION_QUICK_RE.test(iter.value)) {
      hasRegionKeyword = true;
      break;
    }
  }
  if (!hasRegionKeyword) return [];

  const scanner = createCodeBlockLineScanner(databaseType, parameterOptions);
  let lineNumber = 1;
  let lineFrom = 0;
  const totalLines = doc.lines;
  for (const iter = doc.iterLines(); !iter.next().done;) {
    const line = iter.value;
    const lineTo = lineFrom + line.length;
    const nextLineStart = lineNumber < totalLines ? lineTo + 1 : lineTo;
    scanner.scanLine(line, lineNumber, lineFrom, lineTo, nextLineStart);
    lineFrom = nextLineStart;
    lineNumber += 1;
  }

  return scanner.finish();
}

/**
 * Return the innermost code block covering `pos` (`headerFrom <= pos <= footerTo`).
 */
export function findEnclosingCodeBlock(blocks: readonly SqlCodeBlock[], pos: number): SqlCodeBlock | null {
  let best: SqlCodeBlock | null = null;
  for (const block of blocks) {
    if (block.headerFrom > pos) break;
    if (pos <= block.footerTo) {
      if (!best || block.depth > best.depth || (block.depth === best.depth && block.footerTo - block.headerFrom < best.footerTo - best.headerFrom)) {
        best = block;
      }
    }
  }
  return best;
}

/**
 * True when `block` contains at least one executable statement completing inside
 * `[bodyFrom, bodyTo]` (excludes empty blocks, comment-only blocks, and mid-statement
 * folding regions while allowing SQL Server module DDL that absorbs leading comments).
 */
export function isCodeBlockExecutable(block: SqlCodeBlock, ranges: readonly SqlTextRange[]): boolean {
  if (block.bodyTo <= block.bodyFrom || ranges.length === 0) return false;
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ranges[mid]!.to <= block.bodyFrom) low = mid + 1;
    else high = mid;
  }
  for (let index = low; index < ranges.length; index += 1) {
    const range = ranges[index]!;
    if (range.from >= block.bodyTo) break;
    if (range.to <= block.bodyTo && range.from >= block.headerFrom) {
      return true;
    }
  }
  return false;
}

/**
 * Build the executable `SqlTextRange` for a code block, preserving active MySQL
 * `DELIMITER` directives and exact editor offsets for execution badges and result
 * source mapping.
 */
export function executableCodeBlockRange(doc: Text, block: SqlCodeBlock, ranges: readonly SqlTextRange[], mysqlDelimiterCommands?: readonly MysqlDelimiterCommand[]): ExecutableCodeBlockRange | null {
  if (!isCodeBlockExecutable(block, ranges)) return null;
  const bodySql = doc.sliceString(block.bodyFrom, block.bodyTo);
  if (!bodySql.trim()) return null;
  const prefix = mysqlDelimiterPrefixAt(mysqlDelimiterCommands, block.bodyFrom);
  return {
    block,
    range: {
      sql: prefix + bodySql,
      from: block.bodyFrom - prefix.length,
      to: block.bodyTo,
    },
    cursorFrom: block.headerFrom,
  };
}

export function nextDefaultCodeBlockName(blocks: readonly SqlCodeBlock[], baseLabel: string): string {
  const existing = new Set(blocks.map((block) => block.name.trim()));
  let index = 1;
  while (existing.has(`${baseLabel} ${index}`)) {
    index += 1;
  }
  return `${baseLabel} ${index}`;
}

function commonLeadingIndent(doc: Text, startLineNumber: number, endLineNumber: number): string {
  let common: string | null = null;
  for (let lineNumber = startLineNumber; lineNumber <= endLineNumber; lineNumber += 1) {
    const text = doc.line(lineNumber).text;
    if (!text.trim()) continue;
    const match = /^[ \t]*/.exec(text);
    const indent = match ? match[0] : "";
    if (common === null) {
      common = indent;
    } else {
      let prefixLen = 0;
      const maxLen = Math.min(common.length, indent.length);
      while (prefixLen < maxLen && common[prefixLen] === indent[prefixLen]) prefixLen += 1;
      common = common.slice(0, prefixLen);
      if (common.length === 0) break;
    }
  }
  if (common !== null) return common;
  const firstMatch = /^[ \t]*/.exec(doc.line(startLineNumber).text);
  return firstMatch ? firstMatch[0] : "";
}

/**
 * Compute an atomic edit that wraps the full lines covering `range` in
 * `-- region <name>` ... `-- endregion` and selects `<name>` for inline renaming.
 */
export function buildWrapCodeBlockEdit(doc: Text, range: { from: number; to: number }, options: { databaseType?: DatabaseType; name: string }): CodeBlockTextEdit {
  const clampedFrom = Math.max(0, Math.min(range.from, doc.length));
  const clampedTo = Math.max(clampedFrom, Math.min(range.to, doc.length));
  const startLine = doc.lineAt(clampedFrom);
  let endLine = doc.lineAt(clampedTo);
  if (clampedTo > startLine.from && clampedTo === endLine.from && endLine.number > startLine.number) {
    endLine = doc.line(endLine.number - 1);
  }

  const indent = commonLeadingIndent(doc, startLine.number, endLine.number);
  const token = queryEditorLineCommentToken(options.databaseType);
  const trimmedName = options.name.trim();
  const headerPrefix = `${indent}${token} region`;
  const headerInsert = trimmedName ? `${headerPrefix} ${trimmedName}\n` : `${headerPrefix}\n`;
  const footerInsert = `\n${indent}${token} endregion`;

  const nameStart = trimmedName ? startLine.from + headerPrefix.length + 1 : startLine.from + headerPrefix.length;
  const nameEnd = nameStart + trimmedName.length;

  return {
    changes: [
      { from: startLine.from, to: startLine.from, insert: headerInsert },
      { from: endLine.to, to: endLine.to, insert: footerInsert },
    ],
    selection: { anchor: nameStart, head: nameEnd },
  };
}

/**
 * Compute an atomic edit that removes the `-- region` and `-- endregion` lines of `block`
 * while keeping the inner SQL untouched.
 */
export function buildUnwrapCodeBlockEdit(doc: Text, block: SqlCodeBlock): CodeBlockTextEdit {
  const headerLine = doc.lineAt(Math.max(0, Math.min(block.headerFrom, doc.length)));
  const footerLine = doc.lineAt(Math.max(0, Math.min(block.footerFrom, doc.length)));

  if (footerLine.number <= headerLine.number + 1) {
    let deleteFrom = headerLine.from;
    let deleteTo = footerLine.to;
    if (footerLine.to < doc.length) {
      deleteTo = footerLine.to + 1;
    } else if (headerLine.from > 0) {
      deleteFrom = headerLine.from - 1;
    }
    const newDocLength = doc.length - (deleteTo - deleteFrom);
    const caret = Math.max(0, Math.min(headerLine.from, newDocLength));
    return {
      changes: [{ from: deleteFrom, to: deleteTo, insert: "" }],
      selection: { anchor: caret, head: caret },
    };
  }

  const headerChange = { from: headerLine.from, to: headerLine.to + 1, insert: "" };
  const footerChange = footerLine.to < doc.length ? { from: footerLine.from, to: footerLine.to + 1, insert: "" } : { from: footerLine.from - 1, to: footerLine.to, insert: "" };

  const removed = headerChange.to - headerChange.from + (footerChange.to - footerChange.from);
  const newDocLength = doc.length - removed;
  const caret = Math.max(0, Math.min(headerLine.from, newDocLength));

  return {
    changes: [headerChange, footerChange],
    selection: { anchor: caret, head: caret },
  };
}
