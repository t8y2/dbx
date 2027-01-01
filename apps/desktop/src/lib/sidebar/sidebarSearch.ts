import { pinyinInitialMatchRanges } from "@/lib/common/completionMatch";
import { containsHan, orderedSubsequenceSpan, pinyinFirstLetters } from "@/lib/common/pinyin";
import { compileSearchRegex, parseSlashDelimitedRegexQuery } from "@/lib/common/searchPattern";

export type SidebarSearchMatchKind = "exact" | "prefix" | "word-prefix" | "substring" | "suffix" | "abbreviation" | "pinyin-prefix" | "pinyin-subsequence" | "fuzzy" | "regex";

/**
 * Foreground match-mode chosen in the sidebar search bar (#13505).
 *
 * - `fuzzy`: today's ladder, including in-order subsequences ("101" finds "1001").
 * - `contains`: a literal LIKE '%q%' filter; abbreviation, subsequence,
 *   cross-word concatenation, and separator-blind tiers are disabled.
 * - `exact`: case-insensitive whole-name equality; punctuation stays literal.
 * - `edges`: only literal whole-label start/end matches; no separator-blind
 *   variants, so mid-name words and separator-spanning queries never match.
 */
export type SidebarSearchMatchMode = "fuzzy" | "contains" | "edges" | "exact";

export interface SidebarSearchMatch {
  kind: SidebarSearchMatchKind;
  score: number;
}

export type SidebarSearchHighlightRange = [start: number, end: number];

type SearchTarget = "connection" | "object";
export type SidebarLabelMatcher = (label: string, target?: SearchTarget) => SidebarSearchMatch | null;
export type SidebarHighlightMatcher = (label: string, target?: SearchTarget) => SidebarSearchHighlightRange[];

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  if (prev === "_" || prev === "-" || prev === "." || prev === " " || prev === "/" || prev === "\\") return true;
  // camelCase transition: "camelCaseTable" reads as "camel" | "Case" | "Table".
  // Extends word segmentation only — tier priority and labels without a
  // lowercase-to-uppercase transition are unchanged.
  const curr = text[index];
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

const SEPARATOR_RE = /[_\-. /\\]/g;

/**
 * Strip common word separators from a label to enable matching that
 * ignores separator characters.  For example, searching "delo" will
 * match "del_order" because the stripped form "delorder" starts with
 * "delo".
 */
function stripSeparators(text: string): string {
  return text.replace(SEPARATOR_RE, "");
}

// Boundary-aware helpers take the ORIGINAL label so `isWordBoundary` can see
// camelCase transitions, and a LOWER-CASED query. `toLowerCase` preserves
// string length, so label/query indices stay aligned.

function matchesWordPrefix(text: string, query: string, lowerText: string = text.toLowerCase()): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isWordBoundary(text, i) && lowerText.startsWith(query, i)) return true;
  }
  return false;
}

function matchesAbbreviation(text: string, query: string, lowerText: string = text.toLowerCase()): boolean {
  let j = 0;
  for (let i = 0; i < text.length && j < query.length; i++) {
    if (isWordBoundary(text, i) && lowerText[i] === query[j]) j++;
  }
  return j === query.length;
}

function matchesSubsequence(text: string, query: string, lowerText: string = text.toLowerCase()): boolean {
  if (query.length < 2 || query.length > text.length) return false;

  let j = 0;
  for (let i = 0; i < text.length && j < query.length; i++) {
    if (isWordBoundary(text, i) && i > 0) {
      j = 0;
    }
    if (lowerText[i] === query[j]) j++;
  }
  return j === query.length;
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) > 0x7f) return false;
  return true;
}

/**
 * Every non-pinyin tier below the prefix check (word prefix, substring, abbreviation, subsequence, separator-blind
 * and word-segment concatenation) needs the query's characters to appear in order in the lower-cased
 * label, so a label that fails this scan cannot match any of them. It allocates nothing, which keeps
 * the long tail of non-matching labels in a 100k-table sidebar from running the allocating tiers.
 * Restricted to ASCII queries: a non-ASCII query can meet case-mapping rules that depend on context
 * (final sigma), where a per-word lower-casing may differ from the whole-label one.
 */
function lowerQueryIsSubsequenceOf(lowerLabel: string, lowerQuery: string): boolean {
  if (lowerQuery.length > lowerLabel.length) return false;
  let j = 0;
  for (let i = 0; i < lowerLabel.length && j < lowerQuery.length; i++) {
    if (lowerLabel.charCodeAt(i) === lowerQuery.charCodeAt(j)) j++;
  }
  return j === lowerQuery.length;
}

function matchPinyinLabel(label: string, lowerQuery: string): SidebarSearchMatch | null {
  if (!containsHan(label) || !/^[a-z0-9]+$/.test(lowerQuery)) return null;
  const initials = pinyinFirstLetters(label);
  if (initials.startsWith(lowerQuery)) return { kind: "pinyin-prefix", score: 55 };
  return orderedSubsequenceSpan(initials, lowerQuery) ? { kind: "pinyin-subsequence", score: 35 } : null;
}

const MIN_CONCAT_PREFIX_LEN = 2;

/**
 * Split an identifier into words for word-segment prefix concatenation.
 * Splits on the same separators as `isWordBoundary`/`stripSeparators` and on
 * camelCase transitions ("camelCaseTable" -> "camel", "Case", "Table").
 * Original case is preserved so transitions stay detectable.
 */
function splitLabelWords(label: string): string[] {
  const words: string[] = [];
  for (const segment of label.split(SEPARATOR_RE)) {
    if (!segment) continue;
    let start = 0;
    for (let index = 1; index < segment.length; index++) {
      const prev = segment[index - 1];
      const curr = segment[index];
      if (prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z") {
        words.push(segment.slice(start, index));
        start = index;
      }
    }
    words.push(segment.slice(start));
  }
  return words;
}

/**
 * Word-segment prefix concatenation (DataGrip-style). A query matches when it
 * can be split into k >= 2 pieces, each length >= 2 and a prefix of a distinct
 * label word consumed in order (words may be skipped). This is the tier that
 * makes "exclog" match "system_exception_log" ("exc" from exception + "log")
 * and "syslog" match it (skipping the middle word). The min-2-chars-per-piece
 * rule keeps loose cross-word queries ("roles" on "sys_role_data_scope",
 * "urf" on "user_profile") from matching. Matching is case-insensitive so the
 * camelCase words found by `splitLabelWords` align with lowercase queries.
 */
function matchesWordPrefixConcatenation(label: string, query: string): boolean {
  const words = splitLabelWords(label);
  if (words.length < 2 || query.length < 2 * MIN_CONCAT_PREFIX_LEN) return false;

  const lowerQuery = query.toLowerCase();
  const queryLength = query.length;
  const INF = Infinity;
  // dp[j] = fewest words needed to consume lowerQuery[0..j).
  let dp = Array.from({ length: queryLength + 1 }, () => INF);
  dp[0] = 0;
  for (const word of words) {
    const next = [...dp];
    const lowerWord = word.toLowerCase();
    for (let j = 0; j < queryLength; j++) {
      if (dp[j] === INF) continue;
      const maxLen = Math.min(word.length, queryLength - j);
      for (let len = MIN_CONCAT_PREFIX_LEN; len <= maxLen; len++) {
        if (lowerWord.startsWith(lowerQuery.slice(j, j + len))) {
          next[j + len] = Math.min(next[j + len], dp[j] + 1);
        }
      }
    }
    dp = next;
  }
  return dp[queryLength] !== INF && dp[queryLength] >= 2;
}

function testRegex(regex: RegExp, value: string): boolean {
  // Global and sticky expressions retain lastIndex between calls.  Search
  // candidates are independent values, so every candidate must start from a
  // deterministic index (and leave no state for the next tree row).
  regex.lastIndex = 0;
  const matched = regex.test(value);
  regex.lastIndex = 0;
  return matched;
}

/** Plain-text scoring for search inputs that don't interpret slash-delimited regexes. */
export function matchPlainSidebarLabel(label: string, query: string, matchMode: SidebarSearchMatchMode = "fuzzy", target: SearchTarget = "connection"): SidebarSearchMatch | null {
  if (!query) return null;
  // Case-insensitive comparison is centralized here so callers can pass the
  // original label and query. The original label is what the boundary-aware
  // tiers below need to detect camelCase transitions ("camelCaseTable" reads
  // as "camel" | "Case" | "Table").
  const lowerLabel = label.toLowerCase();
  const lowerQuery = query.toLowerCase();

  if (lowerLabel === lowerQuery) return { kind: "exact", score: 100 };
  if (matchMode === "exact") return null;
  if (lowerLabel.startsWith(lowerQuery)) return { kind: "prefix", score: 90 };

  if (isAscii(lowerQuery) && !lowerQueryIsSubsequenceOf(lowerLabel, lowerQuery)) {
    return matchMode === "fuzzy" && target === "connection" ? matchPinyinLabel(label, lowerQuery) : null;
  }

  if (matchMode === "edges") {
    // Strict mode stays literal: only the whole-label start/end counts. The
    // separator-blind tiers below are fuzzy-only, so "delo" does not match
    // "del_order" when the user asked for start/end matching. `suffix` only
    // exists here, so the fuzzy ranking is untouched.
    if (lowerLabel.endsWith(lowerQuery)) return { kind: "suffix", score: 85 };
    return null;
  }

  if (matchesWordPrefix(label, lowerQuery, lowerLabel)) return { kind: "word-prefix", score: 80 };
  if (lowerLabel.includes(lowerQuery)) return { kind: "substring", score: 70 };

  if (matchMode === "fuzzy") {
    if (lowerQuery.length >= 2 && matchesAbbreviation(label, lowerQuery, lowerLabel)) return { kind: "abbreviation", score: 60 };
    const pinyin = target === "connection" ? matchPinyinLabel(label, lowerQuery) : null;
    if (pinyin?.kind === "pinyin-prefix") return pinyin;
    if (matchesSubsequence(label, lowerQuery, lowerLabel)) return { kind: "fuzzy", score: 40 };

    // Separator-blind matching: strip underscores, hyphens, dots, spaces,
    // and slashes, then try again.  This lets "delo" match "del_order"
    // without typing the underscore separator between prefix and name. It is
    // fuzzy-only because the strict modes promise literal matching.
    const stripped = stripSeparators(lowerLabel);
    if (stripped !== lowerLabel && stripped.length >= lowerQuery.length) {
      if (stripped.startsWith(lowerQuery)) return { kind: "word-prefix", score: 65 };
      if (stripped.includes(lowerQuery)) return { kind: "substring", score: 55 };
    }

    // Word-segment prefix concatenation: lets "exclog" find
    // "system_exception_log". Uses the ORIGINAL label so camelCase boundaries
    // survive for word segmentation, and compares case-insensitively. Flat 50
    // keeps it below every existing tier — purely additive.
    if (matchesWordPrefixConcatenation(label, query)) {
      return { kind: "abbreviation", score: 50 };
    }
    return pinyin;
  }

  return null;
}

export interface SidebarSearchMatcherOptions {
  regexMode?: boolean;
  /** Defaults to `"fuzzy"`, i.e. the historical ladder. */
  matchMode?: SidebarSearchMatchMode;
}

function slashDelimitedCandidate(query: string): boolean {
  return query.startsWith("/") && query.lastIndexOf("/") > 0;
}

/**
 * Anything outside the union falls back to `fuzzy` (the documented default)
 * rather than degrading to the more restrictive `contains` ladder.
 */
function normalizedMatchMode(mode: SidebarSearchMatchMode | undefined): SidebarSearchMatchMode {
  return mode === "contains" || mode === "edges" || mode === "exact" ? mode : "fuzzy";
}

export function createSidebarLabelMatcher(query: string, options: SidebarSearchMatcherOptions = {}): SidebarLabelMatcher {
  if (!query) return () => null;
  const matchMode = normalizedMatchMode(options.matchMode);
  // Exact names remain literal, including slash-delimited object names.
  if (options.regexMode || (matchMode !== "exact" && slashDelimitedCandidate(query))) {
    const regex = options.regexMode ? compileSearchRegex(query).regex : parseSlashDelimitedRegexQuery(query);
    if (!regex) return () => null;
    return (label) => (testRegex(regex, label) ? { kind: "regex", score: 95 } : null);
  }
  return (label, target) => matchPlainSidebarLabel(label, query, matchMode, target);
}

export function matchSidebarLabel(label: string, query: string, options: SidebarSearchMatcherOptions = {}): SidebarSearchMatch | null {
  return createSidebarLabelMatcher(query, options)(label);
}

const MAX_HIGHLIGHT_MATCHES = 64;

function isSeparatorChar(ch: string): boolean {
  return ch === "_" || ch === "-" || ch === "." || ch === " " || ch === "/" || ch === "\\";
}

function mergeCharacterIndices(indices: readonly number[]): SidebarSearchHighlightRange[] {
  if (indices.length === 0) return [];
  const ranges: SidebarSearchHighlightRange[] = [];
  let start = indices[0]!;
  let end = start + 1;
  for (let i = 1; i < indices.length; i++) {
    const idx = indices[i]!;
    if (idx === end) {
      end = idx + 1;
    } else {
      ranges.push([start, end]);
      start = idx;
      end = idx + 1;
    }
  }
  ranges.push([start, end]);
  return ranges;
}

interface LabelWordSpan {
  text: string;
  start: number;
}

function splitLabelWordSpans(label: string): LabelWordSpan[] {
  const words: LabelWordSpan[] = [];
  let segStart = 0;
  const pushSegment = (segmentStart: number, segmentEnd: number) => {
    if (segmentEnd <= segmentStart) return;
    let wordStart = segmentStart;
    for (let index = segmentStart + 1; index < segmentEnd; index++) {
      const prev = label[index - 1]!;
      const curr = label[index]!;
      if (prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z") {
        words.push({ text: label.slice(wordStart, index), start: wordStart });
        wordStart = index;
      }
    }
    words.push({ text: label.slice(wordStart, segmentEnd), start: wordStart });
  };

  for (let i = 0; i < label.length; i++) {
    if (isSeparatorChar(label[i]!)) {
      pushSegment(segStart, i);
      segStart = i + 1;
    }
  }
  pushSegment(segStart, label.length);
  return words;
}

function matchWordPrefixConcatenationRanges(label: string, query: string): SidebarSearchHighlightRange[] {
  const words = splitLabelWordSpans(label);
  if (words.length < 2 || query.length < 2 * MIN_CONCAT_PREFIX_LEN) return [];

  const lowerQuery = query.toLowerCase();
  const queryLength = lowerQuery.length;
  const INF = Infinity;
  let dp = Array.from({ length: queryLength + 1 }, () => INF);
  dp[0] = 0;
  const choice: Array<Array<{ prevJ: number; wordIndex: number; len: number } | null>> = [];

  for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
    const word = words[wordIndex]!;
    const next = [...dp];
    const row: Array<{ prevJ: number; wordIndex: number; len: number } | null> = Array.from({ length: queryLength + 1 }, () => null);
    const lowerWord = word.text.toLowerCase();
    for (let j = 0; j < queryLength; j++) {
      if (dp[j] === INF) continue;
      const maxLen = Math.min(lowerWord.length, queryLength - j);
      for (let len = MIN_CONCAT_PREFIX_LEN; len <= maxLen; len++) {
        if (lowerWord.startsWith(lowerQuery.slice(j, j + len)) && dp[j] + 1 < next[j + len]!) {
          next[j + len] = dp[j] + 1;
          row[j + len] = { prevJ: j, wordIndex, len };
        }
      }
    }
    dp = next;
    choice.push(row);
  }

  if (dp[queryLength] === INF || dp[queryLength]! < 2) return [];

  const ranges: SidebarSearchHighlightRange[] = [];
  let curJ = queryLength;
  for (let wordIndex = words.length - 1; wordIndex >= 0 && curJ > 0; wordIndex--) {
    const step = choice[wordIndex]![curJ];
    if (!step) continue;
    const word = words[step.wordIndex]!;
    ranges.push([word.start, Math.min(word.start + step.len, label.length)]);
    curJ = step.prevJ;
  }
  ranges.reverse();
  return ranges;
}

interface CaseFoldMap {
  lower: string;
  origStart: number[];
}

function buildCaseFoldMap(label: string): CaseFoldMap | null {
  const lower = label.toLowerCase();
  if (lower.length === label.length) return null;
  const origStart: number[] = [];
  for (let i = 0; i < label.length; i++) {
    const foldedLength = label[i]!.toLowerCase().length;
    for (let k = 0; k < foldedLength; k++) origStart.push(i);
  }
  // Use the whole label's case mapping, including context-sensitive final sigma.
  return { lower, origStart };
}

function mapFoldedRange(start: number, end: number, labelLength: number, foldMap: CaseFoldMap | null): SidebarSearchHighlightRange {
  if (!foldMap) return [start, Math.min(end, labelLength)];
  const origStart = foldMap.origStart[start] ?? 0;
  const origEnd = end < foldMap.origStart.length ? foldMap.origStart[end]! : labelLength;
  return [origStart, Math.min(labelLength, Math.max(origStart + 1, origEnd))];
}

function toHighlightRegex(regex: RegExp): { regex: RegExp; sticky: boolean } {
  if (regex.sticky) return { regex: new RegExp(regex.source, regex.flags), sticky: true };
  const flags = regex.global ? regex.flags : `${regex.flags}g`;
  return { regex: new RegExp(regex.source, flags), sticky: false };
}

function matchRegexHighlightRanges(label: string, compiled: { regex: RegExp; sticky: boolean }): SidebarSearchHighlightRange[] {
  const { regex, sticky } = compiled;
  regex.lastIndex = 0;
  if (sticky) {
    const match = regex.exec(label);
    regex.lastIndex = 0;
    return match && match[0].length > 0 ? [[match.index, match.index + match[0].length]] : [];
  }

  const ranges: SidebarSearchHighlightRange[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(label)) !== null && ranges.length < MAX_HIGHLIGHT_MATCHES) {
    const text = match[0];
    if (text.length > 0) {
      ranges.push([match.index, match.index + text.length]);
    } else {
      const codePoint = label.codePointAt(regex.lastIndex);
      const step = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
      regex.lastIndex += step;
      if (regex.lastIndex > label.length) break;
    }
  }
  regex.lastIndex = 0;
  return ranges;
}

function matchPlainTextHighlightRanges(label: string, lowerQuery: string, rawQuery: string, matchMode: SidebarSearchMatchMode, target: SearchTarget = "connection"): SidebarSearchHighlightRange[] {
  if (!label || !lowerQuery) return [];

  const foldMap = buildCaseFoldMap(label);
  const lowerLabel = foldMap ? foldMap.lower : label.toLowerCase();

  if (lowerLabel === lowerQuery) return [[0, label.length]];
  if (matchMode === "exact") return [];

  if (matchMode === "edges") {
    const starts = lowerLabel.startsWith(lowerQuery);
    const ends = lowerLabel.endsWith(lowerQuery);
    if (!starts && !ends) return [];
    if (starts && ends) {
      if (lowerQuery.length * 2 >= lowerLabel.length) return [[0, label.length]];
      return [mapFoldedRange(0, lowerQuery.length, label.length, foldMap), mapFoldedRange(lowerLabel.length - lowerQuery.length, lowerLabel.length, label.length, foldMap)];
    }
    return starts ? [mapFoldedRange(0, lowerQuery.length, label.length, foldMap)] : [mapFoldedRange(lowerLabel.length - lowerQuery.length, lowerLabel.length, label.length, foldMap)];
  }

  // Exact/prefix/word-prefix/substring literal hits highlight all non-overlapping
  // literal occurrences so every matched position is visible at a glance.
  if (lowerLabel.includes(lowerQuery)) {
    const ranges: SidebarSearchHighlightRange[] = [];
    let pos = 0;
    while (pos <= lowerLabel.length - lowerQuery.length && ranges.length < MAX_HIGHLIGHT_MATCHES) {
      const idx = lowerLabel.indexOf(lowerQuery, pos);
      if (idx < 0) break;
      ranges.push(mapFoldedRange(idx, idx + lowerQuery.length, label.length, foldMap));
      pos = idx + lowerQuery.length;
    }
    return ranges;
  }

  if (matchMode !== "fuzzy") return [];
  // Mixed names can also match literal abbreviations. Highlight the winning tier.
  if (target === "connection" && containsHan(label) && /^[a-z0-9]+$/.test(lowerQuery)) {
    const match = matchPlainSidebarLabel(label, rawQuery);
    if (match?.kind === "pinyin-prefix" || match?.kind === "pinyin-subsequence") {
      const offsets = pinyinInitialMatchRanges(label, lowerQuery) ?? [];
      const ranges: SidebarSearchHighlightRange[] = [];
      for (let i = 0; i < offsets.length; i += 2) ranges.push([offsets[i]!, offsets[i + 1]!]);
      return ranges;
    }
  }
  if (isAscii(lowerQuery) && !lowerQueryIsSubsequenceOf(lowerLabel, lowerQuery)) return [];

  // Abbreviation: word-boundary initials.
  if (!foldMap && lowerQuery.length >= 2) {
    const indices: number[] = [];
    let j = 0;
    for (let i = 0; i < label.length && j < lowerQuery.length; i++) {
      if (isWordBoundary(label, i) && lowerLabel[i] === lowerQuery[j]) {
        indices.push(i);
        j++;
      }
    }
    if (j === lowerQuery.length) return mergeCharacterIndices(indices);
  }

  // Within-word subsequence.
  if (!foldMap && lowerQuery.length >= 2 && lowerQuery.length <= label.length) {
    let indices: number[] = [];
    let j = 0;
    for (let i = 0; i < label.length && j < lowerQuery.length; i++) {
      if (isWordBoundary(label, i) && i > 0) {
        j = 0;
        indices = [];
      }
      if (lowerLabel[i] === lowerQuery[j]) {
        indices.push(i);
        j++;
      }
    }
    if (j === lowerQuery.length) return mergeCharacterIndices(indices);
  }

  // Separator-blind prefix / substring.
  const strippedChars: string[] = [];
  const strippedOrigIndices: number[] = [];
  for (let i = 0; i < lowerLabel.length; i++) {
    const ch = lowerLabel[i]!;
    if (isSeparatorChar(ch)) continue;
    strippedChars.push(ch);
    strippedOrigIndices.push(i);
  }
  if (strippedChars.length !== lowerLabel.length && strippedChars.length >= lowerQuery.length) {
    const stripped = strippedChars.join("");
    const idx = stripped.indexOf(lowerQuery);
    if (idx >= 0) {
      const matchedOrig: number[] = [];
      for (let k = idx; k < idx + lowerQuery.length; k++) {
        matchedOrig.push(strippedOrigIndices[k]!);
      }
      return mergeCharacterIndices(matchedOrig).map(([s, e]) => mapFoldedRange(s, e, label.length, foldMap));
    }
  }

  // Word-segment prefix concatenation.
  return matchWordPrefixConcatenationRanges(label, rawQuery);
}

export function createSidebarHighlightMatcher(query: string, options: SidebarSearchMatcherOptions = {}): SidebarHighlightMatcher {
  if (!query) return () => [];
  const matchMode = normalizedMatchMode(options.matchMode);
  if (options.regexMode) {
    const compiled = compileSearchRegex(query);
    if (compiled.invalid || !compiled.regex) return () => [];
    const highlightRegex = toHighlightRegex(compiled.regex);
    return (label) => matchRegexHighlightRanges(label, highlightRegex);
  }

  if (matchMode === "exact") {
    const lowerQuery = query.toLowerCase();
    return (label) => matchPlainTextHighlightRanges(label, lowerQuery, query, matchMode);
  }

  const regex = parseSlashDelimitedRegexQuery(query);
  if (slashDelimitedCandidate(query) && !regex) return () => [];
  if (regex) {
    const highlightRegex = toHighlightRegex(regex);
    return (label) => matchRegexHighlightRanges(label, highlightRegex);
  }

  const lowerQuery = query.toLowerCase();
  return (label, target) => matchPlainTextHighlightRanges(label, lowerQuery, query, matchMode, target);
}

export function matchSidebarHighlightRanges(label: string, query: string, options: SidebarSearchMatcherOptions = {}): SidebarSearchHighlightRange[] {
  return createSidebarHighlightMatcher(query, options)(label);
}
