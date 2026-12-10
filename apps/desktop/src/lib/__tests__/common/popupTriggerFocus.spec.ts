// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import { popupTriggerKeepsFocusOnMousedown } from "@/lib/common/popupTriggerFocus";

function host(html: string): HTMLElement {
  const element = document.createElement("div");
  element.innerHTML = html;
  document.body.append(element);
  return element;
}

function mousedown(target: EventTarget, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init });
  target.dispatchEvent(event);
  return event;
}

describe("popupTriggerKeepsFocusOnMousedown (#15596, #16262)", () => {
  it("matches presses on and inside a popup trigger", () => {
    const root = host(`<div tabindex="0"><button aria-haspopup="dialog" data-trigger><span class="label">utf8mb4</span><svg><path /></svg></button></div>`);

    expect(popupTriggerKeepsFocusOnMousedown(mousedown(root.querySelector("[data-trigger]")!))).toBe(true);
    expect(popupTriggerKeepsFocusOnMousedown(mousedown(root.querySelector(".label")!))).toBe(true);
    expect(popupTriggerKeepsFocusOnMousedown(mousedown(root.querySelector("path")!))).toBe(true);
  });

  it("ignores inert content, non-primary buttons and Ctrl+click", () => {
    const root = host(`<div tabindex="0"><button aria-haspopup="menu" data-trigger>menu</button><span class="inert">16.0 KB</span></div>`);

    expect(popupTriggerKeepsFocusOnMousedown(mousedown(root.querySelector(".inert")!))).toBe(false);
    expect(popupTriggerKeepsFocusOnMousedown(mousedown(root.querySelector("[data-trigger]")!, { button: 2 }))).toBe(false);
    expect(popupTriggerKeepsFocusOnMousedown(mousedown(root.querySelector("[data-trigger]")!, { ctrlKey: true }))).toBe(false);
  });

  it("does not treat non-element targets as triggers", () => {
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(event, "target", { value: document });
    expect(popupTriggerKeepsFocusOnMousedown(event)).toBe(false);
  });
});
