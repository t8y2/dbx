// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSqlResultList } from "@/lib/sql/sqlResultList";
import { useSqlResultListStore } from "@/stores/sqlResultListStore";
import { extractSqlParameterDescriptors } from "@/lib/sql/sqlParameters";
import { loadSqlParameterHistory } from "@/lib/sql/sqlParameterHistory";
import SqlParameterDialog from "../SqlParameterDialog.vue";

async function mountDialog() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useSqlResultListStore();
  store.list = createSqlResultList("code", ["001", "O'Brien"]);
  const sql = "SELECT * FROM orders WHERE code IN (:codes)";
  const open = ref(true);
  const execute = vi.fn();
  const app = createApp(() => h(SqlParameterDialog, { open: open.value, "onUpdate:open": (value) => (open.value = value), sql, parameters: extractSqlParameterDescriptors(sql), databaseType: "postgres", onExecute: execute }));
  const host = document.body.appendChild(document.createElement("div"));
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }))
    .mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    localStorage.clear();
    setActivePinia(undefined);
  });
  const button = (key: string) => [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === key)!;
  await vi.waitFor(() => expect(button("grid.useInVariable")).toBeTruthy());
  const preview = () => document.querySelector("form pre")?.textContent;
  expect(preview()).not.toContain("Brien");
  button("grid.useInVariable").click();
  await nextTick();
  expect(execute).not.toHaveBeenCalled();
  expect(preview()).toBe("SELECT * FROM orders WHERE code IN ('001', 'O''Brien')");
  return { button, execute, preview, store, open };
}

it("uses the reviewed list only on confirmation and leaves parameter history empty", async () => {
  const { button, execute, preview } = await mountDialog();
  const expected = preview();
  button("sqlParameters.execute").click();
  expect(execute).toHaveBeenCalledExactlyOnceWith(expected);
  expect(loadSqlParameterHistory("codes")).toEqual([]);
});

it("revokes a pending confirmation if the source list is replaced", async () => {
  const { store, execute, open } = await mountDialog();
  store.list = createSqlResultList("code", ["new"]);
  await nextTick();
  expect(open.value).toBe(false);
  expect(execute).not.toHaveBeenCalled();
});

it("removes a temporary list from the preview and memory without sending SQL", async () => {
  const { button, store, execute, preview } = await mountDialog();
  button("grid.clearInVariable").click();
  await nextTick();
  expect(preview()).not.toContain("Brien");
  expect(store.list).toBeUndefined();
  expect(execute).not.toHaveBeenCalled();
});
