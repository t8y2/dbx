import { expect, it } from "vitest";
import { clipboardFilterDraft, supportedClipboardFilterDraft } from "@/lib/dataGrid/clipboardFilterDraft";
import { parseFilterValues, parseFilterValue } from "@/lib/dataGrid/dataGridColumnFilter";
import { normalizeShortcutSettings } from "@/lib/editor/shortcutRegistry";
it("keeps single-column values quoted as data", () => {
  const draft = clipboardFilterDraft("00042\r\n");
  expect(draft?.mode).toBe("equals");
  expect(parseFilterValue(draft!.rawValue)).toBe("00042");
});
it("preserves apostrophes, commas, spaces and literal NULL in multi-line values", () => {
  const draft = clipboardFilterDraft("a,b\r\n\nO'Brien\rNULL\n 'x' ");
  expect(draft?.mode).toBe("in");
  expect(parseFilterValues(draft!.rawValue)).toEqual(["a,b", "O'Brien", "NULL", " 'x' "]);
});
it("rejects invalid and oversized payloads rather than truncating them", () => {
  for (const text of ["", "\n", "x\0", "a".repeat(65537), "a\n".repeat(1001)]) expect(clipboardFilterDraft(text)).toBeUndefined();
});
it("registers a configurable grid action without claiming paste", () => {
  expect(normalizeShortcutSettings().filterFromClipboard).toBe("");
  expect(normalizeShortcutSettings({ filterFromClipboard: "Mod+Shift+Y" }).filterFromClipboard).toBe("Mod+Shift+Y");
});

it("checks backend capabilities before changing a filter draft", () => {
  for (const database of ["influxdb", "cassandra", "jdbc"] as const) {
    expect(supportedClipboardFilterDraft("a\nb", database)).toEqual({ error: "in" });
    expect(supportedClipboardFilterDraft("a", database).draft?.mode).toBe("equals");
  }
  expect(supportedClipboardFilterDraft("a", "victoriametrics")).toEqual({ error: "equals" });
  expect(supportedClipboardFilterDraft("a\nb", "mysql").draft?.mode).toBe("in");
  expect(supportedClipboardFilterDraft("", "mysql")).toEqual({ error: "empty" });
});
