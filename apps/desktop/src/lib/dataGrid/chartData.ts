import type { QueryResult } from "@/types/database";

export function toChartNumber(value: QueryResult["rows"][number][number]): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  if (trimmed === "") return null;

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isChartableValue(value: QueryResult["rows"][number][number]): boolean {
  return toChartNumber(value) !== null;
}

export function chartableColumnIndexes(result: QueryResult): number[] {
  return result.columns.map((_, index) => index).filter((index) => result.rows.some((row) => isChartableValue(row[index])));
}

/**
 * Unit of an epoch value. "auto" infers by magnitude only; an explicit unit
 * should be used when the column is ambiguous (for example 946684800, which
 * is year 2000 in seconds but far too small for milliseconds).
 */
export type TimestampUnit = "auto" | "s" | "ms" | "us" | "ns";

const NUMERIC_EPOCH = /^[+-]?\d+(?:\.\d+)?$/;
const ISO_FRACTION = /^(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2})\.(\d{3})(\d+)(Z|[+-]\d{2}:?\d{2})?$/;

function epochToMilliseconds(value: number, unit: TimestampUnit): number | null {
  if (!Number.isFinite(value)) return null;

  switch (unit) {
    case "s":
      return value * 1000;
    case "ms":
      return value;
    case "us":
      return value / 1000;
    case "ns":
      return value / 1e6;
    case "auto": {
      const abs = Math.abs(value);
      // InfluxDB commonly returns ns (1e18), but drivers also return us, ms
      // and seconds. The seconds floor is 1e8 so 2000-01-01 (946684800) is
      // accepted instead of silently dropping the row.
      if (abs >= 1e17) return value / 1e6;
      if (abs >= 1e14) return value / 1e3;
      if (abs >= 1e11) return value;
      if (abs >= 1e8) return value * 1000;
      return null;
    }
  }
}

/**
 * Parse a cell value into an epoch-millisecond timestamp for a time axis.
 * ECharts uses milliseconds, so sub-ms input is kept as a fractional part
 * instead of being truncated. That preserves microsecond/nanosecond spacing
 * when points fall inside the same millisecond.
 */
export function toChartTimestamp(value: QueryResult["rows"][number][number], unit: TimestampUnit = "auto"): number | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;

    // Drivers often return epoch values as strings; Date.parse would reject
    // them (or misinterpret "42" as a year), so parse them explicitly.
    if (NUMERIC_EPOCH.test(trimmed)) return epochToMilliseconds(Number(trimmed), unit);

    // Date.parse truncates fractional seconds to milliseconds. Keep the
    // remaining digits as a fractional millisecond so sub-ms samples differ.
    const fraction = ISO_FRACTION.exec(trimmed);
    if (fraction) {
      const base = Date.parse(`${fraction[1]}.${fraction[2]}${fraction[4] ?? ""}`);
      if (Number.isFinite(base)) return base + Number(`0.${fraction[3]}`);
    }

    const parsed = Date.parse(trimmed);
    // Date.parse accepts plain numbers like "42"; require a date-like shape.
    const looksLikeDate = /^\d{4}-\d{2}-\d{2}([T\s].*)?$/.test(trimmed);
    return looksLikeDate && Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value !== "number") return null;
  return epochToMilliseconds(value, unit);
}

/**
 * Return epoch-ms timestamps for every row of a column, or null when the
 * column is not entirely made of timestamps (an empty result is not a time axis).
 */
export function timeColumnTimestamps(result: QueryResult, columnIndex: number, unit: TimestampUnit = "auto"): number[] | null {
  if (columnIndex < 0 || columnIndex >= result.columns.length || result.rows.length === 0) return null;
  const timestamps: number[] = [];
  for (const row of result.rows) {
    const ts = toChartTimestamp(row[columnIndex], unit);
    if (ts === null) return null;
    timestamps.push(ts);
  }
  return timestamps;
}

export function axisColumnLabel(columns: string[], index: number): string {
  const name = columns[index] ?? `#${index + 1}`;
  if (columns.filter((column) => column === name).length <= 1) return name;
  return `${name} #${index + 1}`;
}

export type ChartType = "line" | "bar" | "pie";

/** How an axis is scaled. There is no auto mode: the user always picks. */
export type XAxisType = "category" | "time";
export type YAxisType = "value" | "log";

export interface QueryChartOptionConfig {
  chartType: ChartType;
  xColumnIndex: number;
  yColumnIndexes: number[];
  showLabels?: boolean;
  isDark?: boolean;
  xAxisType?: XAxisType;
  yAxisType?: YAxisType;
  /** Epoch unit used when the X axis is a time axis. */
  timestampUnit?: TimestampUnit;
  /** Explicit user choice. When omitted, fall back to the safe axis-based default. */
  smooth?: boolean;
  /**
   * Draw a marker on every line point. Off by default: a series of any length
   * otherwise renders as a chain of circles sitting on top of the line.
   */
  showSymbol?: boolean;
  /** Draw line series as steps instead of straight/segments. */
  stepLine?: boolean;
}

export function buildQueryChartOption(result: QueryResult, config: QueryChartOptionConfig) {
  const { chartType, xColumnIndex, yColumnIndexes, showLabels = false, isDark = false, xAxisType = "category", yAxisType = "value", timestampUnit = "auto", smooth: smoothOverride, showSymbol = false, stepLine = false } = config;
  if (xColumnIndex < 0 || yColumnIndexes.length === 0) return null;

  const xData = result.rows.map((row) => String(row[xColumnIndex] ?? ""));

  if (chartType === "pie") {
    const yIdx = yColumnIndexes[0];
    if (yIdx < 0 || yIdx >= result.columns.length) return null;
    return {
      tooltip: { trigger: "item" },
      legend: { bottom: 0, textStyle: { color: isDark ? "#ccc" : "#333" } },
      series: [
        {
          type: "pie",
          radius: ["30%", "60%"],
          data: xData.map((name, i) => ({
            name,
            value: toChartNumber(result.rows[i]?.[yIdx]) ?? 0,
          })),
          label: {
            show: true,
            formatter: showLabels ? "{b}: {c}" : "{b}",
            color: isDark ? "#ccc" : "#333",
            fontSize: 11,
          },
        },
      ],
    };
  }

  const yIndices = yColumnIndexes.filter((index) => index >= 0 && index < result.columns.length);
  if (yIndices.length === 0) return null;

  // The axis type is always an explicit user choice. In time mode unparseable
  // values become null so ECharts skips them instead of drawing them at a
  // bogus position.
  const timestamps = xAxisType === "time" ? result.rows.map((row) => toChartTimestamp(row[xColumnIndex], timestampUnit)) : null;
  // ECharts skips rows whose time value is null; count what actually gets drawn.
  const plottedPointCount = timestamps ? timestamps.filter((value) => value !== null).length : result.rows.length;
  // ECharts 6 does not render a line series' value labels when showSymbol is
  // false. Keep symbols on for labels, but collapse them to zero size so the
  // chart still shows no markers unless the user asked for them (or there is
  // only one point, which has no segment and needs a visible marker).
  const wantsMarkers = showSymbol || plottedPointCount === 1;
  const effectiveShowSymbol = wantsMarkers || showLabels;
  const hiddenSymbolSize = chartType === "line" && showLabels && !wantsMarkers;
  const xAxis = timestamps ? { type: "time" as const, axisLabel: { color: isDark ? "#aaa" : "#666" } } : { type: "category" as const, data: xData, axisLabel: { color: isDark ? "#aaa" : "#666" } };

  return {
    tooltip: { trigger: "axis" },
    legend: {
      bottom: 0,
      textStyle: { color: isDark ? "#ccc" : "#333" },
    },
    grid: { left: 60, right: 20, top: showLabels ? 28 : 20, bottom: 40 },
    xAxis,
    yAxis: {
      type: yAxisType,
      axisLabel: { color: isDark ? "#aaa" : "#666" },
    },
    series: yIndices.map((yIdx) => ({
      name: axisColumnLabel(result.columns, yIdx),
      type: chartType,
      data: result.rows.map((row, rowIndex) => {
        // ECharts includes Y values in the scale even when their timestamps are missing.
        if (timestamps && timestamps[rowIndex] === null) return [null, null];
        const value = toChartNumber(row[yIdx]) ?? 0;
        return timestamps ? [timestamps[rowIndex], value] : value;
      }),
      // Bezier smoothing overshoots when time-axis points are unevenly spaced
      // and the value changes sharply, making the line loop back on itself.
      // Steps and smoothing are mutually exclusive.
      smooth: stepLine ? false : (smoothOverride ?? (chartType === "line" && xAxisType === "category")),
      // Markers stay hidden by default; labels and a lone point still need the
      // symbol machinery, with zero size when markers are not wanted.
      ...(chartType === "line" ? { showSymbol: effectiveShowSymbol, ...(hiddenSymbolSize ? { symbolSize: 0 } : {}) } : {}),
      // ECharts draws a step line with this setting; only line series get it.
      ...(chartType === "line" && stepLine ? { step: "end" as const } : {}),
      label: {
        show: showLabels,
        position: "top" as const,
        color: isDark ? "#ccc" : "#333",
        fontSize: 11,
      },
      ...(showLabels ? { labelLayout: { hideOverlap: true } } : {}),
    })),
  };
}
