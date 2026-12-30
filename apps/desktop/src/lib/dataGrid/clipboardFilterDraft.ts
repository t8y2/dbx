import { formatFilterRawValues } from "./dataGridColumnFilter";
// Use the rule builder's value format, never paste clipboard text into SQL.
export function clipboardFilterDraft(text: string) {
  if (text.length > 65536 || text.includes("\0")) return;
  const lines = text.split(/\r\n?|\n/).filter((line) => line.trim() !== "");
  if (!lines.length || lines.length > 1000) return;
  return { mode: lines.length === 1 ? ("equals" as const) : ("in" as const), rawValue: formatFilterRawValues(lines) };
}
