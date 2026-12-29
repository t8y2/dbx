import { strict as assert } from "node:assert";
import { test } from "vitest";
import { DATA_GRID_CELL_DISPLAY_MAX_LENGTH, clipboardCellValue, displayCellValue, gridCellDisplayValue, limitDataGridCellDisplay, SQLSERVER_DATA_GRID_CELL_DISPLAY_MAX_LENGTH } from "../../apps/desktop/src/lib/dataGrid/cellValue.ts";
import { cellDetailEditorText } from "../../apps/desktop/src/lib/dataGrid/cellDetailPresentation.ts";
import { splitZeroWidthText, zeroWidthMeasureText } from "../../apps/desktop/src/lib/dataGrid/zeroWidthChars.ts";

test("零宽字符与空白字符独立显示，首行 BOM、复制和编辑保持原值", () => {
  const raw = "\uFEFF\r\nA \t\u200D\u2060B";
  assert.equal(gridCellDisplayValue(raw, false, false), "A \t\u200D\u2060B");
  assert.equal(gridCellDisplayValue(raw, false, false, true), "\uFEFF");
  const display = gridCellDisplayValue(raw, true, true, true);
  assert.equal(zeroWidthMeasureText(display), "[U+FEFF]¶A·→[U+200D][U+2060]B");
  assert.equal(
    splitZeroWidthText(display)
      ?.map((part) => part.raw)
      .join(""),
    display,
  );
  assert.equal(splitZeroWidthText("普通文字\t [U+200B] 👋"), null);
  assert.equal(clipboardCellValue(raw), raw);
  assert.equal(cellDetailEditorText(raw), raw);
});

test("displayCellValue returns NULL for null", () => {
  assert.equal(displayCellValue(null), "NULL");
});

test("displayCellValue returns string representation for booleans", () => {
  assert.equal(displayCellValue(true), "true");
  assert.equal(displayCellValue(false), "false");
});

test("displayCellValue returns String for numbers", () => {
  assert.equal(displayCellValue(42), "42");
  assert.equal(displayCellValue(-3.14), "-3.14");
  assert.equal(displayCellValue(0), "0");
});

test("displayCellValue returns String for strings", () => {
  assert.equal(displayCellValue("hello"), "hello");
  assert.equal(displayCellValue(""), "");
});

test("displayCellValue does not truncate long strings", () => {
  const long = "a".repeat(1000);
  assert.equal(displayCellValue(long), long);
});

test("limitDataGridCellDisplay preserves bounded SQL Server varchar values", () => {
  const value = "a".repeat(500);
  assert.equal(limitDataGridCellDisplay(value, SQLSERVER_DATA_GRID_CELL_DISPLAY_MAX_LENGTH), value);
});

test("limitDataGridCellDisplay marks oversized LOB previews as truncated", () => {
  const value = "a".repeat(DATA_GRID_CELL_DISPLAY_MAX_LENGTH + 1);
  assert.equal(limitDataGridCellDisplay(value), `${"a".repeat(DATA_GRID_CELL_DISPLAY_MAX_LENGTH)}...`);
});

test("limitDataGridCellDisplay preserves the default grid rendering limit", () => {
  const value = "a".repeat(500);
  assert.equal(limitDataGridCellDisplay(value), `${"a".repeat(DATA_GRID_CELL_DISPLAY_MAX_LENGTH)}...`);
});

test("displayCellValue serializes JSON strings containing complex nested objects", () => {
  const payload = '{"metadata":{"version":"2.1.0","tags":["alpha","beta"],"flags":{"enabled":true,"nested":{"depth":3,"items":[{"id":1,"label":"a"},{"id":2,"label":"b"}]}}},"data":{"records":[{"key":"k-001","value":42},{"key":"k-002","value":-999}],"summary":{"total":3,"valid":2}}}';
  assert.equal(displayCellValue(payload), payload);
});

test("displayCellValue handles strings with unicode and special characters", () => {
  const unicodeStr = "你好世界 🚀🎉 <div>test</div> Line1\nLine2\tTabbed";
  assert.equal(displayCellValue(unicodeStr), unicodeStr);
});

test("displayCellValue handles large integer and scientific notation as strings", () => {
  const bigIntStr = "9007199254740991";
  const sciStr = "1e-10";
  assert.equal(displayCellValue(bigIntStr), bigIntStr);
  assert.equal(displayCellValue(sciStr), sciStr);
});

test("displayCellValue handles empty JSON-like strings without alteration", () => {
  assert.equal(displayCellValue("{}"), "{}");
  assert.equal(displayCellValue("[]"), "[]");
  assert.equal(displayCellValue('{"key":"value"}'), '{"key":"value"}');
  assert.equal(displayCellValue("[1,2,3]"), "[1,2,3]");
});
