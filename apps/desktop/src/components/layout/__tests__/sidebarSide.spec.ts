// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { usePanelResize } from "@/composables/usePanelResize";
import SidebarReveal from "../SidebarReveal.vue";

afterEach(() => {
  localStorage.removeItem("dbx-sidebar-side");
  localStorage.removeItem("dbx-sidebar-width");
});

it("resizes from the inner edge, stores the same width, and defaults unknown preferences to the left", () => {
  localStorage.setItem("dbx-sidebar-side", "elsewhere");
  const layout = usePanelResize();
  expect(layout.sidebarOnRight.value).toBe(false);
  const drag = (x: number) => {
    layout.startSidebarResize(new PointerEvent("pointerdown", { clientX: 500 }));
    document.dispatchEvent(new PointerEvent("pointermove", { clientX: x }));
    document.dispatchEvent(new PointerEvent("pointerup", { clientX: x }));
  };
  drag(560);
  expect(layout.sidebarWidth.value).toBe(320);
  layout.toggleSidebarSide();
  drag(450);
  expect(layout.sidebarWidth.value).toBe(370);
  const reopened = usePanelResize();
  expect(reopened.sidebarOnRight.value).toBe(true);
  expect(reopened.sidebarWidth.value).toBe(370);
  layout.toggleSidebarSide();
  expect(usePanelResize().sidebarOnRight.value).toBe(false);
});

it("moves the pinned panel and collapsed reveal edge without replacing the mounted tree", async () => {
  const pinned = ref(true);
  const right = ref(false);
  const overlay = ref(false);
  const root = document.createElement("div");
  const app = createApp({ render: () => h(SidebarReveal, { pinned: pinned.value, enabled: true, classicLayout: false, overlayPinned: overlay.value, dockRight: right.value }, () => h("input")) });
  app.mount(root);
  onTestFinished(() => app.unmount());
  const input = root.querySelector("input")!;
  input.value = "orders";
  right.value = true;
  await nextTick();
  expect(root.querySelector("[data-sidebar-reveal-panel]")!.hasAttribute("data-sidebar-right")).toBe(true);
  expect(root.querySelector("input")).toBe(input);
  overlay.value = true;
  await nextTick();
  expect(root.querySelector("[data-sidebar-right].sidebar-reveal-overlay")).not.toBeNull();
  pinned.value = false;
  await nextTick();
  expect(root.querySelector("[data-sidebar-reveal-edge][data-sidebar-right]")).not.toBeNull();
  right.value = false;
  await nextTick();
  expect(root.querySelector("[data-sidebar-right]")).toBeNull();
  expect(root.querySelector("input")?.value).toBe("orders");
});
