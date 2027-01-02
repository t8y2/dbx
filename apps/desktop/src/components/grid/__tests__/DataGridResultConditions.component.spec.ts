// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref, shallowRef } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, onTestFinished, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { TooltipProvider } from "@/components/ui/tooltip";
import en from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import DataGrid from "../DataGrid.vue";

async function mountGrid() {
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const settings = useSettingsStore(pinia).editorSettings;
  Object.assign(settings, { dataGridRenderMode: "dom", dataGridFilterEditorView: "conditions", dataGridToolbarLayout: "split", dataGridKeepFilterEditorExpanded: true });
  useConnectionStore(pinia).connections.push({ id: "demo", db_type: "oracle", name: "Demo", host: "", port: 1521, database: "sales", username: "", password: "" });
  const source = ref({
    columns: ["ID", "LABEL", "LABEL"],
    column_types: ["NUMBER", "VARCHAR2", "VARCHAR2"],
    rows: [
      [2, "blue", "red"],
      [1, "red", "blue"],
      [3, "blue", null],
      [4, "blue", ""],
    ],
    execution_time_ms: 1,
    affected_rows: 0,
  });
  const exec = vi.fn(),
    edit = vi.fn();
  const generation = ref("first"),
    custom = ref(false);
  const controlled = ref<{ sortColumn?: string; sortColumnIndex?: number; sortDirection?: "asc" | "desc"; sortMode?: "local" | "database" }>({});
  const sort = vi.fn();
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const app = createApp({
    render: () =>
      h(TooltipProvider, {}, () =>
        h(
          DataGrid,
          {
            key: String(custom.value),
            ref: grid,
            context: "results",
            tableMeta: { tableName: "ORDERS", database: "sales", primaryKeys: [], columns: [] },
            connectionId: "demo",
            database: "sales",
            databaseType: "oracle",
            result: source.value,
            viewGeneration: generation.value,
            ...controlled.value,
            onSort: sort,
            onExecuteSql: exec,
            onEditResultFilter: edit,
            onExecuteResultFilter: exec,
          },
          custom.value ? { "search-bar": () => h("span", "custom search") } : {},
        ),
      ),
  });
  const root = document.body.appendChild(document.createElement("div"));
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale: "en", messages: { en } }))
    .mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
    vi.restoreAllMocks();
    setActivePinia(undefined);
  });
  await nextTick();
  const pick = async (selector: string, value: string) => {
    const el = root.querySelector<HTMLSelectElement | HTMLInputElement>(selector)!;
    el.value = value;
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    await nextTick();
  };
  const click = async (selector: string) => {
    root.querySelector<HTMLButtonElement>(selector)!.click();
    await nextTick();
  };
  const state = (grid.value!.$ as unknown as { setupState: { formatterKeyForColumn: (index: number) => string; resultClientFilters: Record<number, unknown>; sortColIndex: number; sortDir: string } }).setupState;
  return { root, pick, click, source, exec, edit, generation, custom, settings, state, controlled, sort };
}

it("shows the configured editor for SQL results and filters duplicate names by source index without replay", async () => {
  const { root, pick, click, source, exec, edit, state, generation } = await mountGrid();
  expect(root.querySelector("[data-result-conditions]")).not.toBeNull();
  await pick("[data-result-column]", "2");
  await pick("[data-result-mode]", "equals");
  await pick("[data-result-value]", "blue");
  await click("[data-result-apply]");
  expect(state.resultClientFilters).toEqual({ 2: { colIndex: 2, mode: "equals", value: "blue" } });
  source.value = { ...source.value, rows: [...source.value.rows, [5, "red", "blue"]] };
  await nextTick();
  expect(state.resultClientFilters[2]).toBeDefined();
  await pick("[data-result-mode]", "is-null");
  await click("[data-result-apply]");
  expect(state.resultClientFilters[2]).toMatchObject({ value: null, mode: "is-null" });
  await pick("[data-result-mode]", "equals");
  await pick("[data-result-value]", "");
  await click("[data-result-apply]");
  expect(state.resultClientFilters[2]).toMatchObject({ value: "" });
  await click("[data-result-clear]");
  expect(state.resultClientFilters).toEqual({});
  await click("[data-result-sort=desc]");
  expect(state).toMatchObject({ sortColIndex: 2, sortDir: "desc" });
  await pick("[data-result-value]", "other");
  generation.value = "next";
  await nextTick();
  expect(root.querySelector<HTMLInputElement>("[data-result-value]")?.value).toBe("");
  expect(exec).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
});

it("honors collapse, mask changes and dedicated search slots", async () => {
  const { settings, root, click, pick, custom, state } = await mountGrid();
  settings.dataGridKeepFilterEditorExpanded = false;
  await nextTick();
  expect(root.querySelector("[data-result-conditions]")).toBeNull();
  await click("[data-result-toggle]");
  await pick("[data-result-column]", "1");
  await pick("[data-result-value]", "typed");
  settings.columnFormatters[state.formatterKeyForColumn(1)] = { kind: "mask", prefix: 0, suffix: 0 };
  await nextTick();
  expect(root.querySelector('[data-result-column] option[value="1"]')).toBeNull();
  expect(root.querySelector<HTMLInputElement>("[data-result-value]")?.value).toBe("");
  custom.value = true;
  await nextTick();
  expect(root.querySelector("[data-result-toggle]")).toBeNull();
  expect(root.textContent).toContain("custom search");
});

it("keeps the filter and selected field through real local sort publications, but not a new execution", async () => {
  const { root, pick, click, state, source, generation } = await mountGrid();
  const queries = useQueryStore();
  const id = queries.createTab("demo", "sales");
  const tab = queries.tabs.find((t) => t.id === id)!;
  tab.result = source.value;
  tab.resultViewGeneration = generation.value;
  await pick("[data-result-column]", "2");
  await pick("[data-result-value]", "blue");
  await click("[data-result-apply]");
  for (const direction of ["desc", null] as const) {
    const before = generation.value;
    await queries.sortTabResultLocally(id, "ID", 0, direction);
    source.value = tab.result as typeof source.value;
    generation.value = tab.resultViewGeneration!;
    await nextTick();
    expect(generation.value).not.toBe(before);
    expect(state.resultClientFilters[2]).toMatchObject({ mode: "equals", value: "blue" });
    expect(root.querySelector<HTMLSelectElement>("[data-result-column]")?.value).toBe("2");
  }
  generation.value = "other";
  await nextTick();
  expect(state.resultClientFilters).toEqual({});
});

it.each(["database", undefined] as const)("reserves ordering for header sorting when sort mode is %s", async (sortMode) => {
  const { root, controlled, sort, pick, click, state } = await mountGrid();
  controlled.value = { sortColumn: "ID", sortColumnIndex: 0, sortDirection: "desc", sortMode };
  await nextTick();
  const descending = () => root.querySelector<HTMLButtonElement>("[data-result-sort=desc]");
  descending()?.click();
  expect(sort).not.toHaveBeenCalled();
  expect(descending()).toBeNull();
  await pick("[data-result-value]", "2");
  await click("[data-result-apply]");
  expect(state.resultClientFilters[0]).toMatchObject({ value: "2" });
  expect(state).toMatchObject({ sortColIndex: 0, sortDir: "desc" });
  controlled.value = {};
  await nextTick();
  expect(descending()?.getAttribute("aria-pressed")).toBe("false");
  await click("[data-result-sort=desc]");
  expect(descending()?.getAttribute("aria-pressed")).toBe("true");
  await click("[data-result-sort=asc]");
  await click("[data-result-sort=asc]");
  expect(sort.mock.calls.map(([, , direction, , mode]) => [direction, mode])).toEqual([
    ["desc", "local"],
    ["asc", "local"],
    [null, "local"],
  ]);
});
