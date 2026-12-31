import type { QueryResult } from "@/types/database";
import type { DataGridTypeVisualKind } from "./dataGridColumnType";
import { compareDataGridValues } from "./dataGridSort";

type ResultValue = NonNullable<QueryResult["rows"][number][number]>;

// Bound the work for both long and wide result sets. Use the same prefix for
// every field so that the fill rates share a denominator.
export function sampleResultColumns(result: QueryResult, indexes: number[]) {
  const count = Math.min(result.rows.length, 10000, Math.max(1, Math.floor(500000 / Math.max(1, indexes.length))));
  const incomplete = new Set<number>();
  for (const cell of result.large_value_cells ?? []) {
    if (cell.row_index < count) incomplete.add(cell.column_index);
  }
  const columns = [];
  for (const index of indexes) {
    if (incomplete.has(index)) continue;
    let filled = 0;
    let characters = 0;
    for (let row = 0; row < count; row++) {
      const value = result.rows[row][index];
      if (value == null) continue;
      filled++;
      if (typeof value === "string") characters += value.length;
    }
    // A driver can return large strings even without preview metadata. Avoid
    // hashing or measuring unbounded text on the UI thread.
    if (characters <= 4_000_000) columns.push({ index, name: result.columns[index], filled });
  }
  return { count, columns };
}

// Build only the selected field's histogram. Match the raw loaded values, not
// their (possibly rounded) display strings or the database's collation.
export function describeResultColumn(rows: QueryResult["rows"], count: number, index: number, type: string | undefined, kind: DataGridTypeVisualKind) {
  const { frequencies, ...statistics } = measureResultColumn(rows, count, index, type, kind);
  return { ...statistics, top: [...frequencies].sort((a, b) => b[1] - a[1]).slice(0, 10) };
}

export function measureResultColumn(rows: QueryResult["rows"], count: number, index: number, type?: string, kind?: DataGridTypeVisualKind) {
  const frequencies = new Map<ResultValue, number>();
  const numeric = kind === "integer" || kind === "numeric";
  let min: ResultValue | undefined;
  let max: ResultValue | undefined;
  let zeros = 0;
  let length = 0;
  let filled = 0;
  for (let row = 0; row < count; row++) {
    const value = rows[row][index];
    if (value == null) continue;
    filled++;
    frequencies.set(value, (frequencies.get(value) ?? 0) + 1);
    if (numeric) {
      if (compareDataGridValues(value, 0, type) === 0) zeros++;
      if (min === undefined || compareDataGridValues(value, min, type) < 0) min = value;
      if (max === undefined || compareDataGridValues(value, max, type) > 0) max = value;
    } else if (kind === "string" && typeof value === "string") {
      // Count Unicode code points, including empty strings in the denominator.
      for (const _ of value) length++;
    }
  }

  return {
    filled,
    distinct: frequencies.size,
    empty: frequencies.get("") ?? 0,
    zeros: numeric ? zeros : undefined,
    min,
    max,
    averageLength: kind === "string" && filled ? length / filled : undefined,
    frequencies,
  };
}
