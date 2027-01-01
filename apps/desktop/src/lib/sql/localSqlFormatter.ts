import type { EditorState } from "@codemirror/state";

type FormatSource = Pick<EditorState, "doc" | "selection">;
export function localFormatSourceCurrent(source: FormatSource, current: FormatSource) {
  return source.doc === current.doc && source.selection.eq(current.selection);
}

export function localFormatterOptions(raw: string, timeoutMs: number) {
  try {
    const args: unknown = JSON.parse(raw || "[]");
    if (!Array.isArray(args) || args.length > 32 || !args.every((a) => typeof a === "string" && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(a)) || new TextEncoder().encode(args.join("")).length > 1024 || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) return;
    return { args: args as string[], timeoutMs };
  } catch {
    return;
  }
}

const MAX_LOCAL_FORMAT_BYTES = 4 * 1024 * 1024;

export function localFormatRange(text: string | EditorState["doc"], from: number, to: number, onInvalid?: () => void) {
  if (from === to) {
    from = 0;
    to = text.length;
  }
  // Never flatten an entire large editor document to format a small selection.
  // UTF-16 code units give a cheap lower bound for the native UTF-8 limit.
  if (to - from > MAX_LOCAL_FORMAT_BYTES) {
    onInvalid?.();
    return;
  }
  const sql = typeof text === "string" ? text.slice(from, to) : text.sliceString(from, to);
  if (sql.includes("\0") || new TextEncoder().encode(sql).byteLength > MAX_LOCAL_FORMAT_BYTES) {
    onInvalid?.();
    return;
  }
  return sql.trim() ? { sql, from, to } : undefined;
}
export function localFormatChange(range: { from: number; to: number; sql: string }, output: string | null) {
  if (!output?.trim() || output.includes("\0")) return;
  const insert = output.replace(/\r\n?/g, "\n");
  if (insert === range.sql) return;
  return { from: range.from, to: range.to, insert };
}
