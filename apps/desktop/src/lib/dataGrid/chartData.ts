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

export const MAX_GROUPED_CHART_SERIES = 24;

interface QueryChartGroup {
  name: string;
  rowIndexes: number[];
}

export function queryChartGroups(result: QueryResult, columnIndex: number, seriesPerGroup: number): QueryChartGroup[] | null {
  const groups = new Map<QueryResult["rows"][number][number], QueryChartGroup>();
  const names = new Set<string>();
  for (const [rowIndex, row] of result.rows.entries()) {
    const value = row[columnIndex] ?? null;
    let group = groups.get(value);
    if (!group) {
      if ((groups.size + 1) * Math.max(1, seriesPerGroup) > MAX_GROUPED_CHART_SERIES) return null;
      const label = value === null ? "NULL" : value === "" ? '""' : String(value);
      let name = label;
      for (let suffix = 2; names.has(name); suffix++) name = `${label} (${suffix})`;
      group = { name, rowIndexes: [] };
      groups.set(value, group);
      names.add(name);
    }
    group.rowIndexes.push(rowIndex);
  }
  return [...groups.values()];
}

/** Align a category across groups while retaining repeated readings within a group. */
function groupedCategorySlots(xData: string[], groups: QueryChartGroup[]) {
  const countsByRow: Map<string, number>[] = [];
  for (const { rowIndexes } of groups) {
    const counts = new Map<string, number>();
    for (const index of rowIndexes) countsByRow[index] = counts;
  }

  const labels: string[] = [];
  const slotsByLabel = new Map<string, number[]>();
  const slots = xData.map((label, rowIndex) => {
    const counts = countsByRow[rowIndex];
    const occurrence = counts.get(label) ?? 0;
    counts.set(label, occurrence + 1);
    let indices = slotsByLabel.get(label);
    if (!indices) slotsByLabel.set(label, (indices = []));
    if (indices.length === occurrence) {
      indices.push(labels.length);
      labels.push(label);
    }
    return indices[occurrence];
  });
  return { labels, slots };
}

export interface QueryChartOptionConfig {
  chartType: ChartType;
  xColumnIndex: number;
  yColumnIndexes: number[];
  groups?: QueryChartGroup[];
  showLabels?: boolean;
  isDark?: boolean;
  fontFamily?: string;
  fontSize?: number;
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
  const { chartType, xColumnIndex, yColumnIndexes, groups, showLabels = false, isDark = false, xAxisType = "category", yAxisType = "value", timestampUnit = "auto", smooth: smoothOverride, showSymbol = false, stepLine = false } = config;
  if (xColumnIndex < 0 || yColumnIndexes.length === 0) return null;

  const { fontFamily, fontSize = 13 } = config;
  const textStyle = { fontFamily, fontSize };
  const legendText = { ...textStyle, color: isDark ? "#ccc" : "#333" };
  const tooltipText = { ...textStyle, fontSize: Math.round((fontSize * 14) / 13) };
  const seriesLabel = { fontFamily, fontSize: Math.round((fontSize * 11) / 13), color: legendText.color };
  const axisLabel = { fontFamily, fontSize: Math.round((fontSize * 12) / 13), color: isDark ? "#aaa" : "#666", hideOverlap: true };
  const xData = result.rows.map((row) => String(row[xColumnIndex] ?? ""));

  if (chartType === "pie") {
    const yIdx = yColumnIndexes[0];
    if (yIdx < 0 || yIdx >= result.columns.length) return null;
    return {
      textStyle,
      tooltip: { trigger: "item", textStyle: tooltipText },
      legend: { bottom: 0, textStyle: legendText },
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
            ...seriesLabel,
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
  const categories = !timestamps && groups ? groupedCategorySlots(xData, groups) : undefined;
  const xAxis = timestamps ? { type: "time" as const, axisLabel } : { type: "category" as const, data: categories?.labels ?? xData, axisLabel };

  function series(name: string, data: (number | (number | null)[])[], plottedPointCount: number) {
    // ECharts needs symbols to draw value labels and lone points. Hide the
    // symbol itself if labels are on but the user didn't ask for markers.
    const wantsMarkers = showSymbol || plottedPointCount === 1;
    return {
      name,
      type: chartType,
      data,
      // Bezier smoothing can overshoot on uneven time axes. Steps and
      // smoothing are mutually exclusive.
      smooth: stepLine ? false : (smoothOverride ?? (chartType === "line" && xAxisType === "category")),
      ...(chartType === "line" ? { showSymbol: wantsMarkers || showLabels, ...(showLabels && !wantsMarkers ? { symbolSize: 0 } : {}) } : {}),
      ...(chartType === "line" && stepLine ? { step: "end" as const } : {}),
      label: {
        show: showLabels,
        position: "top" as const,
        ...seriesLabel,
      },
      ...(showLabels ? { labelLayout: { hideOverlap: true } } : {}),
    };
  }

  const plottedPointCount = timestamps ? timestamps.filter((value) => value !== null).length : result.rows.length;
  const chartSeries = groups
    ? groups.flatMap(({ name, rowIndexes }) =>
        yIndices.map((yIdx) => {
          const points = rowIndexes.flatMap((rowIndex) => {
            const x = timestamps ? timestamps[rowIndex] : categories!.slots[rowIndex];
            const y = toChartNumber(result.rows[rowIndex][yIdx]);
            return x === null || y === null ? [] : [[x, y]];
          });
          points.sort((first, second) => first[0] - second[0]);
          return series(yIndices.length === 1 ? name : `${name} · ${axisColumnLabel(result.columns, yIdx)}`, points, points.length);
        }),
      )
    : yIndices.map((yIdx) => {
        const points = result.rows.map((row, rowIndex) => {
          // ECharts includes Y values in the scale even when their timestamps are missing.
          if (timestamps && timestamps[rowIndex] === null) return [null, null];
          const value = toChartNumber(row[yIdx]) ?? 0;
          return timestamps ? [timestamps[rowIndex], value] : value;
        });
        return series(axisColumnLabel(result.columns, yIdx), points, plottedPointCount);
      });

  return {
    textStyle,
    tooltip: { trigger: "axis", textStyle: tooltipText },
    legend: {
      ...(groups ? { type: "scroll" as const } : {}),
      bottom: 0,
      textStyle: legendText,
      ...(groups ? { pageTextStyle: legendText } : {}),
    },
    grid: {
      left: Math.max(60, Math.ceil((60 * fontSize) / 13)),
      right: 20,
      top: showLabels ? fontSize + 15 : Math.max(20, axisLabel.fontSize),
      bottom: Math.max(40, Math.ceil((40 * fontSize) / 13)),
    },
    xAxis,
    yAxis: {
      type: yAxisType,
      axisLabel,
    },
    series: chartSeries,
  };
}
