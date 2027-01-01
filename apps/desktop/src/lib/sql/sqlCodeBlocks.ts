import type { ChangeSpec, EditorState, Text } from "@codemirror/state";
import { queryEditorLineCommentToken } from "@/lib/editor/queryEditorLineComment";
import { sqlRegionFoldRangesForDoc, sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { supportsSqlRegionFolding, type SqlRegionDialectSpec } from "@/lib/editor/sqlRegionDialectPolicy";
import { findSqlBlockCommentEnd, mysqlDelimiterPrefixAt, type MysqlDelimiterCommand, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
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

export function supportsSqlCodeBlocks(databaseType?: DatabaseType): boolean {
  // MetricsQL accepts # comments. Its -- region directives are editor-only folds.
  return databaseType !== "victoriametrics" && supportsSqlRegionFolding(databaseType);
}

/**
 * Derive names and editable/executable body offsets from the upstream region fold ranges.
 * Recognition (including nesting and dialect lexing) belongs exclusively to the fold scanner.
 */
const codeBlockCache = new WeakMap<Map<number, { from: number; to: number }>, SqlCodeBlock[]>();

export function parseSqlCodeBlocksInDoc(doc: Text, dialect?: SqlRegionDialectSpec): SqlCodeBlock[] {
  const folds = sqlRegionFoldRangesForDoc(doc, dialect);
  const cached = codeBlockCache.get(folds);
  if (cached) return cached;
  const blocks: SqlCodeBlock[] = [];
  const stack: SqlCodeBlock[] = [];
  for (const [startLine, range] of [...folds].sort(([a], [b]) => a - b)) {
    const header = doc.line(startLine);
    const footer = doc.lineAt(range.to);
    // The scanner has already accepted and paired these markers. Strip only the
    // known header prefix to obtain the name; do not recognize additional markers.
    const name = header.text.replace(/^\s*--[ \t]*region(?:[ \t]|$)/i, "").trim();
    while (stack.length && stack[stack.length - 1]!.footerTo < header.from) stack.pop();
    const bodyFrom = Math.min(header.to + 1, footer.from);
    const block: SqlCodeBlock = {
      name,
      startLine,
      endLine: footer.number,
      headerFrom: header.from,
      headerTo: range.from,
      footerFrom: footer.from,
      footerTo: range.to,
      bodyFrom,
      bodyTo: Math.max(bodyFrom, footer.from - 1),
      depth: stack.length,
    };
    blocks.push(block);
    stack.push(block);
  }
  codeBlockCache.set(folds, blocks);
  return blocks;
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
export function isCodeBlockExecutable(block: SqlCodeBlock, ranges: readonly SqlTextRange[], databaseType?: DatabaseType): boolean {
  if (block.bodyTo <= block.bodyFrom || ranges.length === 0) return false;
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ranges[mid]!.to <= block.bodyFrom) low = mid + 1;
    else high = mid;
  }
  let containsCompleteStatement = false;
  for (let index = low; index < ranges.length; index += 1) {
    const range = ranges[index]!;
    if (range.from >= block.bodyTo) break;
    const statementFrom = sqlServerModuleSqlStart(range, databaseType);
    if (statementFrom >= block.bodyTo) continue;
    // Every executable statement touching the body must fit inside it. This
    // prevents accepting a valid first statement while truncating a later one.
    if (statementFrom < block.bodyFrom || range.to > block.bodyTo) return false;
    containsCompleteStatement = true;
  }
  return containsCompleteStatement;
}

/**
 * SQL Server's splitter deliberately keeps comments preceding module DDL in
 * the batch. Use the module's actual SQL start for boundary checks so a region
 * can contain the DDL while a preceding description comment remains outside.
 */
function sqlServerModuleSqlStart(range: SqlTextRange, databaseType?: DatabaseType): number {
  if (databaseType !== "sqlserver") return range.from;
  const sql = range.sql;
  let offset = 0;
  while (offset < sql.length) {
    while (/\s/.test(sql[offset] ?? "")) offset += 1;
    if (sql.startsWith("--", offset)) {
      const newline = sql.indexOf("\n", offset + 2);
      if (newline < 0) return range.from;
      offset = newline + 1;
      continue;
    }
    if (sql.startsWith("/*", offset)) {
      const commentEnd = findSqlBlockCommentEnd(sql, offset, databaseType);
      if (commentEnd < 0) return range.from;
      offset = commentEnd + 2;
      continue;
    }
    break;
  }
  const moduleDdl = /^(?:CREATE\s+(?:OR\s+ALTER\s+)?|ALTER\s+)(?:PROC(?:EDURE)?|FUNCTION|TRIGGER|VIEW)\b/i;
  return moduleDdl.test(sql.slice(offset)) ? range.from + offset : range.from;
}

/**
 * Build the executable `SqlTextRange` for a code block, preserving active MySQL
 * `DELIMITER` directives and exact editor offsets for execution badges and result
 * source mapping.
 */
export function executableCodeBlockRange(doc: Text, block: SqlCodeBlock, ranges: readonly SqlTextRange[], mysqlDelimiterCommands?: readonly MysqlDelimiterCommand[], databaseType?: DatabaseType): ExecutableCodeBlockRange | null {
  if (!isCodeBlockExecutable(block, ranges, databaseType)) return null;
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
export function buildWrapCodeBlockEdit(doc: Text, range: { from: number; to: number }, options: { databaseType?: DatabaseType; name: string }): CodeBlockTextEdit & { headerFrom: number; footerFrom: number } {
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
    headerFrom: startLine.from,
    footerFrom: endLine.to + headerInsert.length + 1,
    changes: [
      { from: startLine.from, to: startLine.from, insert: headerInsert },
      { from: endLine.to, to: endLine.to, insert: footerInsert },
    ],
    selection: { anchor: nameStart, head: nameEnd },
  };
}

export function validatedWrapCodeBlockEdit(state: EditorState, range: { from: number; to: number }, options: { databaseType?: DatabaseType; name: string }): CodeBlockTextEdit | null {
  const edit = buildWrapCodeBlockEdit(state.doc, range, options);
  const nextDoc = state.changes(edit.changes).apply(state.doc);
  // A selection may cross an existing region boundary or be inside a literal.
  // Require the two inserted markers to pair at their exact offsets.
  const block = parseSqlCodeBlocksInDoc(nextDoc, state.facet(sqlRegionDialect)).find((block) => block.headerFrom === edit.headerFrom);
  return block?.footerFrom === edit.footerFrom ? edit : null;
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
