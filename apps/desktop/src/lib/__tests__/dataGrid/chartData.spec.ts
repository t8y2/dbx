import { describe, expect, it } from "vitest";
import { axisColumnLabel, buildQueryChartOption, chartableColumnIndexes, queryChartGroups, timeColumnTimestamps, toChartNumber, toChartTimestamp } from "@/lib/dataGrid/chartData";
import type { QueryResult } from "@/types/database";

function result(columns: string[], rows: QueryResult["rows"]): QueryResult {
  return {
    columns,
    rows,
    affected_rows: rows.length,
    execution_time_ms: 1,
  };
}

describe("chartData", () => {
  it("accepts finite numbers and numeric strings", () => {
    expect(toChartNumber(42)).toBe(42);
    expect(toChartNumber("42.5")).toBe(42.5);
    expect(toChartNumber(" 1e3 ")).toBe(1000);
  });

  it("rejects non-finite and non-numeric values", () => {
    expect(toChartNumber("")).toBeNull();
    expect(toChartNumber("abc")).toBeNull();
    expect(toChartNumber(null)).toBeNull();
    expect(toChartNumber(true)).toBeNull();
  });

  it("finds numeric columns returned as strings", () => {
    expect(
      chartableColumnIndexes(
        result(
          ["name", "decimal_total", "status"],
          [
            ["a", "12.34", "ok"],
            ["b", "56.78", "ok"],
          ],
        ),
      ),
    ).toEqual([1]);
  });

  it("disambiguates duplicate axis labels by index", () => {
    expect(axisColumnLabel(["amount", "amount"], 0)).toBe("amount #1");
    expect(axisColumnLabel(["amount", "amount"], 1)).toBe("amount #2");
  });

  describe("toChartTimestamp", () => {
    it("parses RFC3339 timestamps returned by InfluxDB", () => {
      expect(toChartTimestamp("2026-11-25T10:00:00Z")).toBe(Date.parse("2026-11-25T10:00:00Z"));
      expect(toChartTimestamp("2026-11-25T10:30:00.123Z")).toBe(Date.parse("2026-11-25T10:30:00.123Z"));
      expect(toChartTimestamp("2026-11-25T18:00:00+08:00")).toBe(Date.parse("2026-11-25T18:00:00+08:00"));
    });

    it("parses numeric epoch timestamps by magnitude (seconds/ms/us/ns)", () => {
      expect(toChartTimestamp(1700000000)).toBe(1700000000000);
      expect(toChartTimestamp(1700000000000)).toBe(1700000000000);
      expect(toChartTimestamp(1700000000000000)).toBe(1700000000000);
      expect(toChartTimestamp(1700000000000000000)).toBe(1700000000000);
      // 2000-01-01T00:00:00Z used to be rejected by the old 1e9 threshold.
      expect(toChartTimestamp(946684800)).toBe(946684800000);
    });

    it("parses numeric strings as epoch timestamps", () => {
      expect(toChartTimestamp("1700000000")).toBe(1700000000000);
      expect(toChartTimestamp(" 946684800 ")).toBe(946684800000);
      expect(toChartTimestamp("1700000000000")).toBe(1700000000000);
    });

    it("honors an explicit timestamp unit for ambiguous values", () => {
      expect(toChartTimestamp("946684800", "s")).toBe(946684800000);
      expect(toChartTimestamp(1700000000000, "ms")).toBe(1700000000000);
      expect(toChartTimestamp("1700000000000123", "us")).toBeCloseTo(1700000000000 + 0.123, 3);
      expect(toChartTimestamp("1700000000000123456", "ns")).toBeCloseTo(1700000000000 + 0.123456, 3);
    });

    it("preserves sub-millisecond precision from ISO strings and fine-grained epochs", () => {
      expect(toChartTimestamp("2026-11-25T10:00:00.123456Z")).toBeCloseTo(Date.parse("2026-11-25T10:00:00.123Z") + 0.456, 3);
      expect(toChartTimestamp(1700000000000123)).toBeCloseTo(1700000000000 + 0.123, 3);
      expect(toChartTimestamp("1700000000000123456")).toBeCloseTo(1700000000000 + 0.123456, 3);
    });

    it("rejects values that are not timestamps", () => {
      expect(toChartTimestamp("not a time")).toBeNull();
      expect(toChartTimestamp("42")).toBeNull();
      expect(toChartTimestamp(null)).toBeNull();
      expect(toChartTimestamp(true)).toBeNull();
      expect(toChartTimestamp(123)).toBeNull();
    });
  });

  describe("timeColumnTimestamps", () => {
    it("detects an RFC3339 time column and returns epoch ms per row", () => {
      const timed = result(
        ["time", "value"],
        [
          ["2026-11-25T10:00:00Z", 1],
          ["2026-11-25T10:30:00Z", 2],
          ["2026-11-25T10:35:00Z", 3],
        ],
      );
      expect(timeColumnTimestamps(timed, 0)).toEqual([Date.parse("2026-11-25T10:00:00Z"), Date.parse("2026-11-25T10:30:00Z"), Date.parse("2026-11-25T10:35:00Z")]);
    });

    it("returns null when any row lacks a parseable timestamp", () => {
      const mixed = result(
        ["time", "value"],
        [
          ["2026-11-25T10:00:00Z", 1],
          ["bad", 2],
        ],
      );
      expect(timeColumnTimestamps(mixed, 0)).toBeNull();
      expect(timeColumnTimestamps(mixed, 1)).toBeNull();
    });
  });

  describe("buildQueryChartOption", () => {
    const testResult = result(
      ["category", "sales", "cost"],
      [
        ["Product A", 150, 90],
        ["Product B", 280, 140],
      ],
    );

    it("returns null when xColumnIndex is negative or yColumnIndexes is empty", () => {
      expect(buildQueryChartOption(testResult, { chartType: "bar", xColumnIndex: -1, yColumnIndexes: [1] })).toBeNull();
      expect(buildQueryChartOption(testResult, { chartType: "bar", xColumnIndex: 0, yColumnIndexes: [] })).toBeNull();
      expect(buildQueryChartOption(testResult, { chartType: "bar", xColumnIndex: 0, yColumnIndexes: [99] })).toBeNull();
    });

    it("builds bar chart with showLabels disabled by default", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "bar",
        xColumnIndex: 0,
        yColumnIndexes: [1],
      });

      expect(option).not.toBeNull();
      expect(option?.grid).toEqual({ left: 60, right: 20, top: 20, bottom: 40 });
      expect(option?.series).toHaveLength(1);
      expect(option?.series[0]).toMatchObject({
        name: "sales",
        type: "bar",
        data: [150, 280],
        label: {
          show: false,
          position: "top",
          color: "#333",
          fontSize: 11,
        },
      });
      expect(option?.series[0].labelLayout).toBeUndefined();
    });

    it("builds bar chart with showLabels enabled and dark theme", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "bar",
        xColumnIndex: 0,
        yColumnIndexes: [1, 2],
        showLabels: true,
        isDark: true,
      });

      expect(option).not.toBeNull();
      expect(option?.grid).toEqual({ left: 60, right: 20, top: 28, bottom: 40 });
      expect(option?.series).toHaveLength(2);
      expect(option?.series[0].label).toEqual({
        show: true,
        position: "top",
        color: "#ccc",
        fontSize: 11,
      });
      expect(option?.series[1].label).toEqual({
        show: true,
        position: "top",
        color: "#ccc",
        fontSize: 11,
      });
      expect(option?.series[0].labelLayout).toEqual({ hideOverlap: true });
      expect(option?.series[1].labelLayout).toEqual({ hideOverlap: true });
    });

    it("builds line chart with showLabels enabled", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showLabels: true,
        isDark: false,
      });

      expect(option).not.toBeNull();
      expect(option?.series[0]).toMatchObject({
        name: "sales",
        type: "line",
        smooth: true,
        data: [150, 280],
        label: {
          show: true,
          position: "top",
          color: "#333",
        },
      });
    });

    it("builds a time axis with [timestamp, value] pairs when the user selects time", () => {
      const timed = result(
        ["time", "usage", "idle"],
        [
          ["2026-11-25T10:00:00Z", 10, 90],
          ["2026-11-25T10:30:00Z", 20, 80],
          ["2026-11-25T10:35:00Z", 30, 70],
        ],
      );
      const option = buildQueryChartOption(timed, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1, 2],
        xAxisType: "time",
      });

      expect(option?.xAxis).toMatchObject({ type: "time" });
      expect(option?.xAxis).not.toHaveProperty("data");
      expect(option?.series[0].data).toEqual([
        [Date.parse("2026-11-25T10:00:00Z"), 10],
        [Date.parse("2026-11-25T10:30:00Z"), 20],
        [Date.parse("2026-11-25T10:35:00Z"), 30],
      ]);
      expect(option?.series[1].data).toEqual([
        [Date.parse("2026-11-25T10:00:00Z"), 90],
        [Date.parse("2026-11-25T10:30:00Z"), 80],
        [Date.parse("2026-11-25T10:35:00Z"), 70],
      ]);
    });

    it("keeps a category axis when X is not a time column", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
      });
      expect(option?.xAxis).toMatchObject({ type: "category", data: ["Product A", "Product B"] });
      expect(option?.series[0].data).toEqual([150, 280]);
    });

    it("disables smoothing on a time axis so unevenly spaced points cannot loop back", () => {
      const timed = result(
        ["time", "value"],
        [
          ["2026-11-25T10:00:00Z", 100],
          ["2026-11-25T14:00:00Z", 90],
          ["2026-11-25T14:05:00Z", 80],
          ["2026-11-25T14:05:30Z", 10],
          ["2026-11-25T14:06:00Z", 5],
        ],
      );
      const option = buildQueryChartOption(timed, { chartType: "line", xColumnIndex: 0, yColumnIndexes: [1], xAxisType: "time" });
      expect(option?.xAxis).toMatchObject({ type: "time" });
      expect(option?.series[0].smooth).toBe(false);

      const forcedTime = buildQueryChartOption(timed, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        xAxisType: "time",
      });
      expect(forcedTime?.series[0].smooth).toBe(false);
    });

    it("keeps smoothing on a category axis", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
      });
      expect(option?.series[0].smooth).toBe(true);
    });

    it("hides point symbols on a line chart by default", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
      });
      expect(option?.series[0].showSymbol).toBe(false);
    });

    it("lets the user turn point symbols back on", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showSymbol: true,
      });
      expect(option?.series[0].showSymbol).toBe(true);
    });

    it("shows value labels without drawing markers when only showLabels is on", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showLabels: true,
      });
      // ECharts skips line labels entirely when showSymbol is false; keep the
      // symbols enabled for labels but collapse them to zero size.
      expect(option?.series[0].showSymbol).toBe(true);
      expect(option?.series[0].symbolSize).toBe(0);
    });

    it("keeps visible markers when both showLabels and showSymbol are on", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showLabels: true,
        showSymbol: true,
      });
      expect(option?.series[0].showSymbol).toBe(true);
      expect(option?.series[0].symbolSize).toBeUndefined();
    });

    it("keeps the single-point marker visible when showLabels is also on", () => {
      const single = result(["category", "value"], [["only", 42]]);
      const option = buildQueryChartOption(single, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showLabels: true,
      });
      expect(option?.series[0].showSymbol).toBe(true);
      expect(option?.series[0].symbolSize).toBeUndefined();
    });

    it("shows a marker when a line chart has only one data point", () => {
      const single = result(["time", "value"], [["2026-11-25T10:00:00Z", 42]]);
      const option = buildQueryChartOption(single, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
      });
      expect(option?.series[0].showSymbol).toBe(true);
    });

    it("shows a marker for the only valid point on a time axis", () => {
      const single = result(["time", "value"], [["2026-11-25T10:00:00Z", 42]]);
      const option = buildQueryChartOption(single, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        xAxisType: "time",
      });
      expect(option?.series[0].showSymbol).toBe(true);
    });

    it("does not force a marker on single-point bar series", () => {
      const single = result(["category", "value"], [["only", 42]]);
      const option = buildQueryChartOption(single, {
        chartType: "bar",
        xColumnIndex: 0,
        yColumnIndexes: [1],
      });
      expect(option?.series[0]).not.toHaveProperty("showSymbol");
    });

    it("does not add a symbol setting to bar series", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "bar",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showSymbol: true,
      });
      expect(option?.series[0]).not.toHaveProperty("showSymbol");
    });

    it("lets the user override smoothing on either axis type", () => {
      const timed = result(
        ["time", "value"],
        [
          ["2026-11-25T10:00:00Z", 10],
          ["2026-11-25T10:30:00Z", 5],
        ],
      );
      const forcedOn = buildQueryChartOption(timed, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        smooth: true,
      });
      expect(forcedOn?.series[0].smooth).toBe(true);

      const forcedOff = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        smooth: false,
      });
      expect(forcedOff?.series[0].smooth).toBe(false);
    });

    it("uses a logarithmic Y axis when the user selects it", () => {
      const logAxis = buildQueryChartOption(testResult, {
        chartType: "bar",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        yAxisType: "log",
      });
      expect(logAxis?.yAxis).toMatchObject({ type: "log" });

      const linearAxis = buildQueryChartOption(testResult, {
        chartType: "bar",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        yAxisType: "value",
      });
      expect(linearAxis?.yAxis).toMatchObject({ type: "value" });
    });

    it("uses time axis for numeric epoch X column when selected", () => {
      const timed = result(
        ["ts", "value"],
        [
          [1700000000, 1],
          [1700000300, 2],
        ],
      );
      const option = buildQueryChartOption(timed, { chartType: "line", xColumnIndex: 0, yColumnIndexes: [1], xAxisType: "time" });
      expect(option?.xAxis).toMatchObject({ type: "time" });
      expect(option?.series[0].data).toEqual([
        [1700000000000, 1],
        [1700000300000, 2],
      ]);
    });

    it.each(["line", "bar"] as const)("keeps missing and malformed timestamps out of the %s value axis", (chartType) => {
      const timed = result(
        ["time", "usage", "idle"],
        [
          ["2026-11-25T10:00:00Z", 10, 5],
          [null, 1e12, 2e12],
          ["not-a-time", 3e12, 4e12],
          ["2026-11-25T10:30:00Z", 30, 15],
        ],
      );
      const option = buildQueryChartOption(timed, { chartType, xColumnIndex: 0, yColumnIndexes: [1, 2], xAxisType: "time" });
      expect(option?.xAxis).toMatchObject({ type: "time" });
      expect(option?.series[0].data).toEqual([
        [Date.parse("2026-11-25T10:00:00Z"), 10],
        [null, null],
        [null, null],
        [Date.parse("2026-11-25T10:30:00Z"), 30],
      ]);
      expect(option?.series[1].data).toEqual([
        [Date.parse("2026-11-25T10:00:00Z"), 5],
        [null, null],
        [null, null],
        [Date.parse("2026-11-25T10:30:00Z"), 15],
      ]);

      const category = buildQueryChartOption(timed, { chartType, xColumnIndex: 0, yColumnIndexes: [1, 2] });
      expect(category?.xAxis).toMatchObject({ type: "category", data: ["2026-11-25T10:00:00Z", "", "not-a-time", "2026-11-25T10:30:00Z"] });
      expect(category?.series[0].data).toEqual([10, 1e12, 3e12, 30]);
      expect(category?.series[1].data).toEqual([5, 2e12, 4e12, 15]);
    });

    it.each(["line", "bar"] as const)("keeps valid duplicate timestamps in sorted %s groups", (chartType) => {
      const earlier = Date.parse("2026-11-25T10:00:00Z");
      const later = Date.parse("2026-11-25T10:30:00Z");
      const timed = result(
        ["time", "value", "site"],
        [
          [later, 30, "east"],
          [earlier, 40, "west"],
          [earlier, 10, "east"],
          [null, 1e12, "west"],
          [earlier, 20, "east"],
          ["not-a-time", 2e12, "east"],
          [later, "not-a-number", "west"],
        ],
      );
      const groups = queryChartGroups(timed, 2, 1);
      const option = buildQueryChartOption(timed, { chartType, xColumnIndex: 0, yColumnIndexes: [1], xAxisType: "time", groups: groups ?? undefined });
      expect(option?.series).toMatchObject([
        {
          name: "east",
          type: chartType,
          data: [
            [earlier, 10],
            [earlier, 20],
            [later, 30],
          ],
        },
        { name: "west", type: chartType, data: [[earlier, 40]] },
      ]);
      expect(option?.series[1].showSymbol).toBe(chartType === "line" ? true : undefined);
    });

    it("forces a category axis when xAxisType is category even for timestamp values", () => {
      const timed = result(
        ["time", "value"],
        [
          ["2026-11-25T10:00:00Z", 10],
          ["2026-11-25T10:30:00Z", 20],
        ],
      );
      const option = buildQueryChartOption(timed, { chartType: "line", xColumnIndex: 0, yColumnIndexes: [1], xAxisType: "category" });
      expect(option?.xAxis).toMatchObject({ type: "category", data: ["2026-11-25T10:00:00Z", "2026-11-25T10:30:00Z"] });
      expect(option?.series[0].data).toEqual([10, 20]);
    });

    it("does not infer a time axis: timestamp-like values stay categorical by default", () => {
      const timed = result(
        ["time", "value"],
        [
          ["2026-11-25T10:00:00Z", 10],
          ["2026-11-25T10:30:00Z", 20],
        ],
      );
      const option = buildQueryChartOption(timed, { chartType: "line", xColumnIndex: 0, yColumnIndexes: [1] });
      expect(option?.xAxis).toMatchObject({ type: "category", data: ["2026-11-25T10:00:00Z", "2026-11-25T10:30:00Z"] });
      expect(option?.series[0].data).toEqual([10, 20]);
    });

    it("keeps numeric-string epoch rows when the user selects a time axis", () => {
      const timed = result(
        ["ts", "value"],
        [
          ["1700000000", 1],
          ["946684800", 2],
        ],
      );
      const option = buildQueryChartOption(timed, { chartType: "line", xColumnIndex: 0, yColumnIndexes: [1], xAxisType: "time" });
      expect(option?.series[0].data).toEqual([
        [1700000000000, 1],
        [946684800000, 2],
      ]);
    });

    it("applies an explicit timestamp unit to the selected time axis", () => {
      const timed = result(
        ["ts", "value"],
        [
          ["1700000000000123", 1],
          ["1700000000000456", 2],
        ],
      );
      const option = buildQueryChartOption(timed, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        xAxisType: "time",
        timestampUnit: "us",
      });
      const data = option?.series[0].data as [number, number][];
      expect(data[0][0]).toBeCloseTo(1700000000000.123, 3);
      expect(data[1][0]).toBeCloseTo(1700000000000.456, 3);
      expect(data[1][0]).toBeGreaterThan(data[0][0]);
    });

    it("draws a step line and disables smoothing when requested", () => {
      const stepped = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        stepLine: true,
        smooth: true,
      });
      expect(stepped?.series[0]).toMatchObject({ type: "line", step: "end", smooth: false });

      const straight = buildQueryChartOption(testResult, {
        chartType: "line",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        stepLine: false,
      });
      expect(straight?.series[0]).not.toHaveProperty("step");
    });

    it("does not add a step setting to bar series", () => {
      const option = buildQueryChartOption(testResult, {
        chartType: "bar",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        stepLine: true,
      });
      expect(option?.series[0]).not.toHaveProperty("step");
    });

    it("pie chart keeps string category labels even when X is a time column", () => {
      const timed = result(
        ["time", "value"],
        [
          ["2026-11-25T10:00:00Z", 10],
          ["2026-11-25T10:30:00Z", 20],
        ],
      );
      const option = buildQueryChartOption(timed, { chartType: "pie", xColumnIndex: 0, yColumnIndexes: [1] });
      expect(option?.series[0].data).toEqual([
        { name: "2026-11-25T10:00:00Z", value: 10 },
        { name: "2026-11-25T10:30:00Z", value: 20 },
      ]);
    });

    it("builds pie chart formatting values when showLabels is enabled", () => {
      const withoutLabels = buildQueryChartOption(testResult, {
        chartType: "pie",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showLabels: false,
      });
      expect(withoutLabels?.series[0].label).toEqual({
        show: true,
        formatter: "{b}",
        color: "#333",
        fontSize: 11,
      });

      const withLabels = buildQueryChartOption(testResult, {
        chartType: "pie",
        xColumnIndex: 0,
        yColumnIndexes: [1],
        showLabels: true,
      });
      expect(withLabels?.series[0].label).toEqual({
        show: true,
        formatter: "{b}: {c}",
        color: "#333",
        fontSize: 11,
      });
    });
  });
});
