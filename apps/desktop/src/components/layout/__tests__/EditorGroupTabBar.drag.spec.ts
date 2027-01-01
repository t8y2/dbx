// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useSettingsStore } from "@/stores/settingsStore";
import { useQueryStore } from "@/stores/queryStore";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";

let unmount: () => void;
afterEach(() => {
  unmount?.();
  vi.restoreAllMocks();
  setActivePinia(undefined);
});

async function mountTabs(split = false, grouped = false) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  if (grouped) useSettingsStore().editorSettings.tabGroupMode = "database";
  const ids = ["a", "b", "c"].map((title) => store.createTab("conn", grouped && title === "c" ? "other" : "db", title));
  if (split) store.splitTabRight(ids[2]!);
  const group = store.groups[0]!;
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () => h(TooltipProvider, null, () => store.groups.map((pane) => h(EditorGroupTabBar, { groupId: pane.id, tabs: pane.tabIds.map((id) => store.tabs.find((tab) => tab.id === id)!), activeTabId: pane.activeTabId }))),
  });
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
  return { tabs, ids, group, pointer, store, host };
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

it("stops at the last visible tab when the leading edge passes its outer edge and cancels cleanly", async () => {
  const { tabs, group, ids, pointer } = await mountTabs();
  await pointer("pointerdown", 116, tabs[1]);
  await pointer("pointermove", 226);
  expect(tabs[2]!.style.boxShadow).toContain("-3px");
  await pointer("pointercancel", 226);
  expect(tabs[2]!.style.boxShadow).not.toContain("3px");
  await pointer("pointerup", 226);
  expect(group.tabIds).toEqual(ids);
});

it("retains the drag threshold and removes the preview when returning to the original slot", async () => {
  const { tabs, group, ids, pointer } = await mountTabs();
  await pointer("pointerdown", 115, tabs[1]);
  await pointer("pointermove", 134);
  expect(tabs[1]!.style.opacity).toBe("");
  await pointer("pointermove", 166);
  expect(tabs[2]!.style.boxShadow).toContain("-3px");
  await pointer("pointermove", 135);
  expect(tabs[2]!.style.boxShadow).not.toContain("3px");
  await pointer("pointerup", 135);
  expect(group.tabIds).toEqual(ids);
});

it("uses the pointer rather than the projected edge when transferring between panes", async () => {
  const { tabs, group, ids, pointer, store } = await mountTabs(true);
  await pointer("pointerdown", 116, tabs[1]);
  await pointer("pointermove", 306);
  expect(tabs[2]!.style.boxShadow).toContain("inset 3px");
  await pointer("pointerup", 306);
  expect(group.tabIds).toEqual([ids[0]]);
  expect(store.groups[1]!.tabIds).toEqual([ids[1], ids[2]]);
});

it("keeps the tail target over the empty strip but drops it outside the bar", async () => {
  const { tabs, group, ids, pointer, host } = await mountTabs();
  const strip = host.querySelector("[data-tab-strip-tail]")!;
  await pointer("pointerdown", 116, tabs[1]);
  await pointer("pointermove", 225);
  vi.mocked(document.elementFromPoint).mockReturnValue(null);
  await pointer("pointermove", 420);
  expect(tabs[2]!.style.boxShadow).not.toContain("3px");
  vi.mocked(document.elementFromPoint).mockReturnValue(strip);
  await pointer("pointermove", 406);
  expect(tabs[2]!.style.boxShadow).toContain("-3px");
  await pointer("pointerup", 406);
  expect(group.tabIds).toEqual([ids[0], ids[2], ids[1]]);
});

it("keeps grouped drops at the visible boundary without changing database or group order", async () => {
  const { tabs, group, ids, pointer, store, host } = await mountTabs(false, true);
  const headers = host.querySelectorAll(".tab-group-header");
  expect(headers).toHaveLength(2);
  await pointer("pointerdown", 12, tabs[0]);
  await pointer("pointermove", 196);
  expect(tabs[1]!.style.boxShadow).toContain("-3px");
  await pointer("pointermove", 335);
  expect(tabs[1]!.style.boxShadow).toContain("-3px");
  expect(tabs[2]!.style.boxShadow).not.toContain("3px");
  vi.mocked(document.elementFromPoint).mockReturnValue(headers[1]!);
  await pointer("pointermove", 286);
  expect(tabs[1]!.style.boxShadow).toContain("-3px");
  await pointer("pointerup", 286);
  expect(group.tabIds).toEqual([ids[1], ids[0], ids[2]]);
  expect(store.tabs.find((tab) => tab.id === ids[0])?.database).toBe("db");
  expect([...host.querySelectorAll<HTMLElement>("[data-tab-id]")].map((el) => el.dataset.tabId)).toEqual(group.tabIds);
});
