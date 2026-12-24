import { DEFAULT_DATA_GRID_FONT_FAMILY, LEGACY_PROPORTIONAL_FONT_MAP, cssFontFamilyForName } from "@/lib/app/appFonts";
import { describe, expect, it } from "vitest";
import { gridXlsxFontFamily, xlsxGridStyleArguments, buildXlsxHeaderOverrides, hasXlsxHeaderComments, xlsxHeaderUsesCommentRows } from "../xlsxHeader";

describe("xlsxHeader", () => {
  it("builds comment-only and combined header overrides", () => {
    const columns = ["id", "name", "created_at"];
    const comments = [" Identifier ", "", undefined];

    expect(buildXlsxHeaderOverrides(columns, comments, "comment")).toEqual(["Identifier", null, null]);
    expect(buildXlsxHeaderOverrides(columns, comments, "name-comment")).toEqual(["id (Identifier)", null, null]);
  });

  it("keeps name mode and comment-less exports on the original headers", () => {
    expect(buildXlsxHeaderOverrides(["id"], ["Identifier"], "name")).toBeUndefined();
    expect(buildXlsxHeaderOverrides(["id"], ["  "], "name-comment")).toBeUndefined();
    expect(hasXlsxHeaderComments([undefined, "  ", "Name"])).toBe(true);
    expect(hasXlsxHeaderComments([undefined, "  "])).toBe(false);
  });

  it("passes raw comments through for the two-row header mode", () => {
    const columns = ["id", "name", "created_at"];
    const comments = [" Identifier ", "", undefined];

    // The comments ride along as plain data (paired with the headerCommentRows
    // flag) instead of overriding the header text.
    expect(buildXlsxHeaderOverrides(columns, comments, "name-comment-rows")).toEqual(["Identifier", null, null]);
    expect(buildXlsxHeaderOverrides(["id"], ["  "], "name-comment-rows")).toBeUndefined();
    expect(xlsxHeaderUsesCommentRows("name-comment-rows")).toBe(true);
    expect(xlsxHeaderUsesCommentRows("name")).toBe(false);
    expect(xlsxHeaderUsesCommentRows("comment")).toBe(false);
    expect(xlsxHeaderUsesCommentRows("name-comment")).toBe(false);
  });
});

describe("XLSX grid fonts", () => {
  it("keeps the workbook default for current, legacy and system defaults", () => {
    for (const stack of [undefined, "", DEFAULT_DATA_GRID_FONT_FAMILY, ...Object.keys(LEGACY_PROPORTIONAL_FONT_MAP), "system-ui, sans-serif"]) {
      expect(gridXlsxFontFamily(stack)).toBeUndefined();
    }
    expect(xlsxGridStyleArguments(false)).toEqual([]);
  });

  it("preserves custom names without shifting the bigint option", () => {
    const name = "O'Reilly, 宋体";
    const family = gridXlsxFontFamily(cssFontFamilyForName(name));
    expect(family).toBe(name);
    expect(gridXlsxFontFamily('"A, B", serif')).toBe("A, B");
    expect(xlsxGridStyleArguments(undefined, family)).toEqual([undefined, name]);
    expect(xlsxGridStyleArguments(true, family)).toEqual([true, name]);
  });
});
