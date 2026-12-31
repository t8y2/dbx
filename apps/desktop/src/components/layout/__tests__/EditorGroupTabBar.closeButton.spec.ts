// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<typeof import("vue-i18n")>("vue-i18n");
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) };
});

import { TooltipProvider } from "@/components/ui/tooltip";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  setActivePinia(undefined);
});

it("shows the close button only on the active tab", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  const first = store.createTab("conn-1", "db", "first");
  const second = store.createTab("conn-1", "db", "second");

  const specialPageTabs = reactive({
    settingsOpen: true,
    settingsActive: false,
    driverStoreOpen: false,
    driverStoreActive: false,
    pluginCenterOpen: false,
    pluginCenterActive: false,
    driverUpdateCount: 0,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(EditorGroupTabBar, { groupId: store.groups[0].id, tabs: store.tabs, activeTabId: store.activeTabId, specialPageTabs })) });
  app.use(pinia);
  app.mount(host);
  unmount = () => {
    app.unmount();
    host.remove();
  };
  const editorButtonsHidden = () => [...host.querySelectorAll('[data-tab-id] button[aria-label="contextMenu.closeTab"]')].map((button) => button.classList.contains("invisible"));
  const settingsButtonHidden = () => host.querySelector('[data-settings-page-tab] button[aria-label="common.close"]')?.classList.contains("invisible");

  store.activeTabId = first;
  await nextTick();
  expect(editorButtonsHidden()).toEqual([false, true]);
  expect(settingsButtonHidden()).toBe(true);

  store.activeTabId = second;
  await nextTick();
  expect(editorButtonsHidden()).toEqual([true, false]);

  // Settings takes focus without clearing the group's active editor.
  specialPageTabs.settingsActive = true;
  await nextTick();
  expect(editorButtonsHidden()).toEqual([true, true]);
  expect(settingsButtonHidden()).toBe(false);

  specialPageTabs.settingsActive = false;
  await nextTick();
  expect(editorButtonsHidden()).toEqual([true, false]);
  expect(settingsButtonHidden()).toBe(true);

  useSettingsStore().editorSettings.inactiveTabDoubleClickClose = true;
  await nextTick();
  const button = host.querySelector<HTMLButtonElement>("[data-tab-id] button.hover\\:opacity-100");
  expect(button?.classList.contains("opacity-0")).toBe(true);
  const close = vi.spyOn(store, "closeTab");
  button?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(close).not.toHaveBeenCalled();
  expect(store.activeTabId).toBe(second);
  button?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
  expect(close).toHaveBeenCalledExactlyOnceWith(first);
  expect(store.activeTabId).toBe(second);
});

it.each([false, true])("guards inactive special tabs and editors while preserving keyboard activation (compact %s)", async (compact) => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  const first = store.createTab("conn-1", "db", "first");
  const second = store.createTab("conn-1", "db", "second");
  store.activeTabId = second;
  const settings = useSettingsStore();
  settings.editorSettings.inactiveTabDoubleClickClose = true;
  if (compact) settings.editorSettings.tabPlacement = "left";
  const specialPageTabs = { settingsOpen: true, settingsActive: false, driverStoreOpen: true, driverStoreActive: false, pluginCenterOpen: true, pluginCenterActive: false, driverUpdateCount: 0 };
  const host = document.createElement("div");
  document.body.append(host);
  const onCloseSettings = vi.fn(),
    onCloseDriverStore = vi.fn(),
    onClosePluginCenter = vi.fn(),
    onActivateSettings = vi.fn();
  const app = createApp(() => h(TooltipProvider, null, () => h(EditorGroupTabBar, { groupId: store.groups[0].id, tabs: store.tabs, activeTabId: store.activeTabId, tabBarCollapsed: compact, specialPageTabs, onCloseSettings, onCloseDriverStore, onClosePluginCenter, onActivateSettings })));
  app.use(pinia);
  app.mount(host);
  unmount = () => {
    app.unmount();
    host.remove();
  };
  await nextTick();
  const close = vi.spyOn(store, "closeTab");
  for (const [selector, handler] of [
    ["[data-settings-page-tab]", onCloseSettings],
    ["[data-driver-store-tab]", onCloseDriverStore],
    ["[data-plugin-center-tab]", onClosePluginCenter],
    ['[data-tab-id="' + first + '"]', close],
  ] as const) {
    const button = host.querySelector<HTMLButtonElement>(selector + ' button[title="settings.inactiveTabDoubleClickClose"]');
    expect(button, selector).not.toBeNull();
    expect(button!.classList.contains("compact-close-tab-button")).toBe(compact);
    for (const detail of [1, 2]) button!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    expect(handler).not.toHaveBeenCalled();
    button!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    expect(handler).toHaveBeenCalledOnce();
    if (handler !== close) {
      button!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
      expect(handler).toHaveBeenCalledTimes(2);
    }
    expect(store.activeTabId).toBe(second);
  }
  expect(onActivateSettings).not.toHaveBeenCalled();
});
