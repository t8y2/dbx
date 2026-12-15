// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

let app: App | null = null;
let host: HTMLElement | null = null;

function mountTabs() {
  const Host = defineComponent({
    setup() {
      const active = ref("market");
      return () => h(Tabs, { modelValue: active.value, "onUpdate:modelValue": (value: string) => (active.value = value) }, () => h(TabsList, null, () => [h(TabsTrigger, { value: "market" }, () => "市场"), h(TabsTrigger, { value: "installed" }, () => "已安装")]));
    },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp(Host);
  app.mount(host);
}

function triggers(): HTMLButtonElement[] {
  return Array.from(host!.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
}

function mousedown(element: Element, button: number): MouseEvent {
  const event = new MouseEvent("mousedown", { button, bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event;
}

beforeEach(mountTabs);

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
  host = null;
});

describe("TabsList right-click guard", () => {
  it("swallows the right-button mousedown default so the trigger never takes focus", () => {
    const event = mousedown(triggers()[1]!, 2);

    // Cancelling mousedown is what stops Chromium's focus-on-mousedown default;
    // without it the trigger focuses and reka's TabsTrigger activates on focus.
    expect(event.defaultPrevented).toBe(true);
    expect(triggers()[0]!.getAttribute("data-state")).toBe("active");
    expect(triggers()[1]!.getAttribute("data-state")).toBe("inactive");
  });

  it("also guards the middle button", () => {
    expect(mousedown(triggers()[1]!, 1).defaultPrevented).toBe(true);
    expect(triggers()[1]!.getAttribute("data-state")).toBe("inactive");
  });

  it("keeps primary-button activation working", async () => {
    const event = mousedown(triggers()[1]!, 0);
    await nextTick();

    expect(event.defaultPrevented).toBe(false);
    expect(triggers()[0]!.getAttribute("data-state")).toBe("inactive");
    expect(triggers()[1]!.getAttribute("data-state")).toBe("active");
  });
});
