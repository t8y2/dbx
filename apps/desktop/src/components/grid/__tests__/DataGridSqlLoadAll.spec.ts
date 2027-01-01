// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { summarizeSelection } from "@/lib/dataGrid/gridSelection";
import { capSinglePagePaginationLimit } from "@/lib/dataGrid/queryResultRowLimit";
import { appendQueryResultSegment } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { DatabaseType, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

async function clickLoadAll(
  first: QueryResult,
  totalRowCount: number,
  { databaseType = "sqlserver", nextRows, pageOffset = 0, maxRows = 100_000, cancelReload = false }: { databaseType?: DatabaseType; pageOffset?: number; nextRows?: QueryResult["rows"]; maxRows?: number; cancelReload?: boolean } = {},
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "canvas", infiniteScroll: false, queryResultMaxRowsEnabled: true, queryResultMaxRows: maxRows });
  const result = shallowRef(first);
  const loading = shallowRef(false);
  const offsetRef = shallowRef(pageOffset);
  const pageLimit = shallowRef(100);
  const executedPageLimit = shallowRef(100);
  const paginate = vi.fn((offset: number, limit: number, _where?: string, _orderBy?: string, append?: boolean) => {
    if (cancelReload) loading.value = true;
    if (!nextRows) return;
    const { limit: executedLimit } = capSinglePagePaginationLimit({ offset, limit }, maxRows);
    offsetRef.value = append ? pageOffset : offset;
    pageLimit.value = append ? 100 : limit;
    executedPageLimit.value = executedLimit;
    const page = { ...first, rows: nextRows.slice(offset, offset + executedLimit), page_has_more: first.page_has_more === undefined ? undefined : offset + executedLimit < nextRows.length };
    result.value = append ? appendQueryResultSegment(first, page, maxRows) : page;
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        context: "results",
        databaseType,
        result: result.value,
        loading: loading.value,
        pageOffset: offsetRef.value,
        pageLimit: pageLimit.value,
        executedPageLimit: executedPageLimit.value,
        totalRowCount,
        pageSql: databaseType === "sqlserver" ? "SELECT TOP 100 Row_ID, ManufacturerDeliveryQuantity FROM Deliveries" : "SELECT Row_ID, ManufacturerDeliveryQuantity FROM Deliveries LIMIT 100",
        paginationEnabled: true,
        onPaginate: paginate,
      }),
    ),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    await nextTick();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await nextTick();
    if (cancelReload) {
      loading.value = false;
      await nextTick();
    }
    return { calls: paginate.mock.calls, allLoaded: host.textContent?.includes(i18n.global.t("grid.allLoaded")), result: result.value, showsPageCount: !!host.querySelector("[data-pagination-total-pages]") };
  } finally {
    app.unmount();
    host.remove();
  }
}

it("keeps a completed grid readable and resumes database actions after its parallel sibling finishes", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "canvas", infiniteScroll: false });
  const blocked = shallowRef(true);
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const paginate = vi.fn();
  const reload = vi.fn();
  const result: QueryResult = { columns: ["id"], rows: [[1]], has_more: true, session_id: "cursor", page_has_more: true, affected_rows: 0, execution_time_ms: 0 };
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        ref: grid,
        context: "results",
        databaseType: "mysql",
        result,
        pageSql: "SELECT id FROM t",
        pageOffset: 0,
        pageLimit: 1,
        totalRowCount: 2,
        databaseActionsDisabled: blocked.value,
        onPaginate: paginate,
        onReload: reload,
      }),
    ),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  const loadAll = () => host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`);
  try {
    await nextTick();
    await grid.value!.onToolbarRefresh();
    loadAll()?.click();
    expect(reload).not.toHaveBeenCalled();
    expect(paginate).not.toHaveBeenCalled();
    blocked.value = false;
    await nextTick();
    loadAll()!.click();
    expect(paginate).toHaveBeenCalledOnce();
    await grid.value!.onToolbarRefresh();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    app.unmount();
    host.remove();
  }
});

it.each(["sqlserver", "mysql", "postgres"] as const)("loads %s rows from a single execution even when the page boundary moves", async (databaseType) => {
  const rows = Array.from({ length: 369 }, (_, i) => [i + 1, "40680.000000"]);
  rows[99][1] = "34710.000000";
  rows[100][1] = "44310.000000";
  const first: QueryResult = { columns: ["Row_ID", "ManufacturerDeliveryQuantity"], rows: rows.slice(0, 100), has_more: false, page_has_more: true, affected_rows: 0, execution_time_ms: 0 };
  // The same unordered query can swap two rows across the first page boundary.
  const reordered = rows.slice();
  [reordered[99], reordered[100]] = [rows[100], rows[99]];
  const { calls, result, showsPageCount } = await clickLoadAll(first, rows.length, { databaseType, nextRows: reordered });
  expect(calls).toHaveLength(1);
  const [offset, limit, , , append] = calls[0];
  expect({
    count: result.rows.length,
    distinct: new Set(result.rows.map(([id]) => id)).size,
    sum: summarizeSelection({ columns: [first.columns[1]], rows: result.rows.map(([, quantity]) => [quantity]) }).sum,
  }).toEqual({ count: 369, distinct: 369, sum: "15008580" });

  expect(showsPageCount).toBe(false);
  expect([offset, limit, append]).toEqual([0, 100_000, false]);
});

it("restores ordinary pagination when a cursorless load-all is cancelled without replacing the page", async () => {
  const first: QueryResult = { columns: ["Row_ID"], rows: Array.from({ length: 100 }, (_, i) => [i + 1]), page_has_more: true, affected_rows: 0, execution_time_ms: 0 };
  const { calls, result, showsPageCount } = await clickLoadAll(first, 369, { cancelReload: true });
  expect(calls).toHaveLength(1);
  expect(calls[0][4]).toBe(false);
  expect(result).toBe(first);
  expect(showsPageCount).toBe(true);
});

it("continues a live result cursor and does not requery an exhausted SQL Server page", async () => {
  const page: QueryResult = { columns: ["Row_ID", "ManufacturerDeliveryQuantity"], rows: [[1, "1.000000"]], affected_rows: 0, execution_time_ms: 0 };
  const { calls } = await clickLoadAll({ ...page, has_more: true, session_id: "cursor", page_has_more: true }, 2);
  expect(calls).toHaveLength(1);
  const [offset, , , , append] = calls[0];
  expect([offset, append]).toEqual([1, true]);
  expect((await clickLoadAll({ ...page, has_more: false, page_has_more: false }, 1)).calls).toHaveLength(0);
});

it.each([100, 101])("keeps the existing %i rows when the SQL result has reached the row cap", async (count) => {
  const first: QueryResult = { columns: ["Row_ID"], rows: Array.from({ length: count }, (_, i) => [i + 1]), truncated: true, page_has_more: true, affected_rows: 0, execution_time_ms: 0 };
  const { calls, result, showsPageCount, allLoaded } = await clickLoadAll(first, 369, { maxRows: 100 });
  expect(showsPageCount).toBe(true);
  expect(allLoaded).toBe(false);
  expect(calls).toHaveLength(0);
  expect(result).toBe(first);
});

it.each([undefined, true])("keeps discrete SQL pages reachable after a capped reload from page two (page_has_more=%s)", async (pageHasMore) => {
  const rows = Array.from({ length: 369 }, (_, i) => [i + 1]);
  const first: QueryResult = { columns: ["Row_ID"], rows: rows.slice(100, 200), has_more: false, page_has_more: pageHasMore, affected_rows: 0, execution_time_ms: 0 };
  const { calls, result, showsPageCount, allLoaded } = await clickLoadAll(first, rows.length, { pageOffset: 100, nextRows: rows, maxRows: 100 });
  expect(calls).toHaveLength(1);
  expect(result.rows).toEqual(rows.slice(0, 100));
  expect(showsPageCount).toBe(true);
  expect(allLoaded).toBe(false);
});

it("marks an exactly full reload complete when the SQL probe confirms exhaustion", async () => {
  const rows = Array.from({ length: 200 }, (_, i) => [i + 1]);
  const first: QueryResult = { columns: ["Row_ID"], rows: rows.slice(0, 100), has_more: false, page_has_more: true, affected_rows: 0, execution_time_ms: 0 };
  const { result, showsPageCount, allLoaded } = await clickLoadAll(first, rows.length, { databaseType: "mysql", nextRows: rows, maxRows: 200 });
  expect(result.rows).toEqual(rows);
  expect(showsPageCount).toBe(false);
  expect(allLoaded).toBe(true);
});
