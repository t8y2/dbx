import { describe, expect, it } from "vitest";
import { buildCellHoverPreview, CELL_HOVER_PREVIEW_MAX_HEIGHT, CELL_HOVER_PREVIEW_MAX_LENGTH, CELL_HOVER_PREVIEW_MAX_WIDTH, resolveCellHoverPreviewPosition } from "@/lib/dataGrid/cellHoverPreview";

describe("buildCellHoverPreview", () => {
  it("returns null for NULL, empty string, and placeholder cells", () => {
    expect(buildCellHoverPreview({ column: "note", text: "NULL", isNull: true })).toBeNull();
    expect(buildCellHoverPreview({ column: "note", text: "" })).toBeNull();
    expect(buildCellHoverPreview({ column: "note", text: "DEFAULT", isPlaceholder: true })).toBeNull();
  });

  it("preserves full multiline and whitespace-only values without truncation", () => {
    const multiline = "line 1\nline 2\nline 3";
    expect(buildCellHoverPreview({ column: "payload", text: multiline })).toEqual({
      column: "payload",
      text: multiline,
      totalLength: multiline.length,
      displayedLength: multiline.length,
      isTruncated: false,
      isSourceTruncated: false,
    });

    const spaces = "   ";
    expect(buildCellHoverPreview({ column: "pad", text: spaces })?.text).toBe(spaces);
  });

  it("clamps oversized values to the preview max length and marks them truncated", () => {
    const huge = "x".repeat(CELL_HOVER_PREVIEW_MAX_LENGTH + 500);
    const result = buildCellHoverPreview({ column: "body", text: huge });
    expect(result).not.toBeNull();
    expect(result!.text.length).toBe(CELL_HOVER_PREVIEW_MAX_LENGTH);
    expect(result!.displayedLength).toBe(CELL_HOVER_PREVIEW_MAX_LENGTH);
    expect(result!.totalLength).toBe(huge.length);
    expect(result!.isTruncated).toBe(true);
    expect(result!.isSourceTruncated).toBe(false);
  });

  it("propagates source truncation for backend-truncated large values", () => {
    const result = buildCellHoverPreview({ column: "blob_text", text: "preview...", isSourceTruncated: true });
    expect(result).toEqual({
      column: "blob_text",
      text: "preview...",
      totalLength: 10,
      displayedLength: 10,
      isTruncated: true,
      isSourceTruncated: true,
    });
  });
});

describe("resolveCellHoverPreviewPosition", () => {
  it("places the popover below and left-aligned with the cell when space fits", () => {
    const pos = resolveCellHoverPreviewPosition({
      anchor: { left: 120, right: 260, top: 100, bottom: 130 },
      popoverSize: { width: 320, height: 180 },
      viewport: { width: 1280, height: 800 },
    });
    expect(pos).toEqual({
      left: 120,
      top: 134,
      placement: "bottom",
      maxWidth: CELL_HOVER_PREVIEW_MAX_WIDTH,
      maxHeight: CELL_HOVER_PREVIEW_MAX_HEIGHT,
    });
  });

  it("flips above the cell near the bottom edge of the viewport", () => {
    const pos = resolveCellHoverPreviewPosition({
      anchor: { left: 100, right: 260, top: 700, bottom: 730 },
      popoverSize: { width: 300, height: 180 },
      viewport: { width: 1280, height: 760 },
    });
    expect(pos.placement).toBe("top");
    expect(pos.top).toBe(516);
    expect(pos.left).toBe(100);
  });

  it("shifts left to align with the cell right edge near the right viewport edge", () => {
    const pos = resolveCellHoverPreviewPosition({
      anchor: { left: 1080, right: 1240, top: 100, bottom: 130 },
      popoverSize: { width: 400, height: 150 },
      viewport: { width: 1280, height: 800 },
    });
    expect(pos.left).toBe(840);
    expect(pos.left + 400).toBeLessThanOrEqual(1272);
    expect(pos.placement).toBe("bottom");
  });

  it("clamps size and coordinates safely inside small viewports", () => {
    const pos = resolveCellHoverPreviewPosition({
      anchor: { left: 260, right: 290, top: 170, bottom: 196 },
      popoverSize: { width: 480, height: 320 },
      viewport: { width: 300, height: 220 },
    });
    expect(pos.maxWidth).toBe(284);
    expect(pos.maxHeight).toBe(204);
    expect(pos.left).toBe(8);
    expect(pos.top).toBe(8);
  });
});
