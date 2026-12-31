import { expect, it } from "vitest";
import { COLUMN_WIDTH_DENSITY_PRESETS, calculateDataGridColumnWidth } from "../dataGridColumnWidth";
import { resolveCanvasCellTextLayout } from "../canvasDataGridRenderer";
import { calculateTransposeRecordWidth } from "../dataGridTranspose";
it("keeps the same narrow margins for canvas text, action reservations and overflow detection", () => {
  const cellInset = COLUMN_WIDTH_DENSITY_PRESETS.compact.cellPadding / 2;
  expect(cellInset).toBe(4);
  const opts = { cellInset, drawX: 100, colWidth: 80, dpr: 1 };
  expect(resolveCanvasCellTextLayout({ ...opts, isRightAlign: false })).toEqual({ textAnchorX: 104, maxWidth: 72 });
  expect(resolveCanvasCellTextLayout({ ...opts, isRightAlign: true, reservedWidth: 20 })).toEqual({ textAnchorX: 156, maxWidth: 52 });
  expect(resolveCanvasCellTextLayout({ ...opts, isRightAlign: true, reservedWidth: 90 }).maxWidth).toBe(0);
});
it("fits compact columns to sampled data including full-width text without unbounded growth", () => {
  const width = (s: string) => calculateDataGridColumnWidth({ density: "compact", columnName: "a", sampleValues: [s] });
  expect(width("1234567890")).toBeGreaterThan(width("x"));
  expect(width("表".repeat(10))).toBeGreaterThan(width("1234567890"));
  expect(width("x".repeat(400))).toBe(width("x".repeat(20)));
  expect(calculateTransposeRecordWidth(["表".repeat(16)], "compact")).toBeGreaterThan(calculateTransposeRecordWidth(["x".repeat(16)], "compact"));
});
