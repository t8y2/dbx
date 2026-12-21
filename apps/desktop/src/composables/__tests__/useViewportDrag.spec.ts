// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useViewportDrag } from "@/composables/useViewportDrag";

let app: App | null;
async function flush() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function mountHarness() {
  const target = ref<HTMLElement | null>(null);
  let drag!: ReturnType<typeof useViewportDrag>;
  const onClick = vi.fn();
  const Harness = defineComponent({
    setup() {
      drag = useViewportDrag(target);
      return () => h("div", { class: "dbx-floating-drag-handle", "data-testid": "drag", style: drag.style.value, onPointerdown: drag.startDrag, onClick }, [h("span", { "data-testid": "label" }, "body"), h("button", { "data-testid": "action" }, "go")]);
    },
  });
  app = createApp(Harness);
  app.mount(document.body);
  const element = () => {
    const node = document.querySelector<HTMLElement>("[data-testid=drag]");
    if (!node) throw new Error("Missing drag element");
    return node;
  };
  const button = () => {
    const node = document.querySelector<HTMLElement>("[data-testid=action]");
    if (!node) throw new Error("Missing button");
    return node;
  };
  return { drag, element, button, onClick };
}

function pointer(element: HTMLElement, type: string, options: PointerEventInit) {
  element.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, ...options }));
}

describe("useViewportDrag", () => {
  afterEach(() => {
    app?.unmount();
    app = null;
    document.body.innerHTML = "";
    document.body.className = "";
  });

  it("drags once the press passes the movement threshold and adds/removes the global dragging class", async () => {
    const { drag, element } = mountHarness();
    const node = element();
    Object.defineProperty(node, "setPointerCapture", { value: vi.fn() });
    pointer(node, "pointerdown", { clientX: 300, clientY: 300, button: 0, pointerId: 1 });
    // Still below the threshold: not a drag yet.
    expect(drag.dragging.value).toBe(false);
    expect(document.body.classList.contains("dbx-floating-dragging")).toBe(false);
    pointer(node, "pointermove", { clientX: 240, clientY: 260, pointerId: 1 });
    await flush();
    expect(drag.dragging.value).toBe(true);
    expect(document.body.classList.contains("dbx-floating-dragging")).toBe(true);
    expect(node.style.transform).toBe("translate(-60px, -40px)");
    pointer(node, "pointerup", { pointerId: 1 });
    expect(drag.dragging.value).toBe(false);
    expect(document.body.classList.contains("dbx-floating-dragging")).toBe(false);
    pointer(node, "pointermove", { clientX: 100, clientY: 100, pointerId: 1 });
    await flush();
    expect(node.style.transform).toBe("translate(-60px, -40px)");
  });

  it("keeps a press released without movement a native click so the consumer can open the pill", async () => {
    const { element, onClick } = mountHarness();
    const node = element();
    Object.defineProperty(node, "setPointerCapture", { value: vi.fn() });
    pointer(node, "pointerdown", { clientX: 300, clientY: 300, button: 0, pointerId: 1 });
    pointer(node, "pointerup", { pointerId: 1 });
    node.click();
    await flush();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(node.style.transform).toBe("translate(0px, 0px)");
  });

  it("swallows the click that trails a real drag so dragging never opens the pill", async () => {
    const { element, onClick } = mountHarness();
    const node = element();
    Object.defineProperty(node, "setPointerCapture", { value: vi.fn() });
    pointer(node, "pointerdown", { clientX: 300, clientY: 300, button: 0, pointerId: 1 });
    pointer(node, "pointermove", { clientX: 240, clientY: 260, pointerId: 1 });
    pointer(node, "pointerup", { pointerId: 1 });
    // The click synthesized right after the drag release is eaten...
    node.click();
    await flush();
    expect(onClick).not.toHaveBeenCalled();
    // ...and the very next click works again.
    node.click();
    await flush();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("clamps the offset to the 16px anchor bounds of the viewport", async () => {
    // happy-dom viewport is 1024x768 and offsetWidth is 0 without layout, so
    // positive offsets clamp to +16 while negative ones run to the far edge.
    const { element } = mountHarness();
    const node = element();
    Object.defineProperty(node, "setPointerCapture", { value: vi.fn() });
    pointer(node, "pointerdown", { clientX: 0, clientY: 0, button: 0, pointerId: 1 });
    pointer(node, "pointermove", { clientX: 2000, clientY: 2000, pointerId: 1 });
    await flush();
    expect(node.style.transform).toBe("translate(16px, 16px)");
    pointer(node, "pointermove", { clientX: -5000, clientY: -5000, pointerId: 1 });
    await flush();
    expect(node.style.transform).toBe("translate(-1008px, -752px)");
  });

  it("ignores drags started on buttons inside the overlay", async () => {
    const { element, button } = mountHarness();
    Object.defineProperty(element(), "setPointerCapture", { value: vi.fn() });
    pointer(button(), "pointerdown", { clientX: 300, clientY: 300, button: 0, pointerId: 2 });
    pointer(element(), "pointermove", { clientX: 100, clientY: 100, pointerId: 2 });
    await flush();
    expect(element().style.transform).toBe("translate(0px, 0px)");
  });

  it("ignores non-primary mouse buttons and foreign pointer ids", async () => {
    const { element } = mountHarness();
    const node = element();
    Object.defineProperty(node, "setPointerCapture", { value: vi.fn() });
    // happy-dom defaults pointerType to "" so the mouse-button guard needs it set explicitly.
    pointer(node, "pointerdown", { clientX: 300, clientY: 300, button: 2, pointerId: 1, pointerType: "mouse" });
    pointer(node, "pointermove", { clientX: 100, clientY: 100, pointerId: 1 });
    await flush();
    expect(node.style.transform).toBe("translate(0px, 0px)");
    pointer(node, "pointerdown", { clientX: 300, clientY: 300, button: 0, pointerId: 1 });
    pointer(node, "pointermove", { clientX: 100, clientY: 100, pointerId: 9 });
    await flush();
    expect(node.style.transform).toBe("translate(0px, 0px)");
  });
});
