// @vitest-environment happy-dom

import { createApp, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import GlobalSearchResultList from "@/components/quick-open/GlobalSearchResultList.vue";

// #16498: remote table metadata arrives after a debounce, so a list that is empty
// mid-search must read as "searching", not "no results" — otherwise the dialog
// shrinks to the empty state and then grows again when the rows land.
let host: HTMLElement;
let app: App | undefined;

const baseProps = {
  contentMode: false,
  contentSearching: false,
  remoteSearching: false,
  contentSearchError: null,
  contentGroups: [],
  selectedIndex: 0,
  items: [],
  getHighlightedLineParts: () => [],
  getHighlightedLabel: (label: string) => [{ text: label, highlight: false }],
  getItemIcon: () => null,
  getResultCategory: () => "objects" as const,
  getResultCategoryLabel: () => "Objects",
  getResultCategoryCount: () => 0,
  getSourceLabel: () => "",
  getTypeBadge: () => "",
  getResultContext: () => "",
  onOpen: () => undefined,
  onHover: () => undefined,
  onContentHover: () => undefined,
  onRetryContentSearch: () => undefined,
};

function mount(overrides: Record<string, unknown>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(GlobalSearchResultList, { ...baseProps, ...overrides }) });
  app.use(i18n);
  app.mount(host);
  return host;
}

beforeEach(() => {
  i18n.global.locale.value = "zh-CN" as never;
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = undefined;
});

describe("global search result list empty states (#16498)", () => {
  it("shows the searching message while remote metadata is in flight", async () => {
    const el = mount({ searchQuery: "us", remoteSearching: true });
    await nextTick();
    expect(el.textContent).toContain(i18n.global.t("quickOpen.searchingRemote"));
    expect(el.textContent).not.toContain(i18n.global.t("quickOpen.noResults"));
  });

  it("shows no results only once the remote search has settled", async () => {
    const el = mount({ searchQuery: "us", remoteSearching: false });
    await nextTick();
    expect(el.textContent).toContain(i18n.global.t("quickOpen.noResults"));
    expect(el.textContent).not.toContain(i18n.global.t("quickOpen.searchingRemote"));
  });

  it("keeps the start-typing hint when the query is empty", async () => {
    const el = mount({ searchQuery: "", remoteSearching: true });
    await nextTick();
    expect(el.textContent).toContain(i18n.global.t("quickOpen.emptyPlaceholder"));
  });

  it("renders rows instead of any empty state when items exist", async () => {
    const item = { id: "t1", label: "users", type: "table" };
    const el = mount({ searchQuery: "us", remoteSearching: true, items: [item], selectedId: "t1" });
    await nextTick();
    expect(el.textContent).toContain("users");
    expect(el.textContent).not.toContain(i18n.global.t("quickOpen.searchingRemote"));
    expect(el.textContent).not.toContain(i18n.global.t("quickOpen.noResults"));
  });
});
