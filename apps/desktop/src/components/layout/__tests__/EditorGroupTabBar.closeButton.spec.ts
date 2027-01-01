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

it("keeps close buttons out of the inactive tab layout until hover or focus", async () => {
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
  const editorButtons = () => [...host.querySelectorAll('[data-tab-id] button[aria-label="contextMenu.closeTab"]')];
  const settingsButton = () => host.querySelector('[data-settings-page-tab] button[aria-label="common.close"]');

  store.activeTabId = first;
  await nextTick();
  expect(editorButtons()).toHaveLength(2);
  expect(editorButtons()[0].parentElement?.getAttribute("data-active-tab")).toBe("true");
  expect(editorButtons()[1].parentElement?.getAttribute("data-active-tab")).toBe("false");
  expect(settingsButton()).toBeTruthy();

  store.activeTabId = second;
  await nextTick();
  expect(editorButtons()[0].parentElement?.getAttribute("data-active-tab")).toBe("false");
  expect(editorButtons()[1].parentElement?.getAttribute("data-active-tab")).toBe("true");

  // Settings takes focus without clearing the group's active editor.
  specialPageTabs.settingsActive = true;
  await nextTick();
  expect(editorButtons().every((button) => button.parentElement?.getAttribute("data-active-tab") === "false")).toBe(true);
  expect(settingsButton()?.parentElement?.getAttribute("data-active-tab")).toBe("true");

  specialPageTabs.settingsActive = false;
  await nextTick();
  expect(editorButtons()[0].parentElement?.getAttribute("data-active-tab")).toBe("false");
  expect(editorButtons()[1].parentElement?.getAttribute("data-active-tab")).toBe("true");
  expect(settingsButton()?.parentElement?.getAttribute("data-active-tab")).toBe("false");

  expect(editorButtons().every((button) => button.classList.contains("tab-close-button"))).toBe(true);
  expect(settingsButton()?.classList.contains("tab-close-button")).toBe(true);

  useSettingsStore().editorSettings.inactiveTabDoubleClickClose = true;
  await nextTick();
  const button = editorButtons()[0];
  expect(button?.getAttribute("title")).toBe("settings.inactiveTabDoubleClickClose");
  expect(editorButtons()[1]?.getAttribute("title")).toBe("contextMenu.closeTab");
  const close = vi.spyOn(store, "closeTab");
  button?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(close).not.toHaveBeenCalled();
  expect(store.activeTabId).toBe(second);
  button?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
  expect(close).toHaveBeenCalledExactlyOnceWith(first);
  expect(store.activeTabId).toBe(second);
  useSettingsStore().editorSettings.inactiveTabDoubleClickClose = false;
  const third = store.createTab("conn-1", "db", "third");
  store.activeTabId = third;
  await nextTick();
  const inactive = host.querySelector<HTMLButtonElement>('[data-tab-id="' + second + '"] button.tab-close-button');
  inactive!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(close).toHaveBeenLastCalledWith(second);
  expect(store.activeTabId).toBe(third);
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
      button!.focus();
      expect(document.activeElement).toBe(button);
      // Native button activation by Enter/Space sends a click with detail 0.
      button!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      button!.click();
      expect(handler).toHaveBeenCalledTimes(2);
    }
    expect(store.activeTabId).toBe(second);
  }
  expect(onActivateSettings).not.toHaveBeenCalled();
});

it("allows native keyboard activation on an inactive editor without selecting its tab", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  const first = store.createTab("conn-1", "db", "first");
  const second = store.createTab("conn-1", "db", "second");
  store.activeTabId = second;
  useSettingsStore().editorSettings.inactiveTabDoubleClickClose = true;
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(EditorGroupTabBar, { groupId: store.groups[0].id, tabs: store.tabs, activeTabId: store.activeTabId })));
  app.use(pinia);
  app.mount(host);
  unmount = () => {
    app.unmount();
    host.remove();
  };
  await nextTick();
  const close = vi.spyOn(store, "closeTab");
  const button = host.querySelector<HTMLButtonElement>('[data-tab-id="' + first + '"] button.tab-close-button')!;
  button.focus();
  expect(document.activeElement).toBe(button);
  button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
  button.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
  button.click();
  expect(close).toHaveBeenCalledExactlyOnceWith(first);
  expect(store.activeTabId).toBe(second);
});
