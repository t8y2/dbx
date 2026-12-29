export interface FloatingRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface FloatingViewport {
  width: number;
  height: number;
}

export type FloatingSide = "top" | "right" | "bottom" | "left";

/** The opposite edge, used when the preferred side cannot fit in the viewport. */
export function flipFloatingSide(side: FloatingSide): FloatingSide {
  switch (side) {
    case "top":
      return "bottom";
    case "bottom":
      return "top";
    case "left":
      return "right";
    case "right":
      return "left";
    default:
      return "top";
  }
}

/**
 * Whether a floating surface covers its own trigger. Clamping a surface that
 * overflows a viewport edge can push it back on top of the trigger, where it
 * swallows the click the user aimed at the trigger (#15331: a tooltip above a
 * result-set tab in the fullscreen result pane covered the tab). When `side`
 * and `clearance` are supplied, the edge facing the trigger is expanded by
 * `clearance` so a clamped tooltip's arrow cannot protrude onto the trigger.
 */
export function floatingSurfaceOverlapsTrigger(surface: FloatingRect, trigger: FloatingRect, side?: FloatingSide, clearance = 0): boolean {
  const left = surface.left - (side === "right" ? clearance : 0);
  const right = surface.right + (side === "left" ? clearance : 0);
  const top = surface.top - (side === "bottom" ? clearance : 0);
  const bottom = surface.bottom + (side === "top" ? clearance : 0);
  return left < trigger.right && right > trigger.left && top < trigger.bottom && bottom > trigger.top;
}

/** Place a cursor-following surface, flipping each axis before clamping to the viewport. */
export function floatingCursorPosition(cursor: { x: number; y: number }, size: { width: number; height: number }, viewport: FloatingViewport, preferredSide: "left" | "right" = "right", gap = 12, margin = 8): { x: number; y: number } {
  function axis(pointer: number, length: number, extent: number, before: boolean) {
    const inset = Math.min(margin, Math.max(0, extent / 2));
    const maximum = Math.max(inset, extent - inset - length);
    const preferred = before ? pointer - gap - length : pointer + gap;
    const alternative = before ? pointer + gap : pointer - gap - length;
    const fits = (value: number) => value >= inset && value + length <= extent - inset;
    const position = fits(preferred) ? preferred : fits(alternative) ? alternative : preferred;
    return Math.min(maximum, Math.max(inset, position));
  }
  return {
    x: axis(cursor.x, size.width, viewport.width, preferredSide === "left"),
    y: axis(cursor.y, size.height, viewport.height, false),
  };
}

export function floatingViewportShift(rect: FloatingRect, viewport: FloatingViewport, margin = 8): { x: number; y: number } {
  let x = 0;
  let y = 0;

  if (rect.left < margin) x = margin - rect.left;
  else if (rect.right > viewport.width - margin) x = viewport.width - margin - rect.right;

  if (rect.top < margin) y = margin - rect.top;
  else if (rect.bottom > viewport.height - margin) y = viewport.height - margin - rect.bottom;

  return { x, y };
}

export function floatingArrowOffset(length: number, shift: number, padding = 8): number {
  const maximum = Math.max(padding, length - padding);
  return Math.min(Math.max(padding, length / 2 - shift), maximum);
}

export function snapToPhysicalPixel(value: number, pixelRatio = 1): number {
  const dpr = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  return Math.round(value * dpr) / dpr;
}

export interface ResolvedTooltipPosition {
  left: number;
  top: number;
  arrowOffset: number;
  shift: { x: number; y: number };
  surfaceRect: FloatingRect;
}

/**
 * Resolves exact top-left pixel coordinates for a tooltip without relying on CSS
 * percentage transforms (`translateX(-50%)` / `translateY(-50%)`). On 1x displays
 * (e.g. 1080p external monitors on macOS WebKit), percentage transforms on odd-width
 * surfaces land on half-pixel boundaries and blur text.
 */
export function resolveFloatingTooltipPosition(anchor: { x: number; y: number }, size: { width: number; height: number }, side: FloatingSide, viewport: FloatingViewport, options: { margin?: number; pixelRatio?: number; arrowPadding?: number } = {}): ResolvedTooltipPosition {
  const margin = options.margin ?? 8;
  const pixelRatio = options.pixelRatio ?? 1;
  const arrowPadding = options.arrowPadding ?? 8;

  let rawLeft = anchor.x - size.width / 2;
  let rawTop = anchor.y - size.height;
  switch (side) {
    case "bottom":
      rawLeft = anchor.x - size.width / 2;
      rawTop = anchor.y;
      break;
    case "left":
      rawLeft = anchor.x - size.width;
      rawTop = anchor.y - size.height / 2;
      break;
    case "right":
      rawLeft = anchor.x;
      rawTop = anchor.y - size.height / 2;
      break;
    case "top":
    default:
      rawLeft = anchor.x - size.width / 2;
      rawTop = anchor.y - size.height;
      break;
  }

  const rawRect: FloatingRect = {
    left: rawLeft,
    right: rawLeft + size.width,
    top: rawTop,
    bottom: rawTop + size.height,
  };
  const shift = floatingViewportShift(rawRect, viewport, margin);
  const left = snapToPhysicalPixel(rawLeft + shift.x, pixelRatio);
  const top = snapToPhysicalPixel(rawTop + shift.y, pixelRatio);
  const effectiveShiftX = left - rawLeft;
  const effectiveShiftY = top - rawTop;
  const arrowOffset = snapToPhysicalPixel(side === "left" || side === "right" ? floatingArrowOffset(size.height, effectiveShiftY, arrowPadding) : floatingArrowOffset(size.width, effectiveShiftX, arrowPadding), pixelRatio);

  return {
    left,
    top,
    arrowOffset,
    shift,
    surfaceRect: {
      left,
      right: left + size.width,
      top,
      bottom: top + size.height,
    },
  };
}

function isClippingOverflow(overflow: string): boolean {
  return overflow === "auto" || overflow === "scroll" || overflow === "hidden" || overflow === "clip";
}

/**
 * Computes the visible intersection rectangle of a trigger element within all of
 * its clipping ancestor containers (overflow: auto | scroll | hidden | clip).
 * If the element is not clipped by any ancestor, returns its bounding client rect.
 */
export function visibleTriggerRect(el: HTMLElement): FloatingRect & { width: number; height: number } {
  const rect = el.getBoundingClientRect();
  let left = rect.left;
  let right = rect.right;
  let top = rect.top;
  let bottom = rect.bottom;

  if (typeof window === "undefined") {
    return {
      left,
      right,
      top,
      bottom,
      width: right - left,
      height: bottom - top,
    };
  }

  let parent: Element | null = el.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = window.getComputedStyle(parent);
    const overflowX = style.overflowX || style.overflow;
    const overflowY = style.overflowY || style.overflow;
    const clipsX = isClippingOverflow(overflowX);
    const clipsY = isClippingOverflow(overflowY);

    if (clipsX || clipsY) {
      const parentRect = parent.getBoundingClientRect();
      if (clipsX) {
        left = Math.max(left, parentRect.left);
        right = Math.min(right, parentRect.right);
      }
      if (clipsY) {
        top = Math.max(top, parentRect.top);
        bottom = Math.min(bottom, parentRect.bottom);
      }
    }
    parent = parent.parentElement;
  }

  if (left > right) {
    if (rect.right < left) {
      right = left;
    } else {
      left = right;
    }
  }
  if (top > bottom) {
    if (rect.bottom < top) {
      bottom = top;
    } else {
      top = bottom;
    }
  }

  return {
    left,
    right,
    top,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}
