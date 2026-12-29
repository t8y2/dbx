import { sqlBlockCommentEnd } from "./sqlBlockComments";
import { RangeSet, RangeValue, type ChangeSet, type Text } from "@codemirror/state";
import type { DatabaseType } from "@/types/database";
import type { SqlParameterOptions, SqlStatementSyntaxDialect } from "@/lib/sql/sqlParameters";
import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import {
  executableRangesFromStatements,
  firstStatementStartingAfter,
  splitSqlStatementRanges,
  type RawStatement,
  type SoftStatementRanges,
  executableStatementRanges,
  mysqlDelimiterAt,
  mysqlDelimiterPrefixAt,
  startsLineComment,
  statementParsingDatabaseType,
  type MysqlDelimiterCommand,
  type SqlTextRange,
} from "@/lib/sql/sqlStatementRanges";
import { executableCodeBlockRange, isCodeBlockExecutable, parseSqlCodeBlocksInDoc, supportsSqlCodeBlocks, type ExecutableCodeBlockRange, type SqlCodeBlock } from "@/lib/sql/sqlCodeBlocks";
import type { SqlRegionDialectSpec } from "@/lib/editor/sqlRegionDialectPolicy";
import { cursorBelongsToTrailingStatementDelimiter } from "@/lib/sql/statementDelimiter";

export interface ExecutableStatementRangeCache {
  doc: Text;
  databaseType?: DatabaseType;
  parameterOptions?: SqlParameterOptions;
  parameterSyntaxKey: string;
  regionDialectKey: string;
  byStart: Map<number, SqlTextRange>;
  byExecutableLineStart: Map<number, SqlTextRange>;
  ranges: SqlTextRange[];
  // The picker distinguishes hard delimiters from soft starts and needs hitFrom.
  statements?: RawStatement[];
  softRanges?: SoftStatementRanges;
  mysqlDelimiterCommands: MysqlDelimiterCommand[];
  codeBlocks: SqlCodeBlock[];
  codeBlockByHeaderFrom: Map<number, SqlCodeBlock>;
  executableCodeBlockByHeaderFrom: Map<number, SqlCodeBlock>;
}

/**
 * Membership-only view of the statement-start positions a run-statement gutter
 * needs (`byStart` keys plus `byExecutableLineStart` keys). Kept separate from
 * the full cache so it can be cheaply shifted through a ChangeSet on every
 * keystroke and fully rebuilt only after typing pauses, instead of re-parsing
 * the whole document synchronously per keystroke.
 */
export interface StatementGutterStartIndex {
  starts: RangeSet<StatementGutterStartMarker>;
  executableLineStarts: RangeSet<StatementGutterStartMarker>;
  codeBlockStarts: RangeSet<CodeBlockGutterStartMarker>;
}

class StatementGutterStartMarker extends RangeValue {
  startSide = 1;
  endSide = 1;
}

class CodeBlockGutterStartMarker extends RangeValue {
  startSide = 1;
  endSide = 1;

  constructor(readonly name: string) {
    super();
  }

  eq(other: RangeValue): boolean {
    return other instanceof CodeBlockGutterStartMarker && other.name === this.name;
  }
}

const statementGutterStartMarker = new StatementGutterStartMarker();

function statementGutterStartRangeSet(positions: Iterable<number>): RangeSet<StatementGutterStartMarker> {
  return RangeSet.of(
    Array.from(new Set(positions), (position) => statementGutterStartMarker.range(position)),
    true,
  );
}

function codeBlockGutterStartRangeSet(blocks: Iterable<SqlCodeBlock>): RangeSet<CodeBlockGutterStartMarker> {
  return RangeSet.of(
    Array.from(blocks, (block) => new CodeBlockGutterStartMarker(block.name).range(block.headerFrom)),
    true,
  );
}

export function statementGutterStartIndexForCache(cache: ExecutableStatementRangeCache): StatementGutterStartIndex {
  return {
    starts: statementGutterStartRangeSet(cache.byStart.keys()),
    executableLineStarts: statementGutterStartRangeSet(cache.byExecutableLineStart.keys()),
    codeBlockStarts: codeBlockGutterStartRangeSet(cache.executableCodeBlockByHeaderFrom.values()),
  };
}

export function mapStatementGutterStartIndex(index: StatementGutterStartIndex, changes: ChangeSet): StatementGutterStartIndex {
  return {
    starts: index.starts.map(changes),
    executableLineStarts: index.executableLineStarts.map(changes),
    codeBlockStarts: index.codeBlockStarts.map(changes),
  };
}

export function statementGutterStartIndexHasStartAt(index: StatementGutterStartIndex, lineFrom: number): boolean {
  return rangeSetHasPointAt(index.starts, lineFrom) || rangeSetHasPointAt(index.executableLineStarts, lineFrom);
}

export function statementGutterCodeBlockAt(index: StatementGutterStartIndex, lineFrom: number): { name: string } | null {
  const cursor = index.codeBlockStarts.iter(lineFrom);
  return cursor.value !== null && cursor.from === lineFrom ? { name: cursor.value.name } : null;
}

function rangeSetHasPointAt(ranges: RangeSet<StatementGutterStartMarker>, position: number): boolean {
  const cursor = ranges.iter(position);
  return cursor.value !== null && cursor.from === position;
}

export type ExecutableStatementRangeParser = (sql: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions) => SqlTextRange[];

/** SQLRegionDialectSpec is a flat data object. Sort its keys so equivalent editor and worker specs share a cache key. */
function sqlRegionDialectKey(dialect: SqlRegionDialectSpec | undefined): string {
  if (!dialect) return "{}";
  const sorted: Record<string, string | boolean | undefined> = {};
  for (const key of Object.keys(dialect).sort()) {
    const value = dialect[key as keyof SqlRegionDialectSpec];
    if (typeof value === "string" || typeof value === "boolean" || value === undefined) sorted[key] = value;
  }
  return JSON.stringify(sorted);
}

function syntaxKey(options?: SqlParameterOptions): string {
  return JSON.stringify([options?.enabledSyntaxes, options?.compatibilityMode?.trim().toUpperCase(), options?.syntaxDialect, options?.rangeDialect, options?.databaseType, options?.preserveQuotedBracedParameters]);
}

export function matchingStatementCache(cache: ExecutableStatementRangeCache | null, doc: Text, databaseType?: DatabaseType, options?: SqlParameterOptions) {
  return cache?.doc === doc && cache.databaseType === databaseType && cache.parameterSyntaxKey === syntaxKey(options) ? cache : null;
}

export function executableStatementRangeCacheForDoc(
  cache: ExecutableStatementRangeCache | null,
  doc: Text,
  databaseType?: DatabaseType,
  parameterOptionsOrParse?: SqlParameterOptions | ExecutableStatementRangeParser,
  customParse: ExecutableStatementRangeParser = executableStatementRanges,
  // The editor's region dialect (sqlRegionDialect facet), shared with the region folds.
  regionDialect?: SqlRegionDialectSpec,
): ExecutableStatementRangeCache {
  const parameterOptions = typeof parameterOptionsOrParse === "function" ? undefined : parameterOptionsOrParse;
  const parse = typeof parameterOptionsOrParse === "function" ? parameterOptionsOrParse : customParse;
  const parameterSyntaxKey = syntaxKey(parameterOptions);
  const regionDialectKey = sqlRegionDialectKey(regionDialect);
  if (cache?.doc === doc && cache.databaseType === databaseType && cache.parameterSyntaxKey === parameterSyntaxKey && cache.regionDialectKey === regionDialectKey) return cache;

  const byStart = new Map<number, SqlTextRange>();
  const byExecutableLineStart = new Map<number, SqlTextRange>();
  const sql = sqlDocumentText(doc);
  const mysqlDelimiterCommands: MysqlDelimiterCommand[] = [];
  const dialect = statementParsingDatabaseType(databaseType, parameterOptions);
  const statements = parse === executableStatementRanges && dialect !== "redis" && dialect !== "mongodb" ? splitSqlStatementRanges(sql, dialect, parameterOptions, mysqlDelimiterCommands) : undefined;
  const softRanges: SoftStatementRanges | undefined = statements ? new Map() : undefined;
  const ranges = statements ? executableRangesFromStatements(sql, statements, dialect, parameterOptions, softRanges) : parse(sql, databaseType, parameterOptions);
  let currentLine = doc.lines > 0 ? doc.line(1) : null;
  for (const range of ranges) {
    byStart.set(range.from, range);
    if (!currentLine || currentLine.to < range.from || currentLine.from > range.from) {
      currentLine = doc.lineAt(range.from);
    }
    if (doc.sliceString(currentLine.from, range.from).trim() === "") {
      byExecutableLineStart.set(currentLine.from, range);
    }
    const executableStart = executableStartAfterLeadingComments(sql, range, databaseType, parameterOptions);
    if (executableStart !== null) {
      byExecutableLineStart.set(doc.lineAt(executableStart).from, range);
    }
  }
  // Executable code blocks reuse the region fold scanner.
  const codeBlocks = supportsSqlCodeBlocks(databaseType) ? parseSqlCodeBlocksInDoc(doc, regionDialect) : [];
  const codeBlockByHeaderFrom = new Map<number, SqlCodeBlock>();
  const executableCodeBlockByHeaderFrom = new Map<number, SqlCodeBlock>();
  for (const block of codeBlocks) {
    codeBlockByHeaderFrom.set(block.headerFrom, block);
    if (isCodeBlockExecutable(block, ranges, databaseType)) {
      executableCodeBlockByHeaderFrom.set(block.headerFrom, block);
    }
  }
  return { doc, databaseType, parameterOptions, parameterSyntaxKey, regionDialectKey, byStart, byExecutableLineStart, ranges, statements, softRanges, mysqlDelimiterCommands, codeBlocks, codeBlockByHeaderFrom, executableCodeBlockByHeaderFrom };
}

export function executableScriptFromStatement(cache: ExecutableStatementRangeCache, startIndex: number, position: number): SqlTextRange | null {
  const remaining = cache.ranges.slice(startIndex);
  const first = remaining[0];
  if (!first) return null;

  const line = cache.doc.lineAt(position);
  const clickedDirective = cache.mysqlDelimiterCommands.some((command) => command.from >= line.from && command.to <= line.to && command.to <= first.from);
  let from = clickedDirective ? line.from : first.from;
  const prefix = clickedDirective ? "" : mysqlDelimiterPrefixAt(cache.mysqlDelimiterCommands, first.from);
  const sql = prefix + cache.doc.sliceString(from);
  // Place the synthetic directive before the suffix so each executable
  // statement still maps to its original editor offset.
  from -= prefix.length;
  const ranges = executableStatementRanges(sql, cache.databaseType, cache.parameterOptions);
  if (ranges.length !== remaining.length || ranges.some((range, index) => from + range.from !== remaining[index].from || from + range.to !== remaining[index].to)) return null;
  return { sql, from, to: cache.doc.length };
}

function executableStartAfterLeadingComments(sql: string, range: SqlTextRange, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): number | null {
  databaseType = statementParsingDatabaseType(databaseType, parameterOptions);
  const text = range.sql;
  const hasExecutableDirective = text.startsWith("/*+") || text.startsWith("/*@") || text.startsWith("/*&") || (databaseType === "mysql" && text.startsWith("/*proxy*/"));
  const hasModuleComment = databaseType === "sqlserver" && (text.startsWith("--") || text.startsWith("/*"));
  if (!hasExecutableDirective && !hasModuleComment) return null;

  let offset = 0;
  while (offset < text.length) {
    while (/\s/.test(text[offset] ?? "")) offset += 1;

    if (text.startsWith("/*", offset)) {
      const close = sqlBlockCommentEnd(text, offset, databaseType, parameterOptions?.syntaxDialect);
      if (close < 0) return null;
      offset = close + 2;
      continue;
    }

    if (startsLineComment(sql, range.from + offset, databaseType, parameterOptions)) {
      const newline = text.indexOf("\n", offset);
      if (newline < 0) return null;
      offset = newline + 1;
      continue;
    }

    return offset < text.length ? range.from + offset : null;
  }

  return null;
}

export function executableStatementRangeStartingAt(cache: ExecutableStatementRangeCache, lineFrom: number): SqlTextRange | null {
  return cache.byStart.get(lineFrom) ?? cache.byExecutableLineStart.get(lineFrom) ?? null;
}

export function executableCodeBlockRangeStartingAt(cache: ExecutableStatementRangeCache, lineFrom: number): ExecutableCodeBlockRange | null {
  const block = cache.executableCodeBlockByHeaderFrom.get(lineFrom);
  if (!block) return null;
  return executableCodeBlockRange(cache.doc, block, cache.ranges, cache.mysqlDelimiterCommands, cache.databaseType);
}

export function executableStatementRangeAtCursor(cache: ExecutableStatementRangeCache, cursorPos: number): SqlTextRange | null {
  const pos = Math.max(0, Math.min(cursorPos, cache.doc.length));
  const line = cache.doc.lineAt(pos);
  const lineText = line.text.trim();
  const lineContentStart = line.from + line.text.search(/\S|$/);
  // Only a potentially multiline MyBatis placeholder needs the whole document.
  // Ordinary cursor movement must not flatten a large document on every lookup.
  const databaseType = statementParsingDatabaseType(cache.databaseType, cache.parameterOptions);
  const needsDocument = lineText.startsWith("#{");
  const commentSource = needsDocument ? sqlDocumentText(cache.doc) : line.text;
  const commentOffset = needsDocument ? lineContentStart : lineContentStart - line.from;
  if (!lineText || startsLineComment(commentSource, commentOffset, databaseType, cache.parameterOptions) || isCursorOnLeadingBlockComment(line.text, pos - line.from, databaseType, cache.parameterOptions?.syntaxDialect)) return null;

  const start = Math.max(0, firstStatementStartingAfter(cache.ranges, pos) - 1);
  for (let index = start; index < cache.ranges.length && index <= start + 1; index += 1) {
    const range = cache.ranges[index];
    if (pos >= range.from && pos <= range.to) return range;

    if (pos < range.from && range.from <= line.to && cache.doc.sliceString(pos, range.from).trim() === "") {
      return range;
    }

    const next = cache.ranges[index + 1];
    if (pos > range.to && (!next || pos < next.from)) {
      const delimiter = mysqlDelimiterAt(cache.mysqlDelimiterCommands, range.from);
      if (cursorBelongsToTrailingStatementDelimiter(cache.doc, range.to, pos, delimiter)) return range;
      if (isCursorOnRangeEndLine(cache.doc, pos, range.to)) return range;
    }
  }

  return null;
}

function isCursorOnLeadingBlockComment(lineText: string, lineOffset: number, databaseType?: DatabaseType, syntaxDialect?: SqlStatementSyntaxDialect): boolean {
  const commentStart = lineText.search(/\S/);
  if (commentStart < 0 || !lineText.startsWith("/*", commentStart)) return false;

  const commentEnd = sqlBlockCommentEnd(lineText, commentStart, databaseType, syntaxDialect);
  if (commentEnd < 0) return true;
  const afterComment = lineText.slice(commentEnd + 2);
  if (!afterComment.trim()) return true;

  return lineOffset <= commentEnd + 2;
}

function isCursorOnRangeEndLine(doc: Text, pos: number, rangeTo: number): boolean {
  const line = doc.lineAt(pos);
  return rangeTo >= line.from && rangeTo <= line.to;
}
