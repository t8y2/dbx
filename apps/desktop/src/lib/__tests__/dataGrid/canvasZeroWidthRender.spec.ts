// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { drawCanvasDataGrid, type DrawCanvasDataGridOptions } from "@/lib/dataGrid/canvasDataGridRenderer";

it("零宽标记不改变同格文字、相邻单元格及复用画布的绘制状态", () => {
  const canvas = document.createElement("canvas");
  const calls: { text: string; color: string; font: string; align: string }[] = [];
  const state = { fillStyle: "", font: "", textAlign: "", textBaseline: "" };
  const stack: (typeof state)[] = [];
  const noop = () => {};
  const ctx = {
    ...state,
    save() {
      stack.push({ fillStyle: this.fillStyle, font: this.font, textAlign: this.textAlign, textBaseline: this.textBaseline });
    },
    restore() {
      Object.assign(this, stack.pop());
    },
    measureText: (text: string) => ({ width: text.length * 7, actualBoundingBoxAscent: 10 }),
    fillText(text: string) {
      calls.push({ text, color: this.fillStyle, font: this.font, align: this.textAlign });
    },
    setTransform: noop,
    clearRect: noop,
    fillRect: noop,
    beginPath: noop,
    rect: noop,
    clip: noop,
    moveTo: noop,
    lineTo: noop,
    stroke: noop,
  };
  vi.spyOn(canvas, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const rows = [
    ["左\u200B右", "U+200B"],
    ["相邻行", "普通"],
  ];
  const options: DrawCanvasDataGridOptions = {
    canvas,
    scroller: document.createElement("div"),
    width: 340,
    height: 52,
    isDark: true,
    rowCount: rows.length,
    rowAt: (index) => ({ id: index, displayIndex: index, data: rows[index]!, isNew: false, isDeleted: false, isDirtyCol: [], status: "clean" }),
    renderedColumnWidths: [150, 150],
    visibleColumnIndexes: [0, 1],
    rowNumberWidth: 40,
    hoverCell: null,
    isScrolling: false,
    editingCell: null,
    searchMatchKeys: new Set(),
    currentSearchMatch: null,
    formatCell: String,
    isRowActive: () => false,
    rowCellsUseSelectionVisual: () => false,
    cellIsSelected: () => false,
    cellCanHover: () => false,
    infiniteScrollEnabled: false,
    pageOffset: 0,
    flatteningMultiLineEnabled: false,
  };
  function draw(overrides: Partial<DrawCanvasDataGridOptions>) {
    calls.length = 0;
    drawCanvasDataGrid({ ...options, ...overrides });
    expect(stack).toHaveLength(0);
    return calls.filter(({ text }) => text && !/^\d+$/.test(text));
  }

  const original = draw({});
  expect(original.map(({ text }) => text)).toEqual(["左\u200B右", "U+200B", "相邻行", "普通"]);
  const marked = draw({ showZeroWidthChars: true });
  expect(marked.map(({ text }) => text)).toEqual(["左", "U+200B", "右", "U+200B", "相邻行", "普通"]);
  expect(marked[1]!.color).not.toBe(original[0]!.color);
  expect(marked[0]).toEqual({ ...original[0], text: "左" });
  expect(marked[2]).toEqual({ ...original[0], text: "右" });
  expect(marked.slice(3)).toEqual(original.slice(1));
  const right = draw({ showZeroWidthChars: true, columnAligns: ["right", "left"] });
  expect(right.slice(0, 3).map(({ text, align }) => [text, align])).toEqual([
    ["右", "right"],
    ["U+200B", "right"],
    ["左", "right"],
  ]);
  expect(right[3]).toEqual(original[1]);
  const narrow = draw({ showZeroWidthChars: true, renderedColumnWidths: [70, 150] });
  expect(narrow.slice(0, 2).map(({ text }) => text)).toEqual(["左", "..."]);
  expect(draw({ showZeroWidthChars: true, virtualScrollTop: 26, isScrolling: true })).toEqual(original.slice(2));
  expect(draw({ showZeroWidthChars: true, editingCell: { rowId: 0, col: 0 } })).toEqual(original.slice(1));
  expect(draw({})).toEqual(original);
});
