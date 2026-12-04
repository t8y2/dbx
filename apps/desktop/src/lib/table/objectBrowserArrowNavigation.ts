import type { ObjectBrowserViewMode } from "@/types/database";

/** Return null for an unrelated key or origin, and the current index at an edge. */
export function resolveObjectBrowserArrowIndex(options: { rowCount: number; currentIndex: number; key: string; viewMode: ObjectBrowserViewMode; gridColumns?: number; canFocus: (index: number) => boolean }): number | null {
  const { rowCount, currentIndex, key, viewMode, gridColumns = 1, canFocus } = options;
  const vertical = key === "ArrowUp" || key === "ArrowDown";
  const horizontal = viewMode !== "list" && (key === "ArrowLeft" || key === "ArrowRight");
  if ((!vertical && !horizontal) || currentIndex < 0 || currentIndex >= rowCount || !canFocus(currentIndex)) return null;

  const columns = viewMode === "list" ? 1 : Math.max(1, gridColumns);
  const stride = vertical ? columns : 1;
  const step = key === "ArrowUp" || key === "ArrowLeft" ? -stride : stride;
  const rowStart = Math.floor(currentIndex / columns) * columns;
  const start = horizontal ? rowStart : 0;
  const end = horizontal ? Math.min(rowStart + columns, rowCount) : rowCount;
  for (let index = currentIndex + step; index >= start && index < end; index += step) {
    if (canFocus(index)) return index;
  }
  return currentIndex;
}

/**
 * Compute the minimal scrollTop needed to bring `itemIndex` into the visible
 * viewport of a virtualized list or grid. Returns `null` when already visible.
 */
export function computeNearestVirtualScrollTop(options: { itemIndex: number; totalItems: number; itemHeight: number; columns?: number; viewportHeight: number; currentScrollTop: number }): number | null {
  const { itemIndex, totalItems, itemHeight, columns = 1, viewportHeight, currentScrollTop } = options;
  if (totalItems <= 0 || itemIndex < 0 || itemIndex >= totalItems || itemHeight <= 0 || viewportHeight <= 0) {
    return null;
  }
  const cols = Math.max(1, Math.floor(columns));
  const visualRow = Math.floor(itemIndex / cols);
  const rowTop = visualRow * itemHeight;
  const rowBottom = rowTop + itemHeight;
  if (rowTop < currentScrollTop) return rowTop;
  if (rowBottom > currentScrollTop + viewportHeight) return Math.max(0, rowBottom - viewportHeight);
  return null;
}
