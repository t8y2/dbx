// @vitest-environment happy-dom

import { createApp, h, markRaw, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { QueryResult } from "@/types/database";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  loadEditorSettings: vi.fn().mockResolvedValue({}),
  saveEditorSettings: vi.fn().mockResolvedValue(undefined),
}));

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});

function mountCanvasGrid() {
  const fillText = vi.fn();
  const context = new Proxy({ font: "13px sans-serif", fillText, measureText: (text: string) => ({ width: text.length * 7 }) }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);

  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "canvas" });
  const result = markRaw<QueryResult>({
    columns: ["id", "name"],
    rows: Array.from({ length: 100 }, (_, index) => [index, `item-${index}`]),
    affected_rows: 0,
    execution_time_ms: 1,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () => h(TooltipProvider, {}, { default: () => h(DataGrid, { cacheKey: "issue-16001", result, databaseType: "mysql", context: "table-data" }) }),
  });
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  return { host, result };
}

async function gridParts(host: HTMLElement) {
  await vi.waitFor(() => expect(host.querySelector(".canvas-grid-scroller")).toBeTruthy());
  return {
    scroller: host.querySelector<HTMLElement>(".canvas-grid-scroller")!,
    header: host.querySelector<HTMLElement>(".data-grid-header-shell")!,
  };
}

/**
 * Models the header shell refusing to move: it is a clipped container the grid
 * only ever positions from JavaScript, so when the engine drops that write the
 * body keeps its own offset and nothing else can pull the two back together.
 */
function makeHeaderScrollDroppable(header: HTMLElement) {
  let offset = 0;
  let dropping = false;
  Object.defineProperty(header, "scrollLeft", {
    configurable: true,
    get: () => offset,
    set: (value: number) => {
      if (!dropping) offset = value;
    },
  });
  return {
    dropWrites: () => (dropping = true),
    acceptWrites: () => (dropping = false),
  };
}

describe("DataGrid canvas header alignment (#16001)", () => {
  it("moves the header with the canvas body on every horizontal scroll", async () => {
    const { host } = mountCanvasGrid();
    const { scroller, header } = await gridParts(host);

    for (const offset of [90, 240, 37]) {
      scroller.scrollLeft = offset;
      scroller.dispatchEvent(new Event("scroll"));
      await nextTick();
      expect(header.scrollLeft).toBe(offset);
    }
  });

  it("re-aligns the header on the next repaint after a dropped header scroll", async () => {
    const { host } = mountCanvasGrid();
    const { scroller, header } = await gridParts(host);
    const headerScroll = makeHeaderScrollDroppable(header);
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());

    // The body scrolls while the header refuses the write, so the grid is left
    // visually split between two horizontal offsets.
    headerScroll.dropWrites();
    scroller.scrollLeft = 300;
    scroller.dispatchEvent(new Event("scroll"));
    expect(header.scrollLeft).toBe(0);

    // The repaint that scroll already scheduled runs on the next frame, with no
    // further user input: it must repair the header instead of redrawing the split.
    headerScroll.acceptWrites();
    vi.advanceTimersByTime(20);
    expect(header.scrollLeft).toBe(300);
  });

  it("re-aligns the header when a scroll gesture settles with the header left behind", async () => {
    const { host } = mountCanvasGrid();
    const { scroller, header } = await gridParts(host);
    const headerScroll = makeHeaderScrollDroppable(header);
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());

    headerScroll.dropWrites();
    scroller.scrollLeft = 180;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(20);
    expect(header.scrollLeft).toBe(0);

    headerScroll.acceptWrites();
    vi.advanceTimersByTime(300);
    expect(header.scrollLeft).toBe(180);
  });
});
