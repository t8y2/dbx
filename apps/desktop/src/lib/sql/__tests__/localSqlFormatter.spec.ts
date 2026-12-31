import { expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { localFormatSourceCurrent, localFormatChange, localFormatterOptions, localFormatRange } from "../localSqlFormatter";

it("preserves each argument including spaces and rejects malformed options", () => {
  expect(localFormatterOptions('["my file.py","--sql"]', 2000)).toEqual({ args: ["my file.py", "--sql"], timeoutMs: 2000 });
  for (const raw of ["{}", "null", "[1]", '["a\\nb"]', "[", "[true]"]) expect(localFormatterOptions(raw, 2000)).toBeUndefined();
  expect(localFormatterOptions("[]", 99)).toBeUndefined();
  expect(localFormatterOptions("[]", 30001)).toBeUndefined();
});
it("restricts one replacement to the selected statement", () => {
  const text = "SELECT 1;\nselect 2;";
  const range = localFormatRange(text, 10, text.length)!;
  expect(range.sql).toBe("select 2;");
  const change = localFormatChange(range, "SELECT\r\n  2;")!;
  expect(text.slice(0, change.from) + change.insert + text.slice(change.to)).toBe("SELECT 1;\nSELECT\n  2;");
  expect(localFormatRange(text, 3, 3)?.sql).toBe(text);
  for (const output of [null, "", "   ", "bad\0", range.sql]) expect(localFormatChange(range, output)).toBeUndefined();
});

it("discards results if the original selection or document changed during native dialogs", () => {
  const initial = EditorState.create({ doc: "select 1", selection: { anchor: 0, head: 6 } });
  expect(localFormatSourceCurrent(initial, initial.update({ selection: { anchor: 0, head: 6 } }).state)).toBe(true);
  expect(localFormatSourceCurrent(initial, initial.update({ selection: { anchor: 7 } }).state)).toBe(false);
  expect(localFormatSourceCurrent(initial, initial.update({ changes: { from: 7, to: 8, insert: "2" } }).state)).toBe(false);
});

it("enforces the UTF-8 limit before opening the native formatter for either selections or documents", () => {
  const boundary = "界".repeat(Math.floor((4 * 1024 * 1024) / 3)) + "x";
  expect(localFormatRange(boundary, 0, 0)?.sql).toEqual(boundary);
  const doc = EditorState.create({ doc: boundary + "y" }).doc;
  let invalid = 0;
  const reject = () => {
    invalid++;
  };
  expect(localFormatRange(doc, 0, 0, reject)).toBeUndefined();
  expect(localFormatRange(doc, 0, doc.length, reject)).toBeUndefined();
  expect(localFormatRange(doc, doc.length - 2, doc.length, reject)?.sql).toBe("xy");
  expect(localFormatRange("x".repeat(4 * 1024 * 1024 + 1), 0, 0, reject)).toBeUndefined();
  expect(localFormatRange("a\0b", 0, 0, reject)).toBeUndefined();
  expect(invalid).toBe(4);
});
