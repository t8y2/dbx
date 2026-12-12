// @vitest-environment happy-dom

import { createApp, h, nextTick, ref, shallowRef, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { StreamLanguage, ensureSyntaxTree, foldable, foldedRanges, language, syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH, QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT } from "@/lib/editor/queryEditorLargeDocument";
import { MAX_INSERT_VALUE_HINTS } from "@/lib/editor/codemirrorInsertValueHints";
import type { QueryEditorProps } from "../queryEditorTypes";
import { useSettingsStore } from "@/stores/settingsStore";

const analysisProbe = vi.hoisted(() => ({
  documentLengths: [] as number[],
  documentLineCounts: [] as number[],
  backgroundDocuments: [] as string[],
  foldRequests: [] as boolean[],
  backgroundGate: null as Promise<void> | null,
  failAtLength: Number.POSITIVE_INFINITY,
  failAtLineCount: Number.POSITIVE_INFINITY,
}));

// The real grammar budget is 2 MB; parsing a document that large in happy-dom exhausts the test worker,
// so this file runs the same swap logic against a small budget. The real constants are covered in
// queryEditorLargeDocument.spec.ts.
const { SYNTAX_PARSE_TEST_BUDGET } = vi.hoisted(() => ({ SYNTAX_PARSE_TEST_BUDGET: 100_000 }));
vi.mock("@/lib/editor/queryEditorLargeDocument", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/editor/queryEditorLargeDocument")>();
  return { ...actual, QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH: SYNTAX_PARSE_TEST_BUDGET, shouldParseQueryEditorSyntax: (length: number) => length <= SYNTAX_PARSE_TEST_BUDGET };
});

vi.mock("@/lib/sql/executableStatementRangeCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sql/executableStatementRangeCache")>();
  return {
    ...actual,
    executableStatementRangeCacheForDoc: (...args: Parameters<typeof actual.executableStatementRangeCacheForDoc>) => {
      if (args[0]?.doc === args[1]) return actual.executableStatementRangeCacheForDoc(...args);
      analysisProbe.documentLengths.push(args[1].length);
      analysisProbe.documentLineCounts.push(args[1].lines);
      if (args[1].length >= analysisProbe.failAtLength || args[1].lines >= analysisProbe.failAtLineCount) throw new Error("unbounded statement analysis");
      return actual.executableStatementRangeCacheForDoc(...args);
    },
  };
});

vi.mock("@/lib/sql/sqlStatementAnalysisWorker", async () => {
  const actual = await vi.importActual<typeof import("@/lib/sql/executableStatementRangeCache")>("@/lib/sql/executableStatementRangeCache");
  const { EditorState, Text } = await import("@codemirror/state");
  const langSql = await import("@codemirror/lang-sql");
  const { ensureSyntaxTree } = await import("@codemirror/language");
  const { createDbxCodeMirrorSqlDialect } = await import("@/lib/editor/codemirrorSqlDialect");
  const { sqlRegionDialect } = await import("@/lib/editor/sqlRegionFoldRanges");
  const { computeBlockFoldRanges } = await import("@/lib/editor/codemirrorSqlBlockFolding");
  return {
    createSqlStatementAnalysisWorker: () => {
      let generation = 0;
      return {
        async analyze(request: import("@/lib/sql/sqlStatementAnalysis").SqlStatementAnalysisRequest) {
          const current = ++generation;
          analysisProbe.backgroundDocuments.push(request.sql);
          analysisProbe.foldRequests.push(request.includeFolds === true);
          if (analysisProbe.backgroundGate) await analysisProbe.backgroundGate;
          await Promise.resolve();
          if (current !== generation) return null;
          const { doc: _doc, ...result } = actual.executableStatementRangeCacheForDoc(null, Text.of(request.sql.split("\n")), request.databaseType, request.parameterOptions, undefined, request.regionDialect);
          if (!request.includeFolds) return result;
          const state = EditorState.create({
            doc: request.sql,
            extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, request.syntaxDialect ?? "mysql", request.databaseType, request.driverProfile) }), sqlRegionDialect.of(request.regionDialect ?? {})],
          });
          let tree = ensureSyntaxTree(state, state.doc.length, 1000);
          while (!tree) tree = ensureSyntaxTree(state, state.doc.length, 1000);
          return { ...result, folds: computeBlockFoldRanges(state, request.databaseType, tree) };
        },
        cancel() {
          generation++;
        },
        dispose() {
          generation++;
        },
      };
    },
  };
});

import QueryEditor from "../QueryEditor.vue";

function oraclePackage(procedureCount: number): string {
  const procedures = Array.from(
    { length: procedureCount },
    (_, index) => `  PROCEDURE process_order_${index}(p_order_id NUMBER) IS
    l_status VARCHAR2(30);
  BEGIN
    SELECT status INTO l_status FROM orders WHERE id = p_order_id;
    IF l_status = 'PENDING' THEN
      UPDATE orders SET status = 'PROCESSED' WHERE id = p_order_id;
    END IF;
  EXCEPTION
    WHEN NO_DATA_FOUND THEN NULL;
  END process_order_${index};
`,
  ).join("");
  return `CREATE OR REPLACE PACKAGE BODY huge_pkg AS\n${procedures}END huge_pkg;\n/\n`;
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  analysisProbe.documentLengths = [];
  analysisProbe.documentLineCounts = [];
  analysisProbe.backgroundDocuments = [];
  analysisProbe.foldRequests = [];
  analysisProbe.backgroundGate = null;
  analysisProbe.failAtLength = Number.POSITIVE_INFINITY;
  analysisProbe.failAtLineCount = Number.POSITIVE_INFINITY;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function mountEditor(modelValue: string, overrides: Partial<QueryEditorProps> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const host = document.createElement("div");
  document.body.append(host);
  const editor = shallowRef<InstanceType<typeof QueryEditor>>();
  const source = ref(modelValue);
  const onUpdateModelValue = vi.fn((value: string) => {
    source.value = value;
  });
  const app: App = createApp({
    render: () =>
      h(QueryEditor, {
        modelValue: source.value,
        tabId: "oracle-source",
        databaseType: "oracle",
        dialect: "postgres",
        autoFocus: false,
        ref: editor,
        "onUpdate:modelValue": onUpdateModelValue,
        ...overrides,
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  return { editor: editor.value!, host, onUpdateModelValue, view };
}

function foldedRangeCount(view: EditorView): number {
  let count = 0;
  foldedRanges(view.state).between(0, view.state.doc.length, () => count++);
  return count;
}

describe("QueryEditor large document mode", () => {
  it("keeps the full editor feature path for ordinary documents", async () => {
    const source = oraclePackage(8);
    const { host, view } = await mountEditor(source);

    expect(host.firstElementChild?.hasAttribute("data-large-document-mode")).toBe(false);
    expect(analysisProbe.documentLengths).toContain(source.length);
    expect(view.state.facet(language)).not.toBeNull();
    expect(view.state.doc.toString()).toBe(source);
  });

  it("keeps SQL language features while bounding statement analysis above the line budget", async () => {
    const lineCount = QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT + 1;
    const source = Array.from({ length: lineCount }, (_, index) => `SELECT ${index};`).join("\n");
    expect(source.length).toBeLessThan(QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH);
    analysisProbe.failAtLineCount = lineCount;

    const { host, view } = await mountEditor(source);

    expect(host.firstElementChild?.getAttribute("data-large-document-mode")).toBe("true");
    expect(analysisProbe.documentLineCounts).not.toContain(lineCount);
    expect(view.state.facet(language)).not.toBeNull();
    expect(analysisProbe.backgroundDocuments).toContain(source);
  });

  it("waits for background fold analysis before folding a large document", async () => {
    const source = `BEGIN\n${"SELECT 1;\n".repeat(QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT)}END;`;
    let releaseBackgroundAnalysis!: () => void;
    analysisProbe.backgroundGate = new Promise<void>((resolve) => {
      releaseBackgroundAnalysis = resolve;
    });
    const { editor, view } = await mountEditor(source);

    expect(editor.foldAll()).toBe(true);
    expect(foldedRangeCount(view)).toBe(0);
    releaseBackgroundAnalysis();
    await vi.waitFor(() => expect(foldedRangeCount(view)).toBe(1), { timeout: 5000 });
    expect(editor.unfoldAll()).toBe(true);
    expect(foldedRangeCount(view)).toBe(0);
  });

  it("enters bounded mode when typing crosses the line budget", async () => {
    const source = Array.from({ length: QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT }, (_, index) => `SELECT ${index};`).join("\n");
    const { host, view } = await mountEditor(source);
    analysisProbe.documentLengths = [];
    analysisProbe.documentLineCounts = [];

    view.dispatch({
      changes: { from: view.state.doc.length, insert: "\nS" },
      selection: { anchor: view.state.doc.length + 2 },
      userEvent: "input.type",
    });
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(host.firstElementChild?.getAttribute("data-large-document-mode")).toBe("true");
    expect(view.state.doc.lines).toBe(QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT + 1);
    expect(view.state.facet(language)).not.toBeNull();
    expect(analysisProbe.documentLineCounts).not.toContain(QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT + 1);
  });

  it("keeps a realistically large package editable and searchable without full-document analysis", async () => {
    const source = oraclePackage(4_000);
    expect(source.length).toBeGreaterThan(QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH);
    analysisProbe.failAtLength = QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH + 1;

    const { editor, host, onUpdateModelValue, view } = await mountEditor(source);

    expect(host.firstElementChild?.getAttribute("data-large-document-mode")).toBe("true");
    expect(analysisProbe.documentLengths).not.toContain(source.length);
    expect(view.state.facet(language)).not.toBeNull();
    expect(view.state.doc.toString()).toBe(source);
    expect(view.state.readOnly).toBe(false);
    expect(view.state.sliceDoc(0, 24)).toBe(source.slice(0, 24));
    expect(editor.openSearch()).toBe(true);
    await nextTick();
    expect(host.querySelector(".editor-search-panel input")).not.toBeNull();

    view.dispatch({ changes: { from: source.length, insert: "-- edited\n" }, userEvent: "input" });
    await nextTick();
    expect(onUpdateModelValue).toHaveBeenLastCalledWith(`${source}-- edited\n`);
  });

  it("preserves read-only state when full-document analysis would fail", async () => {
    const source = oraclePackage(4_000);
    analysisProbe.failAtLength = QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH + 1;

    const { host, view } = await mountEditor(source, { readOnly: true });

    expect(host.firstElementChild?.getAttribute("data-large-document-mode")).toBe("true");
    expect(analysisProbe.documentLengths).not.toContain(source.length);
    expect(view.state.doc.toString()).toBe(source);
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");
  });

  it("returns to the ordinary path after shrinking and preserves undo", async () => {
    const source = Array.from({ length: 2_001 }, (_, index) => `SELECT ${index};`).join("\n");
    const { host, view } = await mountEditor(source);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "SELECT 1;" }, userEvent: "input" });
    await nextTick();
    expect(host.firstElementChild?.hasAttribute("data-large-document-mode")).toBe(false);
    expect(view.state.facet(language)).not.toBeNull();
    const { undo } = await import("@codemirror/commands");
    expect(undo(view)).toBe(true);
    await nextTick();
    expect(view.state.doc.toString()).toBe(source);
    expect(host.firstElementChild?.getAttribute("data-large-document-mode")).toBe("true");
  });

  it("swaps the full grammar for a stream tokenizer above the syntax budget and back below it", async () => {
    const line = "SELECT 1 FROM t WHERE c = 'x';\n";
    const oversized = line.repeat(Math.ceil((SYNTAX_PARSE_TEST_BUDGET + 1) / line.length));
    expect(oversized.length).toBeGreaterThan(SYNTAX_PARSE_TEST_BUDGET);
    const { host, view } = await mountEditor(oversized, { databaseType: "mysql", dialect: "mysql" });

    expect(host.firstElementChild?.getAttribute("data-large-document-mode")).toBe("true");
    expect(view.state.facet(language)).toBeInstanceOf(StreamLanguage);
    // Fold ranges would need a second full Lezer parse in the analysis worker, so they are skipped too.
    await vi.waitFor(() => expect(analysisProbe.foldRequests.length).toBeGreaterThan(0));
    expect(analysisProbe.foldRequests).not.toContain(true);

    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "SELECT 1;" }, userEvent: "input" });
    await nextTick();
    await vi.waitFor(() => expect(view.state.facet(language)).not.toBeInstanceOf(StreamLanguage));
    expect(view.state.facet(language)).not.toBeNull();

    const { undo } = await import("@codemirror/commands");
    expect(undo(view)).toBe(true);
    await vi.waitFor(() => expect(view.state.facet(language)).toBeInstanceOf(StreamLanguage));
  });

  it("honors parameter settings in stream mode without re-enabling the full grammar", async () => {
    const firstLine = "SELECT 1 WHERE id = #{packetCode} AND 1 = 1;\n";
    const source = firstLine + "SELECT 1;\n".repeat(Math.ceil(SYNTAX_PARSE_TEST_BUDGET / 10));
    const { view } = await mountEditor(source, { databaseType: "mysql", dialect: "mysql" });
    const settings = useSettingsStore();
    const andPosition = firstLine.indexOf("AND");
    ensureSyntaxTree(view.state, firstLine.length, 1000);
    expect(view.state.facet(language)).toBeInstanceOf(StreamLanguage);
    expect(syntaxTree(view.state).resolveInner(andPosition, 1).name).not.toMatch(/comment/i);
    settings.editorSettings.sqlVariableSyntaxOverrides = { mysql: { mybatis: false } };
    await nextTick();
    ensureSyntaxTree(view.state, firstLine.length, 1000);
    expect(view.state.facet(language)).toBeInstanceOf(StreamLanguage);
    expect(syntaxTree(view.state).resolveInner(andPosition, 1).name).toMatch(/comment/i);
    settings.editorSettings.sqlVariableSyntaxOverrides = {};
    await nextTick();
    ensureSyntaxTree(view.state, firstLine.length, 1000);
    expect(view.state.facet(language)).toBeInstanceOf(StreamLanguage);
    expect(syntaxTree(view.state).resolveInner(andPosition, 1).name).not.toMatch(/comment/i);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("keeps the full grammar for documents at or below the syntax budget", async () => {
    const source = Array.from({ length: 2_001 }, (_, index) => `SELECT ${index};`).join("\n");
    expect(source.length).toBeLessThanOrEqual(SYNTAX_PARSE_TEST_BUDGET);
    const { view } = await mountEditor(source, { databaseType: "mysql", dialect: "mysql" });
    expect(view.state.facet(language)).not.toBeInstanceOf(StreamLanguage);
    expect(view.state.facet(language)).not.toBeNull();
    await vi.waitFor(() => expect(analysisProbe.foldRequests.length).toBeGreaterThan(0));
    expect(analysisProbe.foldRequests).not.toContain(false);
  });

  it("still folds multi-line blocks past the grammar budget, computed per statement on demand", async () => {
    const statement = "SELECT * FROM t WHERE id IN (\n  1,\n  2\n);\n";
    const source = statement.repeat(Math.ceil((SYNTAX_PARSE_TEST_BUDGET + 1) / statement.length));
    expect(source.length).toBeGreaterThan(SYNTAX_PARSE_TEST_BUDGET);
    const { view } = await mountEditor(source, { databaseType: "mysql", dialect: "mysql" });
    expect(view.state.facet(language)).toBeInstanceOf(StreamLanguage);
    const lastOpener = view.state.doc.line(view.state.doc.lines - 4);
    expect(lastOpener.text).toBe("SELECT * FROM t WHERE id IN (");

    // The analysis worker no longer returns folds for this document, so every range below comes from the on-demand path.
    await vi.waitFor(() => expect(foldable(view.state, lastOpener.from, lastOpener.to)).not.toBeNull());
    const range = foldable(view.state, lastOpener.from, lastOpener.to)!;
    expect(range.from).toBe(lastOpener.to);
    expect(view.state.sliceDoc(range.from, range.to)).toBe("\n  1,\n  2\n");
    expect(analysisProbe.foldRequests).not.toContain(true);

    const untouched = view.state.doc.line(3);
    expect(foldable(view.state, untouched.from, untouched.to)).toBeNull();
  });

  it("switches to StreamLanguage synchronously on an oversized paste without spinning semantic highlight refreshes", async () => {
    const { host, view } = await mountEditor("", { databaseType: "mysql", dialect: "mysql" });
    expect(view.state.facet(language)).not.toBeInstanceOf(StreamLanguage);

    const line = "SELECT a.id FROM orders a WHERE a.status = 'OPEN';\n";
    const repeatCount = Math.max(QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT + 1, Math.ceil((SYNTAX_PARSE_TEST_BUDGET + 1) / line.length));
    const oversized = line.repeat(repeatCount);
    expect(oversized.length).toBeGreaterThan(SYNTAX_PARSE_TEST_BUDGET);

    view.dispatch({
      changes: { from: 0, to: 0, insert: oversized },
      selection: { anchor: oversized.length },
      userEvent: "input.paste",
    });

    // The transaction filter must install StreamLanguage atomically on the paste transaction itself,
    // before any microtask or Lezer parse of the oversized document can run.
    expect(view.state.facet(language)).toBeInstanceOf(StreamLanguage);
    await nextTick();
    expect(host.firstElementChild?.getAttribute("data-large-document-mode")).toBe("true");

    // Wait for the initial debounced semantic highlight refresh, then verify it stops instead of
    // polling syntaxTreeAvailable every 100ms in stream mode.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const dispatchSpy = vi.spyOn(view, "dispatch");
    await new Promise((resolve) => setTimeout(resolve, 350));
    const nullEffectDispatches = dispatchSpy.mock.calls.filter(([spec]) => {
      if (!spec || typeof spec !== "object" || !("effects" in spec) || !spec.effects) return false;
      const effects = Array.isArray(spec.effects) ? spec.effects : [spec.effects];
      return effects.some((effect) => effect && typeof effect === "object" && "value" in effect && effect.value === null);
    });
    expect(nullEffectDispatches).toHaveLength(0);
  });

  it("caps INSERT value inlay hint widgets on a giant single-line MySQL INSERT", async () => {
    const rows = Array.from({ length: 2_500 }, (_, index) => `(${index},'name_${index}','payload_${index}')`).join(",");
    const singleLineInsert = `INSERT INTO big_table (id, name, payload) VALUES ${rows};`;
    expect(singleLineInsert.length).toBeGreaterThan(64 * 1024);

    const { host } = await mountEditor(singleLineInsert, { databaseType: "mysql", dialect: "mysql" });
    await new Promise((resolve) => setTimeout(resolve, 150));

    const hintCount = host.querySelectorAll(".cm-insert-value-hint").length;
    expect(hintCount).toBeGreaterThan(0);
    expect(hintCount).toBeLessThanOrEqual(MAX_INSERT_VALUE_HINTS);
  });
});
