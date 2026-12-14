// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResultSetNavigator from "../ResultSetNavigator.vue";
import { tabularResultItems } from "@/lib/tabs/tabPresentation";
import type { QueryResult } from "@/types/database";

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function mountNavigator(inputResults?: QueryResult[], canExportXlsx = true, displayMode: "tabs" | "list" = "tabs", activeIndex = 1, hasSiblingRunTabs = false, connectionColor?: string, tooltipSide?: "top" | "right" | "bottom" | "left") {
  // Include a non-tabular result so ordinal and storage index are different.
  const results = inputResults ?? ([{ columns: [], rows: [] }, ...Array.from({ length: 100 }, (_, i) => ({ columns: ["value"], rows: [[i + 1]], sourceStatement: `SELECT ${i + 1} AS value` }))] as QueryResult[]);
  const select = vi.fn();
  const copySql = vi.fn();
  const copyQuerySql = vi.fn();
  const exportXlsx = vi.fn();
  const rename = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  app = createApp(ResultSetNavigator, { items: tabularResultItems(results), activeIndex, active: true, canExportXlsx, displayMode, hasSiblingRunTabs, connectionColor, tooltipSide, onSelect: select, onCopySql: copySql, onCopyQuerySql: copyQuerySql, onExportXlsx: exportXlsx, onRename: rename });
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      messages: {
        en: {
          tabs: {
            resultN: "Result {n}",
            resultSets: "Result sets",
            allResults: "All results ({count})",
            searchResults: "Search",
            noMatchingResults: "No matches",
            batchResultActions: "Batch actions",
            batchSelectedCount: "{count}/{total} selected",
            selectAllResults: "Select all",
            clearResultSelection: "Clear",
            copyResultQueries: "Copy queries",
            copyResultAsSql: "Copy as SQL",
            exportSelectedResultsXlsx: "Export XLSX",
            batchLoadedRowsOnly: "Uses loaded rows",
            batchIncompleteResult: "Incomplete",
            renameResultSet: "Rename result set",
            resultSetName: "Result set name",
            restoreResultSetTitle: "Restore auto name",
          },
        },
      },
    }),
  );
  app.mount(container);
  await nextTick();
  return { container, select, copySql, copyQuerySql, exportXlsx, rename };
}

async function openBatchMenu(container: HTMLElement) {
  [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Batch actions"))!.click();
  await nextTick();
  await nextTick();
  const popup = [...document.querySelectorAll<HTMLElement>('[data-slot="popover-content"]')].find((candidate) => candidate.textContent?.includes("Batch actions"))!;
  const input = popup.querySelector<HTMLInputElement>('input[type="search"]')!;
  const filter = async (query: string) => {
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  };
  return { popup, input, filter };
}

describe("large result-set navigation", () => {
  it("renders three data sets rather than five tabs when messages are interleaved", async () => {
    const message: QueryResult = { columns: ["Message"], rows: [["notice"]], affected_rows: 0, execution_time_ms: 1, server_message: true };
    const data: QueryResult = { columns: ["Message"], rows: [["real data"]], affected_rows: 0, execution_time_ms: 1 };
    const { container, select } = await mountNavigator([message, data, message, { ...data, rows: [] }, data]);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")];

    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Result 1", "Result 2", "Result 3"]);
    expect(container.textContent).toContain("All results (3)");
    buttons[1]?.click();
    expect(select.mock.calls[0]?.[0]).toMatchObject({ index: 3, n: 2 });
  });

  it("scrolls the result-set strip with a vertical wheel and consumes boundary gestures", async () => {
    const { container } = await mountNavigator();
    const strip = container.querySelector<HTMLElement>(".result-set-scroll")!;
    Object.defineProperties(strip, { clientWidth: { value: 400 }, scrollWidth: { value: 8000 } });
    const wheel = new WheelEvent("wheel", { deltaY: 200, bubbles: true, cancelable: true });
    strip.dispatchEvent(wheel);
    expect(strip.scrollLeft).toBe(200);
    expect(wheel.defaultPrevented).toBe(true);
    strip.scrollLeft = 7600;
    const boundary = new WheelEvent("wheel", { deltaY: 200, bubbles: true, cancelable: true });
    strip.dispatchEvent(boundary);
    expect(strip.scrollLeft).toBe(7600);
    expect(boundary.defaultPrevented).toBe(true);
  });

  it("finds an exact ordinal among 100 results and selects its original storage index", async () => {
    const { container, select } = await mountNavigator();
    const trigger = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("All results"))!;
    trigger.click();
    await nextTick();
    await nextTick();
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input).toBeTruthy();
    input.value = "8";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const popup = document.querySelector('[data-slot="popover-content"]')!;
    expect(popup.querySelectorAll("button[data-result-item]")).toHaveLength(1);
    expect(popup.textContent).toContain("Result 8");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(select).toHaveBeenCalledOnce();
    expect(select.mock.calls[0]![0]).toMatchObject({ n: 8, index: 8 });
  });

  it("emits the selected result sets without changing the active result", async () => {
    const { container, copySql } = await mountNavigator([
      { columns: ["id"], rows: [[1]], sourceName: "first", sourceStatement: "SELECT 1" },
      { columns: ["id"], rows: [[2]], sourceName: "second", sourceStatement: "SELECT 2" },
    ]);
    const batchTrigger = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Batch actions"))!;
    batchTrigger.click();
    await nextTick();
    const action = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Copy as SQL"))!;
    action.click();
    await nextTick();
    expect(copySql).toHaveBeenCalledOnce();
    expect(copySql.mock.calls[0]?.[0]).toHaveLength(2);
  });

  it.each([
    ["Copy as SQL", "copySql"],
    ["Copy queries", "copyQuerySql"],
    ["Export XLSX", "exportXlsx"],
  ] as const)("%s preserves connection colors and only includes selected results matching the batch search", async (action, event) => {
    const mounted = await mountNavigator(
      [
        { columns: [], rows: [] },
        { columns: ["id"], rows: [[1]], sourceLabel: "apis", sourceStatement: "SELECT * FROM apis" },
        { columns: ["id"], rows: [[2]], sourceLabel: "menus", sourceStatement: "SELECT * FROM menus WHERE enabled = true" },
      ],
      true,
      "tabs",
      1,
      false,
      "#ef4444",
    );
    const markers = [...mounted.container.querySelectorAll<HTMLElement>("[data-result-connection-color]")];
    expect(markers.map((marker) => marker.style.backgroundColor)).toEqual(["#ef4444", "#ef4444"]);
    const { popup, filter } = await openBatchMenu(mounted.container);
    await filter("APIS");
    expect(popup.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(popup.textContent).toContain("2/2 selected");
    [...popup.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Clear")!.click();
    await nextTick();
    expect(popup.textContent).toContain("1/2 selected");
    await filter("enabled");
    expect(popup.querySelectorAll("label")[0]?.textContent).toContain("menus");
    [...popup.querySelectorAll("button")].find((button) => button.textContent?.includes(action))!.click();
    expect(mounted[event]).toHaveBeenCalledOnce();
    expect(mounted[event].mock.calls[0]?.[0].map((item: { index: number }) => item.index)).toEqual([2]);
    expect(mounted.select).not.toHaveBeenCalled();
    expect(markers.every((marker) => marker.isConnected && marker.style.backgroundColor === "#ef4444")).toBe(true);
  });

  it("disables XLSX export when the result view is inactive", async () => {
    const mounted = await mountNavigator(
      [
        { columns: ["id"], rows: [[1]], sourceStatement: "SELECT 1" },
        { columns: ["id"], rows: [[2]], sourceStatement: "SELECT 2" },
      ],
      false,
    );
    const { popup } = await openBatchMenu(mounted.container);
    const exportButton = [...popup.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Export XLSX"));

    expect(exportButton?.disabled).toBe(true);
  });

  it("selects and clears only visible results and restores hidden selections when the search is cleared", async () => {
    const { container } = await mountNavigator();
    const { popup, filter } = await openBatchMenu(container);
    await filter("8");
    expect(popup.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    const clear = [...popup.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Clear")!;
    const selectAll = [...popup.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Select all")!;
    clear.click();
    await nextTick();
    expect(popup.textContent).toContain("99/100 selected");
    await filter("");
    expect(popup.textContent).toContain("99/100 selected");
    await filter("8");
    selectAll.click();
    await nextTick();
    await filter("");
    expect(popup.textContent).toContain("100/100 selected");
    await filter("no matching result");
    expect(popup.querySelector('[role="status"]')?.textContent).toBe("No matches");
    expect([...popup.querySelectorAll("button")].filter((button) => button.textContent?.includes("Select all") || button.textContent?.includes("Clear")).every((button) => button.disabled)).toBe(true);
  });

  it("renders a dropdown selector instead of horizontal tabs when displayMode is list", async () => {
    const { container, select } = await mountNavigator(undefined, true, "list", 1, false, "#ef4444");
    expect(container.querySelector(".result-set-scroll")).toBeNull();
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Result 1"))!;
    expect(trigger).toBeTruthy();
    expect(trigger.querySelector("svg")).toBeTruthy();
    expect(trigger.querySelector<HTMLElement>("[data-result-connection-color]")?.style.backgroundColor).toBe("#ef4444");
    // No separate "All results (100)" button in list mode
    expect([...container.querySelectorAll("button")].some((button) => button.textContent?.includes("All results"))).toBe(false);

    trigger.click();
    await nextTick();
    await nextTick();
    const popup = document.querySelector('[data-slot="popover-content"]')!;
    expect(popup).toBeTruthy();
    const itemButton = [...popup.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Result 5"))!;
    expect(itemButton).toBeTruthy();
    itemButton.click();
    expect(select).toHaveBeenCalledOnce();
    expect(select.mock.calls[0]![0]).toMatchObject({ n: 5, index: 5 });
  });

  it("renders a single result item without dropdown chevron in list mode when there is only one result", async () => {
    const single: QueryResult = { columns: ["id"], rows: [[1]], sourceStatement: "SELECT 1" };
    const { container } = await mountNavigator([single], true, "list", 0, false, "#ef4444");
    expect(container.querySelector(".result-set-scroll")).toBeNull();
    const button = container.querySelector<HTMLButtonElement>("button")!;
    expect(button.textContent?.trim()).toBe("Result 1");
    expect(button.querySelector<HTMLElement>("[data-result-connection-color]")?.style.backgroundColor).toBe("#ef4444");
    // No dropdown chevron
    expect(button.querySelector("svg")).toBeNull();
  });

  it("falls back to the generic label in list mode when the active result is a filtered-out message", async () => {
    // activeIndex 0 is the storage index of the non-tabular server message.
    const { container } = await mountNavigator(undefined, true, "list", 0);
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Result sets"))!;
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).not.toContain("Result 1");
    // The dropdown stays usable and batch actions remain reachable.
    expect([...container.querySelectorAll("button")].some((button) => button.textContent?.includes("Batch actions"))).toBe(true);
  });

  it("falls back to the generic label for a single result whose storage index is not active", async () => {
    const single: QueryResult = { columns: ["id"], rows: [[1]], sourceStatement: "SELECT 1" };
    const message: QueryResult = { columns: ["Message"], rows: [["notice"]], server_message: true };
    const { container } = await mountNavigator([message, single], true, "list", 0);
    const button = container.querySelector<HTMLButtonElement>("button")!;
    expect(button.textContent?.trim()).toBe("Result sets");
    expect(button.querySelector("svg")).toBeNull();
  });

  it("uses flex-1 when hasSiblingRunTabs is false or omitted", async () => {
    const { container } = await mountNavigator();
    const region = container.querySelector("[data-result-set-tabs-region]")!;
    expect(region.classList.contains("flex-1")).toBe(true);
    expect(region.classList.contains("shrink-0")).toBe(false);
  });

  it("constrains width with shrink-0 max-w-[50%] when hasSiblingRunTabs is true", async () => {
    const { container } = await mountNavigator(undefined, true, "tabs", 1, true, "#ef4444");
    const region = container.querySelector("[data-result-set-tabs-region]")!;
    const markers = [...region.querySelectorAll<HTMLElement>("[data-result-connection-color]")];
    expect(markers).toHaveLength(100);
    expect(markers.every((marker) => marker.style.backgroundColor === "#ef4444")).toBe(true);
    expect(region.classList.contains("shrink-0")).toBe(true);
    expect(region.classList.contains("max-w-[50%]")).toBe(true);
    expect(region.classList.contains("flex-1")).toBe(false);
  });

  it("renders table-name tooltips below result tabs with pointer-events-none when tooltipSide is bottom (#15645)", async () => {
    vi.useFakeTimers();
    const results: QueryResult[] = [
      { columns: ["id"], rows: [[1]], sourceName: "users", sourceLabel: "app.users", sourceStatement: "SELECT * FROM users" },
      { columns: ["id"], rows: [[2]], sourceName: "orders", sourceLabel: "app.orders", sourceStatement: "SELECT * FROM orders" },
    ];
    const { container, select } = await mountNavigator(results, true, "tabs", 0, false, undefined, "bottom");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")];
    expect(buttons).toHaveLength(2);

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === buttons[1]) return { left: 120, right: 200, top: 8, bottom: 32, width: 80, height: 24 } as DOMRect;
      if (this.getAttribute("role") === "tooltip") {
        const top = Number.parseFloat(this.style.top || "0");
        const left = Number.parseFloat(this.style.left || "0");
        const width = 96;
        const height = 28;
        const surfaceTop = this.className.includes("translate-y-full") ? top - height : top;
        const surfaceLeft = this.className.includes("translate-x-1/2") ? left - width / 2 : left;
        return { left: surfaceLeft, right: surfaceLeft + width, top: surfaceTop, bottom: surfaceTop + height, width, height } as DOMRect;
      }
      return { left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 } as DOMRect;
    });

    try {
      vi.spyOn(buttons[1]!, "matches").mockImplementation((selector) => selector === ":hover");
      buttons[1]!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.runAllTimersAsync();
      await nextTick();

      const tooltip = document.querySelector<HTMLElement>("[role=tooltip]");
      expect(tooltip).toBeTruthy();
      expect(tooltip!.textContent).toBe("orders");
      expect(tooltip!.style.top).toBe("40px");
      expect(tooltip!.className).not.toContain("translate-y-full");
      expect(tooltip!.classList.contains("pointer-events-none")).toBe(true);

      buttons[1]!.click();
      expect(select).toHaveBeenCalledOnce();
      expect(select.mock.calls[0]?.[0]).toMatchObject({ index: 1, n: 2, label: "orders" });
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("keeps result-tab tooltips above tabs by default when not in fullscreen", async () => {
    vi.useFakeTimers();
    const results: QueryResult[] = [
      { columns: ["id"], rows: [[1]], sourceName: "users", sourceLabel: "app.users", sourceStatement: "SELECT * FROM users" },
      { columns: ["id"], rows: [[2]], sourceName: "orders", sourceLabel: "app.orders", sourceStatement: "SELECT * FROM orders" },
    ];
    const { container } = await mountNavigator(results, true, "tabs", 0);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")];

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === buttons[1]) return { left: 120, right: 200, top: 320, bottom: 344, width: 80, height: 24 } as DOMRect;
      if (this.getAttribute("role") === "tooltip") {
        const top = Number.parseFloat(this.style.top || "0");
        const left = Number.parseFloat(this.style.left || "0");
        const width = 96;
        const height = 28;
        const surfaceTop = this.className.includes("translate-y-full") ? top - height : top;
        const surfaceLeft = this.className.includes("translate-x-1/2") ? left - width / 2 : left;
        return { left: surfaceLeft, right: surfaceLeft + width, top: surfaceTop, bottom: surfaceTop + height, width, height } as DOMRect;
      }
      return { left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 } as DOMRect;
    });

    try {
      vi.spyOn(buttons[1]!, "matches").mockImplementation((selector) => selector === ":hover");
      buttons[1]!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.runAllTimersAsync();
      await nextTick();

      const tooltip = document.querySelector<HTMLElement>("[role=tooltip]");
      expect(tooltip).toBeTruthy();
      expect(tooltip!.style.top).toBe("312px");
      expect(tooltip!.className).toContain("translate-y-full");
      expect(tooltip!.classList.contains("pointer-events-none")).toBe(true);
    } finally {
      rectSpy.mockRestore();
    }
  });
});

describe("result-set rename", () => {
  const results = (): QueryResult[] => [
    { columns: ["id"], rows: [[1]], sourceLabel: "app.users", sourceLabelKind: "source", sourceStatement: "SELECT * FROM users" },
    { columns: ["id"], rows: [[2]], sourceLabel: "app.orders", sourceLabelKind: "source", sourceStatement: "SELECT * FROM orders" },
  ];

  function tabButtons(container: HTMLElement) {
    return [...container.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")];
  }

  async function startInlineEdit(container: HTMLElement, index = 0) {
    tabButtons(container)[index]!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await nextTick();
    return container.querySelector<HTMLInputElement>("[data-result-set-title-input]")!;
  }

  it("opens an inline input seeded with the current label on double click", async () => {
    const { container, select } = await mountNavigator(results());
    const input = await startInlineEdit(container);

    expect(input).toBeTruthy();
    expect(input.value).toBe("app.users");
    // 双击不能顺带切换结果集
    expect(select).not.toHaveBeenCalled();
    // 页签被输入框替换，避免双击时同时触发页签点击
    expect(tabButtons(container)).toHaveLength(1);
  });

  it("emits the trimmed title on Enter", async () => {
    const { container, rename } = await mountNavigator(results());
    const input = await startInlineEdit(container, 1);
    input.value = "  工单明细  ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await nextTick();

    expect(rename).toHaveBeenCalledOnce();
    expect(rename.mock.calls[0]?.[1]).toBe("工单明细");
    expect(rename.mock.calls[0]?.[0]).toMatchObject({ index: 1 });
    expect(container.querySelector("[data-result-set-title-input]")).toBeNull();
  });

  it("drops the edit on Escape without emitting a rename", async () => {
    const { container, rename } = await mountNavigator(results());
    const input = await startInlineEdit(container);
    input.value = "discarded";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    // Esc 后卸载输入框可能再触发 blur，必须保持空操作
    input.dispatchEvent(new Event("blur"));

    expect(rename).not.toHaveBeenCalled();
    expect(tabButtons(container)).toHaveLength(2);
  });

  it("seeds the editor with the custom name and keeps it when the title is unchanged", async () => {
    const custom = results();
    custom[0]!.customLabel = "工单头表";
    const { container, rename } = await mountNavigator(custom);
    const input = await startInlineEdit(container);

    expect(input.value).toBe("工单头表");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(rename).not.toHaveBeenCalled();
  });

  it("does not turn an automatic name into a custom name when left untouched", async () => {
    const { container, rename } = await mountNavigator(results());
    const input = await startInlineEdit(container);
    // 只点开输入框、不改内容就失焦：不能把自动名称固化成自定义名称
    input.dispatchEvent(new Event("blur"));

    expect(rename).not.toHaveBeenCalled();
  });

  it("opens the inline editor from the keyboard", async () => {
    const { container } = await mountNavigator(results());
    tabButtons(container)[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
    await nextTick();
    await nextTick();

    expect(container.querySelector<HTMLInputElement>("[data-result-set-title-input]")).toBeTruthy();
  });

  it("restores automatic naming through the context menu and disables it without a custom name", async () => {
    const custom = results();
    custom[0]!.customLabel = "工单头表";
    const { container, rename } = await mountNavigator(custom);
    tabButtons(container)[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }));
    await nextTick();
    const menu = document.querySelector<HTMLElement>("[data-dbx-context-menu]")!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>("button")];
    expect(items.map((item) => item.textContent?.trim())).toEqual(["Rename result set", "Restore auto name"]);
    items[1]!.click();

    expect(rename).toHaveBeenCalledOnce();
    expect(rename.mock.calls[0]?.[1]).toBe("");

    // 没有自定义名字时“恢复自动命名”不可用
    const plain = await mountNavigator(results());
    plain.container.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }));
    await nextTick();
    const plainMenu = [...document.querySelectorAll<HTMLElement>("[data-dbx-context-menu]")].at(-1)!;
    const restore = [...plainMenu.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === "Restore auto name")!;
    expect(restore.disabled).toBe(true);
  });

  it("renames the single result in list mode by double clicking its button", async () => {
    const single: QueryResult = { columns: ["id"], rows: [[1]], sourceLabel: "app.users", sourceStatement: "SELECT * FROM users" };
    const { container, rename } = await mountNavigator([single], true, "list", 0);
    const button = container.querySelector<HTMLButtonElement>("button")!;
    button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await nextTick();
    const input = container.querySelector<HTMLInputElement>("[data-result-set-title-input]")!;
    expect(input.value).toBe("app.users");
    input.value = "用户表";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(rename).toHaveBeenCalledOnce();
    expect(rename.mock.calls[0]?.[1]).toBe("用户表");
  });
});
