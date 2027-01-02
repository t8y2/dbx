export const DEFAULT_WINDOW_DRAG_THRESHOLD = 4;
export const MAX_WINDOW_DRAG_THRESHOLD = 32;

export function normalizeWindowDragThreshold(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_WINDOW_DRAG_THRESHOLD ? value : DEFAULT_WINDOW_DRAG_THRESHOLD;
}

export function windowDragThresholdReached(start: { x: number; y: number }, event: Pick<PointerEvent, "clientX" | "clientY">, threshold: number): boolean {
  return Math.max(Math.abs(event.clientX - start.x), Math.abs(event.clientY - start.y)) >= threshold;
}
