import { computed, onScopeDispose, ref, type Ref } from "vue";

// Viewport-clamped dragging for floating overlays (task pills and friends),
// shared so every minimize-to-background pill behaves identically. Click vs
// drag: the consumer opens the overlay with a plain root @click, so a press
// released without movement must stay a native click (open the pill); only
// once the pointer moves past the threshold does the press become a drag, and
// the click synthesized right after that release is swallowed so a drag never
// "opens" the pill by accident. Mirrors the TextContentSearchBar floating-
// panel pattern: a translate() offset from the element's default CSS anchor,
// pointer capture + window listeners in the capture phase, clamped so the
// element can never leave the viewport. The offset is session-only on purpose
// (same as the search bar) — a fresh session always starts at the default
// anchor.
export function useViewportDrag(target: Ref<HTMLElement | null>) {
  // Movement (px) a press must exceed before it counts as a drag, not a click.
  const DRAG_THRESHOLD_PX = 5;

  const offsetX = ref(0);
  const offsetY = ref(0);
  const dragging = ref(false);
  const style = computed(() => ({ transform: `translate(${offsetX.value}px, ${offsetY.value}px)` }));
  let dragPointerId: number | null = null;
  let startClientX = 0;
  let startClientY = 0;
  let originX = 0;
  let originY = 0;
  let suppressNextClick = false;

  function detachDragListeners() {
    window.removeEventListener("pointermove", onDragMove, true);
    window.removeEventListener("pointerup", onDragEnd, true);
    window.removeEventListener("pointercancel", onDragEnd, true);
  }

  // The overlay is anchored 16px from two edges (e.g. right-4 bottom-4): the
  // offset may grow to +16 (back against that edge) and shrink to
  // -(span - 16 - size) (fully against the opposite edge).
  function clampOffset(value: number, size: number, span: number): number {
    return Math.min(16, Math.max(16 - span - size, value));
  }

  function swallowDragClick(event: MouseEvent) {
    if (!suppressNextClick) return;
    suppressNextClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  function onDragMove(event: PointerEvent) {
    if (dragPointerId == null || event.pointerId !== dragPointerId) return;
    const dx = event.clientX - startClientX;
    const dy = event.clientY - startClientY;
    if (!dragging.value) {
      // Below the threshold the press is still a candidate click — leave it alone.
      if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) return;
      dragging.value = true;
      document.body.classList.add("dbx-floating-dragging");
    }
    event.preventDefault();
    const element = target.value;
    offsetX.value = clampOffset(originX + dx, element?.offsetWidth ?? 0, window.innerWidth);
    offsetY.value = clampOffset(originY + dy, element?.offsetHeight ?? 0, window.innerHeight);
  }

  function onDragEnd(event: PointerEvent) {
    if (dragPointerId == null || event.pointerId !== dragPointerId) return;
    const wasDragging = dragging.value;
    dragging.value = false;
    dragPointerId = null;
    document.body.classList.remove("dbx-floating-dragging");
    detachDragListeners();
    if (wasDragging) {
      // The click synthesized right after this release must not open the pill.
      suppressNextClick = true;
      // If no click follows this tick (release outside the pill), re-arm anyway.
      setTimeout(() => (suppressNextClick = false), 0);
    }
  }

  function startDrag(event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // Buttons inside the overlay keep their own click behavior; only the body
    // acts as the drag handle.
    if ((event.target as HTMLElement | null)?.closest?.("button")) return;
    // No preventDefault here: a release without movement must stay a native
    // click so the consumer's root @click can open the pill.
    dragPointerId = event.pointerId;
    suppressNextClick = false;
    startClientX = event.clientX;
    startClientY = event.clientY;
    originX = offsetX.value;
    originY = offsetY.value;
    window.addEventListener("pointermove", onDragMove, true);
    window.addEventListener("pointerup", onDragEnd, true);
    window.addEventListener("pointercancel", onDragEnd, true);
    try {
      (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
  }

  document.addEventListener("click", swallowDragClick, true);
  onScopeDispose(() => {
    document.body.classList.remove("dbx-floating-dragging");
    detachDragListeners();
    document.removeEventListener("click", swallowDragClick, true);
  });

  return { offsetX, offsetY, dragging, style, startDrag };
}
