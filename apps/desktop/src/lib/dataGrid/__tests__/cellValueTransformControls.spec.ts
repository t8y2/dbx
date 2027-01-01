import { describe, expect, it } from "vitest";
import { CELL_TRANSFORM_KINDS, CELL_TRANSFORM_MAX_INPUT, transformCellValue } from "@/lib/dataGrid/cellValueTransform";

describe("control character preview", () => {
  it("removes only actual control characters from the text preview", () => {
    const value = "\u0000 A\n\t\r\u007f客户\u0085😀\\n\\u0000";
    expect(transformCellValue(value, { kind: "stripControls" })).toEqual({ ok: true, text: " A客户😀\\n\\u0000" });
    expect(CELL_TRANSFORM_KINDS).toContain("stripControls");
  });

  it("keeps ordinary JSON strict and preserves escapes, duplicate keys and number spelling on request", () => {
    const value = '\u0000{\r\n"label":"A\u0000B\\"C\\n\\u0001",\t"id":9007199254740993,"id":1.00e3}\u0003';
    expect(transformCellValue(value, { kind: "json" })).toEqual({ ok: false, error: "invalid" });
    expect(transformCellValue(value, { kind: "stripControls", formatCleanJson: true })).toEqual({
      ok: true,
      text: '{\n  "label": "AB\\"C\\n\\u0001",\n  "id": 9007199254740993,\n  "id": 1.00e3\n}',
    });
  });

  it.each(['{"n":1\u00002}', '{"value":fal\nse}', '{"text":"\\\u0000n"}', '{"id":'])("does not join JSON tokens or repair an invalid escape (%j)", (value) => {
    expect(transformCellValue(value, { kind: "stripControls", formatCleanJson: true })).toEqual({ ok: false, error: "invalid" });
  });

  it.each(["\u0000", "\n", "\u0085"])("rejects controls interrupting the digits of a Unicode escape (%j)", (control) => {
    const value = String.raw`{"text":"\u00` + control + '41"}';
    expect(transformCellValue(value, { kind: "stripControls", formatCleanJson: true })).toEqual({ ok: false, error: "invalid" });
  });

  it("keeps valid Unicode escapes beside controls in the string content", () => {
    const value = String.raw`{"text":"\u0041` + "\u0000" + String.raw`\u0042"}`;
    expect(transformCellValue(value, { kind: "stripControls", formatCleanJson: true })).toEqual({ ok: true, text: '{\n  "text": "\\u0041\\u0042"\n}' });
  });

  it("checks the original length before removal", () => {
    expect(transformCellValue("\u0000".repeat(CELL_TRANSFORM_MAX_INPUT + 1), { kind: "stripControls" })).toEqual({ ok: false, error: "tooLarge" });
  });
});
