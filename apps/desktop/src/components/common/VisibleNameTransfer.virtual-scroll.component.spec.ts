// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it } from "vitest";
import en from "@/i18n/locales/en";
import VisibleNameTransfer from "./VisibleNameTransfer.vue";

it("keeps staged checks independent when the virtual scroller reuses item views", async () => {
  const names = Array.from({ length: 24 }, (_, i) => `schema_${String(i + 1).padStart(2, "0")}`);
  const selection = shallowRef(new Set(names.slice(0, 4)));
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(VisibleNameTransfer, {
        names,
        searchHint: "% wildcard",
        modelValue: selection.value,
        "onUpdate:modelValue": (value: Set<string>) => (selection.value = value),
      }),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));

  const originalRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 224, width: 400, height: 224, toJSON: () => ({}) }) as DOMRect;
  try {
    app.mount(host);
    window.dispatchEvent(new Event("resize"));
    await nextTick();

    const rows = (side: string) => [...host.querySelectorAll(`[data-visible-transfer-side="${side}"] [data-visible-transfer-row]`)].map((el) => el.getAttribute("data-visible-transfer-row")!);
    const checkbox = (side: string, name: string) => host.querySelector<HTMLInputElement>(`[data-visible-transfer-side="${side}"] [data-visible-transfer-row="${name}"] input`)!;

    const availableRows = rows("available");
    const selectedRows = rows("selected");
    expect(availableRows.length).toBeGreaterThan(0);
    expect(selectedRows.length).toBeGreaterThan(0);

    // Staging a check must not bleed into sibling rows or the opposite pane
    // when RecycleScroller reassigns pooled item views.
    const availableTarget = availableRows[0]!;
    checkbox("available", availableTarget).click();
    await nextTick();
    expect(checkbox("available", availableTarget).checked).toBe(true);
    for (const name of availableRows.slice(1)) {
      expect(checkbox("available", name).checked, `available ${name} changed`).toBe(false);
    }
    for (const name of selectedRows) {
      expect(checkbox("selected", name).checked, `selected ${name} changed`).toBe(false);
    }

    checkbox("available", availableTarget).click();
    await nextTick();
    expect(checkbox("available", availableTarget).checked).toBe(false);

    const selectedTarget = selectedRows[0]!;
    checkbox("selected", selectedTarget).click();
    await nextTick();
    expect(checkbox("selected", selectedTarget).checked).toBe(true);
    for (const name of selectedRows.slice(1)) {
      expect(checkbox("selected", name).checked, `selected ${name} changed`).toBe(false);
    }
    for (const name of availableRows) {
      expect(checkbox("available", name).checked, `available ${name} changed`).toBe(false);
    }
    expect([...selection.value]).toEqual(names.slice(0, 4));
  } finally {
    app.unmount();
    host.remove();
    Element.prototype.getBoundingClientRect = originalRect;
  }
});
