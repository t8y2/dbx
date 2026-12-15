// @vitest-environment happy-dom

import { computed, createApp, h, reactive, shallowRef } from "vue";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useQueryEditorDiagnostics } from "../useQueryEditorDiagnostics";
import type { SqlSemanticDiagnostic } from "@/lib/sql/semantic/diagnostics";
import type { QueryEditorProps } from "../queryEditorTypes";
import type { QueryResult, SqlReferenceAnalysis } from "@/types/database";
import { graphQueryDatabases } from "@/lib/graph/graphQueryProfiles";
import { createSqlUnknownObjectHighlights, setSqlUnknownObjectSpans } from "@/lib/editor/codemirrorSqlUnknownObjectHighlights";
import { MAX_SQL_SEMANTIC_DIAGNOSTIC_STATEMENT_LENGTH, sqlTextSpanToOffsetRange } from "@/lib/sql/semantic/diagnostics";
import { maskSqlParametersForAnalysis, type SqlParameterOptions } from "@/lib/sql/sqlParameters";

const { analyze, analyzeEditor, buildDiagnostics } = vi.hoisted(() => ({ analyze: vi.fn(), analyzeEditor: vi.fn(), buildDiagnostics: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ analyzeSqlReferences: analyze, analyzeSqlEditor: analyzeEditor }));
vi.mock("@/lib/sql/semantic/diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sql/semantic/diagnostics")>()),
  buildSqlSemanticDiagnostics: buildDiagnostics,
}));

type Options = Parameters<typeof useQueryEditorDiagnostics>[0];
const cleanups: Array<() => void> = [];
const diagnostic: SqlSemanticDiagnostic = { message: "missing field", severity: "error", span: { start_line: 1, start_column: 8, end_line: 1, end_column: 15 } };

beforeEach(() => {
  vi.useFakeTimers();
  analyze.mockResolvedValue({ tables: [], columns: [] });
  analyzeEditor.mockImplementation(async (sql: string, dialect?: string) => ({ references: await analyze(sql, dialect), syntax: [] }));
  buildDiagnostics.mockReturnValue([diagnostic]);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function createHarness(overrides: Partial<QueryEditorProps> = {}, syntaxDialect?: QueryEditorProps["syntaxDialect"], analysisOptions: { parameterOptions?: SqlParameterOptions; semanticCompletionEnabled?: boolean } = {}) {
  const props = reactive<QueryEditorProps>({ modelValue: "SELECT missing;", databaseType: "mysql", dialect: "mysql", connectionId: "connection", database: "demo", ...overrides });
  const parent = document.createElement("div");
  document.body.append(parent);
  const currentView = new EditorView({ parent, state: EditorState.create({ doc: props.modelValue }) });
  const view = shallowRef<EditorView | null>(currentView);
  const runtime: Options["runtime"] = { editorIsActive: true, executableStatementRangeCache: null, setSqlDiagnosticsEffect: StateEffect.define<SqlSemanticDiagnostic[]>(), diagnosticComp: null, buildSqlDiagnosticExtension: null, codeMirrorCompletionStatus: () => null };
  const settingsStore = { editorSettings: { sqlSemanticDiagnosticsEnabled: true } } as Options["settingsStore"];
  const metadata = {
    cachedTables: [],
    cachedColumnsByTable: new Map(),
    loadedColumnsByTable: new Set<string>(),
    usesOracleSessionCompletionColumns: () => false,
    findExactSemanticDiagnosticTable: vi.fn().mockResolvedValue(null),
    completionCacheKey: (table: { name: string }) => table.name,
    ensureColumnsForTable: vi.fn().mockResolvedValue(false),
    isMissingTableMetadataError: () => false,
  };
  let diagnostics!: ReturnType<typeof useQueryEditorDiagnostics>;
  const host = document.createElement("div");
  const app = createApp({
    setup() {
      diagnostics = useQueryEditorDiagnostics({
        props,
        view,
        runtime,
        settingsStore,
        connectionStore: { connectionIdentifierQuote: () => (props.databaseType === "kingbase" && syntaxDialect !== "mysql" ? '"' : "`") } as Options["connectionStore"],
        sqlDriverProfile: computed(() => undefined),
        sqlStatementParameterOptions: () => ({ databaseType: props.databaseType, ...analysisOptions.parameterOptions }),
        sqlBehaviorDialect: () => props.dialect,
        sqlSyntaxDialect: () => syntaxDialect,
        queryEditorSelectionLanguage: () => "sql",
        unknownObjectHighlightEnabled: true,
        semanticCompletionEnabled: analysisOptions.semanticCompletionEnabled ?? false,
        maxCompletionTables: 100,
        metadata,
      });
      return () => h("div");
    },
  });
  app.mount(host);
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    app.unmount();
  };
  cleanups.push(() => {
    unmount();
    currentView.destroy();
    parent.remove();
  });
  return { diagnostics, props, runtime, settingsStore, currentView, metadata, unmount };
}

describe("QueryEditor diagnostic scheduling ownership", () => {
  it.each(["mysql", "postgres", "sqlite", "sqlserver"] as const)("highlights both a keyword typo and an unknown column for %s", async (databaseType) => {
    const sql = "SELECT * FRO rules WHERE rule_bod = 1";
    const repaired = sql.replace("FRO", "FROM");
    const referenceSpan = (text: string) => ({ start_line: 1, start_column: repaired.indexOf(text) + 1, end_line: 1, end_column: repaired.indexOf(text) + text.length });
    analyze.mockImplementation(async (statement: string) => {
      if (statement !== repaired) throw new Error("sql parser error: Expected: end of statement, found: rules at Line: 1, Column: 14");
      return { tables: [{ name: "rules", span: referenceSpan("rules"), scope_id: 1 }], columns: [{ name: "rule_bod", span: referenceSpan("rule_bod"), scope_id: 1 }], scopes: [{ id: 1 }] };
    });
    const { buildSqlSemanticDiagnostics } = await vi.importActual<typeof import("@/lib/sql/semantic/diagnostics")>("@/lib/sql/semantic/diagnostics");
    buildDiagnostics.mockImplementation(buildSqlSemanticDiagnostics);
    const { diagnostics, currentView, metadata } = createHarness({ modelValue: sql, databaseType, dialect: databaseType === "sqlite" ? "generic" : databaseType });
    Object.assign(metadata, { cachedTables: [{ name: "rules" }], cachedColumnsByTable: new Map([["rules", [{ name: "rule_body", dataType: "varchar" }]]]), loadedColumnsByTable: new Set(["rules"]) });
    metadata.findExactSemanticDiagnosticTable.mockResolvedValue({ name: "rules" });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(
      diagnostics.diagnostics.map((diagnostic) => {
        const range = sqlTextSpanToOffsetRange(sql, diagnostic.span)!;
        return sql.slice(range.from, range.to);
      }),
    ).toEqual(["FRO", "rule_bod"]);

    const spans = await diagnostics.loadSqlUnknownObjectSpans(currentView);
    currentView.dispatch({ effects: StateEffect.appendConfig.of(createSqlUnknownObjectHighlights({ enabled: true, load: async () => [], initialDelayMs: 1000, debounceMs: 1000 })) });
    currentView.dispatch({ effects: setSqlUnknownObjectSpans.of(spans) });
    expect(Array.from(currentView.dom.querySelectorAll(".cm-sql-unknown-object")).map((element) => element.textContent)).toEqual(["FRO", "rule_bod"]);
    expect(currentView.state.doc.toString()).toBe(sql);
  });

  it("prefers a verified keyword repair over the generic parser diagnostic", async () => {
    const sql = "SELECT * FRO rules WHERE rule_bod = 1";
    const repaired = sql.replace("FRO", "FROM");
    const referenceSpan = (text: string) => ({ start_line: 1, start_column: repaired.indexOf(text) + 1, end_line: 1, end_column: repaired.indexOf(text) + text.length });
    analyzeEditor.mockImplementation(async (statement: string) => {
      if (statement !== repaired) {
        return {
          parserError: "sql parser error: Expected: end of statement, found: rules at Line: 1, Column: 14",
          syntax: [{ message: "Expected: end of statement, found: rules", severity: "error", span: { start_line: 1, start_column: 9, end_line: 1, end_column: 11 } }],
        };
      }
      return { references: { tables: [{ name: "rules", span: referenceSpan("rules"), scope_id: 1 }], columns: [{ name: "rule_bod", span: referenceSpan("rule_bod"), scope_id: 1 }], scopes: [{ id: 1 }] }, syntax: [] };
    });
    const { buildSqlSemanticDiagnostics } = await vi.importActual<typeof import("@/lib/sql/semantic/diagnostics")>("@/lib/sql/semantic/diagnostics");
    buildDiagnostics.mockImplementation(buildSqlSemanticDiagnostics);
    const { diagnostics, currentView, metadata } = createHarness({ modelValue: sql });
    Object.assign(metadata, { cachedTables: [{ name: "rules" }], cachedColumnsByTable: new Map([["rules", [{ name: "rule_body", dataType: "varchar" }]]]), loadedColumnsByTable: new Set(["rules"]) });
    metadata.findExactSemanticDiagnosticTable.mockResolvedValue({ name: "rules" });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.diagnostics).toHaveLength(2);
    expect(diagnostics.diagnostics.map((diagnostic) => diagnostic.message).filter((message) => message.includes("FRO → FROM"))).toHaveLength(1);
    expect(diagnostics.diagnostics.filter((diagnostic) => diagnostic.message.startsWith("Expected:"))).toHaveLength(0);
    expect(
      diagnostics.diagnostics.map((diagnostic) => {
        const range = sqlTextSpanToOffsetRange(sql, diagnostic.span)!;
        return sql.slice(range.from, range.to);
      }),
    ).toEqual(["FRO", "rule_bod"]);
    expect((await diagnostics.loadSqlUnknownObjectSpans(currentView)).map((span) => sql.slice(span.from, span.to))).toEqual(["FRO", "rule_bod"]);
  });

  it("highlights a parser error even when no keyword repair can be verified", async () => {
    const sql = "SELECT * FROM rules WHERE )";
    analyze.mockRejectedValue(new Error(`sql parser error: Expected: an expression, found: ) at Line: 1, Column: ${sql.length}`));
    const { diagnostics, currentView } = createHarness({ modelValue: sql });
    expect(await diagnostics.loadSqlUnknownObjectSpans(currentView)).toEqual([{ from: sql.length - 1, to: sql.length }]);
  });

  it("does not treat backend availability errors as SQL syntax errors", async () => {
    analyze.mockRejectedValue(new Error("backend unavailable"));
    const { diagnostics, currentView, metadata } = createHarness({ modelValue: "SELECT * FROM rules" });
    expect(await diagnostics.loadSqlUnknownObjectSpans(currentView)).toEqual([]);
    expect(metadata.ensureColumnsForTable).not.toHaveBeenCalled();
  });

  it.each(["@packetCode", "#{packetCode}", "${packetCode}", ":packetCode"])("uses parameter-aware input for diagnostics and unknown-object highlighting: %s", async (parameter) => {
    const sql = `SELECT htm FROM packets WHERE htm = ${parameter} AND missing = 1\nORDER BY djbth`;
    const from = sql.indexOf("missing");
    const missing: SqlSemanticDiagnostic = { message: "Unknown column missing", severity: "error", span: { start_line: 1, start_column: from + 1, end_line: 1, end_column: from + 7 } };
    buildDiagnostics.mockReturnValue([missing]);
    const { diagnostics, currentView } = createHarness({ modelValue: sql }, undefined, { semanticCompletionEnabled: true });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyze.mock.calls[0][0]).toBe(maskSqlParametersForAnalysis(sql, { databaseType: "mysql" }));
    expect(diagnostics.diagnostics).toEqual([missing]);
    expect(diagnostics.sqlSemanticDecorationRanges(currentView.state)).toEqual([{ from, to: from + 7, message: missing.message, severity: "error" }]);
    expect(buildDiagnostics.mock.calls[0][0].columns.some((column: { name: string }) => column.name.includes("packetCode"))).toBe(false);
    const spans = await diagnostics.loadSqlUnknownObjectSpans(currentView);
    expect(spans).toEqual([{ from, to: from + 7 }]);
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(analyze.mock.calls[1][0]).toBe(analyze.mock.calls[0][0]);
    expect(currentView.state.doc.toString()).toBe(sql);
  });

  it("does not mask disabled placeholder syntaxes before calling the analyzer", async () => {
    const sql = "SELECT htm FROM packets WHERE htm = #{packetCode} AND 1 = 1\nORDER BY djbth";
    const { diagnostics } = createHarness({ modelValue: sql }, undefined, { parameterOptions: { enabledSyntaxes: [] } });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyze.mock.calls[0][0]).toBe(sql);
  });

  it("uses one unified backend request for references and syntax diagnostics", async () => {
    const { diagnostics } = createHarness({ modelValue: "SELECT missing FROM rules" });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyzeEditor).toHaveBeenCalledTimes(1);
    expect(analyzeEditor).toHaveBeenCalledWith("SELECT missing FROM rules", "mysql");
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  it("keeps structured EOF syntax diagnostics when reference recovery cannot repair", async () => {
    const sql = "SELECT 1;\nSELECT * FROM demo_users WHERE id =";
    analyzeEditor.mockImplementation(async (statement: string) => {
      if (/WHERE id\s*=\s*$/.test(statement)) {
        return {
          parserError: "sql parser error: Expected: an expression, found: EOF at Line: 1, Column: 37",
          syntax: [{ message: "Expected: an expression, found: EOF", severity: "error", span: { start_line: 1, start_column: 37, end_line: 1, end_column: 37 } }],
        };
      }
      return { references: { tables: [], columns: [] }, syntax: [] };
    });
    const { diagnostics, currentView } = createHarness({ modelValue: sql, databaseType: "sqlite", dialect: "sqlite" });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyze).not.toHaveBeenCalled();
    const eof = diagnostics.diagnostics.find((diagnostic) => diagnostic.message.includes("EOF"));
    expect(eof).toBeDefined();
    expect(sqlTextSpanToOffsetRange(sql, eof!.span)).not.toBeNull();
    const spans = await diagnostics.loadSqlUnknownObjectSpans(currentView);
    expect(spans.length).toBeGreaterThan(0);
  });
  it("keeps real parser error positions after a masked parameter", async () => {
    const sql = "SELECT htm FROM packets WHERE htm = #{packetCode} AND ) ORDER BY djbth;";
    const from = sql.indexOf(")");
    analyze.mockRejectedValueOnce(`sql parser error: Expected: an expression, found: ) at Line: 1, Column: ${from + 1}`);
    const { diagnostics, currentView } = createHarness({ modelValue: sql });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.sqlSemanticDecorationRanges(currentView.state)).toEqual([expect.objectContaining({ from, to: from + 1, severity: "error" })]);
  });
  it.each(["oracle", "postgres", "mysql", "sqlserver"] as const)("uses the detected Kingbase %s mode for reference analysis", async (mode) => {
    const { diagnostics } = createHarness({ databaseType: "kingbase", dialect: "postgres", formatDialect: "postgresql" }, mode);
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyze).toHaveBeenCalledWith("SELECT missing", mode);
  });

  it.each(graphQueryDatabases)("does not send %s editor text to SQL semantic diagnostics", async (databaseType) => {
    const { diagnostics, metadata } = createHarness({ databaseType });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyze).not.toHaveBeenCalled();
    expect(buildDiagnostics).not.toHaveBeenCalled();
    expect(metadata.ensureColumnsForTable).not.toHaveBeenCalled();
  });
  it.each([
    ["test.Id", "TEST", "ID", false, false],
    ['"test".Id', "test", "ID", true, false],
    ['test."Id"', "TEST", "Id", false, true],
  ] as const)("looks up the catalog spelling of Oracle %s before checking its columns", async (source, schema, name, schemaQuoted, nameQuoted) => {
    const sql = `SELECT NAME FROM ${source}`;
    const { diagnostics, metadata } = createHarness({ databaseType: "oracle", dialect: "oracle", modelValue: sql });
    analyze.mockResolvedValue({ tables: [{ name: "Id", schema: "test", span: { start_line: 1, start_column: 18, end_line: 1, end_column: sql.length } }], columns: [] });
    metadata.findExactSemanticDiagnosticTable.mockResolvedValue({ name, schema });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    const reference = expect.objectContaining({ name, schema, nameQuoted, schemaQuoted });
    expect(metadata.findExactSemanticDiagnosticTable).toHaveBeenCalledWith(reference, expect.anything());
    expect(metadata.ensureColumnsForTable).toHaveBeenCalledWith(reference, undefined, expect.anything());
  });

  it("preserves the unqualified quoted OceanBase reference and selected schema through metadata loading", async () => {
    const sql = 'SELECT MISSING FROM "Alias"';
    const { diagnostics, metadata } = createHarness({ databaseType: "oceanbase-oracle", dialect: "oracle", schema: "APP", modelValue: sql });
    analyze.mockResolvedValue({ tables: [{ name: "Alias", span: { start_line: 1, start_column: 21, end_line: 1, end_column: 27 } }], columns: [] });
    metadata.findExactSemanticDiagnosticTable.mockResolvedValue({ name: "Alias", schema: "PUBLIC" });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(metadata.ensureColumnsForTable).toHaveBeenCalledWith(expect.objectContaining({ name: "Alias", nameQuoted: true }), undefined, expect.objectContaining({ schema: "APP" }));
    expect(metadata.ensureColumnsForTable.mock.calls[0]![0].schema).toBeUndefined();
    expect(buildDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ currentSchema: "APP" }));
  });

  it("looks up a SQL Server cross-database table in its own database (#13947)", async () => {
    const sql = "select top 10 * from mk_passport_api.dbo.orders order by id desc";
    const { diagnostics, metadata } = createHarness({ databaseType: "sqlserver", dialect: "sqlserver", database: "master", modelValue: sql });
    analyze.mockResolvedValue({ tables: [{ name: "orders", database: "mk_passport_api", schema: "dbo", span: { start_line: 1, start_column: 42, end_line: 1, end_column: 47 } }], columns: [] });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(metadata.findExactSemanticDiagnosticTable).toHaveBeenCalledWith(expect.objectContaining({ name: "orders", database: "mk_passport_api", schema: "dbo" }), expect.anything());
  });

  it("maps a typed execution error onto a selected statement in a larger document", () => {
    const statement = "SELECT missing;";
    const modelValue = `SELECT 1;\n${statement}`;
    const sourceFrom = modelValue.indexOf(statement);
    const result: QueryResult = {
      columns: ["Error"],
      rows: [["unknown column"]],
      affected_rows: 0,
      execution_time_ms: 0,
      execution_error: true,
      sourceStatement: statement,
      sourceFrom,
      sourceTo: sourceFrom + statement.length,
      error: { version: 1, code: "DBX-JDBC-4001", messageKey: "backendErrors.jdbc.sqlFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown", errorPosition: { line: 1, column: 8, offset: 7 } },
    };
    const { diagnostics, currentView } = createHarness({ modelValue, executionError: "unknown column", executionErrorSql: statement, executionErrorResult: result });
    expect(diagnostics.sqlErrorDecorationRange(currentView.state)).toEqual([{ from: sourceFrom + 7, to: sourceFrom + 8, message: "unknown column" }]);
    currentView.dispatch({ changes: { from: sourceFrom + 7, to: sourceFrom + 14, insert: "present" } });
    expect(diagnostics.sqlErrorDecorationRange(currentView.state)).toEqual([]);
  });

  it("retains legacy full-document textual diagnostics", () => {
    const { diagnostics, currentView } = createHarness({ executionError: "syntax error at line 1, column 8", executionErrorSql: "SELECT missing;" });
    expect(diagnostics.sqlErrorDecorationRange(currentView.state)).toEqual([{ from: 7, to: 8, message: "syntax error at line 1, column 8" }]);
  });

  it("underlines the complete missing Oracle object in a selected DDL statement", () => {
    const statement = 'CREATE VIEW V_MISSING AS SELECT * FROM "HR"."EMP_REF"';
    const modelValue = `SELECT 1 FROM DUAL;\n${statement};`;
    const sourceFrom = modelValue.indexOf(statement);
    const objectFrom = statement.indexOf('"HR"');
    const message = `ORA-00942: table or view does not exist error occur at position: ${objectFrom}`;
    const result: QueryResult = {
      columns: ["Error"],
      rows: [[message]],
      affected_rows: 0,
      execution_time_ms: 0,
      execution_error: true,
      sourceStatement: statement,
      sourceFrom,
      sourceTo: sourceFrom + statement.length,
    };
    const { diagnostics, currentView } = createHarness({ modelValue, databaseType: "oracle", dialect: "oracle", executionError: message, executionErrorResult: result });
    expect(diagnostics.sqlErrorDecorationRange(currentView.state)).toEqual([{ from: sourceFrom + objectFrom, to: sourceFrom + statement.length, message }]);
  });

  it("retains textual diagnostics for older result envelopes without source metadata", () => {
    const result: QueryResult = { columns: ["Error"], rows: [["syntax error at line 1, column 8"]], affected_rows: 0, execution_time_ms: 0, execution_error: true };
    const { diagnostics, currentView } = createHarness({ executionError: "syntax error at line 1, column 8", executionErrorSql: "SELECT missing;", executionErrorResult: result });
    expect(diagnostics.sqlErrorDecorationRange(currentView.state)).toEqual([{ from: 7, to: 8, message: "syntax error at line 1, column 8" }]);
  });

  it("maps rewritten execution and a Unicode scalar position back onto source text", () => {
    const statement = "SELECT '😀', missing;";
    const executedStatement = `SELECT * FROM (${statement}) wrapped LIMIT 10`;
    const offset = executedStatement.indexOf("missing");
    const message = "unknown column";
    const result: QueryResult = {
      columns: ["Error"],
      rows: [[message]],
      affected_rows: 0,
      execution_time_ms: 0,
      execution_error: true,
      sourceStatement: statement,
      sourceFrom: 0,
      sourceTo: statement.length,
      executedStatement,
      error: { version: 1, code: "DBX-JDBC-4001", messageKey: "backendErrors.jdbc.sqlFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown", errorPosition: { line: 1, column: Array.from(executedStatement.slice(0, offset)).length + 1, offset } },
    };
    const { diagnostics, currentView } = createHarness({ modelValue: statement, executionError: message, executionErrorResult: result });
    expect(diagnostics.sqlErrorDecorationRange(currentView.state)).toEqual([{ from: statement.indexOf("missing"), to: statement.indexOf("missing") + 1, message }]);
  });

  it("uses the statement index when identical statements have no saved source offsets", () => {
    const statement = "SELECT missing";
    const modelValue = `${statement};\n${statement};`;
    const message = "syntax error at line 1, column 8";
    const result: QueryResult = { columns: ["Error"], rows: [[message]], affected_rows: 0, execution_time_ms: 0, execution_error: true, statement_index: 1, sourceStatement: statement };
    const { diagnostics, currentView } = createHarness({ modelValue, executionError: message, executionErrorResult: result });
    expect(diagnostics.sqlErrorDecorationRange(currentView.state)).toEqual([{ from: statement.length + 9, to: statement.length + 10, message }]);
  });
  it("coalesces timers and shares the latest executable statement cache", async () => {
    const { diagnostics, currentView, runtime } = createHarness();
    diagnostics.scheduleSemanticDiagnostics(50);
    diagnostics.scheduleSemanticDiagnostics(100);
    await vi.advanceTimersByTimeAsync(99);
    expect(analyze).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(analyze).toHaveBeenCalledOnce();
    expect(diagnostics.diagnostics).toEqual([diagnostic]);
    expect(runtime.executableStatementRangeCache).not.toBeNull();
    const cache = runtime.executableStatementRangeCache;
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.executableStatementRangeCache).toBe(cache);
    expect(currentView.state.doc.toString()).toBe("SELECT missing;");
  });

  it("clears old decorations and pending work when SQL diagnostics are disabled", async () => {
    const { diagnostics, settingsStore } = createHarness();
    diagnostics.setSemanticDiagnostics([diagnostic]);
    diagnostics.scheduleSemanticDiagnostics(10);
    settingsStore.editorSettings.sqlSemanticDiagnosticsEnabled = false;
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(diagnostics.diagnostics).toEqual([]);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("does not schedule work while the editor is inactive", async () => {
    const { diagnostics, runtime } = createHarness();
    runtime.editorIsActive = false;
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(analyze).not.toHaveBeenCalled();
  });

  it.each([{ connectionId: undefined }, { database: undefined }, { modelValue: "  " }, { databaseType: "elasticsearch" as const }])("clears diagnostics without SQL analysis for unsupported context %j", async (overrides) => {
    const { diagnostics } = createHarness(overrides);
    diagnostics.setSemanticDiagnostics([diagnostic]);
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.diagnostics).toEqual([]);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("rejects an old analysis after document invalidation", async () => {
    let resolve!: (analysis: SqlReferenceAnalysis) => void;
    analyze.mockImplementationOnce(
      () =>
        new Promise<SqlReferenceAnalysis>((done) => {
          resolve = done;
        }),
    );
    const { diagnostics, currentView } = createHarness();
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyze).toHaveBeenCalledOnce();
    currentView.dispatch({ changes: { from: 0, to: currentView.state.doc.length, insert: "SELECT 1;" } });
    diagnostics.invalidateSemanticDiagnosticsForDocumentChange();
    resolve({ tables: [], columns: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(buildDiagnostics).not.toHaveBeenCalled();
    expect(diagnostics.diagnostics).toEqual([]);
  });

  it("invalidates in-flight analysis on unmount and cancels scheduled work", async () => {
    let resolve!: (analysis: SqlReferenceAnalysis) => void;
    analyze.mockImplementationOnce(
      () =>
        new Promise<SqlReferenceAnalysis>((done) => {
          resolve = done;
        }),
    );
    const { diagnostics, unmount, currentView } = createHarness();
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    diagnostics.scheduleSemanticDiagnostics(500);
    unmount();
    const dispatch = vi.spyOn(currentView, "dispatch");
    resolve({ tables: [], columns: [] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(analyze).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(buildDiagnostics).not.toHaveBeenCalled();
  });

  it.each([
    { databaseType: "redis" as const, modelValue: "GET" },
    { databaseType: "mongodb" as const, modelValue: "db.users.unknownMethod()" },
  ])("preserves native diagnostics with SQL diagnostics disabled for $databaseType", async (overrides) => {
    const { diagnostics, settingsStore } = createHarness(overrides);
    settingsStore.editorSettings.sqlSemanticDiagnosticsEnabled = false;
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.diagnostics.length).toBeGreaterThan(0);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("keeps unfinished MongoDB expressions under the cursor free of premature errors", async () => {
    const { diagnostics } = createHarness({ databaseType: "mongodb", modelValue: "db.users.find({" });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.diagnostics).toEqual([]);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("keeps completed MongoDB warnings while the cursor is in a later unfinished command", async () => {
    const sql = "db.a.deleteMany({});\ndb.b.find({";
    const { diagnostics, currentView } = createHarness({ databaseType: "mongodb", modelValue: sql });
    currentView.dispatch({ selection: { anchor: sql.length } });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.diagnostics).toHaveLength(1);
    expect(diagnostics.diagnostics[0].severity).toBe("warning");
    expect(diagnostics.diagnostics[0].message).toContain("every document in a");
    expect(analyze).not.toHaveBeenCalled();
  });

  it("does not dispatch unchanged diagnostics or rewrite editor selection", () => {
    const { diagnostics, currentView } = createHarness();
    currentView.dispatch({ selection: { anchor: 3 } });
    const dispatch = vi.spyOn(currentView, "dispatch");
    diagnostics.setSemanticDiagnostics([diagnostic]);
    diagnostics.setSemanticDiagnostics([structuredClone(diagnostic)]);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0]).not.toHaveProperty("selection");
    expect(currentView.state.selection.main.head).toBe(3);
  });

  it("skips oversized single statements in semantic diagnostics and unknown-object highlighting", async () => {
    const oversizedInsert = `INSERT INTO big_table (id, payload) VALUES ${Array.from({ length: 4_000 }, (_, index) => `(${index},'value_${index}_padding_text')`).join(",")};`;
    expect(oversizedInsert.length).toBeGreaterThan(MAX_SQL_SEMANTIC_DIAGNOSTIC_STATEMENT_LENGTH);

    const { diagnostics, currentView } = createHarness({ modelValue: oversizedInsert, databaseType: "mysql", dialect: "mysql" });
    diagnostics.scheduleSemanticDiagnostics(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(analyze).not.toHaveBeenCalled();
    expect(diagnostics.diagnostics).toEqual([]);

    const spans = await diagnostics.loadSqlUnknownObjectSpans(currentView);
    expect(spans).toEqual([]);
    expect(analyze).not.toHaveBeenCalled();
  });
});
