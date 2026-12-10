import type { FloatingRect, FloatingViewport } from "@/lib/common/floatingViewportPosition";

export const CELL_HOVER_PREVIEW_OPEN_DELAY_MS = 450;
export const CELL_HOVER_PREVIEW_CLOSE_DELAY_MS = 120;
export const CELL_HOVER_PREVIEW_MAX_LENGTH = 20_000;
export const CELL_HOVER_PREVIEW_MAX_WIDTH = 480;
export const CELL_HOVER_PREVIEW_MAX_HEIGHT = 320;
export const CELL_HOVER_PREVIEW_GAP = 4;
export const CELL_HOVER_PREVIEW_MARGIN = 8;

export interface BuildCellHoverPreviewOptions {
  column: string;
  text: string;
  isNull?: boolean;
  isPlaceholder?: boolean;
  isSourceTruncated?: boolean;
  maxLength?: number;
}

export interface CellHoverPreviewContent {
  column: string;
  text: string;
  totalLength: number;
  displayedLength: number;
  isTruncated: boolean;
  isSourceTruncated: boolean;
}

export interface CellHoverPreviewPositionOptions {
  anchor: FloatingRect;
  popoverSize: { width: number; height: number };
  viewport: FloatingViewport;
  gap?: number;
  margin?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export interface CellHoverPreviewPosition {
  left: number;
  top: number;
  placement: "bottom" | "top";
  maxWidth: number;
  maxHeight: number;
}

/**
 * Build clamped hover-preview content for a grid cell. Returns null for empty,
 * NULL, or placeholder cells so hovering empty cells stays quiet.
 */
export function buildCellHoverPreview(options: BuildCellHoverPreviewOptions): CellHoverPreviewContent | null {
  if (options.isNull || options.isPlaceholder) return null;
  if (options.text.length === 0) return null;

  const limit = Math.max(1, options.maxLength ?? CELL_HOVER_PREVIEW_MAX_LENGTH);
  const clampedByLimit = options.text.length > limit;
  const text = clampedByLimit ? options.text.slice(0, limit) : options.text;
  const isSourceTruncated = options.isSourceTruncated === true;

  return {
    column: options.column,
    text,
    totalLength: options.text.length,
    displayedLength: text.length,
    isTruncated: clampedByLimit || isSourceTruncated,
    isSourceTruncated,
  };
}

export function resolveCellHoverPreviewMaxSize(viewport: FloatingViewport, margin = CELL_HOVER_PREVIEW_MARGIN, maxWidth = CELL_HOVER_PREVIEW_MAX_WIDTH, maxHeight = CELL_HOVER_PREVIEW_MAX_HEIGHT): { maxWidth: number; maxHeight: number } {
  const usableWidth = Math.max(0, viewport.width - margin * 2);
  const usableHeight = Math.max(0, viewport.height - margin * 2);
  return {
    maxWidth: Math.min(maxWidth, usableWidth),
    maxHeight: Math.min(maxHeight, usableHeight),
  };
}

/**
 * Place the hover preview below the hovered cell when space permits, flipping
 * above near the bottom edge and shifting left near the right edge so it never
 * clips outside the viewport.
 */
export function resolveCellHoverPreviewPosition(options: CellHoverPreviewPositionOptions): CellHoverPreviewPosition {
  const gap = options.gap ?? CELL_HOVER_PREVIEW_GAP;
  const margin = options.margin ?? CELL_HOVER_PREVIEW_MARGIN;
  const { maxWidth, maxHeight } = resolveCellHoverPreviewMaxSize(options.viewport, margin, options.maxWidth, options.maxHeight);
  const width = Math.min(Math.max(0, options.popoverSize.width), maxWidth);
  const height = Math.min(Math.max(0, options.popoverSize.height), maxHeight);

  const minX = Math.min(margin, Math.max(0, options.viewport.width / 2));
  const maxX = Math.max(minX, options.viewport.width - margin - width);
  const preferredLeft = options.anchor.left;
  const rightAlignedLeft = options.anchor.right - width;
  const rawLeft = preferredLeft + width <= options.viewport.width - margin ? preferredLeft : rightAlignedLeft >= minX ? rightAlignedLeft : preferredLeft;
  const left = Math.round(Math.min(maxX, Math.max(minX, rawLeft)));

  const minY = Math.min(margin, Math.max(0, options.viewport.height / 2));
  const maxY = Math.max(minY, options.viewport.height - margin - height);
  const belowTop = options.anchor.bottom + gap;
  const aboveTop = options.anchor.top - gap - height;
  const fitsBelow = belowTop + height <= options.viewport.height - margin;
  const fitsAbove = aboveTop >= minY;
  const spaceBelow = options.viewport.height - margin - belowTop;
  const spaceAbove = options.anchor.top - gap - minY;

  let placement: "bottom" | "top";
  let rawTop: number;
  if (fitsBelow) {
    placement = "bottom";
    rawTop = belowTop;
  } else if (fitsAbove) {
    placement = "top";
    rawTop = aboveTop;
  } else if (spaceAbove > spaceBelow) {
    placement = "top";
    rawTop = aboveTop;
  } else {
    placement = "bottom";
    rawTop = belowTop;
  }
  const top = Math.round(Math.min(maxY, Math.max(minY, rawTop)));

  return { left, top, placement, maxWidth, maxHeight };
}
