/**
 * Minimum pointer travel (CSS px) before a pressed tree/list row becomes an
 * intentional drag.
 *
 * macOS trackpads routinely emit 5-9px of pointer drift during a haptic press
 * or hurried click-and-move, which previously crossed a 5px axis threshold and
 * turned ordinary clicks in the sidebar or SQL Library into accidental node
 * drags (issue #16494). 10px Euclidean distance stays well under half a tree
 * row height so intentional drags remain immediate while absorbing click jitter.
 */
export const TREE_NODE_DRAG_THRESHOLD_PX = 10;

export interface DragPointerEventLike {
  button: number;
  buttons: number;
  pointerType?: string;
}

export interface DragModifierEventLike {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

/** Interactive child elements inside tree rows that own their own pointer gestures. */
export const INTERACTIVE_TREE_DRAG_EXCLUSION_SELECTOR = "[data-no-drag='true'], button, input, select, textarea, [contenteditable='true']";

/**
 * Returns true when a mousedown/pointerdown represents a held primary-button
 * press that may initiate a drag.
 *
 * macOS WKWebView reports a trackpad tap-to-click with `button === 0` but
 * `buttons === 0` (no physical button held). Requiring bit 1 in `buttons`
 * ensures a trackpad tap followed by cursor motion never arms a drag.
 */
export function isPrimaryDragStartEvent(event: DragPointerEventLike): boolean {
  if (event.pointerType === "touch") return false;
  return event.button === 0 && (event.buttons & 1) === 1;
}

/**
 * Returns true while the primary pointer button remains pressed during drag
 * tracking. When `buttons` drops bit 1 (missed mouseup, focus change, or
 * trackpad tap motion), any pending or active drag must be cancelled.
 */
export function isPrimaryDragButtonHeld(event: Pick<DragPointerEventLike, "buttons">): boolean {
  return (event.buttons & 1) === 1;
}

/** Returns true when modifier keys indicate a selection/shortcut click rather than a drag. */
export function hasDragBlockingModifier(event: DragModifierEventLike): boolean {
  return event.shiftKey || event.metaKey || event.ctrlKey || event.altKey;
}

/** Returns true once Euclidean pointer travel from the press origin reaches the drag threshold. */
export function hasExceededTreeNodeDragThreshold(startX: number, startY: number, currentX: number, currentY: number, thresholdPx = TREE_NODE_DRAG_THRESHOLD_PX): boolean {
  return Math.hypot(currentX - startX, currentY - startY) >= thresholdPx;
}

/** Returns true when a press originated inside an interactive control within a draggable row. */
export function isInteractiveDragExclusionTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_TREE_DRAG_EXCLUSION_SELECTOR) !== null;
}
