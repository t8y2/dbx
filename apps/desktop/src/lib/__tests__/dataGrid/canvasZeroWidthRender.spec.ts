// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { drawCanvasDataGrid, type CanvasDataGridRow } from "@/lib/dataGrid/canvasDataGridRenderer";

function createCanvasHarness() {
  const fillTextCalls: Array<{ text: string; font: string; fillStyle: string }> = [];
  const roundRectCalls: Array<{ x: number; y: number; w: number; h: number; r: number }> = [];
  const state = {
    font: "13px sans-serif",
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    textAlign: "left" as CanvasTextAlign,
    textBaseline: "middle" as CanvasTextBaseline,
    globalAlpha: 1,
    imageSmoothingEnabled: true,
  };
  const ctx = new Proxy(
    {
      ...state,
      fillText(text: string) {
        fillTextCalls.push({ text, font: ctx.font, fillStyle: String(ctx.fillStyle) });
      },
      roundRect(x: number, y: number, w: number, h: number, r: number) {
        roundRectCalls.push({ x, y, w, h, r });
      },
      measureText(text: string) {
        return { width: text.length * 7, actualBoundingBoxAscent: 10 };
      },
    },
    {
      get(target, prop) {
        return Reflect.get(target, prop) ?? (() => {});
      },
    },
  );
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const scroller = document.createElement("div");
  return { canvas, scroller, fillTextCalls, roundRectCalls };
}

function makeRows(): CanvasDataGridRow[] {
  return [
    { id: 1, displayIndex: 0, data: ["hello\u200Bworld", "\uFEFFabc", null], isNew: false, isDeleted: false, isDirtyCol: [false, false, false], status: "clean" },
    { id: 2, displayIndex: 1, data: ["normal text", "soft\u00ADhyphen", "bidi\u202Eend"], isNew: false, isDeleted: true, isDirtyCol: [false, false, false], status: "deleted" },
  ];
}

describe("canvasDataGridRenderer zero-width visualization", () => {
  it("renders raw text without zero-width badges when showZeroWidthChars is false", () => {
    const { canvas, scroller, fillTextCalls, roundRectCalls } = createCanvasHarness();
    const rows = makeRows();

    drawCanvasDataGrid({
      canvas,
      scroller,
      width: 600,
      height: 120,
      isDark: false,
      rowCount: rows.length,
      rowAt: (index) => rows[index],
      renderedColumnWidths: [180, 180, 180],
      visibleColumnIndexes: [0, 1, 2],
      rowNumberWidth: 40,
      hoverCell: null,
      isScrolling: false,
      editingCell: null,
      searchMatchKeys: new Set(),
      currentSearchMatch: null,
      formatCell: (value) => (value === null ? "NULL" : String(value)),
      isRowActive: () => false,
      rowCellsUseSelectionVisual: () => false,
      cellIsSelected: () => false,
      cellCanHover: () => true,
      infiniteScrollEnabled: false,
      pageOffset: 0,
      flatteningMultiLineEnabled: false,
      showZeroWidthChars: false,
    });

    const texts = fillTextCalls.map((call) => call.text);
    expect(texts).toContain("hello\u200Bworld");
    expect(texts).not.toContain("U+200B");
    expect(texts).not.toContain("U+FEFF");
    expect(roundRectCalls).toHaveLength(0);
  });

  it("draws styled rounded badges for zero-width chars while preserving normal and NULL cells", () => {
    const { canvas, scroller, fillTextCalls, roundRectCalls } = createCanvasHarness();
    const rows = makeRows();

    drawCanvasDataGrid({
      canvas,
      scroller,
      width: 700,
      height: 120,
      isDark: false,
      rowCount: rows.length,
      rowAt: (index) => rows[index],
      renderedColumnWidths: [200, 200, 200],
      visibleColumnIndexes: [0, 1, 2],
      rowNumberWidth: 40,
      hoverCell: null,
      isScrolling: false,
      editingCell: null,
      searchMatchKeys: new Set(),
      currentSearchMatch: null,
      formatCell: (value) => (value === null ? "NULL" : String(value)),
      isRowActive: () => false,
      rowCellsUseSelectionVisual: () => false,
      cellIsSelected: () => false,
      cellCanHover: () => true,
      infiniteScrollEnabled: false,
      pageOffset: 0,
      flatteningMultiLineEnabled: false,
      showZeroWidthChars: true,
    });

    const texts = fillTextCalls.map((call) => call.text);
    expect(texts).toContain("hello");
    expect(texts).toContain("U+200B");
    expect(texts).toContain("world");
    expect(texts).toContain("U+FEFF");
    expect(texts).toContain("abc");
    expect(texts).toContain("NULL");
    expect(texts).toContain("normal text");
    expect(texts).toContain("U+00AD");
    expect(texts).toContain("U+202E");
    expect(roundRectCalls.length).toBe(4);
  });

  it("truncates long cells with zero-width badges cleanly using ellipsis when column width is tight", () => {
    const { canvas, scroller, fillTextCalls } = createCanvasHarness();
    const rows: CanvasDataGridRow[] = [{ id: 1, displayIndex: 0, data: ["very_long_prefix\u200Bvery_long_suffix"], isNew: false, isDeleted: false, isDirtyCol: [false], status: "clean" }];

    drawCanvasDataGrid({
      canvas,
      scroller,
      width: 300,
      height: 80,
      isDark: true,
      rowCount: 1,
      rowAt: (index) => rows[index],
      renderedColumnWidths: [100],
      visibleColumnIndexes: [0],
      rowNumberWidth: 40,
      hoverCell: null,
      isScrolling: false,
      editingCell: null,
      searchMatchKeys: new Set(),
      currentSearchMatch: null,
      formatCell: (value) => String(value ?? ""),
      isRowActive: () => false,
      rowCellsUseSelectionVisual: () => false,
      cellIsSelected: () => false,
      cellCanHover: () => true,
      infiniteScrollEnabled: false,
      pageOffset: 0,
      flatteningMultiLineEnabled: false,
      showZeroWidthChars: true,
    });

    const texts = fillTextCalls.map((call) => call.text);
    expect(texts).toContain("...");
    expect(texts).not.toContain("very_long_suffix");
  });
});
