import type { CellValue } from "./cellValue";

// The comparison is an interactive, non-virtualized snapshot of the selection.
export const MAX_COMPARISON_ROWS = 100;
const MAX_COMPARISON_CELLS = 5000;
const MAX_COMPARISON_CHARACTERS = 1_000_000;

interface ComparisonRecord {
  label: string;
  data: readonly CellValue[];
  isPartial: (column: number) => boolean;
}

export interface GridRowComparison {
  labels: string[];
  fields: { index: number; name: string; values: string[]; different: boolean }[];
}

/** Read only eligible source ordinals, never retaining hidden/masked data in the snapshot. */
export function buildGridRowComparison(records: readonly ComparisonRecord[], columns: readonly number[], names: readonly string[]): GridRowComparison | null {
  if (records.length > MAX_COMPARISON_ROWS || records.length * columns.length > MAX_COMPARISON_CELLS) return null;
  const fields: GridRowComparison["fields"] = [];
  let remaining = MAX_COMPARISON_CHARACTERS;
  for (const index of columns) {
    // Identical prefixes in two previews are not evidence that the values match.
    if (records.some((row) => row.isPartial(index) || row.data[index] === undefined)) continue;
    const values: string[] = [];
    for (const row of records) {
      const raw = row.data[index];
      if (typeof raw === "string" && raw.length > remaining) return null;
      // Quote strings to distinguish NULL, "NULL", "", 1 and "1", including
      // whitespace and values that share a formatted or truncated grid label.
      const text = raw === null ? "NULL" : typeof raw === "number" ? String(raw) : JSON.stringify(raw);
      remaining -= text.length;
      if (remaining < 0) return null;
      values.push(text);
    }
    fields.push({ index, name: names[index], values, different: values.some((value) => value !== values[0]) });
  }
  return { labels: records.map((row) => row.label), fields };
}
