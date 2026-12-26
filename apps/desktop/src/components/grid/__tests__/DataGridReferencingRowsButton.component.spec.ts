// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import DataGridReferencingRowsButton from "../DataGridReferencingRowsButton.vue";

const targets = ["action_id", "parent_id"].map((child) => ({
  schema: "public",
  table: "action_runs",
  constraint: child + "_fk",
  columns: [{ parent: "id", child }],
  indexes: [0],
}));

let app: App;
function show(keys: typeof targets) {
  const onNavigate = vi.fn();
  const container = document.createElement("div");
  app = createApp(DataGridReferencingRowsButton, { targets: keys, onNavigate });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { grid: en.grid } } }));
  app.mount(container);
  return { button: container.querySelector("button"), container, onNavigate };
}

afterEach(() => app.unmount());

it("hides the action without incoming keys", () => {
  expect(show([]).button).toBeNull();
});

it("opens a single target directly without changing the grid selection", () => {
  const { button, container, onNavigate } = show([targets[0]]);
  const onGridEvent = vi.fn();
  container.addEventListener("mousedown", onGridEvent);
  container.addEventListener("click", onGridEvent);
  expect(button!.title).toBe("Go to action_runs");
  expect(button!.getAttribute("aria-label")).toBe(button!.title);
  button!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  button!.click();
  expect(onGridEvent).not.toHaveBeenCalled();
  expect(onNavigate).toHaveBeenCalledWith(targets[0]);
});

it("requests a chooser for multiple keys even when they reference the same table", () => {
  const { button, onNavigate } = show(targets);
  expect(button!.title).toBe(en.grid.referencingRows);
  button!.click();
  expect(onNavigate).toHaveBeenCalledWith(undefined);
});
