import { hasExceededTreeNodeDragThreshold } from "@/lib/ui/treeNodeDragGuard";

export const SQL_LIBRARY_MARQUEE_THRESHOLD_PX = 16;

export interface MarqueePoint {
  x: number;
  y: number;
}

export interface MarqueeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function savedSqlDragIntent(start: MarqueePoint, current: MarqueePoint, canMarquee: boolean): "pending" | "marquee" | "move" {
  const dx = current.x - start.x;
  const dy = current.y - start.y;
  // Reserve the initial, predominantly rightward gesture for rectangle selection.
  // Up/down/left movements retain the original drag threshold and behavior.
  if (canMarquee && dx > Math.abs(dy)) {
    return dx >= SQL_LIBRARY_MARQUEE_THRESHOLD_PX ? "marquee" : "pending";
  }
  return hasExceededTreeNodeDragThreshold(start.x, start.y, current.x, current.y) ? "move" : "pending";
}

export function savedSqlMarqueeBounds(start: MarqueePoint, current: MarqueePoint): MarqueeBounds {
  const left = Math.min(start.x, current.x);
  const top = Math.min(start.y, current.y);
  return { left, top, right: Math.max(left + 1, start.x, current.x), bottom: Math.max(top + 1, start.y, current.y) };
}

export function savedSqlMarqueeIntersects(first: MarqueeBounds, second: MarqueeBounds): boolean {
  return first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;
}

export function savedSqlMarqueeScrollStep(pointerY: number, viewportTop: number, viewportBottom: number): number {
  const edge = Math.min(24, (viewportBottom - viewportTop) / 3);
  if (edge <= 0) return 0;
  if (pointerY < viewportTop + edge) return -Math.ceil(16 * Math.min(1, (viewportTop + edge - pointerY) / edge));
  if (pointerY > viewportBottom - edge) return Math.ceil(16 * Math.min(1, (pointerY - viewportBottom + edge) / edge));
  return 0;
}
