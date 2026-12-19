import { Facet, type EditorState, type Text } from "@codemirror/state";
import type { SqlRegionDialectSpec } from "./sqlRegionDialectPolicy";
import type { FoldRange } from "./codemirrorSqlBlockFolding";
import type { SqlCodeBlock } from "@/lib/sql/sqlCodeBlocks";
import { readSqlBracedParameterAt } from "@/lib/sql/sqlParameters";

const DEFAULT_DIALECT: SqlRegionDialectSpec = {};

// Share the actual editor dialect with the worker without changing SQL parsing.
export const sqlRegionDialect = Facet.define<SqlRegionDialectSpec, SqlRegionDialectSpec>({
  combine: (values) => values[0] ?? DEFAULT_DIALECT,
});

const REGION_MARKER = /^\s*--[ \t]*(end)?region(?:[ \t]|$)/i;
const CODE_BLOCK_MARKER = /^\s*--[ \t]*#?(end)?region(?:[ \t]|$)/i;
const MYBATIS_PARAMETER_OPTIONS = { enabledSyntaxes: ["mybatis"] as const };
const blockCache = new WeakMap<Text, Map<SqlRegionDialectSpec, SqlCodeBlock[]>>();
const codeBlockCache: typeof blockCache = new WeakMap();
const foldCache = new WeakMap<Text, Map<SqlRegionDialectSpec, Map<number, FoldRange>>>();
const codeBlockFoldCache: typeof foldCache = new WeakMap();
const DOLLAR_QUOTE_TAG = /\$(?:[\p{ID_Start}_][\p{ID_Continue}_]*)?\$/uy;

function hasStringPrefix(line: string, index: number, prefix: string): boolean {
  const start = index - prefix.length;
  return start >= 0 && line.slice(start, index).toLowerCase() === prefix && (start === 0 || !/[\w$\p{ID_Continue}]/u.test(line[start - 1]));
}

function hasRawBytesStringPrefix(line: string, index: number): boolean {
  const beforeQuote = line.slice(0, index).match(/(?:^|[^\w$\p{ID_Continue}])([bBrR]{1,2})$/u)?.[1] ?? "";
  return beforeQuote.toLowerCase().includes("r");
}

function dollarQuoteAt(line: string, index: number, dialect: SqlRegionDialectSpec): string | undefined {
  const mode = dialect.regionDollarQuotes ?? (dialect.doubleDollarQuotedStrings ? "tagged" : "none");
  if (mode === "none" || (index > 0 && /[\w$\p{ID_Continue}]/u.test(line[index - 1]))) return undefined;
  if (mode === "whitespace-bare" && index > 0 && !/\s/.test(line[index - 1])) return undefined;
  if (mode !== "tagged") return line.startsWith("$$", index) ? "$$" : undefined;
  DOLLAR_QUOTE_TAG.lastIndex = index;
  return DOLLAR_QUOTE_TAG.exec(line)?.[0];
}

/** Fold ranges of the region directives, keyed by the header's line number. */
export function sqlRegionFoldRanges(state: EditorState, includeHashMarkers = false): Map<number, FoldRange> {
  const dialect = state.facet(sqlRegionDialect);
  const caches = includeHashMarkers ? codeBlockFoldCache : foldCache;
  const cachedByDialect = caches.get(state.doc);
  const cached = cachedByDialect?.get(dialect);
  if (cached) return cached;
  const ranges = new Map<number, FoldRange>();
  for (const block of scanSqlRegions(state.doc, dialect, includeHashMarkers)) ranges.set(block.startLine, { from: block.headerTo, to: block.footerTo });
  const cache = cachedByDialect ?? new Map<SqlRegionDialectSpec, Map<number, FoldRange>>();
  cache.set(dialect, ranges);
  caches.set(state.doc, cache);
  return ranges;
}

/**
 * The single scanner behind region folds, the code block gutter button, the context menu and the
 * executed range. Directives inside strings and comments are skipped according to `dialect`.
 * Editor-only region directives, including the unspaced `--region` spelling.
 */
export function scanSqlRegions(doc: Text, dialect: SqlRegionDialectSpec, includeHashMarkers = true): SqlCodeBlock[] {
  const markerPattern = includeHashMarkers ? CODE_BLOCK_MARKER : REGION_MARKER;
  const caches = includeHashMarkers ? codeBlockCache : blockCache;
  const cachedByDialect = caches.get(doc);
  const cached = cachedByDialect?.get(dialect);
  if (cached) return cached;
  const blocks: SqlCodeBlock[] = [];
  const cache = cachedByDialect ?? new Map<SqlRegionDialectSpec, SqlCodeBlock[]>();
  cache.set(dialect, blocks);
  caches.set(doc, cache);

  // Avoid flattening/tokenizing ordinary SQL, and cache across background tree updates.
  let hasMarker = false;
  for (const line of doc.iterLines()) {
    if (markerPattern.test(line)) {
      hasMarker = true;
      break;
    }
  }
  if (!hasMarker) return blocks;

  const stack: Array<{ line: number; from: number; to: number; name: string }> = [];
  let blockDepth = 0;
  let quote = "";
  let quoteEscapes = false;
  let quoteDoubles = true;
  let literalEnd = "";
  let literalEscapes = false;
  let continuedLineComment = false;
  let offset = 0;
  let lineNumber = 0;
  let flattenedDoc: string | undefined;

  function myBatisParameterEnd(line: string, lineOffset: number, index: number): number | null {
    if (!dialect.regionMybatisParameters || !line.startsWith("#{", index) || !dialect.hashComments) return null;
    const localParameter = readSqlBracedParameterAt(line, index, MYBATIS_PARAMETER_OPTIONS);
    if (localParameter) return lineOffset + localParameter.end;
    // Multiline MyBatis expressions can contain whitespace around the parameter name.
    // Avoid flattening large editor documents unless a candidate crosses this line.
    if (line.indexOf("}", index + 2) >= 0) return null;
    flattenedDoc ??= doc.toString();
    return readSqlBracedParameterAt(flattenedDoc, lineOffset + index, MYBATIS_PARAMETER_OPTIONS)?.end ?? null;
  }

  for (const line of doc.iterLines()) {
    lineNumber++;
    const lineEnd = offset + line.length;
    if (continuedLineComment) {
      continuedLineComment = line.endsWith("\\");
      offset = lineEnd + 1;
      continue;
    }
    const marker = !blockDepth && !quote && !literalEnd ? markerPattern.exec(line) : null;
    if (marker) {
      if (!marker[1]) stack.push({ line: lineNumber, from: offset, to: lineEnd, name: line.slice(marker[0].length).trim() });
      else {
        const opener = stack.pop();
        if (opener) {
          // The body is the whole lines between the header and the footer.
          const bodyFrom = Math.min(opener.to + 1, offset);
          blocks.push({
            name: opener.name,
            startLine: opener.line,
            endLine: lineNumber,
            headerFrom: opener.from,
            headerTo: opener.to,
            footerFrom: offset,
            footerTo: lineEnd,
            bodyFrom,
            bodyTo: Math.max(bodyFrom, offset - 1),
            depth: stack.length,
          });
        }
      }
      // Titles are comment text, even when MySQL would not tokenize unspaced dashes.
      continuedLineComment = !!dialect.regionLineCommentContinuation && line.endsWith("\\");
      offset = lineEnd + 1;
      continue;
    }

    for (let index = 0; index < line.length;) {
      const ch = line[index];
      const next = line[index + 1];
      if (literalEnd) {
        const end = line.indexOf(literalEnd, index);
        if (end < 0) break;
        if (literalEscapes) {
          let slashCount = 0;
          for (let slash = end - 1; slash >= 0 && line[slash] === "\\"; slash--) slashCount++;
          if (slashCount % 2 === 1) {
            // Only the first quote is escaped; the next three may close it.
            index = end + 1;
            continue;
          }
        }
        index = end + literalEnd.length;
        literalEnd = "";
        literalEscapes = false;
      } else if (blockDepth) {
        if (dialect.regionNestedBlockComments && ch === "/" && next === "*") {
          blockDepth++;
          index += 2;
        } else if (ch === "*" && next === "/") {
          blockDepth--;
          index += 2;
        } else index++;
      } else if (quote) {
        if (quoteEscapes && ch === "\\") index += 2;
        else if (ch === quote) {
          if (quoteDoubles && next === quote) index += 2;
          else {
            quote = "";
            index++;
          }
        } else index++;
      } else if (dialect.regionDashComments !== false && ch === "-" && next === "-" && (!dialect.spaceAfterDashes || index + 2 === line.length || /\s/.test(line[index + 2]) || line.charCodeAt(index + 2) <= 0x20)) {
        continuedLineComment = !!dialect.regionLineCommentContinuation && line.endsWith("\\");
        break;
      } else if ((ch === "#" && (dialect.hashComments || (dialect.regionClickHouseHashComments && (next === " " || next === "!")))) || (ch === "/" && next === "/" && dialect.slashComments)) {
        const parameterEnd = ch === "#" ? myBatisParameterEnd(line, offset, index) : null;
        if (parameterEnd !== null) {
          if (parameterEnd > lineEnd) break;
          index = parameterEnd - offset;
          continue;
        }
        break;
      } else if (dialect.regionBlockComments !== false && ch === "/" && next === "*") {
        blockDepth = 1;
        index += 2;
      } else if (dialect.plsqlQuotingMechanism && (hasStringPrefix(line, index + 1, "q") || hasStringPrefix(line, index + 1, "nq")) && next === "'" && line[index + 2]) {
        const opener = line[index + 2];
        literalEnd = (({ "[": "]", "{": "}", "(": ")", "<": ">" } as Record<string, string>)[opener] ?? opener) + "'";
        literalEscapes = false;
        index += 3;
      } else if (ch === "$") {
        // The editor deliberately parses dollar-quoted bodies as SQL for highlighting;
        // region directives still must not escape those literal bodies.
        const tag = dollarQuoteAt(line, index, dialect);
        if (tag) {
          literalEnd = tag;
          literalEscapes = false;
          index += tag.length;
        } else index++;
      } else if (dialect.regionTripleQuotes && (ch === "'" || ch === '"') && line[index + 1] === ch && line[index + 2] === ch) {
        literalEnd = ch.repeat(3);
        // Raw GoogleSQL literals do not treat backslashes as escapes.
        literalEscapes = !dialect.regionRawStrings || !hasRawBytesStringPrefix(line, index);
        index += 3;
      } else if (ch === "'" || (ch === '"' && dialect.doubleQuotedStrings) || (dialect.identifierQuotes ?? '"').includes(ch)) {
        quote = ch === "[" ? "]" : ch;
        quoteDoubles = ch !== "[" || dialect.regionDoubledBracketEscapes !== false;
        const escapedString = !!dialect.regionEscapeStrings && ch === "'" && hasStringPrefix(line, index, "e");
        const isString = ch === "'" || (ch === '"' && dialect.doubleQuotedStrings);
        const rawString = isString && dialect.regionRawStrings && (dialect.regionTripleQuotes ? hasRawBytesStringPrefix(line, index) : hasStringPrefix(line, index, "r"));
        quoteEscapes = !rawString && (isString ? !!dialect.backslashEscapes || escapedString : !!dialect.regionIdentifierEscapes);
        index++;
      } else index++;
    }
    offset = lineEnd + 1;
  }
  blocks.sort((a, b) => a.headerFrom - b.headerFrom);
  return blocks;
}
