import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec } from "@/lib/editor/codemirrorSqlDialect";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import * as langSql from "@codemirror/lang-sql";
import { createLargeDocumentSqlLanguage } from "@/lib/editor/codemirrorLargeDocumentSqlLanguage";
import { ensureSyntaxTree, foldable, forceParsing } from "@codemirror/language";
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

function editor(prefix: string, selected = "", multiline = true, suffix = "", stream = false, parameterOptions?: SqlParameterOptions) {
  const doc = prefix + selected + suffix;
  const database = parameterOptions?.databaseType ?? "mysql";
  const syntax = database === "postgres" ? "postgres" : "mysql";
  const dialect = createDbxCodeMirrorSqlDialect(langSql, syntax, database, undefined, parameterOptions);
  const anchor = prefix.replace(/\r\n?/g, "\n").length;
  let state = EditorState.create({
    doc,
    selection: { anchor, head: anchor + selected.replace(/\r\n?/g, "\n").length },
    extensions: [sqlRegionDialect.of(sqlRegionDialectSpec(dialect, syntax, database)), stream ? createLargeDocumentSqlLanguage(langSql, syntax, database, parameterOptions) : langSql.sql({ dialect }), sqlBlockFoldService],
  });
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
  const actions = useQueryEditorTextActions({
    view,
    settingsStore,
    props: { modelValue: doc, databaseType: database },
    selectedSql: ref(selected),
    focusEditor: vi.fn(),
    sqlBehaviorDialect: () => syntax,
    sqlStatementParameterOptions: () => parameterOptions ?? { databaseType: "mysql", enabledSyntaxes: ["mybatis"] },
    parseSqlWindowTree: (text) => dialect.language.parser.parse(text),
    getEditorSelection: () => null,
    toggleLineComment: vi.fn(),
    toggleBlockComment: vi.fn(),
  });
  return { paste: actions.pasteClipboardAsSqlInCondition, restore: actions.pasteClipboardSqlRestoringSource, view, settingsStore, state: () => state };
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

it("keeps source restoration independent from the multiline IN paste action", async () => {
  const e = editor("SELECT * FROM t WHERE ");
  vi.mocked(readTextFromClipboard).mockResolvedValueOnce("age <![CDATA[>=]]> 18 AND id IN (1, 2)");
  await e.restore();
  expect(e.state().doc.toString()).toBe("SELECT * FROM t WHERE age >= 18 AND id IN (1, 2)");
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

it.each([true, false])("keeps a list wrapped when the full grammar is unavailable (stream=%s)", async (stream) => {
  const head = stream ? "" : "SELECT 'data';\n".repeat(10000);
  for (const prefix of ["WHERE id IN (", "WHERE id NOT IN /* options */ (1, -- next\n  ", "WHERE id IN (1,/* note */"]) {
    const e = editor(head + prefix, "x,y", false, ")", stream);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(head.length)).toBe(prefix + "'x', 'y')");
  }
});

it.each(["WHERE id IN (coalesce(1, ", "WHERE id IN (SELECT a, ", "WHERE id IN (VALUES (1), ", "WHERE id IN (WITH keys AS (SELECT 1), ", "WHERE id -- IN (\n  "])("does not infer a list from a nested expression or comment in the stream parser: %s", async (prefix) => {
  const e = editor(prefix, "x,y", false, ")", true);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe(prefix + "in ('x', 'y'))");
});

it.each(["-- ", "SELECT '", "/* "])("does not use part of a long comment or string as a list wrapper: %s", async (opening) => {
  const prefix = opening + "x".repeat(5000) + " IN (";
  for (const stream of [true, false]) {
    const e = editor(prefix, "x,y", false, ")", stream);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length)).toBe("in ('x', 'y'))");
  }
});

it.each([true, false])("finds a short IN list near the end of a long single line (stream=%s)", async (stream) => {
  const prefix = "SELECT " + "a, ".repeat(50000) + "b FROM things WHERE id IN (";
  const e = editor(prefix, "x,y", false, ")", stream);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y')");
});

it("keeps the original closing parenthesis after replacing a selection larger than the parser window", async () => {
  const values = Array.from({ length: 5000 }, (_, i) => "item_" + i);
  const e = editor("WHERE id IN (", values.join(","), false, ") AND enabled = 1", true);
  expect(await e.paste()).toBe(true);
  const expected = "WHERE id IN ('" + values.join("', '") + "'";
  expect(e.state().doc.toString().slice(0, 32)).toBe(expected.slice(0, 32));
  expect(e.state().doc.toString().slice(expected.length)).toBe(") AND enabled = 1");
  expect(e.state().selection.main.head).toBe(expected.length);
});

it.each([true, false])("does not parse a clipped comment or string as SQL beyond the parsed region (stream=%s)", async (stream) => {
  const head = "SELECT 'data';\n".repeat(10000);
  for (const opening of ["-- ", "SELECT '", "/* ", "/* \n", "SELECT '\n"]) {
    const prefix = head + opening + "x".repeat(5000) + " IN (";
    const e = editor(prefix, "x,y", false, ")", stream);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length)).toBe("in ('x', 'y'))");
  }
});

it.each([true, false])("finds both ends of an existing list beyond the initial parser window (stream=%s)", async (stream) => {
  const head = "SELECT 'data';\n".repeat(10000);
  for (const padding of ["1,".repeat(2400), "1,\n".repeat(1600)]) {
    for (const [prefix, suffix] of [
      ["WHERE id IN (" + padding, ")"],
      ["WHERE id IN (1,", "," + padding + "4)"],
    ] as const) {
      const e = editor(head + prefix, "x,y", false, suffix, stream);
      expect(await e.paste()).toBe(true);
      expect(
        e
          .state()
          .doc.toString()
          .slice(head.length + prefix.length),
      ).toBe("'x', 'y'" + suffix);
    }
  }
});

it("includes the matching parenthesis beyond a partially parsed tree", async () => {
  const suffix = ",4" + ",a".repeat(2300) + ")";
  const e = editor("WHERE id IN (1,", "x,y", false, suffix);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(0, -suffix.length)).toBe("WHERE id IN (1,'x', 'y'");
});

it("leaves the document intact when the list exceeds the fallback parsing budget", async () => {
  const prefix = "WHERE id IN ('" + "x".repeat(1024 * 1024) + "',";
  const e = editor(prefix, "x,y", false, ")", true);
  const original = e.state().doc;
  expect(await e.paste()).toBe(false);
  expect(e.state().doc).toBe(original);
});

it.each([true, false])("resolves a short list when the previous scan boundary fell inside a quote (stream=%s)", async (stream) => {
  const prefix = "SELECT 'data';\n".repeat(142000) + " ".repeat(14) + "WHERE id IN (";
  const e = editor(prefix, "x,y", false, ")", stream);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y')");
});

it.each([true, false])("does not trust semicolons inside a long comment or string (stream=%s)", async (stream) => {
  for (const [opening, length, closing] of [
    ["/* ", 140000, " */"],
    ["SELECT '", 140000, "'"],
    ["/* ", 1100000, " */"],
  ] as const) {
    const prefix = opening + "x".repeat(length) + "\n;\n WHERE id IN (";
    const e = editor(prefix, "x,y", false, ")" + closing, stream);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length)).toBe("in ('x', 'y'))" + closing);
  }
});

it.each([
  ["", "/*"],
  ["", "-- "],
  ["SELECT '", "''"],
  ["SELECT '", "\\'"],
  ["SELECT ", "$payload$"],
])("preserves lexical state when %s%s crosses two scanner chunks", async (start, marker) => {
  const postgres = marker.startsWith("$");
  const prefix = start.padEnd(64 * 1024 - Math.floor(marker.length / 2), postgres ? " " : "x") + marker + "; WHERE id IN (";
  const e = editor(prefix, "x,y", false, ")", true, postgres ? { databaseType: "postgres" } : undefined);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("in ('x', 'y'))");
});

it.each([
  ["/*", "*/"],
  ["$payload$", "$payload$"],
])("recognizes the end of %s across scanner chunks", async (opening, closing) => {
  const prefix = opening.padEnd(64 * 1024 - Math.floor(closing.length / 2), "x") + closing + "; WHERE id IN (";
  const e = editor(prefix, "x,y", false, ")", true, opening.startsWith("$") ? { databaseType: "postgres" } : undefined);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y')");
});

const myBatis: SqlParameterOptions = { databaseType: "mysql", enabledSyntaxes: ["mybatis"] };
it.each(["normal", "stream", "delayed"])("respects MyBatis bindings around the current IN item (%s)", async (mode) => {
  const head = mode === "delayed" ? "SELECT 'data';\n".repeat(10000) : "";
  for (const [before, after, expectedBefore = before] of [
    ["WHERE id = #{id} AND id IN (", ")"],
    ["WHERE a=#{id} AND b=1--1 AND id IN (", ")"],
    ["WHERE b=1--1 AND id IN (#{id}, ", ")"],
    ["WHERE id = #{id} AND id IN (\n  ", ")", "WHERE id = #{id} AND id IN ("],
    ["WHERE id IN (#{user.id}, ", ")"],
    ["WHERE id IN (", ", #{id})"],
    ["WHERE a = #{ 用户.编号 } AND b = #{id} AND id NOT IN (", ")"],
    ["WHERE a = '#{literal}' AND b = #{id} /* #{comment} */ AND id IN (", ")"],
  ]) {
    const e = editor(head + before, "x,y", false, after, mode === "stream", myBatis);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(head.length), before).toBe(expectedBefore + "'x', 'y'" + after);
  }
});

it.each([true, false])("keeps disabled, malformed, and commented MyBatis syntax inside hash comments (stream=%s)", async (stream) => {
  for (const [start, enabled] of [
    ["#{id}", false],
    ["#{bad-name}", true],
    ["# #{id}", true],
  ] as const) {
    const prefix = "WHERE x = " + start + " AND id IN (";
    const e = editor(prefix, "x,y", false, ")", stream, enabled ? myBatis : { ...myBatis, enabledSyntaxes: [] });
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString()).toBe(prefix + "in ('x', 'y'))");
  }
});

it("recognizes a MyBatis binding split across every scanner chunk boundary", async () => {
  const token = "#{ user.id }";
  for (let split = 1; split < token.length; split++) {
    const prefix = "SELECT 1;".padEnd(64 * 1024 - split - 10, " ") + "WHERE a = " + token + " AND id IN (";
    const e = editor(prefix, "x,y", false, ")", true, myBatis);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length), String(split)).toBe("'x', 'y')");
  }
});

it.each(["SELECT '#{foo';", "-- #{bin", "/* #{abc */;", "# #{ignored"])("does not stall at a literal or commented partial binding in %s", async (start) => {
  const prefix = start + "\n" + "SELECT 1;\n".repeat(7200) + "WHERE id IN (";
  const e = editor(prefix, "x,y", false, ")", true, myBatis);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y')");
});

it.each([1, 2])("distinguishes MySQL subtraction and comments across a chunk with %i dashes at the end", async (split) => {
  const head = "SELECT ".padEnd(64 * 1024 - split - 1, " ") + "1--";
  for (const [tail, expected] of [
    ["1; WHERE id IN (", "'x', 'y')"],
    ["; WHERE id IN (", "'x', 'y')"],
    [" ; WHERE id IN (", "in ('x', 'y'))"],
    ["\t; WHERE id IN (", "in ('x', 'y'))"],
  ]) {
    const prefix = head + tail;
    const e = editor(prefix, "x,y", false, ")", true, myBatis);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length), tail).toBe(expected);
  }
});

it.each([true, false])("recognizes MySQL dash comments followed by a tab (stream=%s)", async (stream) => {
  for (const enabledSyntaxes of [myBatis.enabledSyntaxes, []]) {
    for (const [before, expected] of [
      ["WHERE n=1--\t1 AND id IN (", "in ('x', 'y'))"],
      ["WHERE id IN (1, --\tignored\n  ", "'x', 'y')"],
      ["WHERE x=1--\t AND id IN (\n ", "in ('x', 'y'))"],
    ]) {
      const e = editor(before, "x,y", false, ")", stream, { ...myBatis, enabledSyntaxes });
      expect(await e.paste()).toBe(true);
      expect(e.state().doc.toString(), before).toBe(before + expected);
    }
  }
});

it.each(["normal", "stream", "delayed"])("keeps MySQL dollar identifiers before IN when a later line needs normalization (%s)", async (mode) => {
  const head = mode === "delayed" ? "SELECT 1;\n".repeat(16000) : "";
  const suffix = ")\n--\tnext statement";
  for (const name of ["a$b$", "a$$", "$tag$", "列$key$"]) {
    const prefix = head + "SELECT " + name + " FROM t WHERE #{id} = 1 AND id IN (";
    const e = editor(prefix, "x,y", false, suffix, mode === "stream", myBatis);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y'" + suffix);
  }
});

it.each(["normal", "stream", "delayed"])("skips empty MySQL dash comments inside IN without consuming the next line (%s)", async (mode) => {
  const head = mode === "delayed" ? "SELECT 1;\n".repeat(16000) : "";
  for (const newline of ["\n", "\r\n"]) {
    for (const enabledSyntaxes of [myBatis.enabledSyntaxes, []]) {
      const prefix = head + "WHERE id IN (1, --" + newline + "  ";
      const e = editor(prefix, "x,y", false, ", 4)", mode === "stream", { ...myBatis, enabledSyntaxes });
      expect(await e.paste()).toBe(true);
      expect(e.state().doc.toString().slice(head.length)).toBe("WHERE id IN (1, --\n  'x', 'y', 4)");
    }
  }
});

it.each(["mysql", "postgres"] as const)("keeps the dollar in an identifier at a chunk boundary in %s", async (databaseType) => {
  const prefix = "SELECT ".padEnd(64 * 1024 - 1, " ") + "a$b$ FROM t WHERE id IN (";
  const e = editor(prefix, "x,y", false, ")", true, { databaseType });
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y')");
});

it("does not rewind the MySQL scanner on a dollar followed by a full chunk of identifier text", async () => {
  const prefix = "SELECT $" + "a".repeat(100000) + " FROM t WHERE id IN (";
  const e = editor(prefix, "x,y", false, ")", true);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y')");
});

it("preserves empty comments at the cursor and the following SQL when pasting the clipboard", async () => {
  vi.mocked(readTextFromClipboard).mockResolvedValueOnce("x,y");
  const e = editor("WHERE id IN (1, --\n--\n", "", false, ") AND ok = 1");
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id IN (1, --\n--\n'x', 'y') AND ok = 1");
});

it.each(["bigquery", "spanner", "doris", "starrocks"] as const)("recognizes MyBatis bindings independently of %s dash comment rules", async (databaseType) => {
  for (const stream of [false, true]) {
    const prefix = "WHERE id IN (#{id}, ";
    const e = editor(prefix, "x,y", false, ")", stream, { ...myBatis, databaseType });
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString(), String(stream)).toBe(prefix + "'x', 'y')");
  }
});

it.each([true, false])("ignores unmatched quotes after MySQL dash comments when MyBatis is off (stream=%s)", async (stream) => {
  for (const token of ["'", "`", "/*"]) {
    const prefix = "WHERE id IN (1, --\tcomment " + token + "\n  ";
    const e = editor(prefix, "x,y", false, ",4)", stream, { ...myBatis, enabledSyntaxes: [] });
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString(), token).toBe(prefix + "'x', 'y',4)");
  }
});

it.each(["doris", "starrocks"] as const)("keeps dash comments in %s without using hash comments", async (databaseType) => {
  for (const stream of [false, true]) {
    for (const comment of ["--\tignored", "--"]) {
      const prefix = "WHERE id IN (1, " + comment + "\n  ";
      const e = editor(prefix, "x,y", false, ")", stream, { ...myBatis, databaseType });
      expect(await e.paste()).toBe(true);
      expect(e.state().doc.toString(), comment).toBe(prefix + "'x', 'y')");
    }
  }
});

it.each(["sqlite", "duckdb", "oracle"] as const)("keeps the %s parse tree when a different statement contains empty comments", async (databaseType) => {
  const prefix = "SELECT 'foo\\' FROM t WHERE id IN (";
  const e = editor(prefix, "x,y", false, ");\n--\n", false, { ...myBatis, databaseType });
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe(prefix + "'x', 'y');\n--\n");
});

it("does not rescan a parsed list because of a later empty dash comment in a long document", async () => {
  const e = editor("WHERE id IN (", "x,y", false, ")\n--\n" + " ".repeat(1048576));
  // This case exercises the parsed path, independent of CodeMirror's initial time slice.
  const view = e.view.value;
  expect(view && forceParsing(view, e.state().doc.length, 5000)).toBe(true);
  expect(await e.paste()).toBe(true);
  expect(e.state().sliceDoc(0, 22)).toBe("WHERE id IN ('x', 'y')");
});

it.each([true, false])("does not treat the cursor at the end of a dash comment as an IN item (stream=%s)", async (stream) => {
  vi.mocked(readTextFromClipboard).mockResolvedValueOnce("x,y");
  const e = editor("WHERE id IN --", "", false, "", stream);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id IN -- in ('x', 'y')");
});

it.each([true, false])("does not treat a subquery after empty dash comments as an IN list (stream=%s)", async (stream) => {
  const prefix = "WHERE id IN (--\n--\n SELECT 1, ";
  const e = editor(prefix, "x,y", false, ")", stream);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe(prefix + "in ('x', 'y'))");
});

const postgresPaste: SqlParameterOptions = { databaseType: "postgres" };

it.each(["stream", "delayed"])("pastes after long PostgreSQL dollar identifiers and quoted or commented dollar text (%s)", async (mode) => {
  const head = mode === "delayed" ? "SELECT 1;\n".repeat(15000) : "";
  const word = "$" + "b".repeat(100000);
  for (const expression of ["a" + word, "'" + word + "'", '"' + word + '"', "1 -- " + word + "\n", "1 /* " + word + " */", "$body$" + word + "$body$", "$$" + word + "$$"]) {
    const prefix = head + "SELECT " + expression + " FROM t WHERE id IN (";
    const e = editor(prefix, "x,y", false, ")", mode === "stream", postgresPaste);
    expect(await e.paste(), expression.slice(0, 12)).toBe(true);
    expect(e.state().doc.toString()).toBe(prefix + "'x', 'y')");
  }
});

it.each([65534, 65535, 65536])("does not let a later dollar identifier of %i letters block PostgreSQL paste", async (length) => {
  const suffix = ") AND other = a$" + "b".repeat(length);
  const e = editor("WHERE id IN (", "x,y", false, suffix, true, postgresPaste);
  expect(await e.paste()).toBe(true);
  expect(e.state().doc.toString()).toBe("WHERE id IN ('x', 'y'" + suffix);
});

it("still recognizes real PostgreSQL delimiters longer than a scanner chunk", async () => {
  const tag = "$" + "q".repeat(100000) + "$";
  for (const closed of [true, false]) {
    const prefix = "SELECT " + tag + "abc" + (closed ? tag : "") + "; WHERE id IN (";
    const e = editor(prefix, "x,y", false, ")", true, postgresPaste);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length)).toBe(closed ? "'x', 'y')" : "in ('x', 'y'))");
  }
});

it("keeps the dollar after a supplementary Unicode identifier character split across chunks", async () => {
  for (const width of [65533, 65534, 65535]) {
    const prefix = "SELECT ".padEnd(width, " ") + "𐐀$tag$ FROM t WHERE id IN (";
    const e = editor(prefix, "x,y", false, ")", true, postgresPaste);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length)).toBe("'x', 'y')");
  }
});

it.each(["$列$", "$列𐐀_a1$"])("recognizes a PostgreSQL %s delimiter across a scanner boundary", async (tag) => {
  for (const closed of [true, false]) {
    const prefix = "SELECT ".padEnd(65533, " ") + tag + "abc" + (closed ? tag : "") + "; WHERE id IN (";
    const e = editor(prefix, "x,y", false, ")", true, postgresPaste);
    expect(await e.paste()).toBe(true);
    expect(e.state().doc.toString().slice(prefix.length)).toBe(closed ? "'x', 'y')" : "in ('x', 'y'))");
  }
});
