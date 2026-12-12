// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { vAppTooltip } from "../app-tooltip";

const mountedTargets: HTMLElement[] = [];

function mountTooltip(value: string | Record<string, unknown>, id = "tooltip-target"): HTMLElement {
  const target = document.createElement("button");
  target.id = id;
  target.textContent = "Target";
  document.body.append(target);
  vAppTooltip.mounted!(target, { value } as any, {} as any, null as any);
  mountedTargets.push(target);
  return target;
}

function hover(target: HTMLElement) {
  target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
}

function unmountTooltip(target: HTMLElement) {
  vAppTooltip.unmounted!(target, {} as any, {} as any, null as any);
  target.remove();
}

describe("vAppTooltip directive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
  });

  afterEach(() => {
    for (const target of mountedTargets.splice(0)) unmountTooltip(target);
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows its text after the default hover delay and links it accessibly", async () => {
    const target = mountTooltip("Table details");
    target.setAttribute("aria-describedby", "existing-help");
    hover(target);

    await vi.advanceTimersByTimeAsync(299);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tooltip?.textContent).toBe("Table details");
    expect(target.getAttribute("aria-describedby")).toContain("existing-help");
    expect(target.getAttribute("aria-describedby")).toContain(tooltip?.id);
  });

  it("uses configured delay, placement and offset", async () => {
    const target = mountTooltip({ text: "Configured hint", delay: 0, placement: "bottom", offset: 12 });
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 140,
      top: 100,
      bottom: 120,
      width: 40,
      height: 20,
    } as DOMRect);
    hover(target);

    await vi.advanceTimersByTimeAsync(0);

    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tooltip?.textContent).toBe("Configured hint");
    expect(tooltip?.style.top).toBe("132px");
  });

  it("closes on pointer leave and restores the previous aria-describedby", async () => {
    const target = mountTooltip({ text: "Dismissible hint", delay: 0 });
    target.setAttribute("aria-describedby", "help-text");
    hover(target);
    await vi.advanceTimersByTimeAsync(0);

    target.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));

    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(target.getAttribute("aria-describedby")).toBe("help-text");
  });

  it("does not show disabled or empty tooltips", async () => {
    const disabled = mountTooltip({ text: "Disabled hint", disabled: true, delay: 0 }, "disabled-target");
    const empty = mountTooltip({ text: "   ", delay: 0 }, "empty-target");
    hover(disabled);
    hover(empty);

    await vi.runAllTimersAsync();

    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("keeps only the most recently opened tooltip and removes listeners on unmount", async () => {
    const first = mountTooltip({ text: "First hint", delay: 0 }, "first-target");
    const second = mountTooltip({ text: "Second hint", delay: 0 }, "second-target");
    hover(first);
    await vi.advanceTimersByTimeAsync(0);
    hover(second);
    await vi.advanceTimersByTimeAsync(0);

    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Second hint");

    unmountTooltip(second);
    mountedTargets.splice(mountedTargets.indexOf(second), 1);
    hover(second);
    await vi.runAllTimersAsync();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("closes when the window loses focus", async () => {
    const target = mountTooltip({ text: "Hover hint", delay: 0 });
    hover(target);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();

    window.dispatchEvent(new Event("blur"));

    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("ignores focus when the engine rejects the :focus-visible selector", async () => {
    const target = mountTooltip({ text: "Keyboard hint", delay: 0 });
    vi.spyOn(target, "matches").mockImplementation(() => {
      throw new SyntaxError("':focus-visible' is not a valid selector");
    });
    const errors: unknown[] = [];
    window.addEventListener("error", (event) => errors.push(event.error));

    expect(() => target.dispatchEvent(new FocusEvent("focusin", { bubbles: true }))).not.toThrow();
    await vi.runAllTimersAsync();

    expect(errors).toEqual([]);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });
});
