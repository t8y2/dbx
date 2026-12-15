// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from "vitest";
import { allowsNativeContextMenu } from "@/lib/app/nativeContextMenu";

function mount(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("allowsNativeContextMenu", () => {
  it("keeps the native menu for text inputs and textareas", () => {
    const host = mount('<input data-case="input"><textarea data-case="textarea"></textarea>');

    expect(allowsNativeContextMenu(host.querySelector("[data-case=input]"))).toBe(true);
    expect(allowsNativeContextMenu(host.querySelector("[data-case=textarea]"))).toBe(true);
  });

  it("keeps the native menu inside contenteditable subtrees", () => {
    const host = mount('<div contenteditable="true"><span data-case="child">text</span></div>');
    const editable = host.firstElementChild!;

    expect(allowsNativeContextMenu(editable)).toBe(true);
    expect(allowsNativeContextMenu(host.querySelector("[data-case=child]"))).toBe(true);
  });

  it("keeps the native menu inside an explicit data-context-menu opt-in", () => {
    const host = mount('<div data-context-menu><span data-case="child">x</span></div>');

    expect(allowsNativeContextMenu(host.querySelector("[data-case=child]"))).toBe(true);
  });

  it("suppresses the native menu on reka collection items such as tabs (#15930)", () => {
    // reka stamps this attribute on every TabsTrigger / menu item; exempting it
    // let right-clicks on plugin-center tabs open the native Reload menu.
    const host = mount('<button role="tab" data-reka-collection-item="">市场</button>');

    expect(allowsNativeContextMenu(host.firstElementChild)).toBe(false);
  });

  it("suppresses the native menu on ordinary elements and non-elements", () => {
    const host = mount('<div data-case="plain"><span data-case="child">x</span></div>');

    expect(allowsNativeContextMenu(host.querySelector("[data-case=plain]"))).toBe(false);
    expect(allowsNativeContextMenu(host.querySelector("[data-case=child]"))).toBe(false);
    expect(allowsNativeContextMenu(null)).toBe(false);
    expect(allowsNativeContextMenu(new EventTarget())).toBe(false);
  });
});
