import * as langSql from "@codemirror/lang-sql";
import { createLargeDocumentSqlLanguage } from "@/lib/editor/codemirrorLargeDocumentSqlLanguage";
import { ensureSyntaxTree, foldable } from "@codemirror/language";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { createPinia } from "pinia";
import { ref, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { readTextFromClipboard } from "@/lib/common/clipboard";
import { sqlBlockFoldService } from "@/lib/editor/codemirrorSqlBlockFolding";
import { editorSettingsDraftFromSettings, editorSettingsPatchFromDraft } from "@/lib/settings/editorSettingsDraft";
import { parseSettingsTransferFile, serializeSettingsTransfer } from "@/lib/settings/settingsTransfer";
import { DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings, useSettingsStore } from "@/stores/settingsStore";
import { useQueryEditorTextActions } from "../useQueryEditorTextActions";

vi.mock("@/lib/common/clipboard", () => ({ readTextFromClipboard: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));

function editor(prefix: string, selected = "", multiline = true, suffix = "", stream = false) {
  const doc = prefix + selected + suffix;
  let state = EditorState.create({ doc, selection: { anchor: prefix.length, head: prefix.length + selected.length }, extensions: [stream ? createLargeDocumentSqlLanguage(langSql) : langSql.sql(), sqlBlockFoldService] });
  const view = shallowRef<EditorView | null>({
    get state() {
      return state;
    },
    dispatch: (changes: TransactionSpec) => {
      state = state.update(changes).state;
    },
    focus: vi.fn(),
  } as unknown as EditorView);
  const settingsStore = useSettingsStore(createPinia());
  settingsStore.editorSettings.multilineInListPaste = multiline;
  Object.assign(settingsStore.editorSettings.sqlFormatter, { useTabs: false, tabWidth: 2, keywordCase: "lower" });
  const actions = useQueryEditorTextActions({ view, settingsStore, props: { modelValue: doc, databaseType: "mysql" }, selectedSql: ref(selected), focusEditor: vi.fn(), sqlBehaviorDialect: () => "mysql", getEditorSelection: () => null, toggleLineComment: vi.fn(), toggleBlockComment: vi.fn() });
  return { paste: actions.pasteClipboardAsSqlInCondition, view, settingsStore, state: () => state };
}
it("keeps one line by default and transfers the preference through editor drafts", () => {
  const base = editorSettingsDraftFromSettings(DEFAULT_EDITOR_SETTINGS);
  expect(base.multilineInListPaste).toBe(false);
  const patch = editorSettingsPatchFromDraft({ ...base, multilineInListPaste: true }, base);
  const updated = normalizeEditorSettings(patch);
  expect(updated.multilineInListPaste).toBe(true);
  const transfer = parseSettingsTransferFile(serializeSettingsTransfer(updated));
  expect(transfer.ok && transfer.value.editorSettings.multilineInListPaste).toBe(true);
  expect(normalizeEditorSettings({}).multilineInListPaste).toBe(false);
});

it("inserts a foldable list, preserving quoted commas, quotes, whitespace and NULL", async () => {
  const e = editor("SELECT * FROM items\n  WHERE id ", "'A,B', O'Reilly, ' x ', null");
  expect(await e.paste()).toBe(true);
  const state = e.state();
  expect(state.doc.toString()).toBe("SELECT * FROM items\n  WHERE id in (\n    'A,B',\n    'O''Reilly',\n    ' x ',\n    NULL\n  )");
  expect(state.selection.main.head).toBe(state.doc.length);
  ensureSyntaxTree(state, state.doc.length, 500);
  const line = state.doc.line(2);
  expect(foldable(state, line.from, line.to)).toBeTruthy();
});

it("uses tab indentation and does not repeat a typed NOT IN", async () => {
  vi.mocked(readTextFromClipboard).mockResolvedValueOnce("x\ny");
  const e = editor("\tWHERE id NOT IN ");
  e.settingsStore.editorSettings.sqlFormatter.useTabs = true;
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("\tWHERE id NOT IN (\n\t\t'x',\n\t\t'y'\n\t)");
});

it("keeps the existing compact layout when disabled", async () => {
  const e = editor("WHERE id", "1,2", false);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id in ('1', '2')");
});

it("does not insert at stale offsets when the document changed during a clipboard read", async () => {
  vi.mocked(readTextFromClipboard).mockResolvedValueOnce("x,y");
  const e = editor("WHERE id");
  const pending = e.paste();
  e.view.value!.dispatch({ changes: { from: 0, to: 8, insert: "" } });
  expect(await pending).toBe(false);
  expect(e.state().doc.toString()).toBe("");
});

it("keeps the editor's existing IN parentheses around the inserted values", async () => {
  const e = editor("WHERE item IN (", "x,y", true, ") AND enabled=1");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE item IN (\n  'x',\n  'y'\n) AND enabled=1");
});

it("leaves a quoted multiline value intact instead of reindenting its contents", async () => {
  const e = editor("WHERE id ", "'a\nb', 'c'");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id in (\n  'a\nb',\n  'c'\n)");
});

it("does not multiply an extreme indent across thousands of values", async () => {
  const e = editor(" ".repeat(2048) + "WHERE id ", Array(1024).fill("x").join(","));
  expect(await e.paste()).toBe(false);
});

it("cancels a pending clipboard paste when the user moved the cursor", async () => {
  vi.mocked(readTextFromClipboard).mockResolvedValueOnce("x,y");
  const e = editor("WHERE id");
  const pending = e.paste();
  e.view.value!.dispatch({ selection: { anchor: 0 } });
  expect(await pending).toBe(false);
  expect(e.state().doc.toString()).toBe("WHERE id");
});

it.each(["x,y", ""])("fills existing multiline NOT IN parentheses without duplicated blank lines (selection %s)", async (selected) => {
  if (!selected) vi.mocked(readTextFromClipboard).mockResolvedValueOnce("x,y");
  const e = editor("  WHERE item NOT IN (\n\n    ", selected, true, "\n  ) AND enabled=1");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("  WHERE item NOT IN (\n    'x',\n    'y'\n  ) AND enabled=1");
  expect(e.state().selection.main.head).toBe(e.state().doc.toString().indexOf(")"));
});

it("does not consume line breaks or parentheses of an enclosing predicate", async () => {
  const e = editor("WHERE (\n  id ", "x,y", true, "\n)");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE (\n  id in (\n    'x',\n    'y'\n  )\n)");
});

it.each([true, false])("recognizes NOT IN, parentheses and values on separate lines (multiline %s)", async (multiline) => {
  const e = editor("  WHERE id NOT IN\n\n    (\n\t", "x,y", multiline, "\n  ) AND enabled=1");
  expect(await e.paste()).toBe(true);
  const values = multiline ? "\n      'x',\n      'y'\n    " : "'x', 'y'";
  expect(e.state().doc.toString()).toBe(`  WHERE id NOT IN\n\n    (${values}) AND enabled=1`);
});

it("recognizes a typed IN before an indented blank line without changing the whitespace", async () => {
  const e = editor("WHERE id IN\n\n  ", "x,y");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id IN\n\n  (\n    'x',\n    'y'\n  )");
});

it("leaves unrelated previous identifiers and indent in place", async () => {
  const e = editor("WHERE login\n  ", "x,y");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE login\n  in (\n    'x',\n    'y'\n  )");
});

it.each(["-- IN", "-- IN ("])("does not treat a previous line comment as a list wrapper (%s)", async (comment) => {
  const e = editor(`WHERE (id ${comment}\n  `, "x,y", true, "\n)");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe(`WHERE (id ${comment}\n  in (\n    'x',\n    'y'\n  )\n)`);
});

it("ignores IN inside a stream-parser comment", async () => {
  const e = editor("WHERE id -- IN\n  ", "x,y", true, "", true);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id -- IN\n  in (\n    'x',\n    'y'\n  )");
});

it.each(["WHERE id IN\n-- choices\n(", "WHERE id IN (1,\n  ", "WHERE id IN (foo(2), -- )\n  "])("reuses an IN list across comments or previous values in %s", async (prefix) => {
  const e = editor(prefix, "x,y", false, ")");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe(prefix + "'x', 'y')");
});

it.each(["WHERE id IN (SELECT a, ", "WHERE id IN (coalesce(1, "])("does not treat nested expressions as list values in %s", async (prefix) => {
  const e = editor(prefix, "x,y", false, ")");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe(prefix + "in ('x', 'y'))");
});

it("reuses an IN keyword even before the parser reaches the cursor", async () => {
  const prefix = "SELECT 1;\n".repeat(10000) + "WHERE id IN ";
  const e = editor(prefix, "x,y", false);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("('x', 'y')");
});

it("preserves item indentation and keeps trailing commas attached on partial paste", async () => {
  const e = editor("WHERE id IN (1,\n  ", "x,y", true, ",\n  4\n)");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id IN (1,\n  'x',\n  'y',\n  4\n)");
});
