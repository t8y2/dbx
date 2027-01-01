import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { sqlDiagnosticsPolicy } from "@/lib/settings/sqlSemanticDiagnostics";
import { onBeforeUnmount, shallowRef, type ShallowRef, type ComputedRef } from "vue";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { useConnectionStore } from "@/stores/connectionStore";
import type { QueryEditorProps, CompletionMetadataScope } from "./queryEditorTypes";
import * as api from "@/lib/backend/api";
import { maskSqlParametersForAnalysis, type SqlParameterOptions } from "@/lib/sql/sqlParameters";
import { createSqlDiagnosticAnalysisWorker } from "@/lib/sql/sqlDiagnosticAnalysisWorker";
import { isGraphQueryDatabase } from "@/lib/graph/graphQueryProfiles";

import type { EditorView as EditorViewType } from "@codemirror/view";
import { type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import { matchingStatementCache, executableStatementRangeCacheForDoc, type ExecutableStatementRangeCache } from "@/lib/sql/executableStatementRangeCache";
import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { editorRootSelection } from "@/lib/editor/queryEditorNativeSelection";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import { mergeSqlSemanticReferenceAnalysis } from "@/lib/sql/semantic/references";
import { sqlServerUseDatabaseBeforeCursor } from "@/lib/sql/sqlCompletionLookupTarget";
import { lineColumnToOffset, sqlErrorDecorationRange as resolveSqlErrorDecorationRange, sqlErrorSqlMatchesEditor } from "@/lib/sql/sqlDiagnostics";
import { sqlErrorEditorRange } from "@/lib/sql/errorPosition";
import { analyzeMysqlRoutineSyntax, supportsMysqlRoutineSyntaxDiagnostics } from "@/lib/sql/mysqlRoutineSyntaxDiagnostics";
import { duplicateResultColumns } from "@/lib/sql/duplicateResultColumns";
import { buildOracleSyntaxDiagnostics, limitOracleInsertDiagnostics, oracleInsertDiagnostics, supportsOracleSyntaxDiagnostics, type OracleInsertIssue } from "@/lib/sql/oracleSyntaxDiagnostics";
import { buildSqlServerRoutineSyntaxDiagnostics } from "@/lib/sql/sqlServerRoutineSyntaxDiagnostics";
import { needsDiagnosticCaretReanchor } from "@/lib/editor/queryEditorDiagnosticCaretAnchor";
import { metadataSchemaForConnection } from "@/lib/database/jdbcDialect";
import { sqlTextFingerprint } from "@/lib/sql/sqlTextFingerprint";
import { analyzeSqlDiagnosticReferences } from "@/lib/sql/sqlDiagnosticKeywordRecovery";
import type { SqlUnknownObjectSpan } from "@/lib/editor/codemirrorSqlUnknownObjectHighlights";
import {
  areSqlSemanticDiagnosticsEqual,
  buildSqlParserErrorDiagnostic,
  buildSqlSemanticDiagnostics,
  appendUniqueSqlSemanticDiagnostics,
  sqlSyntaxDiagnosticToSemantic,
  isSqlSemanticDiagnosticInputContext,
  isSqlVirtualTableReference,
  diagnosticTableReferenceWithQuotes,
  oracleDiagnosticTableReference,
  shouldRunSqlSemanticDiagnostics,
  sqlSemanticDiagnosticRangesForViewport,
  sqlServerRoutineDefinitionRangesForViewport,
  tableReferenceKey,
  type SqlSemanticDiagnostic,
} from "@/lib/sql/semantic/diagnostics";
import { resolveSqlDialectId, sqlReferenceAnalysisDialectFor } from "@/lib/sql/semantic/dialect";
import { buildRedisSyntaxDiagnostics, shouldRunRedisDiagnostics } from "@/lib/redis/redisSyntaxDiagnostics";
import { buildMongoSyntaxDiagnostics } from "@/lib/mongo/mongoSyntaxDiagnostics";
import type { SqlCompletionColumn, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { DatabaseType, SqlReferenceAnalysis, SqlTableReference, SqlTextSpan } from "@/types/database";

interface QueryEditorDiagnosticsRuntime {
  setSqlDiagnosticsEffect: import("@codemirror/state").StateEffectType<SqlSemanticDiagnostic[]> | null;
  diagnosticComp: import("@codemirror/state").Compartment | null;
  buildSqlDiagnosticExtension: (() => import("@codemirror/state").Extension) | null;
  codeMirrorCompletionStatus: typeof import("@codemirror/autocomplete").completionStatus | null;
  executableStatementRangeCache: ExecutableStatementRangeCache | null;
  editorIsActive: boolean;
}

interface QueryEditorDiagnosticMetadata {
  readonly cachedTables: SqlCompletionTable[];
  cachedColumnsByTable: Map<string, SqlCompletionColumn[]>;
  loadedColumnsByTable: Set<string>;
  usesOracleSessionCompletionColumns: (schema?: string | null) => boolean;
  findExactSemanticDiagnosticTable: (table: SqlTableReference, scope?: CompletionMetadataScope) => Promise<SqlCompletionTable | null>;
  completionCacheKey: (table: SqlTableReference, scope?: CompletionMetadataScope) => string;
  ensureColumnsForTable: (table: SqlTableReference, reference: undefined, scope?: CompletionMetadataScope) => Promise<SqlCompletionColumn[]>;
  isMissingTableMetadataError: (error: unknown) => boolean;
}

interface QueryEditorDiagnosticsOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  sqlDriverProfile: ComputedRef<string | undefined>;
  sqlStatementParameterOptions: () => SqlParameterOptions;
  sqlBehaviorDialect: () => QueryEditorProps["dialect"];
  sqlSyntaxDialect?: () => QueryEditorProps["syntaxDialect"];
  queryEditorSelectionLanguage: () => "sql" | "text";
  duplicateColumnMessage: (name: string) => string;
  oracleInsertMessage: (issue: OracleInsertIssue, text: string) => string;
  semanticCompletionEnabled: boolean;
  maxCompletionTables: number;
  unknownObjectHighlightEnabled: boolean;
  boundedAnalysisEnabled?: () => boolean;
  runtime: QueryEditorDiagnosticsRuntime;
  metadata: QueryEditorDiagnosticMetadata;
}

export function useQueryEditorDiagnostics(options: QueryEditorDiagnosticsOptions) {
  const diagnosticAnalysisWorker = createSqlDiagnosticAnalysisWorker();
  const { props, view, settingsStore, connectionStore, sqlDriverProfile, sqlStatementParameterOptions, sqlBehaviorDialect, runtime, metadata } = options;
  const SEMANTIC_SQL_COMPLETION_ENABLED = options.semanticCompletionEnabled;
  const MAX_COMPLETION_TABLES = options.maxCompletionTables;
  const SQL_UNKNOWN_OBJECT_HIGHLIGHT_ENABLED = options.unknownObjectHighlightEnabled;
  const MAX_SEMANTIC_DIAGNOSTIC_COLUMN_TABLES = 4;
  let semanticDiagnostics: SqlSemanticDiagnostic[] = [];
  const errorMarkers = shallowRef<{ from: number; top: number; message: string }[]>([]);
  const insertLimited = shallowRef(false);
  let semanticDiagnosticTimer: ReturnType<typeof setTimeout> | null = null;
  let semanticDiagnosticRunId = 0;
  let pendingSemanticDiagnosticPreserveOutsideRanges = false;

  function sqlErrorDecorationRange(currentState: import("@codemirror/state").EditorState) {
    if (!props.executionError) return [];
    if (props.executionErrorResult?.sourceStatement) {
      const sql = sqlDocumentText(currentState.doc);
      const mapped = sqlErrorEditorRange({ editorSql: sql, result: props.executionErrorResult, resultIndex: props.executionErrorResult.statement_index, databaseType: props.databaseType, parameterOptions: sqlStatementParameterOptions() });
      if (!mapped || mapped.from >= sql.length) return [];
      return [{ ...mapped, message: props.executionError }];
    }
    if (!props.executionErrorSql || !sqlErrorSqlMatchesEditor(sqlDocumentText(currentState.doc), props.executionErrorSql)) return [];
    const range = resolveSqlErrorDecorationRange(sqlDocumentText(currentState.doc), props.executionError, props.databaseType);
    if (!range) return [];
    return [
      {
        ...range,
        message: props.executionError,
      },
    ];
  }

  function sqlTextSpanToRange(sql: string, span: SqlTextSpan): { from: number; to: number } | null {
    if (!span.start_line || !span.start_column) return null;
    const doc = view.value?.state.doc;
    const live = doc && sqlDocumentText(doc) === sql ? doc : null;
    const offset = (line: number, column: number) => {
      if (!live) return lineColumnToOffset(sql, { line, column });
      if (line < 0 || line >= live.lines) return null;
      const row = live.line(line + 1);
      const end = row.to > row.from && sql.charCodeAt(row.to - 1) === 13 ? row.to - 1 : row.to;
      return Math.min(row.from + Math.max(0, column), end);
    };
    const from = offset(span.start_line - 1, span.start_column - 1);
    const endLine = Math.max(span.end_line - 1, span.start_line - 1);
    const endColumn = endLine === span.start_line - 1 ? Math.max(span.end_column, span.start_column) : span.end_column;
    const to = offset(endLine, endColumn);
    if (from == null || to == null || to <= from) return null;
    return { from, to };
  }

  function sqlTextSpanToDocRange(doc: import("@codemirror/state").Text, span: SqlTextSpan): { from: number; to: number } | null {
    if (!span.start_line || !span.start_column) return null;
    if (span.start_line < 1 || span.start_line > doc.lines) return null;
    const startLine = doc.line(span.start_line);
    const from = Math.min(startLine.from + Math.max(0, span.start_column - 1), startLine.to);
    const endLineNumber = Math.min(doc.lines, Math.max(span.start_line, span.end_line ?? span.start_line));
    const endLine = doc.line(endLineNumber);
    const rawEndCol = span.end_column ?? (endLineNumber === span.start_line ? span.start_column : endLine.length + 1);
    const to = Math.min(endLine.from + Math.max(0, rawEndCol), endLine.to);
    if (from >= to) return null;
    return { from, to };
  }

  function sqlSemanticDecorationRanges(currentState: import("@codemirror/state").EditorState) {
    const doc = currentState.doc;
    return semanticDiagnostics
      .map((diagnostic) => {
        const range = sqlTextSpanToDocRange(doc, diagnostic.span);
        return range
          ? {
              ...range,
              message: diagnostic.message,
              severity: diagnostic.severity,
            }
          : null;
      })
      .filter(
        (
          range,
        ): range is {
          from: number;
          to: number;
          message: string;
          severity: "error" | "warning";
        } => !!range,
      );
  }

  // See queryEditorDiagnosticCaretAnchor.ts for why the browser caret needs re-anchoring.
  function reanchorCaretAfterDiagnostics(currentView: EditorViewType) {
    const selection = currentView.state.selection;
    const target = selection.ranges.length === 1 && selection.main.empty ? currentView.domAtPos(selection.main.head) : null;
    const domSelection = editorRootSelection(currentView);
    const reanchor = needsDiagnosticCaretReanchor({
      hasFocus: currentView.hasFocus,
      composing: currentView.composing,
      domRangeCount: domSelection?.rangeCount ?? 0,
      currentAnchorNode: domSelection?.anchorNode ?? null,
      currentAnchorOffset: domSelection?.anchorOffset ?? 0,
      targetNode: target?.node ?? null,
      targetOffset: target?.offset ?? 0,
    });
    if (!reanchor || !domSelection || !target) return;
    domSelection.collapse(target.node, target.offset);
  }

  function reconfigureDiagnostics() {
    const currentView = view.value;
    if (!currentView) return;
    if (runtime.setSqlDiagnosticsEffect) {
      currentView.dispatch({
        effects: runtime.setSqlDiagnosticsEffect.of(semanticDiagnostics),
      });
    } else {
      if (!runtime.diagnosticComp || !runtime.buildSqlDiagnosticExtension) return;
      currentView.dispatch({
        effects: runtime.diagnosticComp.reconfigure(runtime.buildSqlDiagnosticExtension()),
      });
    }
    // Diagnostic decorations re-parent the DOM text nodes around the caret; put the
    // browser's insertion point back on the caret before the next keystroke (#9480).
    reanchorCaretAfterDiagnostics(currentView);
  }

  function setSemanticDiagnostics(next: SqlSemanticDiagnostic[]) {
    if (areSqlSemanticDiagnosticsEqual(semanticDiagnostics, next)) return;
    semanticDiagnostics = next;
    const doc = view.value?.state.doc;
    if (doc && supportsOracleSyntaxDiagnostics(props.databaseType) && next.length) {
      const markers = new Map<number, { from: number; top: number; message: string }>();
      for (const diagnostic of next) {
        const line = diagnostic.span.start_line;
        if (diagnostic.severity !== "error" || markers.has(line)) continue;
        const range = sqlTextSpanToDocRange(doc, diagnostic.span);
        if (range) markers.set(line, { from: range.from, top: ((line - 0.5) / doc.lines) * 100, message: diagnostic.message });
        if (markers.size >= 200) break;
      }
      errorMarkers.value = [...markers.values()];
    } else if (errorMarkers.value.length) {
      errorMarkers.value = [];
    }
    reconfigureDiagnostics();
  }

  function clearScheduledSemanticDiagnostics() {
    insertLimited.value = false;
    diagnosticAnalysisWorker.dispose();
    parserRequests.clear();
    semanticDiagnosticRunId++;
    if (semanticDiagnosticTimer) clearTimeout(semanticDiagnosticTimer);
    semanticDiagnosticTimer = null;
    pendingSemanticDiagnosticPreserveOutsideRanges = false;
  }

  function invalidateSemanticDiagnosticsForDocumentChange() {
    diagnosticAnalysisWorker.cancel();
    semanticDiagnosticRunId++;
    semanticDiagnostics = [];
    if (errorMarkers.value.length) errorMarkers.value = [];
  }

  function shouldSkipSqlSemanticDiagnostics() {
    return isGraphQueryDatabase(props.databaseType) || props.databaseType === "victoriametrics" || props.databaseType === "salesforce" || (props.databaseType !== "redis" && props.databaseType !== "mongodb" && !sqlDiagnosticsPolicy(settingsStore.editorSettings.sqlSemanticDiagnosticsMode).active);
  }

  function rangesOverlap(left: { from: number; to: number }, right: { from: number; to: number }): boolean {
    return left.from < right.to && right.from < left.to;
  }

  function sqlLineColumnAtOffset(sql: string, offset: number): { line: number; column: number } {
    const safeOffset = Math.max(0, Math.min(offset, sql.length));
    const doc = view.value?.state.doc;
    if (doc && sqlDocumentText(doc) === sql) {
      const line = doc.lineAt(safeOffset);
      return { line: line.number, column: safeOffset - line.from + 1 };
    }
    let line = 1;
    let lineStart = 0;
    for (let index = 0; index < safeOffset; index += 1) {
      if (sql[index] === "\n") {
        line += 1;
        lineStart = index + 1;
      }
    }
    return { line, column: safeOffset - lineStart + 1 };
  }

  function offsetSqlTextSpan(span: SqlTextSpan, rangeStart: { line: number; column: number }): SqlTextSpan {
    const offsetLine = (line: number) => rangeStart.line + line - 1;
    const offsetColumn = (line: number, column: number) => (line === 1 ? rangeStart.column + column - 1 : column);
    return {
      start_line: offsetLine(span.start_line),
      start_column: offsetColumn(span.start_line, span.start_column),
      end_line: offsetLine(span.end_line),
      end_column: offsetColumn(span.end_line, span.end_column),
    };
  }

  function offsetSqlSemanticDiagnostics(diagnostics: readonly SqlSemanticDiagnostic[], range: SqlTextRange, fullSql: string): SqlSemanticDiagnostic[] {
    if (!diagnostics.length) return [];
    const rangeStart = sqlLineColumnAtOffset(fullSql, range.from);
    return diagnostics.map((diagnostic) => ({
      ...diagnostic,
      span: offsetSqlTextSpan(diagnostic.span, rangeStart),
    }));
  }

  function ensureVisibleSyntaxDiagnostic(diagnostic: SqlSemanticDiagnostic, fullSql: string): SqlSemanticDiagnostic {
    if (sqlTextSpanToRange(fullSql, diagnostic.span)) return diagnostic;
    const requested = lineColumnToOffset(fullSql, { line: diagnostic.span.start_line - 1, column: diagnostic.span.start_column - 1 }) ?? fullSql.length;
    const from = Math.max(0, Math.min(requested, fullSql.length - 1));
    const start = sqlLineColumnAtOffset(fullSql, from);
    const end = sqlLineColumnAtOffset(fullSql, from + 1);
    return { ...diagnostic, span: { start_line: start.line, start_column: start.column, end_line: end.line, end_column: end.column } };
  }

  function replaceSemanticDiagnosticsInRanges(next: SqlSemanticDiagnostic[], ranges: readonly { from: number; to: number }[], fullSql: string) {
    const doc = view.value?.state.doc;
    const retained = semanticDiagnostics.filter((diagnostic) => {
      const diagnosticRange = doc ? sqlTextSpanToDocRange(doc, diagnostic.span) : sqlTextSpanToRange(fullSql, diagnostic.span);
      return !diagnosticRange || !ranges.some((range) => rangesOverlap(diagnosticRange, range));
    });
    setSemanticDiagnostics([...retained, ...next].sort(compareSqlSemanticDiagnostics));
  }

  // Only the parser response depends solely on SQL and dialect. Remap spans
  // and resolve connection/schema metadata separately on every request.
  type ParserResponse = Awaited<ReturnType<typeof api.analyzeSqlEditor>>;
  const parserRequests = new Map<string, Promise<ParserResponse>>();
  function parseStatement(statement: string, dialect: string, supportsSyntax: boolean): Promise<ParserResponse> {
    const key = JSON.stringify([dialect, statement]);
    const cached = parserRequests.get(key);
    if (cached) return cached;
    const result = supportsSyntax ? api.analyzeSqlEditor(statement, dialect) : api.analyzeSqlReferences(statement, dialect).then((references) => ({ references, syntax: [] }));
    // Bound both the number and size of retained statements per editor.
    if (statement.length <= 8192) {
      if (parserRequests.size >= 64) parserRequests.delete(parserRequests.keys().next().value!);
      parserRequests.set(key, result);
      void result.catch(() => {
        if (parserRequests.get(key) === result) parserRequests.delete(key);
      });
    }
    return result;
  }

  function createEditorReferenceAnalysis(range: SqlTextRange, fullSql: string, dialect: string) {
    const supportsSyntax = dialect === "postgres" || dialect === "mysql" || dialect === "sqlite";
    let syntaxDiagnostics: SqlSemanticDiagnostic[] = [];
    let cached: { statement: string; result: Promise<SqlReferenceAnalysis> } | null = null;
    const analyzeStatement = (statement: string): Promise<SqlReferenceAnalysis> =>
      parseStatement(statement, dialect, supportsSyntax).then((result) => {
        if (statement === range.sql) {
          syntaxDiagnostics = offsetSqlSemanticDiagnostics(
            result.syntax.map((diagnostic) => sqlSyntaxDiagnosticToSemantic(diagnostic, range.sql)),
            range,
            fullSql,
          ).map((diagnostic) => ensureVisibleSyntaxDiagnostic(diagnostic, fullSql));
        }
        if (result.references) return result.references;
        throw result.parserError ?? new Error("Editor analysis returned neither references nor a parser error");
      });
    return {
      // One backend request per statement; a replayed rejection still carries the
      // syntax diagnostics captured from the same unified response.
      analyze(statement: string): Promise<SqlReferenceAnalysis> {
        if (!cached || cached.statement !== statement) cached = { statement, result: analyzeStatement(statement) };
        return cached.result;
      },
      syntaxDiagnostics: () => syntaxDiagnostics,
    };
  }

  function compareSqlSemanticDiagnostics(left: SqlSemanticDiagnostic, right: SqlSemanticDiagnostic): number {
    return left.span.start_line - right.span.start_line || left.span.start_column - right.span.start_column || left.span.end_line - right.span.end_line || left.span.end_column - right.span.end_column || left.message.localeCompare(right.message);
  }

  function semanticDiagnosticMetadataScope(sql: string, range: SqlTextRange): CompletionMetadataScope {
    const selectedDatabase = props.database!;
    const parsedDatabase = props.databaseType === "sqlserver" ? sqlServerUseDatabaseBeforeCursor(sql, range.from) : undefined;
    if (!parsedDatabase || !props.connectionId) return { database: selectedDatabase, schema: props.schema };
    const database = connectionStore.lookupLocalCompletionDatabases(props.connectionId, parsedDatabase, MAX_COMPLETION_TABLES).find((candidate) => candidate.toLowerCase() === parsedDatabase.toLowerCase()) ?? parsedDatabase;
    return {
      database,
      schema: metadataSchemaForConnection(connectionStore.getConfig(props.connectionId), database, undefined),
    };
  }

  function semanticDiagnosticTablesForScope(tables: SqlTableReference[], scope: CompletionMetadataScope, sql: string): SqlTableReference[] {
    if (props.databaseType === "oracle")
      return tables.map((table) => {
        const ref = oracleDiagnosticTableReference(table, sql);
        return { ...ref, name: ref.nameQuoted ? ref.name : ref.name.toUpperCase(), schema: ref.schemaQuoted ? ref.schema : ref.schema?.toUpperCase() };
      });
    if (props.databaseType === "postgres") return tables.map((table) => diagnosticTableReferenceWithQuotes(table, sql, "postgres"));
    if (props.databaseType === "oceanbase-oracle") return tables.map((table) => oracleDiagnosticTableReference(table, sql));
    if (props.databaseType !== "sqlserver" || scope.database === props.database) return tables;
    return tables.map((table) => (table.database ? table : { ...table, database: scope.database, schema: table.schema ?? scope.schema }));
  }

  async function enrichSemanticDiagnosticTables(tables: SqlTableReference[], scope?: CompletionMetadataScope): Promise<{ tables: SqlTableReference[]; missingTables: Set<string> }> {
    if (!props.connectionId || props.database == null) return { tables, missingTables: new Set() };

    const enriched: SqlTableReference[] = [];
    const missingTables = new Set<string>();
    for (const table of tables) {
      if (isStatementLocalSemanticTable(table) || isSqlVirtualTableReference(table, props.databaseType)) {
        enriched.push(table);
        continue;
      }
      if ((props.databaseType === "oceanbase-oracle" && !table.schema) || metadata.usesOracleSessionCompletionColumns(table.schema)) {
        enriched.push(table);
        continue;
      }
      try {
        const match = await metadata.findExactSemanticDiagnosticTable(table, scope);
        if (!match) missingTables.add(tableReferenceKey(table, props.databaseType));
        if (match?.schema && !table.schema && props.databaseType === "postgres") {
          const resolved = { ...table, schema: match.schema, schemaQuoted: match.schema !== match.schema.toLowerCase() };
          enriched.push(resolved);
        } else {
          enriched.push(match?.schema ? { ...table, schema: match.schema, ...(props.databaseType === "oracle" && !table.schema ? { schemaQuoted: true } : {}) } : table);
        }
      } catch {
        enriched.push(table);
      }
    }
    return { tables: enriched, missingTables };
  }

  async function ensureColumnsForSemanticDiagnostics(tables: SqlTableReference[], scope?: CompletionMetadataScope, limit = MAX_SEMANTIC_DIAGNOSTIC_COLUMN_TABLES): Promise<Set<string>> {
    const missingTables = new Set<string>();
    const seen = new Set<string>();
    const targets: SqlTableReference[] = [];
    for (const table of tables) {
      if (isStatementLocalSemanticTable(table) || isSqlVirtualTableReference(table, props.databaseType)) continue;
      const tableWithInlineColumns = table as SqlTableReference & {
        columns?: string[];
      };
      if (tableWithInlineColumns.columns && tableWithInlineColumns.columns.length > 0) continue;
      const cacheKey = metadata.completionCacheKey(table, scope);
      const cachedColumns = metadata.cachedColumnsByTable.get(cacheKey);
      if (cachedColumns && cachedColumns.length > 0) continue;
      const normalizedKey = props.databaseType === "oracle" || props.databaseType === "postgres" ? cacheKey : cacheKey.toLowerCase();
      if (seen.has(normalizedKey)) continue;
      seen.add(normalizedKey);
      targets.push(table);
      if (targets.length >= limit) break;
    }
    await Promise.all(
      targets.map(async (table) => {
        try {
          await metadata.ensureColumnsForTable(table, undefined, scope);
        } catch (error) {
          if (metadata.isMissingTableMetadataError(error)) {
            missingTables.add(tableReferenceKey(table, props.databaseType));
          }
        }
      }),
    );
    return missingTables;
  }

  function isStatementLocalSemanticTable(table: SqlTableReference): boolean {
    const kind = (table as SqlTableReference & { semanticSourceKind?: string }).semanticSourceKind;
    return kind === "cte" || kind === "subquery" || kind === "table_function";
  }

  async function refreshSemanticDiagnostics(refreshOptions: { preserveOutsideRanges?: boolean } = {}) {
    const currentView = view.value;
    const runId = ++semanticDiagnosticRunId;
    if (!currentView || !props.connectionId || props.database == null) {
      insertLimited.value = false;
      setSemanticDiagnostics([]);
      return;
    }

    const sql = sqlDocumentText(currentView.state.doc);
    insertLimited.value = supportsOracleSyntaxDiagnostics(props.databaseType) && limitOracleInsertDiagnostics(sql);
    if (!sql.trim()) {
      insertLimited.value = false;
      setSemanticDiagnostics([]);
      return;
    }
    if (props.databaseType === "elasticsearch" || props.databaseType === "easysearch" || props.databaseType === "meilisearch" || props.databaseType === "solr" || props.databaseType === "couchdb" || props.databaseType === "victoriametrics" || props.databaseType === "salesforce") {
      setSemanticDiagnostics([]);
      return;
    }
    if (props.databaseType === "mongodb") {
      if (props.mongoQueryLanguage === "sql") {
        setSemanticDiagnostics([]);
        return;
      }
      // Shell commands have no SQL semantics; surface the parser's own diagnosis instead of waiting for Run.
      const cursor = currentView.state.selection.main.head;
      setSemanticDiagnostics(buildMongoSyntaxDiagnostics(sql, cursor));
      return;
    }
    if (props.databaseType === "redis") {
      // Redis has no SQL semantics; run command-name / arity / quote / danger checks instead.
      if (!shouldRunRedisDiagnostics(currentView.state.doc, currentView.state.selection.main.head)) {
        scheduleSemanticDiagnostics(900, {
          preserveOutsideRanges: refreshOptions.preserveOutsideRanges,
        });
        return;
      }
      const backgroundAnalysis = options.boundedAnalysisEnabled?.() === true;
      if (backgroundAnalysis) {
        const visibleRanges = currentView.visibleRanges.length > 0 ? currentView.visibleRanges : [currentView.viewport];
        const lineRanges = visibleRanges.map((r) => ({
          startLine: currentView.state.doc.lineAt(r.from).number,
          endLine: currentView.state.doc.lineAt(r.to).number,
        }));
        const nextDiagnostics = buildRedisSyntaxDiagnostics(currentView.state.doc, lineRanges);
        if (refreshOptions.preserveOutsideRanges) {
          const textRanges: SqlTextRange[] = visibleRanges.map((r) => ({ from: r.from, to: r.to, sql: sql.slice(r.from, r.to) }));
          replaceSemanticDiagnosticsInRanges(nextDiagnostics, textRanges, sql);
        } else {
          setSemanticDiagnostics(nextDiagnostics.sort(compareSqlSemanticDiagnostics));
        }
        return;
      }
      setSemanticDiagnostics(buildRedisSyntaxDiagnostics(currentView.state.doc));
      return;
    }
    if (shouldSkipSqlSemanticDiagnostics()) {
      setSemanticDiagnostics([]);
      return;
    }
    const visibleRanges = currentView.visibleRanges.length > 0 ? currentView.visibleRanges : [currentView.viewport];
    const backgroundAnalysis = options.boundedAnalysisEnabled?.() === true;
    const duplicateColumnsOnly = !sqlDiagnosticsPolicy(settingsStore.editorSettings.sqlSemanticDiagnosticsMode).full;
    const parameterOptions = sqlStatementParameterOptions();
    const cached = backgroundAnalysis && props.databaseType !== "sqlserver" ? matchingStatementCache(runtime.executableStatementRangeCache, currentView.state.doc, props.databaseType, parameterOptions) : null;
    const visibleStatements = cached ? sqlSemanticDiagnosticRangesForViewport(sql, visibleRanges, props.databaseType, cached.ranges, parameterOptions) : undefined;
    const prepared = backgroundAnalysis
      ? (
          await diagnosticAnalysisWorker.analyze(
            { sql, duplicateColumnsOnly, dialect: sqlBehaviorDialect(), cursor: currentView.state.selection.main.head, databaseType: props.databaseType, driverProfile: sqlDriverProfile.value, parameterOptions, visibleRanges, visibleStatements },
            undefined,
            currentView.state.doc,
          )
        )?.document
      : undefined;
    if (runId !== semanticDiagnosticRunId || (backgroundAnalysis && !prepared)) return;
    if (!duplicateColumnsOnly && !(prepared?.shouldRun ?? shouldRunSqlSemanticDiagnostics(sql, currentView.state.selection.main.head, { databaseType: props.databaseType }))) {
      scheduleSemanticDiagnostics(1200, {
        preserveOutsideRanges: refreshOptions.preserveOutsideRanges,
      });
      return;
    }
    if (!duplicateColumnsOnly && runtime.codeMirrorCompletionStatus?.(currentView.state) && (prepared?.inputContext ?? isSqlSemanticDiagnosticInputContext(sql, currentView.state.selection.main.head, { databaseType: props.databaseType }))) {
      scheduleSemanticDiagnostics(900, {
        preserveOutsideRanges: refreshOptions.preserveOutsideRanges,
      });
      return;
    }

    if (!prepared && props.databaseType !== "sqlserver") {
      runtime.executableStatementRangeCache = executableStatementRangeCacheForDoc(runtime.executableStatementRangeCache, currentView.state.doc, props.databaseType, sqlStatementParameterOptions(), undefined, currentView.state.facet(sqlRegionDialect));
    }
    const diagnosticRanges = prepared?.diagnosticRanges ?? sqlSemanticDiagnosticRangesForViewport(sql, visibleRanges, props.databaseType, props.databaseType === "sqlserver" ? undefined : runtime.executableStatementRangeCache?.ranges, sqlStatementParameterOptions());
    const duplicates = prepared?.duplicateColumns ?? duplicateResultColumns(diagnosticRanges, { databaseType: props.databaseType, dialect: sqlBehaviorDialect(), parameterOptions: sqlStatementParameterOptions() });
    const nextDiagnostics: SqlSemanticDiagnostic[] = duplicates.map(({ name, from, to }) => {
      const start = currentView.state.doc.lineAt(from);
      const end = currentView.state.doc.lineAt(to);
      return {
        severity: "warning",
        message: options.duplicateColumnMessage(name),
        span: { start_line: start.number, start_column: from - start.from + 1, end_line: end.number, end_column: to - end.from },
      };
    });
    if (supportsOracleSyntaxDiagnostics(props.databaseType)) {
      const issues = prepared?.oracleInsertIssues ?? oracleInsertDiagnostics(sql, props.databaseType, diagnosticRanges, runtime.executableStatementRangeCache?.ranges);
      for (const issue of issues) {
        // 增量刷新只替换视口内的诊断，避免重复累积已有的屏外错误。
        if (refreshOptions.preserveOutsideRanges && !diagnosticRanges.some((range) => rangesOverlap(issue, range))) continue;
        const line = currentView.state.doc.lineAt(issue.from);
        nextDiagnostics.push({
          severity: "error",
          message: options.oracleInsertMessage(issue, sql.slice(issue.from, issue.to)),
          span: { start_line: line.number, start_column: issue.from - line.from + 1, end_line: line.number, end_column: Math.min(issue.to, line.to) - line.from },
        });
      }
    }
    // Auto mode only checks visible SELECT labels. No parser IPC or schema lookups.
    // Oracle的INSERT检查同样只使用脚本文本，不读取远程元数据。
    if (duplicateColumnsOnly) {
      if (refreshOptions.preserveOutsideRanges) replaceSemanticDiagnosticsInRanges(nextDiagnostics, diagnosticRanges, sql);
      else setSemanticDiagnostics(nextDiagnostics);
      return;
    }
    // SQL Server routine batches are excluded from `diagnosticRanges` (see
    // `sqlServerRoutineDefinitionRangesForViewport`), so they are recomputed here
    // and stay part of the replaced range set below.
    const sqlServerRoutineRanges = prepared?.sqlServerRoutineRanges ?? (props.databaseType === "sqlserver" ? sqlServerRoutineDefinitionRangesForViewport(sql, visibleRanges) : []);
    if (diagnosticRanges.length === 0 && sqlServerRoutineRanges.length === 0) {
      if (!refreshOptions.preserveOutsideRanges) setSemanticDiagnostics([]);
      return;
    }

    const oracleSyntaxDiagnostics = prepared?.oracleSyntaxDiagnostics ?? buildOracleSyntaxDiagnostics(sql, props.databaseType);
    nextDiagnostics.push(
      ...oracleSyntaxDiagnostics.filter((diagnostic) => {
        const diagnosticRange = sqlTextSpanToRange(sql, diagnostic.span);
        return !!diagnosticRange && diagnosticRanges.some((range) => rangesOverlap(diagnosticRange, range));
      }),
    );
    // The analyzer never sees routine batches (the MsSql grammar cannot parse their
    // parameter list), so run the token-based routine syntax rules instead of leaving
    // a stored procedure without any check at all (dbx#9315).
    for (const [index, range] of sqlServerRoutineRanges.entries()) {
      nextDiagnostics.push(...offsetSqlSemanticDiagnostics(prepared?.sqlServerRoutineDiagnostics[index] ?? buildSqlServerRoutineSyntaxDiagnostics(range.sql, props.databaseType), range, sql));
    }
    const mysqlRoutineAnalysis = prepared ? prepared.mysqlRoutineAnalysis : props.databaseType === "mysql" && supportsMysqlRoutineSyntaxDiagnostics(sqlDriverProfile.value) ? analyzeMysqlRoutineSyntax(sql, runtime.executableStatementRangeCache?.ranges) : null;
    if (mysqlRoutineAnalysis) {
      nextDiagnostics.push(
        ...mysqlRoutineAnalysis.diagnostics.filter((diagnostic) => {
          const diagnosticRange = sqlTextSpanToRange(sql, diagnostic.span);
          return !!diagnosticRange && diagnosticRanges.some((range) => rangesOverlap(diagnosticRange, range));
        }),
      );
    }
    for (const range of diagnosticRanges) {
      let hasSyntaxDiagnostics = false;
      if (mysqlRoutineAnalysis?.routineRanges.some((routineRange) => rangesOverlap(routineRange, range))) continue;
      try {
        const analysisSql = maskSqlParametersForAnalysis(range.sql, sqlStatementParameterOptions());
        const referenceDialect = sqlReferenceAnalysisDialectFor({
          databaseType: props.databaseType,
          identifierQuote: connectionStore.connectionIdentifierQuote(props.connectionId),
          fallbackDialect: props.databaseType === "kingbase" ? (options.sqlSyntaxDialect?.() ?? sqlBehaviorDialect() ?? "postgres") : (props.formatDialect ?? props.dialect ?? "generic"),
        });
        const editorAnalysis = createEditorReferenceAnalysis({ ...range, sql: analysisSql }, sql, referenceDialect);
        // Structured syntax diagnostics must survive a failed reference analysis
        // (EOF and friends), so capture them before the keyword-recovery replay.
        await editorAnalysis.analyze(analysisSql).catch(() => undefined);
        const syntaxDiagnostics = editorAnalysis.syntaxDiagnostics();
        const syntaxStartCount = nextDiagnostics.length;
        hasSyntaxDiagnostics = syntaxDiagnostics.length > 0;
        appendUniqueSqlSemanticDiagnostics(nextDiagnostics, syntaxDiagnostics);
        const { analysis, recoveryDiagnostic } = await analyzeSqlDiagnosticReferences(analysisSql, referenceDialect, editorAnalysis.analyze, props.databaseType);
        if (runId !== semanticDiagnosticRunId) return;
        if (recoveryDiagnostic) {
          nextDiagnostics.splice(syntaxStartCount);
          appendUniqueSqlSemanticDiagnostics(nextDiagnostics, offsetSqlSemanticDiagnostics([recoveryDiagnostic], range, sql));
          hasSyntaxDiagnostics = true;
        }

        const semanticCursor = Math.max(0, Math.min(currentView.state.selection.main.head - range.from, range.sql.length));
        const semanticModel =
          SEMANTIC_SQL_COMPLETION_ENABLED && !backgroundAnalysis && !recoveryDiagnostic
            ? buildSqlSemanticModel(analysisSql, semanticCursor, {
                databaseType: props.databaseType,
                dialect: sqlBehaviorDialect(),
              })
            : null;
        const semanticAnalysis =
          SEMANTIC_SQL_COMPLETION_ENABLED && backgroundAnalysis && !recoveryDiagnostic
            ? (await diagnosticAnalysisWorker.analyze({ sql: analysisSql, cursor: semanticCursor, databaseType: props.databaseType, dialect: sqlBehaviorDialect(), visibleRanges: [], referenceAnalysis: analysis }))?.referenceAnalysis
            : semanticModel
              ? mergeSqlSemanticReferenceAnalysis(analysis, semanticModel)
              : analysis;
        if (!semanticAnalysis || runId !== semanticDiagnosticRunId) return;
        const metadataScope = semanticDiagnosticMetadataScope(sql, range);
        const scopedAnalysis = {
          ...semanticAnalysis,
          tables: semanticDiagnosticTablesForScope(semanticAnalysis.tables, metadataScope, analysisSql),
        };
        const { tables, missingTables } = await enrichSemanticDiagnosticTables(scopedAnalysis.tables, metadataScope);
        const columnMetadataMissingTables = await ensureColumnsForSemanticDiagnostics(tables, metadataScope);
        for (const tableKey of columnMetadataMissingTables) missingTables.add(tableKey);
        if (runId !== semanticDiagnosticRunId) return;

        const enrichedAnalysis: SqlReferenceAnalysis = {
          ...scopedAnalysis,
          tables,
        };
        nextDiagnostics.push(
          ...offsetSqlSemanticDiagnostics(
            buildSqlSemanticDiagnostics(enrichedAnalysis, {
              tables: metadata.cachedTables,
              columnsByTable: metadata.cachedColumnsByTable,
              missingTables,
              loadedColumnTables: metadata.loadedColumnsByTable,
              sql: analysisSql,
              databaseType: props.databaseType,
              currentSchema: metadataScope.schema,
            }),
            range,
            sql,
          ),
        );
      } catch (error) {
        if (runId !== semanticDiagnosticRunId) return;
        const diagnostic = buildSqlParserErrorDiagnostic(error, range.sql);
        if (diagnostic && !hasSyntaxDiagnostics) appendUniqueSqlSemanticDiagnostics(nextDiagnostics, offsetSqlSemanticDiagnostics([diagnostic], range, sql));
      }
    }
    if (refreshOptions.preserveOutsideRanges) {
      replaceSemanticDiagnosticsInRanges(nextDiagnostics, [...diagnosticRanges, ...sqlServerRoutineRanges], sql);
    } else {
      setSemanticDiagnostics(nextDiagnostics.sort(compareSqlSemanticDiagnostics));
    }
  }

  function scheduleSemanticDiagnostics(delay = 500, options: { preserveOutsideRanges?: boolean } = {}) {
    if (!runtime.editorIsActive) return;
    if (shouldSkipSqlSemanticDiagnostics()) {
      clearScheduledSemanticDiagnostics();
      setSemanticDiagnostics([]);
      return;
    }
    pendingSemanticDiagnosticPreserveOutsideRanges = !!options.preserveOutsideRanges;
    if (semanticDiagnosticTimer) clearTimeout(semanticDiagnosticTimer);
    semanticDiagnosticTimer = setTimeout(() => {
      const preserveOutsideRanges = pendingSemanticDiagnosticPreserveOutsideRanges;
      pendingSemanticDiagnosticPreserveOutsideRanges = false;
      semanticDiagnosticTimer = null;
      void refreshSemanticDiagnostics({ preserveOutsideRanges });
    }, delay);
  }

  onBeforeUnmount(clearScheduledSemanticDiagnostics);

  // ==================== Unknown table/column highlighting ====================
  const NON_SQL_UNKNOWN_OBJECT_DATABASE_TYPES: ReadonlySet<DatabaseType> = new Set(["qdrant", "milvus", "weaviate", "chromadb", "solr", "couchdb"]);
  const MAX_SQL_UNKNOWN_OBJECT_SQL_LENGTH = 200_000;
  const MAX_SQL_UNKNOWN_OBJECT_STATEMENTS = 80;
  const SQL_UNKNOWN_OBJECT_COLUMN_TABLE_LIMIT = 24;
  const MAX_SQL_UNKNOWN_OBJECT_MEMO_ENTRIES = 200;
  const sqlUnknownObjectSpanMemo = new Map<string, SqlUnknownObjectSpan[]>();

  function sqlUnknownObjectMemoKey(range: SqlTextRange, metadataEpoch: string): string {
    return `${sqlTextFingerprint(range.sql)}|${range.from}:${range.to}|${metadataEpoch}`;
  }

  function rememberSqlUnknownObjectSpans(key: string, spans: SqlUnknownObjectSpan[]) {
    sqlUnknownObjectSpanMemo.set(key, spans);
    while (sqlUnknownObjectSpanMemo.size > MAX_SQL_UNKNOWN_OBJECT_MEMO_ENTRIES) {
      const oldest = sqlUnknownObjectSpanMemo.keys().next();
      if (oldest.done) break;
      sqlUnknownObjectSpanMemo.delete(oldest.value);
    }
  }

  async function loadSqlUnknownObjectSpans(currentView: EditorViewType): Promise<SqlUnknownObjectSpan[]> {
    if (!SQL_UNKNOWN_OBJECT_HIGHLIGHT_ENABLED || !runtime.editorIsActive) return [];
    if (options.queryEditorSelectionLanguage() !== "sql") return [];
    if (props.databaseType === "mongodb") return [];
    if (!sqlDiagnosticsPolicy(settingsStore.editorSettings.sqlSemanticDiagnosticsMode).full || shouldSkipSqlSemanticDiagnostics()) return [];
    if (props.databaseType && NON_SQL_UNKNOWN_OBJECT_DATABASE_TYPES.has(props.databaseType)) return [];
    if (!props.connectionId || props.database == null) return [];
    const doc = currentView.state.doc;
    if (doc.length > MAX_SQL_UNKNOWN_OBJECT_SQL_LENGTH) return [];
    const sql = sqlDocumentText(doc);
    if (!sql.trim()) return [];

    if (props.databaseType !== "sqlserver") {
      runtime.executableStatementRangeCache = executableStatementRangeCacheForDoc(runtime.executableStatementRangeCache, doc, props.databaseType, sqlStatementParameterOptions(), undefined, currentView.state.facet(sqlRegionDialect));
    }
    const ranges = sqlSemanticDiagnosticRangesForViewport(sql, [{ from: 0, to: sql.length }], props.databaseType, props.databaseType === "sqlserver" ? undefined : runtime.executableStatementRangeCache?.ranges, sqlStatementParameterOptions(), MAX_SQL_UNKNOWN_OBJECT_STATEMENTS);
    if (ranges.length === 0) return [];

    // The routine-specific checker owns MySQL routine bodies. The reference
    // parser cannot distinguish their valid statements from syntax errors.
    const mysqlRoutineRanges = props.databaseType === "mysql" && supportsMysqlRoutineSyntaxDiagnostics(sqlDriverProfile.value) ? analyzeMysqlRoutineSyntax(sql, runtime.executableStatementRangeCache?.ranges).routineRanges : [];

    const metadataEpoch = `${resolveSqlDialectId({ databaseType: props.databaseType, dialect: sqlBehaviorDialect() })}|${props.connectionId}|${props.database}|${props.schema ?? ""}|${props.databaseType}|${semanticDiagnosticRunId}|${metadata.cachedColumnsByTable.size}:${metadata.loadedColumnsByTable.size}|${JSON.stringify(sqlStatementParameterOptions())}`;

    const spans: SqlUnknownObjectSpan[] = [];
    let analyzedStatements = 0;
    let touchedTables = 0;
    let columnMetadataLoads = 0;

    for (const range of ranges) {
      if (mysqlRoutineRanges.some((routineRange) => rangesOverlap(routineRange, range))) continue;
      const memoKey = sqlUnknownObjectMemoKey(range, metadataEpoch);
      const cachedSpans = sqlUnknownObjectSpanMemo.get(memoKey);
      if (cachedSpans) {
        spans.push(...cachedSpans);
        continue;
      }
      if (currentView.state.doc !== doc) return [];

      const statementSpans: SqlUnknownObjectSpan[] = [];
      let hasSyntaxDiagnostics = false;
      try {
        const analysisSql = maskSqlParametersForAnalysis(range.sql, sqlStatementParameterOptions());
        const referenceDialect = sqlReferenceAnalysisDialectFor({
          databaseType: props.databaseType,
          identifierQuote: connectionStore.connectionIdentifierQuote(props.connectionId),
          fallbackDialect: props.databaseType === "kingbase" ? (options.sqlSyntaxDialect?.() ?? sqlBehaviorDialect() ?? "postgres") : (props.formatDialect ?? props.dialect ?? "generic"),
        });
        const editorAnalysis = createEditorReferenceAnalysis({ ...range, sql: analysisSql }, sql, referenceDialect);
        await editorAnalysis.analyze(analysisSql).catch(() => undefined);
        const syntaxDiagnostics = editorAnalysis.syntaxDiagnostics();
        const syntaxSpanStart = statementSpans.length;
        hasSyntaxDiagnostics = syntaxDiagnostics.length > 0;
        for (const diagnostic of syntaxDiagnostics) {
          const offsetRange = sqlTextSpanToRange(sql, diagnostic.span);
          if (offsetRange) statementSpans.push(offsetRange);
        }
        const { analysis, recoveryDiagnostic } = await analyzeSqlDiagnosticReferences(analysisSql, referenceDialect, editorAnalysis.analyze, props.databaseType);
        if (currentView.state.doc !== doc) return [];
        if (recoveryDiagnostic) {
          statementSpans.splice(syntaxSpanStart);
          const [diagnostic] = offsetSqlSemanticDiagnostics([recoveryDiagnostic], range, sql);
          const offsetRange = sqlTextSpanToRange(sql, diagnostic.span);
          if (offsetRange) statementSpans.push(offsetRange);
          hasSyntaxDiagnostics = true;
        }

        const semanticCursor = Math.max(0, Math.min(currentView.state.selection.main.head - range.from, range.sql.length));
        const semanticModel =
          SEMANTIC_SQL_COMPLETION_ENABLED && !recoveryDiagnostic
            ? buildSqlSemanticModel(analysisSql, semanticCursor, {
                databaseType: props.databaseType,
                dialect: sqlBehaviorDialect(),
              })
            : null;
        const semanticAnalysis = semanticModel ? mergeSqlSemanticReferenceAnalysis(analysis, semanticModel) : analysis;
        const metadataScope = semanticDiagnosticMetadataScope(sql, range);
        const scopedAnalysis = {
          ...semanticAnalysis,
          tables: semanticDiagnosticTablesForScope(semanticAnalysis.tables, metadataScope, analysisSql),
        };
        const { tables, missingTables } = await enrichSemanticDiagnosticTables(scopedAnalysis.tables, metadataScope);
        const loadedColumnsBefore = metadata.loadedColumnsByTable.size;
        const columnMetadataMissingTables = await ensureColumnsForSemanticDiagnostics(tables, metadataScope, SQL_UNKNOWN_OBJECT_COLUMN_TABLE_LIMIT);
        for (const tableKey of columnMetadataMissingTables) missingTables.add(tableKey);
        if (currentView.state.doc !== doc) return [];

        touchedTables += tables.length;
        columnMetadataLoads += Math.max(0, metadata.loadedColumnsByTable.size - loadedColumnsBefore);

        const diagnostics = offsetSqlSemanticDiagnostics(
          buildSqlSemanticDiagnostics(
            { ...scopedAnalysis, tables },
            {
              tables: metadata.cachedTables,
              columnsByTable: metadata.cachedColumnsByTable,
              missingTables,
              loadedColumnTables: metadata.loadedColumnsByTable,
              sql: analysisSql,
              databaseType: props.databaseType,
              currentSchema: metadataScope.schema,
            },
          ),
          range,
          sql,
        );
        for (const diagnostic of diagnostics) {
          const offsetRange = sqlTextSpanToRange(sql, diagnostic.span);
          if (offsetRange) statementSpans.push(offsetRange);
        }
      } catch (error) {
        const diagnostic = buildSqlParserErrorDiagnostic(error, range.sql);
        if (diagnostic && !hasSyntaxDiagnostics) {
          const [offsetDiagnostic] = offsetSqlSemanticDiagnostics([diagnostic], range, sql);
          const offsetRange = sqlTextSpanToRange(sql, offsetDiagnostic.span);
          if (offsetRange) statementSpans.push(offsetRange);
        }
      }

      analyzedStatements += 1;
      rememberSqlUnknownObjectSpans(memoKey, statementSpans);
      spans.push(...statementSpans);
    }

    const dedupedSpans: SqlUnknownObjectSpan[] = [];
    const seenSpans = new Set<string>();
    for (const span of spans) {
      const key = `${span.from}:${span.to}`;
      if (seenSpans.has(key)) continue;
      seenSpans.add(key);
      dedupedSpans.push(span);
    }
    dedupedSpans.sort((left, right) => left.from - right.from || left.to - right.to);

    return dedupedSpans;
  }

  return {
    sqlErrorDecorationRange,
    sqlSemanticDecorationRanges,
    oracleHints: { errorMarkers, insertLimited },
    reconfigureDiagnostics,
    setSemanticDiagnostics,
    clearScheduledSemanticDiagnostics,
    invalidateSemanticDiagnosticsForDocumentChange,
    shouldSkipSqlSemanticDiagnostics,
    scheduleSemanticDiagnostics,
    loadSqlUnknownObjectSpans,
    get diagnostics() {
      return semanticDiagnostics;
    },
  };
}
