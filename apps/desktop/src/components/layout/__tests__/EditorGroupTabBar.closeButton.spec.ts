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
