import { getCurrentScope, onScopeDispose } from "vue";
import type { DataGridAnimationFrameDriver } from "./useDataGridCanvasRuntime";

export interface DataGridScrollbarsOptions {
  update(): void;
  getScroller(): Element | null;
  applyHorizontalDrag(clientX: number): void;
  applyVerticalDrag(clientY: number): void;
  frameDriver: DataGridAnimationFrameDriver;
  createResizeObserver?: (callback: ResizeObserverCallback) => ResizeObserver | null;
  startPaused?: boolean;
}

export interface DataGridScrollbarsRuntime {
  readonly active: boolean;
  readonly disposed: boolean;
  startRightDrag(event: MouseEvent, scroller?: Element | null): void;
  scheduleUpdate(): void;
  scheduleHorizontalDrag(clientX: number): void;
  scheduleVerticalDrag(clientY: number): void;
  flushHorizontalDrag(): void;
  flushVerticalDrag(): void;
  observeScroller(): void;
  pause(): void;
  resume(): void;
  dispose(): void;
}

function defaultResizeObserverFactory(callback: ResizeObserverCallback): ResizeObserver | null {
  return typeof ResizeObserver === "undefined" ? null : new ResizeObserver(callback);
}

export function useDataGridScrollbars(options: DataGridScrollbarsOptions): DataGridScrollbarsRuntime {
  const createResizeObserver = options.createResizeObserver ?? defaultResizeObserverFactory;
  let active = !options.startPaused;
  let disposed = false;
  let updateFrame: number | null = null;
  let horizontalFrame: number | null = null;
  let verticalFrame: number | null = null;
  let pendingClientX = 0;
  let pendingClientY = 0;
  let resizeObserver: ResizeObserver | null = null;
  let observedElements: Element[] = [];
  let rightDrag: AbortController | undefined;

  const cancelFrame = (frame: number | null) => {
    if (frame !== null) options.frameDriver.cancel(frame);
  };
  const runtime: DataGridScrollbarsRuntime = {
    get active() {
      return active;
    },
    get disposed() {
      return disposed;
    },
    startRightDrag(event, scrollTarget) {
      rightDrag?.abort();
      if (!active || disposed || event.button !== 2 || !(event.target instanceof Element)) return;
      const scroller = scrollTarget ?? options.getScroller();
      if (!scroller?.contains(event.target) || event.target.closest("input, textarea, select, button, a, [contenteditable=true]")) return;
      if (scroller.scrollWidth <= scroller.clientWidth && scroller.scrollHeight <= scroller.clientHeight) return;

      const drag = new AbortController();
      rightDrag = drag;
      const { signal } = drag;
      const { scrollLeft, scrollTop } = scroller;
      let moved = false;
      let openMenu: (() => void) | undefined;

      // Some platforms dispatch contextmenu on press, others on release.
      const deferMenu = (menu: Event) => {
        if (!(menu instanceof MouseEvent) || menu.button !== 2) return;
        const target = menu.target;
        if (!moved && (!(target instanceof Element) || !scroller.contains(target))) return;
        menu.preventDefault();
        menu.stopPropagation();
        if (!moved && target instanceof Element) {
          openMenu = () => {
            if (scroller.contains(target)) target.dispatchEvent(new MouseEvent("contextmenu", menu));
          };
        }
      };
      const pan = (move: MouseEvent) => {
        if (!(move.buttons & 2)) return drag.abort();
        const dx = move.clientX - event.clientX;
        const dy = move.clientY - event.clientY;
        if (!moved && Math.hypot(dx, dy) < 5) return;
        moved = true;
        scroller.scrollLeft = scrollLeft - dx;
        scroller.scrollTop = scrollTop - dy;
      };
      const finish = (up: MouseEvent) => {
        if (up.button !== 2) return;
        if (moved) {
          // Keep catching the release menu even when the pointer is outside the scroller.
          window.removeEventListener("mousemove", pan, true);
          setTimeout(() => drag.abort(), 0);
          return;
        }
        drag.abort();
        openMenu?.();
      };
      window.addEventListener("contextmenu", deferMenu, { capture: true, signal });
      window.addEventListener("mousemove", pan, { capture: true, signal });
      window.addEventListener("mouseup", finish, { capture: true, signal });
      window.addEventListener("blur", () => drag.abort(), { signal });
    },
    scheduleUpdate() {
      if (!active || disposed || updateFrame !== null) return;
      updateFrame = options.frameDriver.request(() => {
        updateFrame = null;
        if (active && !disposed) options.update();
      });
    },
    scheduleHorizontalDrag(clientX) {
      pendingClientX = clientX;
      if (!active || disposed || horizontalFrame !== null) return;
      horizontalFrame = options.frameDriver.request(() => {
        horizontalFrame = null;
        if (active && !disposed) options.applyHorizontalDrag(pendingClientX);
      });
    },
    scheduleVerticalDrag(clientY) {
      pendingClientY = clientY;
      if (!active || disposed || verticalFrame !== null) return;
      verticalFrame = options.frameDriver.request(() => {
        verticalFrame = null;
        if (active && !disposed) options.applyVerticalDrag(pendingClientY);
      });
    },
    flushHorizontalDrag() {
      if (!active || disposed || horizontalFrame === null) return;
      options.frameDriver.cancel(horizontalFrame);
      horizontalFrame = null;
      options.applyHorizontalDrag(pendingClientX);
    },
    flushVerticalDrag() {
      if (!active || disposed || verticalFrame === null) return;
      options.frameDriver.cancel(verticalFrame);
      verticalFrame = null;
      options.applyVerticalDrag(pendingClientY);
    },
    observeScroller() {
      if (!active || disposed) return;
      const scroller = options.getScroller();
      // Child size changes can alter scrollWidth without resizing the scroller itself.
      const elements = scroller ? [scroller, ...Array.from(scroller.children)] : [];
      const targetsChanged = elements.length !== observedElements.length || elements.some((element, index) => element !== observedElements[index]);
      if (targetsChanged) {
        resizeObserver?.disconnect();
        observedElements = elements;
        resizeObserver = elements.length > 0 ? createResizeObserver(runtime.scheduleUpdate) : null;
        for (const element of elements) resizeObserver?.observe(element);
      }
      runtime.scheduleUpdate();
    },
    pause() {
      rightDrag?.abort();
      active = false;
      resizeObserver?.disconnect();
      resizeObserver = null;
      observedElements = [];
      cancelFrame(updateFrame);
      cancelFrame(horizontalFrame);
      cancelFrame(verticalFrame);
      updateFrame = null;
      horizontalFrame = null;
      verticalFrame = null;
    },
    resume() {
      if (disposed) return;
      active = true;
      runtime.observeScroller();
    },
    dispose() {
      if (disposed) return;
      runtime.pause();
      disposed = true;
    },
  };

  if (getCurrentScope()) onScopeDispose(runtime.dispose);
  return runtime;
}
