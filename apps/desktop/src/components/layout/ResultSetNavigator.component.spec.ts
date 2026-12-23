// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import zhMessages from "@/i18n/locales/zh-CN";
import { isBatchResultIncomplete } from "@/lib/query/queryPaginationResult";
import { tabularResultItems } from "@/lib/tabs/tabPresentation";
import type { QueryResult, QueryTab } from "@/types/database";
import ResultSetNavigator from "./ResultSetNavigator.vue";

const page: QueryResult = {
  columns: ["id"],
  rows: Array.from({ length: 100 }, (_, index) => [index]),
  affected_rows: 0,
  execution_time_ms: 1,
  has_more: false,
  sqlPage: { sql: "SELECT id FROM t LIMIT 100", executedSql: "SELECT id FROM t LIMIT 100", limit: 100, offset: 0, executedLimit: 100, executedOffset: 0, probe: false },
};

it("distinguishes full SQL pages, lookahead, appended rows and last pages from complete results", () => {
  const tab = { result: { ...page }, resultTotalRowCount: 100 } as QueryTab;
  expect(isBatchResultIncomplete(page, tab)).toBe(true);
  expect(isBatchResultIncomplete(tab.result!, tab)).toBe(false);
  expect(isBatchResultIncomplete({ ...page, page_has_more: false }, tab)).toBe(false);
  expect(isBatchResultIncomplete({ ...page, sqlPage: undefined, page_has_more: true }, tab)).toBe(true);
  expect(isBatchResultIncomplete({ ...page, rows: [[101]], page_has_more: false, sqlPage: { ...page.sqlPage!, offset: 100, executedOffset: 100 } }, tab)).toBe(true);
  expect(isBatchResultIncomplete({ ...page, rows: [...page.rows, [101]], sqlPage: { ...page.sqlPage!, executedOffset: 100 } }, tab)).toBe(false);
  expect(isBatchResultIncomplete({ ...page, sqlPage: { ...page.sqlPage!, exactQueryRowBound: 100 } }, tab)).toBe(false);
});

it("offers full XLSX for incomplete results, respects the selection and resets to loaded rows on reopen", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const onExportXlsx = vi.fn();
  const items = tabularResultItems([page, { ...page, rows: [[1]] }]).map((item) => ({ ...item, incomplete: item.index === 0 }));
  const app = createApp(ResultSetNavigator, { items, activeIndex: 0, active: true, canExportXlsx: true, onExportXlsx });
  const zh = zhMessages as { tabs: Record<string, string> };
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: { tabs: zh.tabs } } }));
  app.mount(host);
  const open = async () => {
    host.querySelector<HTMLButtonElement>('button[title="批量操作"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeTruthy());
    return document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
  };
  try {
    const popover = await open();
    const checks = popover.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checks).toHaveLength(3);
    expect(checks[2]!.checked).toBe(false);
    checks[1]!.click();
    checks[2]!.click();
    await nextTick();
    expect(popover.textContent).toContain("仅重新查询未加载完整的结果");
    const exportButton = (panel: HTMLElement) => Array.from(panel.querySelectorAll("button")).find((button) => button.textContent?.trim() === "导出 XLSX")!;
    exportButton(popover).click();
    expect(onExportXlsx).toHaveBeenCalledWith([items[0]], true);
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());
    const reopened = await open();
    exportButton(reopened).click();
    expect(onExportXlsx).toHaveBeenLastCalledWith(items, false);
  } finally {
    app.unmount();
    host.remove();
  }
});
