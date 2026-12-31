// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import DataGridReferencingRowsDialog from "../DataGridReferencingRowsDialog.vue";

const targets = ["author", "editor"].map((child) => ({
  schema: "public",
  table: "reviews",
  constraint: `reviews_${child}_fk`,
  columns: [{ parent: "id", child }],
  indexes: [0],
}));

let app: App;
function show(load: () => Promise<typeof targets>) {
  const onSelect = vi.fn();
  app = createApp(DataGridReferencingRowsDialog, { source: "public.users.id", load, onSelect });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { common: en.common, grid: en.grid } } }));
  app.mount(document.createElement("div"));
  return onSelect;
}

afterEach(() => app.unmount());

it("searches multiple paths to the same table and selects the requested constraint", async () => {
  const select = show(async () => targets);
  await vi.waitFor(() => expect(document.body.textContent).toContain("reviews_author_fk"));
  const input = document.querySelector("input")!;
  input.value = "EDITOR";
  input.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(document.body.textContent).not.toContain("reviews_author_fk"));
  const editor = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes("reviews_editor_fk"));
  editor!.click();
  expect(select).toHaveBeenCalledWith(targets[1]);
});

it("allows retry after a metadata error and reports an empty result without navigating", async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce([]);
  const select = show(load);
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Offline"));
  document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain(en.grid.noReferencingKeys));
  expect(select).not.toHaveBeenCalled();
});
