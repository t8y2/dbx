// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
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

it("shows the close button only on the active tab", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  const first = store.createTab("conn-1", "db", "first");
  const second = store.createTab("conn-1", "db", "second");

  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(EditorGroupTabBar, { groupId: store.groups[0].id, tabs: store.tabs, activeTabId: store.activeTabId })) });
  app.use(pinia);
  app.mount(host);
  unmount = () => {
    app.unmount();
    host.remove();
  };
  const hidden = () => [...host.querySelectorAll('button[aria-label="contextMenu.closeTab"]')].map((button) => button.classList.contains("invisible"));

  store.activeTabId = first;
  await nextTick();
  expect(hidden()).toEqual([false, true]);

  store.activeTabId = second;
  await nextTick();
  expect(hidden()).toEqual([true, false]);
});
