export interface SidebarTreeScrollAnchor {
  nodeId: string;
  viewportOffset: number;
}

export interface SidebarTreeScrollSnapshot {
  scrollTop: number;
  scrollLeft: number;
  anchor: SidebarTreeScrollAnchor | null;
}

// RecycleScroller starts in prerender mode (totalSize=0, ready=false) until its
// onMounted nextTick computes the full virtual height and patches `.ready`.
export function isSidebarVirtualScrollerReady(el: HTMLElement): boolean {
  return !el.classList.contains("vue-recycle-scroller") || el.classList.contains("ready");
}

function visibleRowViewportOffset(row: HTMLElement, scrollerTop: number, scrollerBottom: number): number | null {
  if (row.closest<HTMLElement>(".vue-recycle-scroller__item-view")?.style.visibility === "hidden") return null;
  const rect = row.getBoundingClientRect();
  if (rect.height <= 0) return null;
  if (rect.bottom <= scrollerTop || rect.top >= scrollerBottom) return null;
  return rect.top - scrollerTop;
}

function findRowByNodeId(scroller: HTMLElement, nodeId: string): HTMLElement | null {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return scroller.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`);
  }
  for (const row of scroller.querySelectorAll<HTMLElement>("[data-node-id]")) {
    if (row.dataset.nodeId === nodeId) return row;
  }
  return null;
}

export function captureSidebarTreeScrollSnapshot(
  scroller: HTMLElement | null | undefined,
  options: {
    selectedNodeId: string | null | undefined;
    hasNode: (nodeId: string) => boolean;
  },
): SidebarTreeScrollSnapshot {
  if (!scroller) return { scrollTop: 0, scrollLeft: 0, anchor: null };

  const scrollTop = scroller.scrollTop;
  const scrollLeft = scroller.scrollLeft;
  const scrollerRect = scroller.getBoundingClientRect();
  const scrollerTop = scrollerRect.top + scroller.clientTop;
  const scrollerBottom = scrollerTop + (scroller.clientHeight || scrollerRect.height);
  if (scrollerBottom <= scrollerTop) return { scrollTop, scrollLeft, anchor: null };

  let topmostAnchor: { nodeId: string; viewportOffset: number } | null = null;
  for (const row of scroller.querySelectorAll<HTMLElement>("[data-node-id]")) {
    const nodeId = row.dataset.nodeId;
    if (!nodeId || !options.hasNode(nodeId)) continue;
    const viewportOffset = visibleRowViewportOffset(row, scrollerTop, scrollerBottom);
    if (viewportOffset == null) continue;
    if (options.selectedNodeId && nodeId === options.selectedNodeId) {
      return { scrollTop, scrollLeft, anchor: { nodeId, viewportOffset } };
    }
    if (!topmostAnchor || viewportOffset < topmostAnchor.viewportOffset) {
      topmostAnchor = { nodeId, viewportOffset };
    }
  }

  return { scrollTop, scrollLeft, anchor: topmostAnchor };
}

export function resolveSidebarTreeRestoredScrollTop(
  snapshot: SidebarTreeScrollSnapshot,
  options: {
    virtual: boolean;
    scroller: HTMLElement;
    rowHeight: number;
    getRowOffset?: (index: number) => number;
    getNodeIndex: (nodeId: string) => number | undefined;
  },
): number {
  const { anchor } = snapshot;
  if (anchor) {
    if (options.virtual) {
      const index = options.getNodeIndex(anchor.nodeId);
      if (index != null && index >= 0) {
        return Math.max(0, Math.round((options.getRowOffset?.(index) ?? index * options.rowHeight) - anchor.viewportOffset));
      }
    } else {
      const row = findRowByNodeId(options.scroller, anchor.nodeId);
      const rect = row?.getBoundingClientRect();
      if (rect && rect.height > 0) {
        const scrollerRect = options.scroller.getBoundingClientRect();
        const scrollerTop = scrollerRect.top + options.scroller.clientTop;
        return Math.max(0, Math.round(options.scroller.scrollTop + (rect.top - scrollerTop) - anchor.viewportOffset));
      }
    }
  }
  return Math.max(0, Math.round(snapshot.scrollTop));
}
