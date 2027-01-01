// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { compileStyle, parse } from "vue/compiler-sfc";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import appSource from "@/App.vue?raw";
import { usePanelResize } from "@/composables/usePanelResize";
import SidebarReveal from "../SidebarReveal.vue";
import revealSource from "../SidebarReveal.vue?raw";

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
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const input = root.querySelector("input")!;
  input.focus();
  input.value = "orders";
  right.value = true;
  await nextTick();
  expect(root.querySelector("[data-sidebar-reveal-panel]")!.hasAttribute("data-sidebar-right")).toBe(true);
  expect(root.querySelector("input")).toBe(input);
  expect(document.activeElement).toBe(input);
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

const workspace = parse(appSource).descriptor;

it("renders both shortcut rails outside the sidebar, editor and auxiliary panels", () => {
  const row = workspace.template!.content.slice(workspace.template!.content.indexOf('ref="workspaceLayoutRef"'));
  const columns = ["startsWith('left-')", "<SidebarReveal", "data-editor-content", "startAiPanelResize", "startHistoryResize", "startSqlLibraryResize", "startSqlFilePanelResize", '<PluginShortcutBar v-if="showRightPluginShortcuts"'];
  const positions = columns.map((column) => row.indexOf(column));
  expect(positions).not.toContain(-1);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(row).toContain(`:data-sidebar-right="sidebarOnRight ? '' : undefined"`);
  expect(row).toContain(`:data-outer-panels="workspaceEditorVisible && (workspaceRightPanelCount > 0 || showRightPluginShortcuts) ? '' : undefined"`);
});

it.each([
  { right: false, classic: false },
  { right: true, classic: false },
  { right: false, classic: true },
  { right: true, classic: true },
])("keeps the sidebar next to the editor and the shortcut rail outside the panels (right: $right, classic: $classic)", async ({ right, classic }) => {
  const style = document.createElement("style");
  const appStyles = compileStyle({ source: workspace.styles[0].content, filename: "App.vue", id: "data-v-workspace", scoped: true });
  style.textContent = appStyles.code + parse(revealSource).descriptor.styles[0].content;
  document.head.append(style);

  vi.useFakeTimers();
  const pinned = ref(true);
  const outerPanels = ref(true);
  const root = document.createElement("div");
  root.setAttribute("data-v-workspace", "");
  root.className = classic ? "app-layout-classic" : "app-panel-gutter";
  if (right) root.setAttribute("data-sidebar-right", "");
  document.body.append(root);
  const app = createApp({
    render: () => [
      h("nav", { "data-plugin-shortcut-position": "left-top" }),
      h(SidebarReveal, { pinned: pinned.value, enabled: true, classicLayout: classic, dockRight: right, "data-outer-panels": outerPanels.value ? "" : undefined }, () => h("input")),
      h("div", { "data-editor-content": "" }),
      ...["ai", "history", "library", "files"].map((id) => h("div", { id })),
      h("nav", { "data-plugin-shortcut-position": "right-bottom" }),
    ],
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
    style.remove();
    vi.useRealTimers();
  });
  const panel = root.querySelector<HTMLElement>("[data-sidebar-reveal-panel]")!;
  const order = (element: Element) => Number(getComputedStyle(element).order || 0);
  expect(panel.parentElement!.classList.contains("contents")).toBe(true);
  expect(order(panel)).toBe(right ? 1 : 0);
  expect(order(root.querySelector("[data-editor-content]")!)).toBe(0);
  expect(order(root.querySelector("nav")!)).toBe(0);
  for (const outer of root.querySelectorAll("[id], [data-plugin-shortcut-position^=right]")) expect(order(outer)).toBe(right ? 2 : 0);

  pinned.value = false;
  await nextTick();
  const edge = root.querySelector<HTMLElement>("[data-sidebar-reveal-edge]")!;
  expect(edge.parentElement).toBe(panel.parentElement);
  const anchor = getComputedStyle(edge.parentElement!);
  expect(anchor.position === "relative").toBe(right);
  if (right) {
    expect(order(edge.parentElement!)).toBe(1);
    expect(anchor.width).toBe("0px");
    expect(anchor.marginLeft || "0px").toBe(classic ? "0px" : "-4px");
  }
  edge.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  await vi.advanceTimersByTimeAsync(300);
  expect(panel.hasAttribute("data-sidebar-preview")).toBe(true);
  const preview = getComputedStyle(panel);
  expect(preview.boxShadow).toMatch(right ? /^-6px / : /^6px /);
  if (right) {
    expect(getComputedStyle(edge).right).toBe("0px");
    expect(preview.width).toBe("max-content");
  }
  outerPanels.value = false;
  await nextTick();
  expect(getComputedStyle(edge.parentElement!).position).not.toBe("relative");
  expect(root.querySelector("[data-sidebar-preview]")).toBe(panel);
});
