import { describe, expect, it } from "vitest";
import { computeNearestVirtualScrollTop, resolveObjectBrowserArrowIndex } from "@/lib/table/objectBrowserArrowNavigation";

describe("resolveObjectBrowserArrowIndex", () => {
  const canFocus = (index: number) => index !== 1 && index !== 4;

  it("navigates eligible rows vertically and stops at bounds in list mode", () => {
    const options = { rowCount: 6, currentIndex: 0, viewMode: "list" as const, canFocus };
    expect(resolveObjectBrowserArrowIndex({ ...options, key: "ArrowDown" })).toBe(2);
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 2, key: "ArrowUp" })).toBe(0);
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 5, key: "ArrowDown" })).toBe(5);
    expect(resolveObjectBrowserArrowIndex({ ...options, key: "ArrowLeft" })).toBeNull();
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 1, key: "ArrowDown" })).toBeNull();
    expect(resolveObjectBrowserArrowIndex({ ...options, rowCount: 0, key: "ArrowDown" })).toBeNull();
  });

  it.each(["grid", "compact"] as const)("stays in the current row or column in %s mode", (viewMode) => {
    // [0, x, 2], [3, x, 5], [6, 7]
    const options = { rowCount: 8, currentIndex: 0, viewMode, canFocus, gridColumns: 3 };
    expect(resolveObjectBrowserArrowIndex({ ...options, key: "ArrowRight" })).toBe(2);
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 2, key: "ArrowRight" })).toBe(2);
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 3, key: "ArrowLeft" })).toBe(3);
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 6, key: "ArrowUp" })).toBe(3);
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 7, key: "ArrowUp" })).toBe(7);
    expect(resolveObjectBrowserArrowIndex({ ...options, currentIndex: 5, key: "ArrowDown" })).toBe(5);
  });

  it("skips non-table cards in the same column", () => {
    expect(
      resolveObjectBrowserArrowIndex({
        rowCount: 7,
        currentIndex: 0,
        viewMode: "grid",
        gridColumns: 3,
        key: "ArrowDown",
        canFocus: (index) => index !== 3,
      }),
    ).toBe(6);
  });
});

describe("computeNearestVirtualScrollTop", () => {
  it("scrolls only when the target row is outside the visible viewport", () => {
    expect(computeNearestVirtualScrollTop({ itemIndex: 2, totalItems: 20, itemHeight: 34, viewportHeight: 170, currentScrollTop: 0 })).toBeNull();
    expect(computeNearestVirtualScrollTop({ itemIndex: 6, totalItems: 20, itemHeight: 34, viewportHeight: 170, currentScrollTop: 0 })).toBe(68);
    expect(computeNearestVirtualScrollTop({ itemIndex: 1, totalItems: 20, itemHeight: 34, viewportHeight: 170, currentScrollTop: 102 })).toBe(34);
    // 2D grid: index 7 in 3 cols -> visualRow 2 -> top 200, bottom 300
    expect(computeNearestVirtualScrollTop({ itemIndex: 7, totalItems: 10, itemHeight: 100, columns: 3, viewportHeight: 200, currentScrollTop: 0 })).toBe(100);
  });
});
