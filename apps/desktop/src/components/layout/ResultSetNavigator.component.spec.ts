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
    const radios = popover.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    const exportButton = (panel: HTMLElement) => Array.from(panel.querySelectorAll("button")).find((button) => button.textContent?.trim() === "导出 XLSX")!;
    expect(checks).toHaveLength(3);
    expect(radios).toHaveLength(2);
    expect(radios[0]!.checked).toBe(true);
    expect(popover.textContent).toContain("已加载行数");
    expect(popover.textContent).not.toContain("未加载完整");
    expect(popover.textContent).toContain("仅已加载行（101 行）");
    expect(popover.textContent).toContain("将导出 2 个结果集，共 101 行，无需重新查询。");
    radios[1]!.click();
    await nextTick();
    expect(popover.textContent).toContain("将导出所选 2 个结果集的全部行，其中 1 个需要重新查询。");
    checks[1]!.click();
    await nextTick();
    expect(checks[0]!.indeterminate).toBe(true);
    expect(popover.textContent).toContain("将导出 1 个结果集，共 1 行，无需重新查询。");
    checks[0]!.click();
    await nextTick();
    expect(checks[0]!.checked).toBe(true);
    checks[0]!.click();
    await nextTick();
    expect(exportButton(popover).disabled).toBe(true);
    expect(popover.textContent).toContain("请选择要导出的结果集");
    checks[1]!.click();
    await nextTick();
    expect(popover.textContent).toContain("将导出所选 1 个结果集的全部行，其中 1 个需要重新查询。");
    exportButton(popover).click();
    expect(onExportXlsx).toHaveBeenCalledWith([items[0]], true);
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());
    const reopened = await open();
    expect(reopened.querySelector<HTMLInputElement>('input[type="radio"]')!.checked).toBe(true);
    exportButton(reopened).click();
    expect(onExportXlsx).toHaveBeenLastCalledWith(items, false);
  } finally {
    app.unmount();
    host.remove();
  }
});

it("scopes the header checkbox to search matches while counting all selected rows and keeping copy independent of export scope", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const items = tabularResultItems([page, { ...page, rows: [[1]] }, { ...page, rows: [] }]).map((item) => ({ ...item, incomplete: item.index === 0 }));
  const onCopySql = vi.fn();
  const app = createApp(ResultSetNavigator, { items, activeIndex: 0, active: true, canExportXlsx: true, onCopySql });
  const zh = zhMessages as { tabs: Record<string, string> };
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: { tabs: zh.tabs } } }));
  app.mount(host);
  try {
    host.querySelector<HTMLButtonElement>('button[title="批量操作"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeTruthy());
    const panel = document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
    const search = panel.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = "2";
    search.dispatchEvent(new Event("input"));
    await nextTick();
    const checks = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checks).toHaveLength(2);
    checks[0]!.click();
    await nextTick();
    expect(panel.textContent).toContain("将导出 2 个结果集，共 100 行");
    panel.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click();
    await nextTick();
    expect(panel.textContent).toContain("其中 1 个需要重新查询");
    const copyTrigger = Array.from(panel.querySelectorAll("button")).find((button) => button.textContent?.trim() === "复制")!;
    expect(copyTrigger.disabled).toBe(false);
    copyTrigger.click();
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeTruthy());
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    const menuItems = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(menuItems.map((item) => item.textContent?.trim())).toEqual(["复制查询 SQL", "复制为 SQL"]);
    menuItems.find((item) => item.textContent?.trim() === "复制为 SQL")!.click();
    await nextTick();
    expect(onCopySql).toHaveBeenCalledWith([items[0], items[2]]);
  } finally {
    app.unmount();
    host.remove();
  }
});

it("groups footer actions, drops duplicate select-all/clear and explains why compare is disabled", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const items = tabularResultItems([page, { ...page, rows: [[1]] }, { ...page, rows: [] }]).map((item) => ({ ...item, incomplete: item.index === 0 }));
  const onCompare = vi.fn();
  const onCopyQuerySql = vi.fn();
  const onCopySql = vi.fn();
  const app = createApp(ResultSetNavigator, { items, activeIndex: 0, active: true, canExportXlsx: true, canCompare: true, onCompare, onCopyQuerySql, onCopySql });
  const zh = zhMessages as { tabs: Record<string, string> };
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: { tabs: zh.tabs } } }));
  app.mount(host);
  try {
    host.querySelector<HTMLButtonElement>('button[title="批量操作"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeTruthy());
    const panel = document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
    const footer = panel.lastElementChild as HTMLElement;
    const footerButtons = Array.from(footer.querySelectorAll("button"));
    expect(footerButtons.map((button) => button.textContent?.trim())).toEqual(["复制", "对比所选结果", "导出 XLSX"]);
    expect(footer.querySelector('input[type="checkbox"]')).toBeNull();

    const compareButton = footerButtons.find((button) => button.textContent?.trim() === "对比所选结果")!;
    // The disabled button is pointer-events-none, so the tooltip hangs off a hoverable wrapper.
    const compareWrapper = compareButton.parentElement!;
    expect(compareWrapper.tagName).toBe("SPAN");
    expect(compareButton.disabled).toBe(false);
    const checks = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    checks[2]!.click();
    checks[3]!.click();
    await nextTick();
    expect(compareButton.disabled).toBe(true);
    vi.spyOn(compareWrapper, "matches").mockImplementation((selector) => selector === ":hover");
    compareWrapper.parentElement!.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("请至少选择 2 个可对比的结果集"));
    checks[2]!.click();
    await nextTick();
    expect(compareButton.disabled).toBe(false);
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());
    compareButton.click();
    expect(onCompare).toHaveBeenCalledWith([items[0], items[1]]);
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());

    host.querySelector<HTMLButtonElement>('button[title="批量操作"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeTruthy());
    const reopened = document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
    Array.from(reopened.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "复制")!
      .click();
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeTruthy());
    const queryItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')).find((item) => item.textContent?.trim() === "复制查询 SQL")!;
    queryItem.click();
    await nextTick();
    expect(onCopyQuerySql).toHaveBeenCalledWith(items);
    expect(onCopySql).not.toHaveBeenCalled();
  } finally {
    app.unmount();
    host.remove();
  }
});
