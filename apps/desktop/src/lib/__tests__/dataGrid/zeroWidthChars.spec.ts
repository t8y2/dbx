import { describe, expect, it } from "vitest";
import { formatTextWithZeroWidthMarkers, formatZeroWidthCharMarker, formatZeroWidthCharTooltip, formatZeroWidthSummaryLines, getZeroWidthCharInfo, hasZeroWidthCharacters, isZeroWidthCharCode, summarizeZeroWidthCharacters, tokenizeZeroWidthCharacters } from "@/lib/dataGrid/zeroWidthChars";

describe("zeroWidthChars", () => {
  it("detects common zero-width, soft-hyphen, BOM, and bidi format characters", () => {
    const samples: Array<[string, string, string]> = [
      ["\u200B", "U+200B", "ZWSP"],
      ["\u200C", "U+200C", "ZWNJ"],
      ["\u200D", "U+200D", "ZWJ"],
      ["\u2060", "U+2060", "WJ"],
      ["\uFEFF", "U+FEFF", "BOM"],
      ["\u00AD", "U+00AD", "SHY"],
      ["\u200E", "U+200E", "LRM"],
      ["\u200F", "U+200F", "RLM"],
      ["\u202A", "U+202A", "LRE"],
      ["\u202E", "U+202E", "RLO"],
      ["\u2066", "U+2066", "LRI"],
      ["\u2069", "U+2069", "PDI"],
    ];

    for (const [char, expectedHex, expectedShort] of samples) {
      const code = char.charCodeAt(0);
      expect(isZeroWidthCharCode(code)).toBe(true);
      expect(hasZeroWidthCharacters(`prefix${char}suffix`)).toBe(true);
      const info = getZeroWidthCharInfo(code);
      expect(info?.codePointHex).toBe(expectedHex);
      expect(info?.shortLabel).toBe(expectedShort);
    }
  });

  it("ignores normal ASCII, whitespace, CJK, accented characters, and standard emojis", () => {
    for (const value of ["", "hello world", "foo\tbar\nbaz\r\n", "中文查询结果", "café naïve", "🚀✅🔥", "NULL", "12345.67"]) {
      expect(hasZeroWidthCharacters(value)).toBe(false);
      expect(formatTextWithZeroWidthMarkers(value)).toBe(value);
      expect(summarizeZeroWidthCharacters(value)).toEqual([]);
    }
    expect(isZeroWidthCharCode(0x0020)).toBe(false);
    expect(isZeroWidthCharCode(0x0009)).toBe(false);
    expect(getZeroWidthCharInfo(0x0041)).toBeUndefined();
  });

  it("tokenizes strings into alternating text and zero-width segments preserving raw chars", () => {
    expect(tokenizeZeroWidthCharacters("")).toEqual([]);
    expect(tokenizeZeroWidthCharacters("plain text")).toEqual([{ kind: "text", text: "plain text" }]);

    const tokens = tokenizeZeroWidthCharacters("\uFEFFhello\u200B\u200Cworld\u2060");
    expect(tokens.map((segment) => (segment.kind === "text" ? segment.text : `${segment.info.codePointHex}:${segment.raw}`))).toEqual(["U+FEFF:\uFEFF", "hello", "U+200B:\u200B", "U+200C:\u200C", "world", "U+2060:\u2060"]);
  });

  it("formats inline markers, tooltips, and deduplicated summary lines", () => {
    const zwsp = getZeroWidthCharInfo(0x200b)!;
    expect(formatZeroWidthCharMarker(zwsp)).toBe("[U+200B]");
    expect(formatZeroWidthCharTooltip(zwsp)).toBe("U+200B · Zero Width Space (ZWSP)");

    expect(formatTextWithZeroWidthMarkers("hello\u200Bworld")).toBe("hello[U+200B]world");
    expect(formatTextWithZeroWidthMarkers("\uFEFFabc\u00ADdef")).toBe("[U+FEFF]abc[U+00AD]def");

    const summary = summarizeZeroWidthCharacters("a\u200Bb\uFEFFc\u200B");
    expect(summary.map((item) => [item.info.codePointHex, item.count])).toEqual([
      ["U+200B", 2],
      ["U+FEFF", 1],
    ]);
    expect(formatZeroWidthSummaryLines("a\u200Bb\uFEFFc\u200B")).toEqual(["U+200B · Zero Width Space (ZWSP) ×2", "U+FEFF · Zero Width No-Break Space (BOM)"]);
  });
});
