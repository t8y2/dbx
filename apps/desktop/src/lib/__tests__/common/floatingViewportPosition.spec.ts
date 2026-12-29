import { describe, expect, it } from "vitest";
import { resolveFloatingTooltipPosition, snapToPhysicalPixel } from "@/lib/common/floatingViewportPosition";

describe("snapToPhysicalPixel", () => {
  it("snaps fractional coordinates to integer pixels on 1x displays", () => {
    expect(snapToPhysicalPixel(287.5, 1)).toBe(288);
    expect(snapToPhysicalPixel(100.4, 1)).toBe(100);
    expect(snapToPhysicalPixel(100.5, 2)).toBe(100.5);
    expect(snapToPhysicalPixel(100.3, 2)).toBe(100.5);
  });
});

describe("resolveFloatingTooltipPosition", () => {
  it("resolves integer top-left coordinates without CSS percentage transforms for odd-width tooltips on 1x displays", () => {
    const pos = resolveFloatingTooltipPosition({ x: 400, y: 120 }, { width: 225, height: 63 }, "bottom", { width: 1920, height: 1080 }, { pixelRatio: 1 });

    expect(Number.isInteger(pos.left)).toBe(true);
    expect(Number.isInteger(pos.top)).toBe(true);
    expect(Number.isInteger(pos.arrowOffset)).toBe(true);
    expect(pos.left).toBe(288);
    expect(pos.top).toBe(120);
    expect(pos.surfaceRect.left).toBe(288);
    expect(pos.surfaceRect.right).toBe(513);
  });

  it("clamps into viewport margins and shifts the arrow offset accordingly", () => {
    const pos = resolveFloatingTooltipPosition({ x: 30, y: 120 }, { width: 225, height: 63 }, "bottom", { width: 1920, height: 1080 }, { pixelRatio: 1 });

    expect(pos.left).toBe(8);
    expect(pos.top).toBe(120);
    expect(pos.shift.x).toBeGreaterThan(0);
    expect(pos.arrowOffset).toBe(22);
  });

  it("handles top, left, and right placements cleanly on 1x and 2x displays", () => {
    const topPos = resolveFloatingTooltipPosition({ x: 300, y: 200 }, { width: 151, height: 41 }, "top", { width: 1280, height: 720 }, { pixelRatio: 1 });
    expect(topPos.left).toBe(225);
    expect(topPos.top).toBe(159);

    const rightPos = resolveFloatingTooltipPosition({ x: 200, y: 300 }, { width: 151, height: 41 }, "right", { width: 1280, height: 720 }, { pixelRatio: 1 });
    expect(rightPos.left).toBe(200);
    expect(rightPos.top).toBe(280);

    const leftPos = resolveFloatingTooltipPosition({ x: 500, y: 300 }, { width: 151, height: 41 }, "left", { width: 1280, height: 720 }, { pixelRatio: 2 });
    expect(leftPos.left).toBe(349);
    expect(leftPos.top).toBe(279.5);
  });
});
