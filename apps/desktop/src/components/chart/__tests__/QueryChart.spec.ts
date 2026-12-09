// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import QueryChart from "../QueryChart.vue";
import type { QueryResult } from "@/types/database";
import { useSettingsStore } from "@/stores/settingsStore";
import { setUiAnimationsEnabled } from "@/lib/app/appMotion";
import { MAX_GROUPED_CHART_SERIES } from "@/lib/dataGrid/chartData";

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/composables/useTheme", () => ({
  useTheme: () => ({ isDark: { value: false } }),
}));

vi.mock("echarts/core", () => ({ use: vi.fn() }));
vi.mock("echarts/renderers", () => ({ CanvasRenderer: {} }));
vi.mock("echarts/charts", () => ({ LineChart: {}, BarChart: {}, PieChart: {} }));
vi.mock("echarts/components", () => ({ GridComponent: {}, LegendComponent: {}, TooltipComponent: {} }));

vi.mock("vue-echarts", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      name: "VChart",
      props: { option: { type: Object, default: () => ({}) } },
      setup: (props) => () => h("div", { "data-chart-option": JSON.stringify(props.option) }),
    }),
  };
});

function createQueryResult(): QueryResult {
  return {
    columns: ["item", "amount"],
    rows: [
      ["A", 100],
      ["B", 200],
    ],
    affected_rows: 2,
    execution_time_ms: 5,
  };
}

describe("QueryChart", () => {
  let app: App | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (app) {
      app.unmount();
      app = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    setUiAnimationsEnabled(false);
    localStorage.clear();
  });

  async function openSettings() {
    (container!.querySelector('[data-testid="query-chart-settings-btn"]') as HTMLButtonElement).click();
    await nextTick();
  }

  async function flush() {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
  }

  async function openSelect(triggerTestId: string) {
    const trigger = document.querySelector(`[data-testid="${triggerTestId}"]`) as HTMLElement;
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await flush();
  }

  async function chooseSelectOption(triggerTestId: string, optionText: string) {
    await openSelect(triggerTestId);
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((item) => item.textContent?.trim() === optionText);
    expect(option).not.toBeNull();
    option!.focus();
    option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
  }

  it("updates both axes when the shared data font changes", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    useSettingsStore().updateEditorSettings({ tableFontFamily: "Tahoma", tableFontSize: 18 });
    await nextTick();
    const chart = container!.querySelector("[data-chart-option]")!;
    expect(JSON.parse(chart.getAttribute("data-chart-option")!)).toMatchObject({
      xAxis: { axisLabel: { fontFamily: "Tahoma", fontSize: 17 } },
      yAxis: { axisLabel: { fontFamily: "Tahoma", fontSize: 17 } },
    });
  });

  it("toggles showLabels from the settings dialog and updates chart option", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();

    (container!.querySelector('[data-testid="query-chart-settings-btn"]') as HTMLButtonElement).click();
    await nextTick();

    const btn = document.querySelector('[data-testid="query-chart-show-labels"]') as HTMLInputElement;
    expect(btn).not.toBeNull();

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    let option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].label.show).toBe(false);

    btn.click();
    await nextTick();

    expect(localStorage.getItem("dbx-query-chart-show-labels")).toBe("true");
    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].label.show).toBe(true);
    expect(option.series[0].label.position).toBe("top");

    btn.click();
    await nextTick();

    expect(localStorage.getItem("dbx-query-chart-show-labels")).toBe("false");
    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].label.show).toBe(false);
  });

  it("defaults to a category axis without auto-detecting a time axis", async () => {
    app = createApp(QueryChart, {
      result: {
        columns: ["time", "value"],
        rows: [
          ["2026-11-25T10:00:00Z", 1],
          ["2026-11-25T10:30:00Z", 2],
        ],
        affected_rows: 2,
        execution_time_ms: 1,
      },
    });
    app.mount(container!);
    await nextTick();

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    const option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.xAxis.type).toBe("category");
  });

  it("updates motion on grouped results and still limits the number of series", async () => {
    const result = ref<QueryResult>({
      ...createQueryResult(),
      columns: ["item", "amount", "team"],
      rows: [
        ["A", 100, "red"],
        ["B", 200, "blue"],
      ],
    });
    app = createApp({ render: () => h(QueryChart, { result: result.value }) });
    app.mount(container!);
    await nextTick();

    async function groupByTeam() {
      const select = container!.querySelector<HTMLElement>('[aria-label="chart.groupBy"]')!;
      select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await flush();
      const team = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((item) => item.textContent?.trim() === "team")!;
      team.focus();
      team.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flush();
    }
    const renderedOption = () => JSON.parse(container!.querySelector("[data-chart-option]")!.getAttribute("data-chart-option")!);
    await groupByTeam();
    const grouped = renderedOption();
    expect(grouped.series).toHaveLength(2);
    expect(grouped.animation).toBe(false);

    setUiAnimationsEnabled(true);
    await nextTick();
    expect(renderedOption()).toEqual({ ...grouped, animation: true });

    result.value = { ...result.value, rows: Array.from({ length: MAX_GROUPED_CHART_SERIES + 1 }, (_, index) => ["A", index, `team-${index}`]) };
    await nextTick();
    await groupByTeam();
    expect(container!.querySelector("[data-chart-option]")).toBeNull();
    expect(container!.textContent).toContain("chart.groupLimit");
  });

  it("warns and offers to go back to category when time axis has no valid data", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();
    await openSettings();
    await chooseSelectOption("query-chart-x-axis-type", "chart.xAxisTime");

    const warning = container!.querySelector('[data-testid="query-chart-time-axis-empty"]');
    expect(warning).not.toBeNull();
    expect(warning!.textContent).toContain("chart.timeAxisNoData");

    const backButton = container!.querySelector('[data-testid="query-chart-time-axis-empty-back"]') as HTMLButtonElement;
    expect(backButton).not.toBeNull();
    backButton.click();
    await nextTick();

    expect(container!.querySelector('[data-testid="query-chart-time-axis-empty"]')).toBeNull();
    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    expect(JSON.parse(vchart.getAttribute("data-chart-option") || "{}").xAxis.type).toBe("category");
  });

  it("does not warn when the X column has valid time data", async () => {
    app = createApp(QueryChart, {
      result: {
        columns: ["time", "value"],
        rows: [
          ["2026-11-25T10:00:00Z", 1],
          ["2026-11-25T10:30:00Z", 2],
        ],
        affected_rows: 2,
        execution_time_ms: 1,
      },
    });
    app.mount(container!);
    await nextTick();
    await openSettings();
    await chooseSelectOption("query-chart-x-axis-type", "chart.xAxisTime");

    expect(container!.querySelector('[data-testid="query-chart-time-axis-empty"]')).toBeNull();
    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    expect(JSON.parse(vchart.getAttribute("data-chart-option") || "{}").xAxis.type).toBe("time");
  });

  it("does not hide pie chart when time axis has no parseable data", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();
    await openSettings();
    await chooseSelectOption("query-chart-x-axis-type", "chart.xAxisTime");
    expect(container!.querySelector('[data-testid="query-chart-time-axis-empty"]')).not.toBeNull();

    const pieButton = Array.from(container!.querySelectorAll("button")).find((item) => item.textContent?.includes("chart.pie")) as HTMLButtonElement | undefined;
    expect(pieButton).toBeDefined();
    pieButton!.click();
    await nextTick();

    expect(container!.querySelector('[data-testid="query-chart-time-axis-empty"]')).toBeNull();
    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    expect(JSON.parse(vchart.getAttribute("data-chart-option") || "{}").series[0].type).toBe("pie");
  });

  it("opens a settings dialog with chart configuration options", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();

    const settingsBtn = container!.querySelector('[data-testid="query-chart-settings-btn"]') as HTMLButtonElement;
    expect(settingsBtn).not.toBeNull();
    // The settings controls live in a dialog, not in the toolbar.
    expect(container!.querySelector('[data-testid="query-chart-x-axis-type"]')).toBeNull();
    expect(container!.querySelector('[data-testid="query-chart-show-labels-btn"]')).toBeNull();

    settingsBtn.click();
    await nextTick();

    expect(document.querySelector('[data-testid="query-chart-settings-dialog"]')).not.toBeNull();
    for (const testId of ["query-chart-x-axis-type", "query-chart-y-axis-type", "query-chart-timestamp-unit", "query-chart-smooth", "query-chart-step-line", "query-chart-show-symbol", "query-chart-show-labels", "query-chart-time-precision-hint"]) {
      expect(document.querySelector(`[data-testid="${testId}"]`)).not.toBeNull();
    }
  });

  it("offers only category and time axis types in the settings dialog", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();
    await openSettings();

    await openSelect("query-chart-x-axis-type");
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map((item) => item.textContent?.trim());
    expect(options).toEqual(["chart.xAxisCategory", "chart.xAxisTime"]);
  });

  it("draws a step line from the settings dialog", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();
    const lineButton = Array.from(container!.querySelectorAll("button")).find((btn) => btn.textContent?.includes("chart.line")) as HTMLButtonElement;
    lineButton.click();
    await nextTick();
    await openSettings();

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    let option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0]).not.toHaveProperty("step");

    const stepSwitch = document.querySelector('[data-testid="query-chart-step-line"]') as HTMLElement;
    stepSwitch.click();
    await nextTick();

    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].step).toBe("end");
    expect(option.series[0].smooth).toBe(false);

    stepSwitch.click();
    await nextTick();
    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0]).not.toHaveProperty("step");
  });

  it("keeps a category axis when columns are plotted as X even after selecting time", async () => {
    const singleRow: QueryResult = {
      columns: ["time", "mar", "jan", "feb"],
      rows: [["2026-11-25T10:00:00Z", 9, 3, 6]],
      affected_rows: 1,
      execution_time_ms: 5,
    };
    app = createApp(QueryChart, { result: singleRow });
    app.mount(container!);
    await nextTick();

    const lineButton = Array.from(container!.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "chart.line") as HTMLButtonElement;
    lineButton.click();
    await nextTick();
    await openSettings();
    await chooseSelectOption("query-chart-x-axis-type", "chart.xAxisTime");

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    let option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.xAxis.type).toBe("time");

    // Close the dialog, then enable the single-row column mode.
    (container!.querySelector('[data-testid="query-chart-settings-btn"]') as HTMLButtonElement).click();
    await nextTick();
    const columnsButton = Array.from(container!.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "chart.columnsAsXAxis") as HTMLButtonElement;
    columnsButton.click();
    await nextTick();

    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.xAxis.type).toBe("category");
    expect(option.xAxis.data).toEqual(["mar"]);
  });

  it("draws no point symbols by default and toggles them from the settings dialog", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();

    const lineButton = Array.from(container!.querySelectorAll("button")).find((btn) => btn.textContent?.includes("chart.line")) as HTMLButtonElement;
    lineButton.click();
    await nextTick();
    (container!.querySelector('[data-testid="query-chart-settings-btn"]') as HTMLButtonElement).click();
    await nextTick();

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    let option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].showSymbol).toBe(false);

    const symbolSwitch = document.querySelector('[data-testid="query-chart-show-symbol"]') as HTMLElement;
    symbolSwitch.click();
    await nextTick();

    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].showSymbol).toBe(true);

    symbolSwitch.click();
    await nextTick();

    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].showSymbol).toBe(false);
  });

  it("applies the smoothing switch to the chart option", async () => {
    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();

    const lineButton = Array.from(container!.querySelectorAll("button")).find((btn) => btn.textContent?.includes("chart.line")) as HTMLButtonElement;
    expect(lineButton).not.toBeNull();
    lineButton.click();
    await nextTick();
    (container!.querySelector('[data-testid="query-chart-settings-btn"]') as HTMLButtonElement).click();
    await nextTick();

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    let option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].smooth).toBe(true); // category axis default

    const smoothSwitch = document.querySelector('[data-testid="query-chart-smooth"]') as HTMLElement;
    smoothSwitch.click();
    await nextTick();

    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].smooth).toBe(false);
  });

  it("applies the timestamp unit from the settings dialog to a time axis", async () => {
    app = createApp(QueryChart, {
      result: {
        columns: ["ts", "value"],
        rows: [
          ["1700000000000123", 1],
          ["1700000000000456", 2],
        ],
        affected_rows: 2,
        execution_time_ms: 1,
      },
    });
    app.mount(container!);
    await nextTick();
    await openSettings();
    await chooseSelectOption("query-chart-x-axis-type", "chart.xAxisTime");
    await chooseSelectOption("query-chart-timestamp-unit", "chart.timestampUnitMicrosecond");

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    const option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.xAxis.type).toBe("time");
    expect(option.series[0].data[0][0]).toBeCloseTo(1700000000000.123, 3);
    expect(option.series[0].data[1][0]).toBeCloseTo(1700000000000.456, 3);
  });

  it("initializes showLabels from localStorage if previously enabled", async () => {
    localStorage.setItem("dbx-query-chart-show-labels", "true");

    app = createApp(QueryChart, { result: createQueryResult() });
    app.mount(container!);
    await nextTick();

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    const option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series[0].label.show).toBe(true);
  });

  it("renders check indicators for selected y columns and updates chart option on toggle", async () => {
    const multiResult: QueryResult = {
      columns: ["item", "val1", "val2"],
      rows: [
        ["A", 10, 20],
        ["B", 30, 40],
      ],
      affected_rows: 2,
      execution_time_ms: 1,
    };
    app = createApp(QueryChart, { result: multiResult });
    app.mount(container!);
    await nextTick();

    const trigger = container!.querySelector(".max-w-48") as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    trigger.click();
    await nextTick();

    const items = document.querySelectorAll('[role="menuitemcheckbox"]');
    expect(items.length).toBe(2);

    // Initial state: first numeric column (val1) is selected, second (val2) is not
    expect(items[0].getAttribute("aria-checked")).toBe("true");
    expect(items[0].querySelector("svg")).not.toBeNull();
    expect(items[1].getAttribute("aria-checked")).toBe("false");
    expect(items[1].querySelector("svg")).toBeNull();

    const vchart = container!.querySelector("[data-chart-option]") as HTMLDivElement;
    let option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series.map((s: { name: string }) => s.name)).toEqual(["val1"]);

    // Click on item 1 (val2) to select it
    (items[1] as HTMLElement).click();
    await nextTick();

    expect(items[0].getAttribute("aria-checked")).toBe("true");
    expect(items[0].querySelector("svg")).not.toBeNull();
    expect(items[1].getAttribute("aria-checked")).toBe("true");
    expect(items[1].querySelector("svg")).not.toBeNull();

    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series.map((s: { name: string }) => s.name)).toEqual(["val1", "val2"]);

    // Click on item 0 (val1) to deselect it
    (items[0] as HTMLElement).click();
    await nextTick();

    expect(items[0].getAttribute("aria-checked")).toBe("false");
    expect(items[0].querySelector("svg")).toBeNull();
    expect(items[1].getAttribute("aria-checked")).toBe("true");
    expect(items[1].querySelector("svg")).not.toBeNull();

    option = JSON.parse(vchart.getAttribute("data-chart-option") || "{}");
    expect(option.series.map((s: { name: string }) => s.name)).toEqual(["val2"]);
  });

  it("plots selected single-row columns in result order and restores row plotting", async () => {
    const singleRow: QueryResult = {
      columns: ["item", "mar", "jan", "feb"],
      rows: [["A", 9, 3, 6]],
      affected_rows: 1,
      execution_time_ms: 5,
    };
    const result = ref(singleRow);
    app = createApp({ setup: () => () => h(QueryChart, { result: result.value }) });
    app.mount(container!);
    await nextTick();

    function button(label: string) {
      return Array.from(container!.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
    }

    function chartOption() {
      const option = container!.querySelector("[data-chart-option]")?.getAttribute("data-chart-option");
      return JSON.parse(option ?? "{}");
    }

    button("chart.line")!.click();
    await nextTick();
    button("mar")!.click();
    await nextTick();

    const columns = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'));
    // Select in reverse order to verify that the chart still follows the result columns.
    columns.find((item) => item.textContent?.trim() === "feb")!.click();
    await nextTick();
    columns.find((item) => item.textContent?.trim() === "jan")!.click();
    await nextTick();

    button("chart.columnsAsXAxis")!.click();
    await nextTick();
    let option = chartOption();
    expect(option.xAxis.data).toEqual(["mar", "jan", "feb"]);
    expect(option.series).toEqual([expect.objectContaining({ type: "line", data: [9, 3, 6] })]);

    button("chart.columnsAsXAxis")!.click();
    await nextTick();
    option = chartOption();
    expect(option.xAxis.data).toEqual(["A"]);
    expect(option.series).toHaveLength(3);

    button("chart.columnsAsXAxis")!.click();
    await nextTick();
    result.value = {
      ...singleRow,
      rows: [
        ["A", 9, 3, 6],
        ["B", 12, 4, 8],
      ],
      affected_rows: 2,
    };
    await nextTick();
    expect(button("chart.columnsAsXAxis")).toBeUndefined();
    option = chartOption();
    expect(option.xAxis.data).toEqual(["A", "B"]);
    expect(option.series).toEqual([expect.objectContaining({ type: "line", data: [9, 12] })]);

    result.value = singleRow;
    await nextTick();
    expect(button("chart.columnsAsXAxis")?.getAttribute("aria-pressed")).toBe("false");
    expect(chartOption().xAxis.data).toEqual(["A"]);
  });
});
