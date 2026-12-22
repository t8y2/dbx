// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: { name: "DialogStub", template: "<div><slot /></div>" },
  DialogContent: { name: "DialogContentStub", template: "<div><slot /></div>" },
  DialogHeader: { name: "DialogHeaderStub", template: "<div><slot /></div>" },
  DialogTitle: { name: "DialogTitleStub", template: "<div><slot /></div>" },
  DialogFooter: { name: "DialogFooterStub", template: "<div><slot /></div>" },
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: { name: "PopoverStub", template: "<div><slot /></div>" },
  PopoverContent: { name: "PopoverContentStub", template: "<div><slot /></div>" },
  PopoverTrigger: { name: "PopoverTriggerStub", template: "<div><slot /></div>" },
}));

vi.mock("@/components/ui/button", () => ({
  Button: { name: "ButtonStub", template: "<button><slot /></button>" },
}));

vi.mock("../TabDragPreviewChip.vue", () => ({
  default: { name: "TabDragPreviewChipStub", template: "<div />" },
}));

vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<typeof import("vue-i18n")>("vue-i18n");
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) };
});

import AppTabBar from "../AppTabBar.vue";
import { useQueryStore } from "@/stores/queryStore";

type ExposedTabBar = {
  closeAllTabs(): void;
  closeOtherActiveTabs(): void;
};

let mounted: { app: ReturnType<typeof createApp>; pinia: ReturnType<typeof createPinia>; host: HTMLElement } | undefined;

function mountTabBar(props: Record<string, unknown> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  let exposed!: ExposedTabBar;
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () => h(AppTabBar, { ...props, ref: (el: unknown) => void (el && (exposed = el as ExposedTabBar)) }),
  });
  app.use(pinia);
  app.mount(host);
  mounted = { app, pinia, host };
  return { store, exposed };
}

afterEach(() => {
  mounted?.app.unmount();
  mounted?.host.remove();
  if (mounted) disposePinia(mounted.pinia);
  mounted = undefined;
  setActivePinia(undefined);
});

describe("AppTabBar closeAllTabs", () => {
  it("closes only regular tabs and keeps pinned tabs open", () => {
    const { store, exposed } = mountTabBar();
    const pinnedA = store.createTab("conn-1", "db", "pinned a");
    const pinnedB = store.createTab("conn-1", "db", "pinned b");
    const regularA = store.createTab("conn-1", "db", "regular a");
    const regularB = store.createTab("conn-1", "db", "regular b");
    const regularC = store.createTab("conn-1", "db", "regular c");
    store.togglePinnedTab(pinnedA);
    store.togglePinnedTab(pinnedB);
    store.activeTabId = regularB;

    exposed.closeAllTabs();

    expect(store.tabs.map((tab) => tab.id)).toEqual([pinnedA, pinnedB]);
    expect(store.tabs.some((tab) => tab.id === regularA || tab.id === regularB || tab.id === regularC)).toBe(false);
    expect(store.activeTabId).toBe(pinnedA);
  });

  it("keeps a pinned active tab active when regular tabs close around it", () => {
    const { store, exposed } = mountTabBar();
    const pinned = store.createTab("conn-1", "db", "pinned");
    const regular = store.createTab("conn-1", "db", "regular");
    store.togglePinnedTab(pinned);
    store.activeTabId = pinned;

    exposed.closeAllTabs();

    expect(store.tabs.map((tab) => tab.id)).toEqual([pinned]);
    expect(store.activeTabId).toBe(pinned);
    expect(store.tabs.some((tab) => tab.id === regular)).toBe(false);
  });

  it("closes nothing when every tab is pinned", () => {
    const { store, exposed } = mountTabBar();
    const pinnedA = store.createTab("conn-1", "db", "pinned a");
    const pinnedB = store.createTab("conn-1", "db", "pinned b");
    store.togglePinnedTab(pinnedA);
    store.togglePinnedTab(pinnedB);
    store.activeTabId = pinnedB;

    exposed.closeAllTabs();

    expect(store.tabs.map((tab) => tab.id)).toEqual([pinnedA, pinnedB]);
    expect(store.activeTabId).toBe(pinnedB);
    expect(store.showCloseConfirm).toBe(false);
  });

  it("pauses on a dirty regular tab and leaves pinned tabs out of the batch confirm", () => {
    const { store, exposed } = mountTabBar();
    const pinned = store.createTab("conn-1", "db", "pinned");
    const dirtyRegular = store.createTab("conn-1", "db", "dirty regular");
    store.updateSql(dirtyRegular, "select 1;");
    store.togglePinnedTab(pinned);

    exposed.closeAllTabs();

    expect(store.showCloseConfirm).toBe(true);
    expect(store.closeConfirmContext).toBe("batch");
    expect(store.closeConfirmDirtyTabIds).toEqual([dirtyRegular]);
    expect(store.tabs.map((tab) => tab.id)).toEqual([pinned, dirtyRegular]);

    store.forceClosePendingTab();

    expect(store.showCloseConfirm).toBe(false);
    expect(store.tabs.map((tab) => tab.id)).toEqual([pinned]);
    expect(store.activeTabId).toBe(pinned);
  });

  it("does not prompt for an unsaved pinned tab that stays open", () => {
    const { store, exposed } = mountTabBar();
    const pinned = store.createTab("conn-1", "db", "pinned");
    store.updateSql(pinned, "select 2;");
    store.togglePinnedTab(pinned);
    const regular = store.createTab("conn-1", "db", "regular");

    exposed.closeAllTabs();

    expect(store.showCloseConfirm).toBe(false);
    expect(store.tabs.map((tab) => tab.id)).toEqual([pinned]);
    expect(store.activeTabId).toBe(pinned);
    expect(store.tabs.some((tab) => tab.id === regular)).toBe(false);
  });

  it("still closes special regular surfaces alongside regular tabs", () => {
    const onCloseSettingsPage = vi.fn();
    const onCloseDriverStore = vi.fn();
    const onClosePluginCenter = vi.fn();
    const { store, exposed } = mountTabBar({
      settingsPageOpen: true,
      driverStoreOpen: true,
      pluginCenterOpen: true,
      onCloseSettingsPage,
      onCloseDriverStore,
      onClosePluginCenter,
    });
    const pinned = store.createTab("conn-1", "db", "pinned");
    store.togglePinnedTab(pinned);
    store.createTab("conn-1", "db", "regular");

    exposed.closeAllTabs();

    expect(onCloseSettingsPage).toHaveBeenCalled();
    expect(onCloseDriverStore).toHaveBeenCalled();
    expect(onClosePluginCenter).toHaveBeenCalled();
    expect(store.tabs.map((tab) => tab.id)).toEqual([pinned]);
  });
});
