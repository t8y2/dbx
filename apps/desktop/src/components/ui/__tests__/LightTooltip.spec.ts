// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import LightTooltip from "../LightTooltip.vue";

const originalMatches = Element.prototype.matches;
let app: ReturnType<typeof createApp> | null = null;
let root: HTMLElement | null = null;

function mountTooltip(props: { delay?: number; focusDelay?: number }) {
  const matches = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
    return selector === ":hover" || selector === ":focus-visible" ? true : originalMatches.call(this, selector);
  });
  root = document.createElement("div");
  document.body.append(root);
  app = createApp({
    render: () => h(LightTooltip, { text: "detail", delay: props.delay, focusDelay: props.focusDelay, closeDelay: 0 }, { default: () => h("button", "trigger") }),
  });
  app.mount(root);
  return {
    trigger: root.querySelector<HTMLElement>(".contents")!,
    button: root.querySelector<HTMLButtonElement>("button")!,
    matches,
  };
}

function tooltipText(): string | null {
  return document.querySelector("[role=tooltip]")?.textContent?.trim() ?? null;
}

afterEach(() => {
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("waits for the hover delay before opening", async () => {
  vi.useFakeTimers();
  const { trigger } = mountTooltip({ delay: 3000 });
  trigger.dispatchEvent(new MouseEvent("mouseenter"));
  await vi.advanceTimersByTimeAsync(2999);
  await nextTick();
  expect(tooltipText()).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  await nextTick();
  expect(tooltipText()).toContain("detail");
});

it("uses focusDelay instead of delay for keyboard focus", async () => {
  vi.useFakeTimers();
  const { trigger, button } = mountTooltip({ delay: 3000, focusDelay: 0 });
  button.focus();
  trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);
  await nextTick();
  expect(tooltipText()).toContain("detail");
});

it("falls back to delay for focus when focusDelay is not set", async () => {
  vi.useFakeTimers();
  const { trigger, button } = mountTooltip({ delay: 3000 });
  button.focus();
  trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(2999);
  await nextTick();
  expect(tooltipText()).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  await nextTick();
  expect(tooltipText()).toContain("detail");
});
