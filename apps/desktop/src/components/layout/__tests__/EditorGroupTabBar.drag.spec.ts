// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useQueryStore } from "@/stores/queryStore";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";

let unmount: () => void;
afterEach(() => {
  unmount?.();
  vi.restoreAllMocks();
  setActivePinia(undefined);
});

async function mountTabs() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  const ids = ["a", "b", "c"].map((title) => store.createTab("conn", "db", title));
  const group = store.groups[0]!;
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(EditorGroupTabBar, { groupId: group.id, tabs: store.tabs, activeTabId: store.activeTabId })) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  unmount = () => {
    app.unmount();
    host.remove();
  };
  await nextTick();
  const tabs = ids.map((id) => host.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!);
  const boxes = [new DOMRect(0, 0, 100, 28), new DOMRect(104, 0, 180, 28), new DOMRect(288, 0, 80, 28)];
  tabs.forEach((tab, index) => vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(boxes[index]!));
  const section = tabs[1]!.closest(".tab-section")!;
  vi.spyOn(document, "elementFromPoint").mockImplementation((x) => tabs.find((_, i) => boxes[i]!.left <= x && x < boxes[i]!.right) ?? section);
  const pointer = async (type: string, x: number, target: HTMLElement | Window = window) => {
    target.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: 14, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, pointerType: "mouse", bubbles: true, cancelable: true }));
    await nextTick();
  };
  return { tabs, ids, group, pointer };
}

it.each([
  { name: "right", start: 116, before: 159, after: 161, target: 2, order: [0, 2, 1] },
  { name: "left", start: 272, before: 219, after: 217, target: 0, order: [1, 0, 2] },
])("moves $name when the leading edge crosses the adjacent midpoint while the pointer remains over the source", async ({ start, before, after, target, order }) => {
  const { tabs, ids, group, pointer } = await mountTabs();
  await pointer("pointerdown", start, tabs[1]);
  await pointer("pointermove", before);
  expect(tabs[target]!.style.boxShadow).not.toContain("3px");
  await pointer("pointermove", after);
  expect(tabs[target]!.style.boxShadow).toContain("3px");
  expect(group.tabIds).toEqual(ids);
  await pointer("pointerup", after);
  expect(group.tabIds).toEqual(order.map((index) => ids[index]));
});
