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
import { statementGutterCodeBlockAt, statementGutterStartIndexHasStartAt, type ExecutableStatementRangeCache } from "@/lib/sql/executableStatementRangeCache";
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

describe("QueryEditor shared statement boundaries", () => {
  it("does not parse or schedule refreshes before any consumer requests boundaries", async () => {
    const { currentView, cache } = createHarness();
    currentView.dispatch({ changes: { from: 7, insert: "0" } });
    await vi.advanceTimersByTimeAsync(200);
    expect(cache.value).toBeNull();
  });

  it("maps positions during typing and refreshes the shared cache only after the debounce", async () => {
    const { currentView, cache, boundaries } = createHarness();
    const initial = boundaries.statementBoundariesForState(currentView.state);
    const exactCache = cache.value;
    initial.frameRange = { from: 10, to: 18 };
    expect(boundaries.statementBoundariesForState(currentView.state)).toBe(initial);
    currentView.dispatch({ changes: { from: 0, insert: " " } });
    const mapped = boundaries.statementBoundariesForState(currentView.state);
    expect(mapped.fresh).toBe(false);
    expect(mapped.frameRange).toEqual({ from: 11, to: 19 });
    expect(statementGutterStartIndexHasStartAt(mapped.startsIndex, 11)).toBe(true);
    expect(cache.value).toBe(exactCache);
    await vi.advanceTimersByTimeAsync(100);
    currentView.dispatch({ changes: { from: 0, insert: " " } });
    await vi.advanceTimersByTimeAsync(149);
    expect(cache.value).toBe(exactCache);
    await vi.advanceTimersByTimeAsync(1);
    const refreshed = boundaries.statementBoundariesForState(currentView.state);
    expect(refreshed.fresh).toBe(true);
    expect(refreshed.doc).toBe(currentView.state.doc);
    expect(cache.value).not.toBe(exactCache);
    expect(refreshed.frameRange).toBeNull();
  });

  it("rebuilds when the dialect generation or tab state changes", () => {
    const { currentView, boundaries } = createHarness();
    const initial = boundaries.statementBoundariesForState(currentView.state);
    boundaries.invalidate();
    const invalidated = boundaries.statementBoundariesForState(currentView.state);
    expect(invalidated).not.toBe(initial);
    expect(invalidated.generation).toBe(initial.generation + 1);
    const anotherTab = EditorState.create({ doc: "SELECT 3;" });
    expect(boundaries.statementBoundariesForState(anotherTab).doc).toBe(anotherTab.doc);
    expect(boundaries.statementBoundariesForState(currentView.state).doc).toBe(currentView.state.doc);
  });

  it("clears a pending refresh when the editor is paused", async () => {
    const { currentView, cache, boundaries } = createHarness();
    boundaries.statementBoundariesForState(currentView.state);
    currentView.dispatch({ changes: { from: 0, insert: " " } });

    boundaries.clear();
    const dispatch = vi.spyOn(currentView, "dispatch");
    await vi.advanceTimersByTimeAsync(200);

    expect(cache.value).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(["destroyed", "replaced", "detached"])("does not refresh an editor that was %s", async (reason) => {
    const { currentView, view, parent, boundaries, cache } = createHarness();
    boundaries.statementBoundariesForState(currentView.state);
    const previousCache = cache.value;
    currentView.dispatch({ changes: { from: 0, insert: " " } });
    if (reason === "destroyed") currentView.destroy();
    if (reason === "replaced") view.value = null;
    if (reason === "detached") parent.remove();
    const dispatch = vi.spyOn(currentView, "dispatch");
    await vi.advanceTimersByTimeAsync(200);
    expect(dispatch).not.toHaveBeenCalled();
    expect(cache.value).toBe(reason === "destroyed" ? null : previousCache);
  });

  it("maps large-document folds while an exact background rebuild is pending", async () => {
    const source = `BEGIN\n${"SELECT 1;\n".repeat(2_001)}END;`;
    const { currentView, boundaries } = createHarness(source);
    const initial = boundaries.statementBoundariesForState(currentView.state);
    expect(initial.fresh).toBe(false);
    await boundaries.ensureStatementCache(currentView.state);
    const original = boundaries.foldRangeForState(currentView.state, 0);
    expect(original).toEqual({ from: 5, to: source.indexOf("END;") });
    currentView.dispatch({ changes: { from: 0, insert: "-- prefix\n" } });
    expect(boundaries.statementBoundariesForState(currentView.state).fresh).toBe(false);
    expect(boundaries.foldRangeForState(currentView.state, 10)).toEqual({ from: original!.from + 10, to: original!.to + 10 });
    await vi.advanceTimersByTimeAsync(150);
    expect(boundaries.statementBoundariesForState(currentView.state).fresh).toBe(true);
  });

  it("notifies context-menu consumers after a background statement analysis installs", async () => {
    const onAnalysisInstalled = vi.fn();
    const { currentView, boundaries, cache } = createHarness("SELECT 1;\n".repeat(2_001), [], "mysql", onAnalysisInstalled);

    await boundaries.ensureStatementCache(currentView.state);

    expect(cache.value?.doc).toBe(currentView.state.doc);
    expect(onAnalysisInstalled).toHaveBeenCalledTimes(1);
  });

  it("maps full-feature document folds while typing and recomputes them only after the debounce", async () => {
    const source = "BEGIN\n  SELECT 1;\n  SELECT 2;\nEND;";
    const { currentView, boundaries } = createHarness(source, [sql()]);
    const folding = await import("@/lib/editor/codemirrorSqlBlockFolding");
    const compute = vi.spyOn(folding, "computeBlockFoldRanges");
    const original = boundaries.foldRangeForState(currentView.state, 0);
    expect(original).toEqual({ from: 5, to: source.indexOf("END;") });
    expect(compute).toHaveBeenCalledTimes(1);
    // The same tree never pays for a second walk, whichever line asks.
    boundaries.foldRangeForState(currentView.state, currentView.state.doc.line(2).from);
    expect(compute).toHaveBeenCalledTimes(1);

    currentView.dispatch({ changes: { from: 0, insert: "-- prefix\n" } });
    currentView.dispatch({ changes: { from: 0, insert: " " } });
    expect(boundaries.foldRangeForState(currentView.state, 11)).toEqual({ from: original!.from + 11, to: original!.to + 11 });
    expect(compute).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(150);
    expect(boundaries.foldRangeForState(currentView.state, 11)).toEqual({ from: original!.from + 11, to: original!.to + 11 });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("never installs a background result for an edited or paused document", async () => {
    const { currentView, boundaries, cache } = createHarness("SELECT 1;\n".repeat(2_001));
    const pending = boundaries.ensureStatementCache(currentView.state);
    currentView.dispatch({ changes: { from: 0, insert: " " } });
    await expect(pending).resolves.toBeNull();
    expect(cache.value).toBeNull();
    const paused = boundaries.ensureStatementCache(currentView.state);
    boundaries.clear();
    await expect(paused).resolves.toBeNull();
    expect(cache.value).toBeNull();
  });

  it("skips full-document Lezer fold parsing on the main-thread worker fallback above its byte cap", async () => {
    const padding = "SELECT 1;\n".repeat(30_000);
    const source = `BEGIN\n${padding}END;`;
    expect(source.length).toBeGreaterThan(256 * 1024);
    const { currentView, boundaries } = createHarness(source);
    await boundaries.ensureStatementCache(currentView.state);
    expect(boundaries.statementBoundariesForState(currentView.state).fresh).toBe(true);
    expect(boundaries.foldRangeForState(currentView.state, 0)).toBeNull();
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

  it("supports folding SQL regions from both start and end lines above the grammar byte cap", () => {
    const padding = `${"SELECT 1234567890;\n".repeat(86_000)}`;
    const source = `-- region big\n${padding}-- endregion`;
    expect(source.length).toBeGreaterThan(1_536 * 1024);
    const { currentView, boundaries } = createHarness(source);
    const startLine = currentView.state.doc.line(1);
    const endLine = currentView.state.doc.line(currentView.state.doc.lines);
    const expected = { from: startLine.to, to: endLine.to };
    expect(boundaries.foldRangeForState(currentView.state, startLine.from)).toEqual(expected);
    expect(boundaries.foldRangeEndingAtLine(currentView.state, endLine.from, endLine.to)).toEqual(expected);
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
