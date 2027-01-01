import { DEFAULT_DATA_GRID_FONT_FAMILY, LEGACY_PROPORTIONAL_FONT_MAP } from "@/lib/app/appFonts";
import type { ManualExportMode } from "@/lib/export/manualExportQueue";
import type { ExportReadOptions } from "./exportReadOptions";

export type XlsxHeaderMode = "name" | "comment" | "name-comment" | "name-comment-rows";
export type XlsxExportScope = "all" | "loaded";

export interface XlsxExportOptions extends ExportReadOptions {
  headerMode: XlsxHeaderMode;
  autoFilter: boolean;
  executionMode?: ManualExportMode;
  exportScope?: XlsxExportScope;
  bigintAsText?: boolean;
}

export function xlsxBigintAsTextArgument(enabled?: boolean): [boolean?] {
  return enabled ? [true] : [];
}

/** XLSX stores a single family, whereas the grid uses a CSS fallback list. */
export function gridXlsxFontFamily(fontStack?: string): string | undefined {
  const stack = fontStack?.trim();
  if (!stack || stack === DEFAULT_DATA_GRID_FONT_FAMILY || Object.prototype.hasOwnProperty.call(LEGACY_PROPORTIONAL_FONT_MAP, stack)) return undefined;
  const match = /^(?:"((?:\\.|[^"\\])+)"|'((?:\\.|[^'\\])+)'|([^"',]+))\s*(?:,|$)/.exec(stack);
  const quotedFamily = match?.[1] ?? match?.[2];
  if (quotedFamily) return quotedFamily.replace(/\\(.)/g, "$1");

  const family = match?.[3]?.trim();
  if (!family || /^(?:system-ui|ui-(?:sans-serif|serif|monospace|rounded)|sans-serif|serif|monospace|cursive|fantasy|math|fangsong|-apple-system|BlinkMacSystemFont)$/i.test(family)) return undefined;
  return family;
}

export function xlsxGridStyleArguments(bigintAsText?: boolean, fontFamily?: string): [bigintAsText?: boolean, fontFamily?: string] {
  return fontFamily ? [bigintAsText, fontFamily] : xlsxBigintAsTextArgument(bigintAsText);
}

export function hasXlsxHeaderComments(comments: readonly (string | null | undefined)[] | undefined): boolean {
  return comments?.some((comment) => !!comment?.trim()) ?? false;
}

/** True when the header mode renders comments on a separate second row. */
export function xlsxHeaderUsesCommentRows(mode: XlsxHeaderMode): boolean {
  return mode === "name-comment-rows";
}

export function buildXlsxHeaderOverrides(columns: readonly string[], comments: readonly (string | null | undefined)[] | undefined, mode: XlsxHeaderMode): (string | null)[] | undefined {
  if (mode === "name") return undefined;
  if (mode === "name-comment-rows") {
    // The comments render as their own header row, so they travel as plain
    // comment data (paired with the headerCommentRows flag) instead of
    // overriding the header text.
    const overrides = columns.map((_, index) => comments?.[index]?.trim() || null);
    return overrides.some((header) => header !== null) ? overrides : undefined;
  }

  const overrides = columns.map((column, index) => {
    const comment = comments?.[index]?.trim();
    if (!comment) return null;
    return mode === "comment" ? comment : `${column} (${comment})`;
  });

  return overrides.some((header) => header !== null) ? overrides : undefined;
}
