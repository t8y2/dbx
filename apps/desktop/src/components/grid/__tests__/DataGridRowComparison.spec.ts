// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import { buildGridRowComparison, MAX_COMPARISON_ROWS } from "@/lib/dataGrid/dataGridRowComparison";
import DataGrid from "../DataGrid.vue";

it("compares only projected, complete fields by ordinal, preserving types and full values", () => {
  const long = "x".repeat(300);
  const records = [
    { label: "4", data: ["private", null, 1, long, true, ""], isPartial: () => false },
    { label: "7", data: ["private", "NULL", "1", long + "y", true, null], isPartial: () => false },
    { label: "9", data: ["private", "", 1, long, true, ""], isPartial: (index: number) => index === 5 },
  ];
  const comparison = buildGridRowComparison(records, [4, 2, 3, 1, 5], ["secret", "a", "a_1", "c", "d", "e"]);
  expect(comparison?.labels).toEqual(["4", "7", "9"]);
  expect(comparison?.fields.map(({ name, different }) => [name, different])).toEqual([
    ["d", false],
    ["a_1", true],
    ["c", true],
    ["a", true],
  ]);
  expect(comparison?.fields[3]?.values).toEqual(["NULL", '"NULL"', '""']);
  expect(JSON.stringify(comparison)).not.toContain("private");
  expect(
    buildGridRowComparison(
      Array.from({ length: MAX_COMPARISON_ROWS + 1 }, () => records[0]!),
      [1],
      ["a", "b"],
    ),
  ).toBeNull();
  expect(buildGridRowComparison([...records, { label: "12", data: ["x".repeat(1_000_001)], isPartial: () => false }], [0], ["a"])).toBeNull();
});

it("opens the comparison from a multiselection in display order, filters differences and dismisses stale results", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom", dataGridMultiRowTranspose: true, columnFormatters: { "conn::db::public::users::internal": { kind: "mask", prefix: 0, suffix: 0 } } });
  const result = shallowRef<QueryResult>({
    columns: ["name", "name", "memo", "internal"],
    rows: [
      ["Ada", "Rome", "x", "private-a"],
      ["Bea", "Rome", "x", "private-b"],
      ["Cai", "London", "x", "private-c"],
    ],
    large_value_cells: [{ row_index: 0, column_index: 2, original_bytes: 9999 }],
    has_more: false,
    affected_rows: 0,
    execution_time_ms: 0,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "results", connectionId: "conn", database: "db", schema: "public", tableMeta: { tableName: "users", columns: [], primaryKeys: [] }, result: result.value, resultTransposeEnabled: true })));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    const headers = () => host.querySelectorAll<HTMLElement>("[data-grid-transpose-record-header]");
    await vi.waitFor(() => expect(headers().length).toBeGreaterThanOrEqual(2));
    headers()[1]!.click();
    headers()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await nextTick();
    headers()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await nextTick();
    const menu = Array.from(document.querySelectorAll("span")).find((item) => item.textContent === i18n.global.t("grid.compareRows"));
    expect(menu).toBeDefined();
    menu!.click();
    const dialog = () => document.querySelector<HTMLElement>("[data-grid-row-comparison]");
    await vi.waitFor(() => expect(dialog()).not.toBeNull(), { timeout: 5000 });
    expect(Array.from(dialog()!.querySelectorAll("tbody th"), (el) => el.textContent)).toEqual(["name", "name_1"]);
    expect(Array.from(dialog()!.querySelectorAll("td"), (el) => el.textContent)).toEqual(['"Ada"', '"Bea"', '"Rome"', '"Rome"']);
    expect(dialog()!.querySelectorAll("[data-different]")).toHaveLength(1);
    dialog()!.querySelector<HTMLInputElement>("input")!.click();
    await nextTick();
    expect(dialog()!.querySelectorAll("tbody tr")).toHaveLength(1);
    result.value = { ...result.value, rows: [["new", "row", "", ""]] };
    await vi.waitFor(() => expect(dialog()).toBeNull());
  } finally {
    app.unmount();
    host.remove();
  }
});

it("compares only the distinct rows touched by Ctrl-clicks in different columns", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom" });
  const result: QueryResult = {
    columns: ["id", "city"],
    rows: [
      [1, "Rome"],
      [2, "London"],
      [3, "Paris"],
    ],
    has_more: false,
    affected_rows: 0,
    execution_time_ms: 0,
  };
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "results", connectionId: "conn", database: "db", schema: "public", tableMeta: { tableName: "users", columns: [], primaryKeys: [] }, result })));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    const first = () => host.querySelector<HTMLElement>('[data-row-index="0"] [data-visible-col-index="0"]')!;
    const third = () => host.querySelector<HTMLElement>('[data-row-index="2"] [data-visible-col-index="1"]')!;
    await vi.waitFor(() => expect(third()).not.toBeNull());
    for (const target of [third(), first()]) target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, ctrlKey: true, button: 0, cancelable: true }));
    await nextTick();
    first().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await nextTick();
    const menu = Array.from(document.querySelectorAll("span")).find((item) => item.textContent === i18n.global.t("grid.compareRows"));
    expect(menu).toBeDefined();
    menu!.click();
    await vi.waitFor(() => expect(document.querySelector("[data-grid-row-comparison]")).not.toBeNull(), { timeout: 5000 });
    expect(Array.from(document.querySelectorAll("[data-grid-row-comparison] td"), (el) => el.textContent)).toEqual(["1", "3", '"Rome"', '"Paris"']);
    useSettingsStore().updateEditorSettings({ columnFormatters: { "conn::db::public::users::city": { kind: "mask", prefix: 0, suffix: 0 } } });
    await vi.waitFor(() => expect(document.querySelector("[data-grid-row-comparison]")).toBeNull());
  } finally {
    app.unmount();
    host.remove();
  }
});
