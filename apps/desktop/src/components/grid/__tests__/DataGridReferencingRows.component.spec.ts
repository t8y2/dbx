// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, shallowRef, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useQueryStore } from "@/stores/queryStore";
import DataGrid from "../DataGrid.vue";

const data = {
  columns: ["id", "tenant"],
  column_types: ["int4", "int4"],
  rows: [
    [123, 1],
    [456, 2],
    [789, null],
  ],
  affected_rows: 0,
  execution_time_ms: 1,
};
const tableMeta = { schema: "public", database: "postgres", tableName: "actions", tableType: "TABLE", primaryKeys: ["id"], columns: data.columns.map((name, i) => ({ name, data_type: data.column_types[i], is_nullable: i !== 0, is_primary_key: i === 0 })) };
const key = ["public", "action_runs", "fk_runs_action", "id", "action_id", 1, 1, "integer"];
let app: App;
const container = document.createElement("div");

async function mountGrid() {
  const result = shallowRef(data);
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const catalog = vi.fn().mockResolvedValue([key]);
  const selects: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/query/execute")) {
      const rows = await catalog();
      return Response.json({ rows, columns: [], affected_rows: 0, execution_time_ms: 1 });
    }
    if (path.includes("table-select")) {
      selects.push(JSON.parse(String(init.body)).options.whereInput);
      return Response.json("SELECT 1");
    }
    return Response.json([]);
  });
  document.body.appendChild(container);
  app = createApp({ render: () => h(TooltipProvider, {}, () => h(DataGrid, { ref: grid, result: result.value, connectionId: "test", database: "postgres", databaseType: "postgres", schema: "public", tableMeta, context: "table-data" })) });
  app.use(createPinia()).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  const connections = useConnectionStore();
  connections.connections.push({ id: "test", name: "test", db_type: "postgres", database: "postgres", host: "localhost", port: 5432 });
  connections.ensureConnected = vi.fn();
  useSettingsStore().editorSettings.dataGridSearchMode = "filter";
  useSettingsStore().editorSettings.dataGridRenderMode = "dom";
  const queries = useQueryStore();
  app.mount(container);
  await vi.waitFor(() => expect(container.querySelector(".data-grid-cell")).toBeTruthy());
  return { catalog, queries, result, selects, grid: grid.value! };
}

afterEach(() => {
  app?.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

function hover(row: number, col = 0) {
  const cell = container.querySelector(`[data-row-index="${row}"] .data-grid-cell[data-visible-col-index="${col}"]`)!;
  cell.dispatchEvent(new MouseEvent("mouseenter"));
  return cell;
}

const button = (title: string) => container.querySelector<HTMLButtonElement>(`button[title="${title}"]`);

it("follows a selected column, reuses incoming metadata and keeps the predicate on the target tab", async () => {
  const { catalog, queries, selects } = await mountGrid();
  expect(catalog).not.toHaveBeenCalled();
  container.querySelector<HTMLElement>('[data-grid-column-index="0"]')!.click();
  hover(0);
  await vi.waitFor(() => expect(button("Go to action_runs")).toBeTruthy());
  hover(1);
  await nextTick();
  button("Go to action_runs")!.click();
  const predicate = `"action_id" IN (E'123'::pg_catalog.int4, E'456'::pg_catalog.int4, E'789'::pg_catalog.int4)`;
  await vi.waitFor(() => expect(queries.tabs[0]?.whereInput).toBe(predicate));
  expect(queries.tabs[0].tableMeta?.tableName).toBe("action_runs");
  expect(selects).toEqual([predicate]);
  expect(catalog).toHaveBeenCalledTimes(1);
});

it("restricts row selections to rows still visible after filtering", async () => {
  const { grid, queries } = await mountGrid();
  const numbers = container.querySelectorAll<HTMLElement>(".data-grid-row-number");
  for (const [index, shiftKey] of [
    [0, false],
    [2, true],
  ] as const) {
    numbers[index].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, shiftKey }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  }
  await nextTick();
  expect(container.querySelectorAll(".data-grid-row-number--selected")).toHaveLength(3);
  grid.focusSearch();
  await nextTick();
  const search = container.querySelector<HTMLInputElement>(`input[placeholder="${en.grid.search}"]`)!;
  search.value = "2";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(grid.displayItems).toHaveLength(2));
  hover(0);
  await vi.waitFor(() => expect(button("Go to action_runs")).toBeTruthy());
  button("Go to action_runs")!.click();
  await vi.waitFor(() => expect(queries.tabs[0]?.whereInput).toBe(`"action_id" IN (E'123'::pg_catalog.int4, E'456'::pg_catalog.int4)`));
});

it("excludes incomplete composite keys from the chooser as well as hover", async () => {
  const { catalog } = await mountGrid();
  catalog.mockResolvedValue([key, ["public", "events", "fk_events", "id", "owner", 1, 1, "integer"], ["public", "orders", "fk_orders", "tenant", "account", 1, 2, "integer"], ["public", "orders", "fk_orders", "id", "owner", 2, 2, "integer"]]);
  hover(2);
  await vi.waitFor(() => expect(button("Referencing rows")).toBeTruthy());
  button("Referencing rows")!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("fk_runs_action"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("fk_events");
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("fk_orders");
  expect(catalog).toHaveBeenCalledTimes(1);
});

it("offers an explicit retry after a failed hover without issuing per-cell requests", async () => {
  const { catalog } = await mountGrid();
  catalog.mockRejectedValueOnce(new Error("offline"));
  hover(0);
  const retryTitle = "Referencing rows · Retry";
  await vi.waitFor(() => expect(button(retryTitle)).toBeTruthy());
  hover(1);
  await nextTick();
  expect(catalog).toHaveBeenCalledTimes(1);
  button(retryTitle)!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("fk_runs_action"));
  expect(catalog).toHaveBeenCalledTimes(2);
  expect(button(retryTitle)).toBeNull();
});

it("ignores a late response from a previous grid result", async () => {
  const { catalog, result } = await mountGrid();
  let resolveFirst!: (rows: unknown[][]) => void;
  const first = new Promise<unknown[][]>((resolve) => {
    resolveFirst = resolve;
  });
  catalog.mockReturnValueOnce(first);
  hover(0);
  await vi.waitFor(() => expect(catalog).toHaveBeenCalledTimes(1));
  result.value = { ...data, rows: [[567, 3]] };
  await nextTick();
  hover(0);
  await vi.waitFor(() => expect(button("Go to action_runs")).toBeTruthy());
  resolveFirst([["public", "old", "fk_old", "id", "source", 1, 1, "integer"]]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(catalog).toHaveBeenCalledTimes(2);
  expect(button("Go to action_runs")).toBeTruthy();
  expect(button("Go to old")).toBeNull();
});
