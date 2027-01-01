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
});
