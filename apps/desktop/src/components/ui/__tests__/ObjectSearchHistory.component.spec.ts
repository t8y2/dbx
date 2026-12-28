// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import ObjectSearchHistory from "../ObjectSearchHistory.vue";

function mountHistory() {
  const key = "dbx-object-search-history:sidebar";
  localStorage.setItem(key, JSON.stringify(["order_detail", "payment"]));
  const host = document.body.appendChild(document.createElement("div"));
  const onSelect = vi.fn();
  const app = createApp({
    render: () =>
      h(
        ObjectSearchHistory,
        { scope: "sidebar", onSelect },
        {
          default: ({ inputProps }: { inputProps: Record<string, unknown> }) => h("input", inputProps),
        },
      ),
  }).use(i18n);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    localStorage.removeItem(key);
  });
  const input = host.querySelector("input")!;
  const press = (key: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
  return { input, press, onSelect };
}

it("dismisses history while typing even when the text matches a recent query", async () => {
  const { input, press, onSelect } = mountHistory();
  input.focus();
  await nextTick();
  expect(document.querySelector('[role="listbox"]')?.textContent).toContain("order_detail");
  input.value = "ord";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(press("Enter")).toBe(true);
  expect(onSelect).not.toHaveBeenCalled();
});

it("consumes Enter only after navigation and keeps the query on Escape", async () => {
  const { input, press, onSelect } = mountHistory();
  input.focus();
  await nextTick();
  expect(press("Enter")).toBe(true);
  input.value = "ord";
  expect(press("ArrowDown")).toBe(false);
  expect(press("Escape")).toBe(false);
  expect(input.value).toBe("ord");
  expect(press("ArrowDown")).toBe(false);
  expect(press("Enter")).toBe(false);
  expect(onSelect).toHaveBeenCalledWith("order_detail");
});
