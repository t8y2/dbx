import type { DatabaseType } from "@/types/database";
import { filterModeIsSupportedForDatabase, formatFilterRawValues } from "./dataGridColumnFilter";
// Use the rule builder's value format, never paste clipboard text into SQL.
export function clipboardFilterDraft(text: string) {
  if (text.length > 65536 || text.includes("\0")) return;
  const lines = text.split(/\r\n?|\n/).filter((line) => line.trim() !== "");
  if (!lines.length || lines.length > 1000) return;
  return { mode: lines.length === 1 ? ("equals" as const) : ("in" as const), rawValue: formatFilterRawValues(lines) };
}

// Keep the reason separate from invalid input so the user can retry with a
// single value on databases that support equality but not list predicates.
export function supportedClipboardFilterDraft(text: string, databaseType?: DatabaseType) {
  const draft = clipboardFilterDraft(text);
  if (!draft) return { error: "empty" } as const;
  if (!filterModeIsSupportedForDatabase(draft.mode, databaseType)) return { error: draft.mode } as const;
  return { draft } as const;
}
