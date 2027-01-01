// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import ObjectSearchHistory from "../ObjectSearchHistory.vue";

function mountHistory(disabled = ref(false), scope: "sidebar" | "editor" = "sidebar", historyEnabled = true) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().editorSettings.searchHistoryEnabled = historyEnabled;
  const key = "dbx-object-search-history:sidebar";
  localStorage.setItem(key, JSON.stringify(["order_detail", "payment"]));
  const host = document.body.appendChild(document.createElement("div"));
  const onSelect = vi.fn();
  const history = ref<InstanceType<typeof ObjectSearchHistory>>();
  const app = createApp({
    render: () =>
      h(
        ObjectSearchHistory,
        { ref: history, scope, onSelect, disabled: disabled.value },
        {
          default: ({ inputProps }: { inputProps: Record<string, unknown> }) => h("input", inputProps),
        },
      ),
  })
    .use(pinia)
    .use(i18n);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    localStorage.removeItem(key);
  });
  const input = host.querySelector("input")!;
  const press = (key: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
  return { input, press, onSelect, record: (term: string) => history.value!.record(term) };
}

it("records and shows nothing while search history is turned off", async () => {
  const { input, press, onSelect, record } = mountHistory(ref(false), "sidebar", false);
  record("orders");
  expect(localStorage.getItem("dbx-object-search-history:sidebar")).toBe(JSON.stringify(["order_detail", "payment"]));
  input.focus();
  await nextTick();
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(press("ArrowDown")).toBe(true);
  expect(onSelect).not.toHaveBeenCalled();
});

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

it("yields the focused input and arrows to quick locate and resumes history on exit", async () => {
  const locating = ref(false);
  const { input, press, onSelect } = mountHistory(locating);
  input.focus();
  await nextTick();
  expect(document.querySelector('[role="listbox"]')).not.toBeNull();
  locating.value = true;
  await nextTick();
  expect(document.activeElement).toBe(input);
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(press("ArrowDown")).toBe(true);
  expect(press("Enter")).toBe(true);
  expect(onSelect).not.toHaveBeenCalled();
  locating.value = false;
  await nextTick();
  expect(press("ArrowDown")).toBe(false);
  expect(press("Enter")).toBe(false);
  expect(onSelect).toHaveBeenCalledWith("order_detail");
});

it("recalls exact editor searches in a second file without persisting them or mixing in sidebar terms", async () => {
  const first = mountHistory(ref(false), "editor");
  first.record("  item  ");
  first.record("  item  ");
  first.record("   ");
  first.record("x".repeat(501));
  const second = mountHistory(ref(false), "editor");
  second.press("ArrowDown");
  await nextTick();
  const options = document.querySelectorAll('[role="option"]');
  expect(options).toHaveLength(2);
  expect(second.press("Enter")).toBe(false);
  expect(second.onSelect).toHaveBeenCalledWith("  item  ");
  expect(localStorage.getItem("dbx-object-search-history:editor")).toBeNull();

  second.press("ArrowDown");
  second.press("ArrowDown");
  second.press("Enter");
  await nextTick();
  expect(first.press("ArrowDown")).toBe(true);
  expect(localStorage.getItem("dbx-object-search-history:sidebar")).toBe(JSON.stringify(["order_detail", "payment"]));
});

it("keeps the last twelve explicit editor searches and can clear them inside a source dialog", async () => {
  const { record, input, press } = mountHistory(ref(false), "editor");
  input.parentElement!.dataset.slot = "dialog-content";
  for (let i = 0; i < 14; i++) record(`metric_${i}`);
  input.focus();
  await nextTick();
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  press("ArrowDown");
  await nextTick();
  const options = input.parentElement!.querySelectorAll<HTMLElement>('[role="option"]');
  expect(options).toHaveLength(13);
  expect(options[0]?.title).toBe("metric_13");
  expect(options[11]?.title).toBe("metric_2");
  options[12]!.click();
  await nextTick();
  expect(press("ArrowDown")).toBe(true);
});
