// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import { flipFloatingSide, floatingArrowOffset, floatingCursorPosition, floatingSurfaceOverlapsTrigger, floatingViewportShift, visibleTriggerRect } from "@/lib/common/floatingViewportPosition";

describe("floating viewport position", () => {
  it.each([
    { cursor: { x: 400, y: 300 }, side: "right", expected: { x: 412, y: 312 } },
    { cursor: { x: 400, y: 300 }, side: "left", expected: { x: 188, y: 312 } },
    { cursor: { x: 790, y: 590 }, side: "right", expected: { x: 578, y: 538 } },
    { cursor: { x: 2, y: 2 }, side: "left", expected: { x: 14, y: 14 } },
    { cursor: { x: -30, y: -30 }, side: "left", expected: { x: 8, y: 8 } },
    { cursor: { x: 900, y: 700 }, side: "right", expected: { x: 592, y: 552 } },
  ] as const)("follows and flips around $cursor with $side preference", ({ cursor, side, expected }) => {
    expect(floatingCursorPosition(cursor, { width: 200, height: 40 }, { width: 800, height: 600 }, side)).toEqual(expected);
  });

  it("clamps when neither side has enough room, including oversized surfaces", () => {
    expect(floatingCursorPosition({ x: 150, y: 40 }, { width: 284, height: 64 }, { width: 300, height: 80 })).toEqual({ x: 8, y: 8 });
    expect(floatingCursorPosition({ x: 1, y: 1 }, { width: 200, height: 40 }, { width: 4, height: 4 })).toEqual({ x: 2, y: 2 });
  });

  it("moves a floating element inside each viewport edge", () => {
    expect(floatingViewportShift({ left: -24, right: 296, top: 40, bottom: 80 }, { width: 800, height: 600 })).toEqual({ x: 32, y: 0 });
    expect(floatingViewportShift({ left: 600, right: 840, top: 40, bottom: 80 }, { width: 800, height: 600 })).toEqual({ x: -48, y: 0 });
    expect(floatingViewportShift({ left: 40, right: 240, top: -12, bottom: 28 }, { width: 800, height: 600 })).toEqual({ x: 0, y: 20 });
    expect(floatingViewportShift({ left: 40, right: 240, top: 570, bottom: 620 }, { width: 800, height: 600 })).toEqual({ x: 0, y: -28 });
  });

  it("does not move an element that already fits", () => {
    expect(floatingViewportShift({ left: 8, right: 792, top: 8, bottom: 592 }, { width: 800, height: 600 })).toEqual({ x: 0, y: 0 });
  });

  it("keeps the arrow pointing at the trigger after shifting the floating element", () => {
    expect(floatingArrowOffset(320, 32)).toBe(128);
    expect(floatingArrowOffset(320, -48)).toBe(208);
    expect(floatingArrowOffset(40, 100)).toBe(8);
    expect(floatingArrowOffset(40, -100)).toBe(32);
  });

  it("flips a side to the opposite edge", () => {
    expect(flipFloatingSide("top")).toBe("bottom");
    expect(flipFloatingSide("bottom")).toBe("top");
    expect(flipFloatingSide("left")).toBe("right");
    expect(flipFloatingSide("right")).toBe("left");
  });

  it("detects a surface that covers its own trigger", () => {
    const trigger = { left: 100, right: 200, top: 8, bottom: 32 };
    // Clamped back down over the trigger (#15331).
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 8, bottom: 32 }, trigger)).toBe(true);
    // A partial overlap still swallows the middle of the trigger.
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 20, bottom: 44 }, trigger)).toBe(true);
    // Sitting exactly above or below the trigger is fine.
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: -16, bottom: 8 }, trigger)).toBe(false);
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 32, bottom: 56 }, trigger)).toBe(false);
    // Horizontally clear also counts as no overlap.
    expect(floatingSurfaceOverlapsTrigger({ left: 200, right: 320, top: 8, bottom: 32 }, trigger)).toBe(false);
  });

  it("accounts for trigger-facing arrow clearance when clamped against a viewport edge (#15645)", () => {
    const trigger = { left: 100, right: 200, top: 36, bottom: 60 };
    // Clamped flush against the trigger's top edge (e.g. under a 28px production strip):
    // without clearance the surface touches at y=36, but with 6px arrow clearance it overlaps.
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 8, bottom: 36 }, trigger)).toBe(false);
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 8, bottom: 36 }, trigger, "top", 6)).toBe(true);
    // Keeping a full 6px gap stays clear.
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 2, bottom: 30 }, trigger, "top", 6)).toBe(false);
    // Symmetric checks for bottom, left, and right edges.
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 60, bottom: 88 }, trigger, "bottom", 6)).toBe(true);
    expect(floatingSurfaceOverlapsTrigger({ left: 90, right: 210, top: 66, bottom: 94 }, trigger, "bottom", 6)).toBe(false);
    expect(floatingSurfaceOverlapsTrigger({ left: 40, right: 100, top: 36, bottom: 60 }, trigger, "left", 6)).toBe(true);
    expect(floatingSurfaceOverlapsTrigger({ left: 34, right: 94, top: 36, bottom: 60 }, trigger, "left", 6)).toBe(false);
    expect(floatingSurfaceOverlapsTrigger({ left: 200, right: 260, top: 36, bottom: 60 }, trigger, "right", 6)).toBe(true);
    expect(floatingSurfaceOverlapsTrigger({ left: 206, right: 266, top: 36, bottom: 60 }, trigger, "right", 6)).toBe(false);
  });
});

describe("visibleTriggerRect", () => {
  it("returns unclipped bounding rect when there are no clipping ancestors", () => {
    const parent = document.createElement("div");
    const trigger = document.createElement("button");
    parent.append(trigger);
    document.body.append(parent);

    trigger.getBoundingClientRect = () => ({ left: 50, right: 250, top: 100, bottom: 130, width: 200, height: 30 }) as DOMRect;

    expect(visibleTriggerRect(trigger)).toEqual({
      left: 50,
      right: 250,
      top: 100,
      bottom: 130,
      width: 200,
      height: 30,
    });

    parent.remove();
  });

  it("clamps right edge to clipping container when trigger is wider than the scroll container", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowX = "auto";
    const trigger = document.createElement("div");
    scroller.append(trigger);
    document.body.append(scroller);

    scroller.getBoundingClientRect = () => ({ left: 0, right: 260, top: 50, bottom: 600, width: 260, height: 550 }) as DOMRect;
    trigger.getBoundingClientRect = () => ({ left: 0, right: 580, top: 120, bottom: 148, width: 580, height: 28 }) as DOMRect;

    expect(visibleTriggerRect(trigger)).toEqual({
      left: 0,
      right: 260,
      top: 120,
      bottom: 148,
      width: 260,
      height: 28,
    });

    scroller.remove();
  });

  it("clamps left edge when trigger is scrolled out to the left", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowX = "scroll";
    const trigger = document.createElement("div");
    scroller.append(trigger);
    document.body.append(scroller);

    scroller.getBoundingClientRect = () => ({ left: 0, right: 260, top: 50, bottom: 600, width: 260, height: 550 }) as DOMRect;
    trigger.getBoundingClientRect = () => ({ left: -150, right: 200, top: 120, bottom: 148, width: 350, height: 28 }) as DOMRect;

    expect(visibleTriggerRect(trigger)).toEqual({
      left: 0,
      right: 200,
      top: 120,
      bottom: 148,
      width: 200,
      height: 28,
    });

    scroller.remove();
  });

  it("clamps top and bottom edges for vertical scroll container", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    const trigger = document.createElement("div");
    scroller.append(trigger);
    document.body.append(scroller);

    scroller.getBoundingClientRect = () => ({ left: 0, right: 300, top: 100, bottom: 400, width: 300, height: 300 }) as DOMRect;
    trigger.getBoundingClientRect = () => ({ left: 10, right: 200, top: 80, bottom: 140, width: 190, height: 60 }) as DOMRect;

    expect(visibleTriggerRect(trigger)).toEqual({
      left: 10,
      right: 200,
      top: 100,
      bottom: 140,
      width: 190,
      height: 40,
    });

    scroller.remove();
  });

  it("computes intersection across nested clipping ancestors", () => {
    const outer = document.createElement("div");
    outer.style.overflow = "hidden";
    const inner = document.createElement("div");
    inner.style.overflowX = "auto";
    const trigger = document.createElement("div");

    inner.append(trigger);
    outer.append(inner);
    document.body.append(outer);

    outer.getBoundingClientRect = () => ({ left: 20, right: 280, top: 40, bottom: 500, width: 260, height: 460 }) as DOMRect;
    inner.getBoundingClientRect = () => ({ left: 0, right: 350, top: 40, bottom: 500, width: 350, height: 460 }) as DOMRect;
    trigger.getBoundingClientRect = () => ({ left: 0, right: 600, top: 100, bottom: 130, width: 600, height: 30 }) as DOMRect;

    expect(visibleTriggerRect(trigger)).toEqual({
      left: 20,
      right: 280,
      top: 100,
      bottom: 130,
      width: 260,
      height: 30,
    });

    outer.remove();
  });
});
