// @vitest-environment happy-dom

import { createApp, h, nextTick } from "vue";
import { expect, it } from "vitest";
import i18n from "@/i18n";
import SearchableSelect from "./SearchableSelect.vue";

function mountSelect(deferPopup: boolean, disabled = false) {
  const host = document.body.appendChild(document.createElement("div"));
  const triggerId = "column-type";
  const props = {
    triggerId,
    deferPopup,
    disabled,
    modelValue: "INT",
    options: ["INT", "VARCHAR"],
    placeholder: "Select",
    searchPlaceholder: "Search",
    emptyText: "No types",
  };
  const app = createApp({
    render: () => [h("label", { for: triggerId }, "Column type"), h(SearchableSelect, props)],
  });
  app.use(i18n);
  app.mount(host);

  const label = host.querySelector("label")!;
  function trigger() {
    const button = host.querySelector("button")!;
    expect(document.querySelectorAll(`#${triggerId}`)).toHaveLength(1);
    expect(label.control).toBe(button);
    return button;
  }
  function unmount() {
    app.unmount();
    host.remove();
  }
  return { label, trigger, unmount };
}

it.each([true, false])("keeps one labelled trigger before and after opening (deferPopup=%s)", async (deferPopup) => {
  const { label, trigger, unmount } = mountSelect(deferPopup);
  try {
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    label.click();
    await nextTick();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    label.click();
    await nextTick();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await nextTick();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
  } finally {
    unmount();
  }
});

it.each([true, false])("keeps disabled triggers labelled and closed (deferPopup=%s)", async (deferPopup) => {
  const { label, trigger, unmount } = mountSelect(deferPopup, true);
  try {
    expect(trigger().disabled).toBe(true);
    label.click();
    trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await nextTick();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  } finally {
    unmount();
  }
});
