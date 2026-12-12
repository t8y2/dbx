// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  scrollToItem: vi.fn(),
  visibleWindowSize: 20,
}));

vi.mock("vue-virtual-scroller", () => {
  const DynamicScroller = defineComponent({
    name: "DynamicScroller",
    props: {
      items: { type: Array, required: true },
    },
    setup(props, { slots, expose, attrs }) {
      expose({ scrollToItem: mocks.scrollToItem });
      return () => h("div", attrs, [...props.items.slice(0, mocks.visibleWindowSize).map((item, index) => slots.default?.({ item, active: true, index })), slots.after?.()]);
    },
  });
  const DynamicScrollerItem = defineComponent({
    name: "DynamicScrollerItem",
    setup(_, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return { DynamicScroller, DynamicScrollerItem };
});

import GlobalSearchResultList from "../GlobalSearchResultList.vue";
import i18n from "@/i18n";
import type { QuickOpenItem } from "@/composables/useQuickOpen";

let app: App;
let host: HTMLElement;

beforeEach(() => {
  mocks.scrollToItem.mockReset();
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  vi.restoreAllMocks();
});

describe("GlobalSearchResultList virtual scrolling", () => {
  it("mounts only the visible window for 500 content matches and calls scrollToItem for offscreen keyboard selection", async () => {
    const matches: QuickOpenItem[] = Array.from({ length: 500 }, (_, index) => ({
      id: `match-${index}`,
      type: "content_match",
      label: `large.sql:${index + 1}`,
      connectionId: "",
      filePath: "/sql/large.sql",
      line: index + 1,
      lineText: `SELECT needle_${index};`,
      searchText: `SELECT needle_${index};`,
      source: "file",
    }));

    const state = reactive({
      contentMode: true,
      contentSearching: false,
      remoteSearching: false,
      contentSearchError: null as string | null,
      contentGroups: [{ header: "/sql/large.sql", filePath: "/sql/large.sql", matches }],
      selectedIndex: 0,
      searchQuery: "needle",
      items: [] as QuickOpenItem[],
      selectedId: undefined as string | undefined,
      getHighlightedLineParts: (item: QuickOpenItem) => [{ text: item.lineText ?? "", highlight: false }],
      getHighlightedLabel: (item: QuickOpenItem) => [item.label],
      getItemIcon: () => null,
      getResultCategory: () => "files" as const,
      getResultCategoryLabel: () => "Files",
      getResultCategoryCount: () => 0,
      getSourceLabel: () => "File",
      getTypeBadge: () => "SQL",
      getResultContext: () => "",
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({ render: () => h(GlobalSearchResultList, state) });
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const scrollerEl = host.querySelector<HTMLElement>("[data-quick-open-virtual-list]");
    expect(scrollerEl).not.toBeNull();
    expect(scrollerEl!.className).toContain("h-[min(50vh,480px)]");
    expect(scrollerEl!.className).toContain("overflow-y-auto");
    // Outer wrapper does not apply a competing overflow-y-auto while virtualized.
    expect(scrollerEl!.parentElement?.className).not.toContain("overflow-y-auto");
    // Only the visible window (1 header + 19 match rows) is mounted instead of all 500 rows.
    expect(host.querySelectorAll("[data-selected]").length).toBeLessThan(25);

    // Moving selection to an offscreen match invokes DynamicScroller.scrollToItem with row index (1 header + 450).
    state.selectedIndex = 450;
    await nextTick();
    expect(mocks.scrollToItem).toHaveBeenCalledWith(451, { align: "nearest" });
  });

  it("virtualizes large non-content result lists and emits loadMore from the pagination footer", async () => {
    const items: QuickOpenItem[] = Array.from({ length: 200 }, (_, index) => ({
      id: `col-${index}`,
      type: "column",
      label: `column_${index}`,
      connectionId: "conn1",
      database: "analytics",
      tableName: "events",
      columnName: `column_${index}`,
      searchText: `column_${index}`,
    }));
    const onLoadMore = vi.fn();
    const state = reactive({
      contentMode: false,
      contentSearching: false,
      remoteSearching: false,
      contentSearchError: null as string | null,
      contentGroups: [],
      selectedIndex: 0,
      searchQuery: "",
      items,
      selectedId: "col-0" as string | undefined,
      hasMore: true,
      totalCount: 520,
      pageSize: 200,
      getHighlightedLineParts: () => [],
      getHighlightedLabel: (item: QuickOpenItem) => [item.label],
      getItemIcon: () => null,
      getResultCategory: () => "objects" as const,
      getResultCategoryLabel: () => "Objects",
      getResultCategoryCount: () => items.length,
      getSourceLabel: () => "Indexed",
      getTypeBadge: () => "Column",
      getResultContext: () => "Prod / analytics / events",
      onLoadMore,
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({ render: () => h(GlobalSearchResultList, state) });
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const scrollerEl = host.querySelector<HTMLElement>("[data-quick-open-virtual-list]");
    expect(scrollerEl).not.toBeNull();
    expect(scrollerEl!.className).toContain("h-[min(58vh,560px)]");
    expect(scrollerEl!.className).toContain("overflow-y-auto");
    expect(host.querySelectorAll("[data-selected]").length).toBeLessThan(25);

    const loadMoreBtn = host.querySelector<HTMLButtonElement>("[data-quick-open-load-more] button");
    expect(loadMoreBtn).not.toBeNull();
    loadMoreBtn!.click();
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    // Moving selection to an offscreen item invokes DynamicScroller.scrollToItem with row index (1 header + 180).
    state.selectedId = "col-180";
    await nextTick();
    expect(mocks.scrollToItem).toHaveBeenCalledWith(181, { align: "nearest" });
  });
});
