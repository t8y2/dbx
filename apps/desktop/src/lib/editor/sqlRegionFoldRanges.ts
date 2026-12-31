import { Facet, type EditorState, type Text, type Transaction } from "@codemirror/state";
import type { SqlRegionDialectSpec } from "./sqlRegionDialectPolicy";
import type { FoldRange } from "./codemirrorSqlBlockFolding";

const DEFAULT_DIALECT: SqlRegionDialectSpec = {};

// Share the actual editor dialect with the worker without changing SQL parsing.
export const sqlRegionDialect = Facet.define<SqlRegionDialectSpec, SqlRegionDialectSpec>({
  combine: (values) => values[0] ?? DEFAULT_DIALECT,
});

const REGION_MARKER = /^\s*--[ \t]*(end)?region(?:[ \t]|$)/i;
const rangeCache = new WeakMap<Text, Map<SqlRegionDialectSpec, Map<number, FoldRange>>>();
const documentsWithoutMarkers = new WeakSet<Text>();
const DOLLAR_QUOTE_TAG = /\$(?:[\p{ID_Start}_][\p{ID_Continue}_]*)?\$/uy;

function containsRegionMarker(lines: Iterable<string>): boolean {
  for (const line of lines) {
    if (REGION_MARKER.test(line)) return true;
  }
  return false;
}

export function recordSqlRegionDocumentChange(transaction: Transaction): void {
  if (!transaction.docChanged || !documentsWithoutMarkers.has(transaction.startState.doc)) return;
  const doc = transaction.newDoc;
  if (documentsWithoutMarkers.has(doc)) return;
  // Include complete lines at both ends of each edit: deleting a line break
  // can turn two existing fragments into a marker without inserting one.
  let hasMarker = false;
  transaction.changes.iterChangedRanges((_fromA, _toA, from, to) => {
    if (!hasMarker) hasMarker = containsRegionMarker(doc.iterLines(doc.lineAt(from).number, doc.lineAt(to).number + 1));
  });
  if (!hasMarker) documentsWithoutMarkers.add(doc);
}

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

/** Editor-only region directives, including the unspaced `--region` spelling. */
export function sqlRegionFoldRanges(state: EditorState): Map<number, FoldRange> {
  return sqlRegionFoldRangesForDoc(state.doc, state.facet(sqlRegionDialect));
}

/** The same upstream region ranges, without constructing another editor state. */
export function sqlRegionFoldRangesForDoc(doc: Text, dialect: SqlRegionDialectSpec = DEFAULT_DIALECT): Map<number, FoldRange> {
  const cachedByDialect = rangeCache.get(doc);
  const cached = cachedByDialect?.get(dialect);
  if (cached) return cached;
  const ranges = new Map<number, FoldRange>();
  const cache = cachedByDialect ?? new Map<SqlRegionDialectSpec, Map<number, FoldRange>>();
  cache.set(dialect, ranges);
  rangeCache.set(doc, cache);

  // Avoid flattening/tokenizing ordinary SQL, and cache across background tree updates.
  if (documentsWithoutMarkers.has(doc) || !containsRegionMarker(doc.iterLines())) {
    documentsWithoutMarkers.add(doc);
    return ranges;
  }

  const stack: Array<{ line: number; from: number }> = [];
  let blockDepth = 0;
  let quote = "";
  let quoteEscapes = false;
  let quoteDoubles = true;
  let literalEnd = "";
  let literalEscapes = false;
  let continuedLineComment = false;
  let offset = 0;
  let lineNumber = 0;

  for (const line of doc.iterLines()) {
    lineNumber++;
    const lineEnd = offset + line.length;
    if (continuedLineComment) {
      continuedLineComment = line.endsWith("\\");
      offset = lineEnd + 1;
      continue;
    }
    const marker = !blockDepth && !quote && !literalEnd ? REGION_MARKER.exec(line) : null;
    if (marker) {
      if (!marker[1]) stack.push({ line: lineNumber, from: lineEnd });
      else {
        const opener = stack.pop();
        if (opener) ranges.set(opener.line, { from: opener.from, to: lineEnd });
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
  return ranges;
}
