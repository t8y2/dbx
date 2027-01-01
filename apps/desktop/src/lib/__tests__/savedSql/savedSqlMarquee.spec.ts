import { describe, expect, it } from "vitest";
import { savedSqlDragIntent, savedSqlMarqueeBounds, savedSqlMarqueeIntersects, savedSqlMarqueeScrollStep } from "@/lib/savedSql/savedSqlMarquee";

describe("SQL Library marquee", () => {
  const start = { x: 100, y: 100 };

  it("reserves deliberate right-first movement for marquee without affecting vertical, left, or folder drags", () => {
    expect(savedSqlDragIntent(start, { x: 109, y: 101 }, true)).toBe("pending");
    expect(savedSqlDragIntent(start, { x: 115, y: 104 }, true)).toBe("pending");
    expect(savedSqlDragIntent(start, { x: 116, y: 104 }, true)).toBe("marquee");
    expect(savedSqlDragIntent(start, { x: 102, y: 112 }, true)).toBe("move");
    expect(savedSqlDragIntent(start, { x: 102, y: 87 }, true)).toBe("move");
    expect(savedSqlDragIntent(start, { x: 89, y: 100 }, true)).toBe("move");
    expect(savedSqlDragIntent(start, { x: 117, y: 100 }, false)).toBe("move");
  });

  it("normalizes both drag directions, including a one-pixel-high initial box", () => {
    expect(savedSqlMarqueeBounds(start, { x: 130, y: 100 })).toEqual({ left: 100, top: 100, right: 130, bottom: 101 });
    expect(savedSqlMarqueeBounds(start, { x: 140, y: 65 })).toEqual({ left: 100, top: 65, right: 140, bottom: 100 });
    expect(savedSqlMarqueeBounds(start, { x: 75, y: 155 })).toEqual({ left: 75, top: 100, right: 100, bottom: 155 });
  });

  it("selects overlapping rows, but not adjacent rows merely touching the rectangle boundary", () => {
    const box = { left: 100, right: 140, top: 80, bottom: 150 };
    expect(savedSqlMarqueeIntersects(box, { left: 0, right: 220, top: 70, bottom: 90 })).toBe(true);
    expect(savedSqlMarqueeIntersects(box, { left: 0, right: 220, top: 150, bottom: 175 })).toBe(false);
    expect(savedSqlMarqueeIntersects(box, { left: 140, right: 220, top: 90, bottom: 120 })).toBe(false);
  });

  it("scrolls proportionally at the top and bottom edge and nowhere in the middle", () => {
    expect(savedSqlMarqueeScrollStep(100, 0, 200)).toBe(0);
    expect(savedSqlMarqueeScrollStep(12, 0, 200)).toBe(-8);
    expect(savedSqlMarqueeScrollStep(188, 0, 200)).toBe(8);
    expect(savedSqlMarqueeScrollStep(240, 0, 200)).toBe(16);
  });
});
