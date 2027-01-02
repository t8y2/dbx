// @vitest-environment happy-dom

import { EditorState, StateEffect, type Extension } from "@codemirror/state";
import * as langSql from "@codemirror/lang-sql";
import { sql } from "@codemirror/lang-sql";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryEditorCodeMirrorRuntime } from "../queryEditorCodeMirrorRuntime";
import { useQueryEditorStatementBoundaries } from "../useQueryEditorStatementBoundaries";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec } from "@/lib/editor/codemirrorSqlDialect";
import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { statementGutterCodeBlockAt, type ExecutableStatementRangeCache } from "@/lib/sql/executableStatementRangeCache";
import type { DatabaseType } from "@/types/database";

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createHarness(doc = "SELECT 1;\nSELECT 2;", extensions: Extension[] = [], databaseType: DatabaseType = "mysql", onAnalysisInstalled?: () => void) {
  const view = shallowRef<EditorView | null>(null);
  const cache = { value: null as ExecutableStatementRangeCache | null };
  const runtime = createQueryEditorCodeMirrorRuntime();
  runtime.statementBoundariesRefreshEffect = StateEffect.define<null>();
  const boundaries = useQueryEditorStatementBoundaries({
    props: { modelValue: "", databaseType },
    view,
    cache,
    runtime,
    sqlStatementParameterOptions: () => ({}),
    onAnalysisInstalled,
  });
  const parent = document.createElement("div");
  document.body.append(parent);
  const currentView = new EditorView({ parent, state: EditorState.create({ doc, extensions: [boundaries.createTrackingPlugin(ViewPlugin), ...extensions] }) });
  view.value = currentView;
  cleanups.push(() => {
    currentView.destroy();
    parent.remove();
  });
  return { view, currentView, cache, runtime, boundaries, parent };
}

describe("QueryEditor named-region statement boundaries", () => {
  it("notifies context-menu consumers after a background statement analysis installs", async () => {
    const onAnalysisInstalled = vi.fn();
    const { currentView, boundaries, cache } = createHarness("SELECT 1;\n".repeat(2_001), [], "mysql", onAnalysisInstalled);

    await boundaries.ensureStatementCache(currentView.state);

    expect(cache.value?.doc).toBe(currentView.state.doc);
    expect(onAnalysisInstalled).toHaveBeenCalledTimes(1);
  });

  it("maps code block gutter starts during typing and folds code blocks in >2MB window mode", async () => {
    const source = ["-- region Params", "SET @a = 1;", "SET @b = 2;", "-- endregion"].join("\n");
    const { currentView, boundaries } = createHarness(source, [sql()]);
    const initial = boundaries.statementBoundariesForState(currentView.state);
    expect(statementGutterCodeBlockAt(initial.startsIndex, 0)).toEqual({ name: "Params" });

    currentView.dispatch({ changes: { from: 0, insert: "-- top\n" } });
    const mapped = boundaries.statementBoundariesForState(currentView.state);
    expect(statementGutterCodeBlockAt(mapped.startsIndex, 0)).toBeNull();
    expect(statementGutterCodeBlockAt(mapped.startsIndex, 7)).toEqual({ name: "Params" });

    // Large document past syntax parse budget (> 2 MiB) still folds -- region blocks via cache
    const hugeBody = `SELECT '${"x".repeat(100_000)}';\n`.repeat(22);
    const hugeDoc = `-- region Huge\n${hugeBody}-- endregion`;
    const huge = createHarness(hugeDoc);
    await huge.boundaries.ensureStatementCache(huge.currentView.state);
    const fold = huge.boundaries.foldRangeForState(huge.currentView.state, 0);
    expect(fold).toEqual({ from: huge.currentView.state.doc.line(1).to, to: hugeDoc.length });
  });

  it("preserves sqlRegionDialect in window folds above the grammar byte cap", async () => {
    const padding = `${"SELECT 1234567890;\n".repeat(86_000)}`;
    const routine = ["CREATE FUNCTION f() RETURNS void AS $$", "-- region hidden", "SELECT 1;", "-- endregion", "$$ LANGUAGE sql;"].join("\n");
    const source = `${padding}${routine}`;
    expect(source.length).toBeGreaterThan(1_536 * 1024);
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "postgres", "postgres");
    const { currentView, boundaries, runtime, cache } = createHarness(source, [sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "postgres", "postgres"))], "postgres");
    runtime.parseSqlWindowTree = (text) => dialect.language.parser.parse(text);
    await boundaries.ensureStatementCache(currentView.state);
    expect(cache.value?.codeBlocks).toEqual([]);
    const hiddenStart = currentView.state.doc.lineAt(source.indexOf("-- region hidden"));
    const hiddenEnd = currentView.state.doc.lineAt(source.indexOf("-- endregion"));
    expect(boundaries.foldRangeForState(currentView.state, hiddenStart.from)).toBeNull();
    expect(boundaries.foldRangeEndingAtLine(currentView.state, hiddenEnd.from, hiddenEnd.to)).toBeNull();
  });
});
