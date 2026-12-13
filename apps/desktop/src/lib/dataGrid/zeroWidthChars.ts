export interface ZeroWidthCharInfo {
  readonly codePoint: number;
  readonly codePointHex: string;
  readonly shortLabel: string;
  readonly name: string;
}

export type ZeroWidthTextSegment = { readonly kind: "text"; readonly text: string } | { readonly kind: "zero-width"; readonly raw: string; readonly info: ZeroWidthCharInfo };

export interface ZeroWidthCharSummaryItem {
  readonly info: ZeroWidthCharInfo;
  readonly count: number;
}

function makeInfo(codePoint: number, shortLabel: string, name: string): readonly [number, ZeroWidthCharInfo] {
  const codePointHex = `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
  return [codePoint, { codePoint, codePointHex, shortLabel, name }];
}

/**
 * Invisible zero-width, soft-hyphen, and bidirectional format control characters
 * that frequently hide inside string columns in query results and silently break
 * equality comparisons, joins, and lookups.
 */
export const ZERO_WIDTH_CHAR_INFO: ReadonlyMap<number, ZeroWidthCharInfo> = new Map<number, ZeroWidthCharInfo>([
  makeInfo(0x00ad, "SHY", "Soft Hyphen"),
  makeInfo(0x034f, "CGJ", "Combining Grapheme Joiner"),
  makeInfo(0x061c, "ALM", "Arabic Letter Mark"),
  makeInfo(0x115f, "HCF", "Hangul Choseong Filler"),
  makeInfo(0x1160, "HJF", "Hangul Jungseong Filler"),
  makeInfo(0x17b4, "KVAQ", "Khmer Vowel Inherent Aq"),
  makeInfo(0x17b5, "KVAA", "Khmer Vowel Inherent Aa"),
  makeInfo(0x180e, "MVS", "Mongolian Vowel Separator"),
  makeInfo(0x200b, "ZWSP", "Zero Width Space"),
  makeInfo(0x200c, "ZWNJ", "Zero Width Non-Joiner"),
  makeInfo(0x200d, "ZWJ", "Zero Width Joiner"),
  makeInfo(0x200e, "LRM", "Left-to-Right Mark"),
  makeInfo(0x200f, "RLM", "Right-to-Left Mark"),
  makeInfo(0x202a, "LRE", "Left-to-Right Embedding"),
  makeInfo(0x202b, "RLE", "Right-to-Left Embedding"),
  makeInfo(0x202c, "PDF", "Pop Directional Formatting"),
  makeInfo(0x202d, "LRO", "Left-to-Right Override"),
  makeInfo(0x202e, "RLO", "Right-to-Left Override"),
  makeInfo(0x2060, "WJ", "Word Joiner"),
  makeInfo(0x2061, "FA", "Function Application"),
  makeInfo(0x2062, "IT", "Invisible Times"),
  makeInfo(0x2063, "IS", "Invisible Separator"),
  makeInfo(0x2064, "IP", "Invisible Plus"),
  makeInfo(0x2066, "LRI", "Left-to-Right Isolate"),
  makeInfo(0x2067, "RLI", "Right-to-Left Isolate"),
  makeInfo(0x2068, "FSI", "First Strong Isolate"),
  makeInfo(0x2069, "PDI", "Pop Directional Isolate"),
  makeInfo(0x206a, "ISS", "Inhibit Symmetric Swapping"),
  makeInfo(0x206b, "ASS", "Activate Symmetric Swapping"),
  makeInfo(0x206c, "IAFS", "Inhibit Arabic Form Shaping"),
  makeInfo(0x206d, "AAFS", "Activate Arabic Form Shaping"),
  makeInfo(0x206e, "NADS", "National Digit Shapes"),
  makeInfo(0x206f, "NODS", "Nominal Digit Shapes"),
  makeInfo(0xfeff, "BOM", "Zero Width No-Break Space"),
  makeInfo(0xffa0, "HF", "Halfwidth Hangul Filler"),
  makeInfo(0xfff9, "IAA", "Interlinear Annotation Anchor"),
  makeInfo(0xfffa, "IAS", "Interlinear Annotation Separator"),
  makeInfo(0xfffb, "IAT", "Interlinear Annotation Terminator"),
]);

const MIN_ZERO_WIDTH_CODE_UNIT = 0x00ad;

export function isZeroWidthCharCode(code: number): boolean {
  return code >= MIN_ZERO_WIDTH_CODE_UNIT && ZERO_WIDTH_CHAR_INFO.has(code);
}

export function getZeroWidthCharInfo(code: number): ZeroWidthCharInfo | undefined {
  return code >= MIN_ZERO_WIDTH_CODE_UNIT ? ZERO_WIDTH_CHAR_INFO.get(code) : undefined;
}

/** Fast zero-allocation check so normal ASCII/CJK cells bypass tokenization. */
export function hasZeroWidthCharacters(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= MIN_ZERO_WIDTH_CODE_UNIT && ZERO_WIDTH_CHAR_INFO.has(code)) return true;
  }
  return false;
}

export function formatZeroWidthCharMarker(info: ZeroWidthCharInfo): string {
  return `[${info.codePointHex}]`;
}

export function formatZeroWidthCharTooltip(info: ZeroWidthCharInfo): string {
  return `${info.codePointHex} · ${info.name} (${info.shortLabel})`;
}

/**
 * Splits a string into alternating plain-text and zero-width character segments.
 * Preserves the original character in `raw` while providing display metadata.
 */
export function tokenizeZeroWidthCharacters(text: string): ZeroWidthTextSegment[] {
  if (!text) return [];
  if (!hasZeroWidthCharacters(text)) return [{ kind: "text", text }];

  const segments: ZeroWidthTextSegment[] = [];
  let textStart = 0;

  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < MIN_ZERO_WIDTH_CODE_UNIT) continue;
    const info = ZERO_WIDTH_CHAR_INFO.get(code);
    if (!info) continue;

    if (index > textStart) {
      segments.push({ kind: "text", text: text.slice(textStart, index) });
    }
    segments.push({ kind: "zero-width", raw: text[index]!, info });
    textStart = index + 1;
  }

  if (textStart < text.length) {
    segments.push({ kind: "text", text: text.slice(textStart) });
  }
  return segments;
}

/**
 * Visual-only plain-text representation replacing each zero-width character with
 * `[U+XXXX]`. Useful for width estimation and overflow detection; never use for
 * editing, clipboard copy, or serialization.
 */
export function formatTextWithZeroWidthMarkers(text: string): string {
  if (!hasZeroWidthCharacters(text)) return text;
  let result = "";
  let textStart = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < MIN_ZERO_WIDTH_CODE_UNIT) continue;
    const info = ZERO_WIDTH_CHAR_INFO.get(code);
    if (!info) continue;
    if (index > textStart) result += text.slice(textStart, index);
    result += formatZeroWidthCharMarker(info);
    textStart = index + 1;
  }
  if (textStart < text.length) result += text.slice(textStart);
  return result;
}

/** Deduplicated summary of zero-width characters in order of first appearance. */
export function summarizeZeroWidthCharacters(text: string): ZeroWidthCharSummaryItem[] {
  if (!hasZeroWidthCharacters(text)) return [];
  const counts = new Map<number, number>();
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < MIN_ZERO_WIDTH_CODE_UNIT || !ZERO_WIDTH_CHAR_INFO.has(code)) continue;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const items: ZeroWidthCharSummaryItem[] = [];
  for (const [code, count] of counts) {
    const info = ZERO_WIDTH_CHAR_INFO.get(code);
    if (info) items.push({ info, count });
  }
  return items;
}

export function formatZeroWidthSummaryLines(text: string): string[] {
  return summarizeZeroWidthCharacters(text).map(({ info, count }) => (count > 1 ? `${formatZeroWidthCharTooltip(info)} ×${count}` : formatZeroWidthCharTooltip(info)));
}
