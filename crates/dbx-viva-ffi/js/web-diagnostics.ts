// The entry of web-diagnostics.js: the diagnostics of the web client's SQL editor. It runs
// useQueryEditorDiagnostics.ts itself, with the editor's document in a CodeMirror state and
// what the server has from diagnostics.rs.
import "./diagnostics-globals";
import { EditorState } from "@codemirror/state";
import { useQueryEditorDiagnostics } from "@/components/editor/useQueryEditorDiagnostics";
import { isSchemaAware, isSingleDatabase, supportsDatabaseSchemaQualifier } from "@/lib/database/databaseFeatureSupport";
import { codeMirrorSqlDialect, codeMirrorSqlDialectForConnection, effectiveDatabaseTypeForConnection, metadataSchemaForConnection } from "@/lib/database/jdbcDialect";
import { usesOracleSessionCompletionColumns } from "@/lib/sql/oracleCompletionSession";
import { oceanBaseCompletionCacheKey, oracleCompletionCacheKey, postgresCompletionCacheKey, postgresCompletionSchema, postgresCompletionTableName } from "@/lib/sql/sqlCompletion";
import { sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { enabledSqlParameterSyntaxes, resolveSqlVariableSyntaxToggles } from "@/lib/sql/sqlVariableSyntax";
import * as host from "./diagnostics-host";

export { answer } from "./diagnostics-host";

// What the editor marks in a message of a duplicate column, whose words the application has.
const DUPLICATE = "\u0000";

// The application asks when the text has rested, so what is put off is put off there.
let later = false;
const timers = globalThis as unknown as { setTimeout: (run: () => void, delay?: number) => number; clearTimeout: () => void };
timers.setTimeout = () => ((later = true), 0);
timers.clearTimeout = () => {};

let reply: Promise<string>;
let next: (() => void) | undefined;

/** Start on a request. It waits while there are questions. */
export function prepare(json: string): void {
  const request = JSON.parse(json);
  reply = new Promise((resolve, reject) => {
    diagnose(request).then((result) => resolve(JSON.stringify(result)), reject);
  });
}

export const prepared = () => reply;

/** The questions that are open. Without any, what is waited for is done. */
export function questions(): string {
  const taken = host.takeQuestions();
  if (taken === "[]" && !host.unanswered() && next) {
    const run = next;
    next = undefined;
    run();
  }
  return taken;
}

async function diagnose(request: any) {
  const { connection, database, schema, sql, mode } = request;
  const databaseType: any = effectiveDatabaseTypeForConnection(connection);
  const props: any = {
    connectionId: connection.id,
    database,
    schema: schema || undefined,
    databaseType,
    dialect: codeMirrorSqlDialect(databaseType),
    syntaxDialect: codeMirrorSqlDialectForConnection(connection),
    formatDialect: sqlFormatDialectForDbType(databaseType),
  };
  const state = EditorState.create({ doc: sql, selection: { anchor: Math.min(request.cursor, sql.length) } });
  const visible = [{ from: Math.min(request.from, state.doc.length), to: Math.min(request.to, state.doc.length) }];
  const view: any = { state, visibleRanges: visible, viewport: visible[0], dispatch() {}, hasFocus: false };
  const toggles = resolveSqlVariableSyntaxToggles(request.settings?.sqlVariableSyntaxOverrides, databaseType, request.settings?.sqlVariableSubstitutionEnabled ?? true);
  const diagnostics = useQueryEditorDiagnostics({
    props,
    view: { value: view } as any,
    settingsStore: { editorSettings: { sqlSemanticDiagnosticsMode: mode } } as any,
    connectionStore: {
      getConfig: () => connection,
      connectionIdentifierQuote: () => request.identifierQuote,
      lookupLocalCompletionDatabases: () => [],
      databaseCompatibilityMode: () => undefined,
    } as any,
    sqlDriverProfile: { value: connection.driver_profile } as any,
    sqlStatementParameterOptions: () => ({ databaseType, enabledSyntaxes: enabledSqlParameterSyntaxes(toggles) }),
    sqlBehaviorDialect: () => (databaseType === "kingbase" ? "postgres" : props.syntaxDialect === "oracle" ? undefined : props.syntaxDialect === "clickhouse" || props.syntaxDialect === "soql" ? props.dialect : (props.syntaxDialect ?? props.dialect)),
    sqlSyntaxDialect: () => props.syntaxDialect,
    queryEditorSelectionLanguage: () => "sql",
    duplicateColumnMessage: (name) => DUPLICATE + name,
    semanticCompletionEnabled: true,
    maxCompletionTables: 200,
    unknownObjectHighlightEnabled: true,
    runtime: { setSqlDiagnosticsEffect: null, diagnosticComp: null, buildSqlDiagnosticExtension: null, codeMirrorCompletionStatus: null, executableStatementRangeCache: null, editorIsActive: true },
    metadata: metadata(props, connection),
  });

  // refreshSemanticDiagnostics is reached through its timer, and it is done when it has no
  // question left.
  let refresh: (() => void) | undefined;
  const put = timers.setTimeout;
  timers.setTimeout = (run) => ((refresh = run), 0);
  later = false;
  diagnostics.scheduleSemanticDiagnostics(0);
  timers.setTimeout = put;
  await new Promise<void>((done) => {
    next = done;
    refresh?.();
  });
  const unknown = later ? [] : await diagnostics.loadSqlUnknownObjectSpans(view);
  const problems = diagnostics.diagnostics.flatMap((diagnostic) => {
    const { start_line, start_column, end_line, end_column } = diagnostic.span;
    if (!start_line || start_line > state.doc.lines) return [];
    // As sqlTextSpanToDocRange of the composable.
    const first = state.doc.line(start_line);
    const last = state.doc.line(Math.min(state.doc.lines, Math.max(start_line, end_line ?? start_line)));
    const from = Math.min(first.from + Math.max(0, start_column - 1), first.to);
    const to = Math.min(last.from + Math.max(0, end_column ?? (last.number === first.number ? start_column : last.length + 1)), last.to);
    if (from >= to) return [];
    const duplicate = diagnostic.message.startsWith(DUPLICATE);
    return [{ from, to, message: duplicate ? diagnostic.message.slice(1) : diagnostic.message, error: diagnostic.severity === "error", duplicate }];
  });
  return { problems, unknown, later };
}

// What the diagnostics take of useQueryEditorCompletionMetadata.ts: which table a name is
// of, and what columns it has.
function metadata(props: any, connection: any) {
  const databaseType = props.databaseType;
  const cachedTables: any[] = [];
  const cachedColumnsByTable = new Map<string, any[]>();
  const loadedColumnsByTable = new Set<string>();

  /** completionMetadataTarget, without the catalogs of Doris. */
  function target(table: any, scope?: any): { database: string; schema?: string } {
    const current = scope?.database ?? props.database;
    const selected = databaseType === "oceanbase-oracle" ? table.schema : databaseType === "postgres" ? postgresCompletionSchema(table, scope?.schema ?? props.schema) : (table.schema ?? scope?.schema ?? props.schema);
    const schema = selected ?? (databaseType === "sqlserver" ? metadataSchemaForConnection(connection, current, undefined) : undefined);
    if (supportsDatabaseSchemaQualifier(databaseType) && table.database) return { database: table.database, schema };
    if (databaseType && !isSchemaAware(databaseType) && !isSingleDatabase(databaseType) && schema) return { database: schema };
    return { database: current, schema };
  }

  function cacheKey(table: any, scope?: any): string {
    if (databaseType === "postgres") return postgresCompletionCacheKey(table, scope?.schema ?? props.schema);
    if (databaseType === "oracle") return oracleCompletionCacheKey(table, scope?.schema ?? props.schema);
    if (databaseType === "oceanbase-oracle") return oceanBaseCompletionCacheKey(table, scope?.schema ?? props.schema);
    const schema = table.schema ?? scope?.schema ?? props.schema;
    const scoped = scope && scope.database !== props.database ? scope.database : undefined;
    const database = supportsDatabaseSchemaQualifier(databaseType) ? (table.database ?? scoped) : undefined;
    const name = schema ? schema + "." + table.name : table.name;
    return database ? database + "." + name : name;
  }

  function matches(found: any, table: any, wanted: { database: string; schema?: string }): boolean {
    if (databaseType === "oracle") return found.name === table.name && (!wanted.schema || found.schema === wanted.schema);
    if (databaseType === "postgres" ? postgresCompletionTableName(found) !== postgresCompletionTableName(table) : found.name.toLowerCase() !== table.name.toLowerCase()) return false;
    if (found.database && table.database && found.database.toLowerCase() !== table.database.toLowerCase()) return false;
    if (!found.schema || !table.schema) return true;
    if (databaseType === "postgres") return postgresCompletionSchema(found) === postgresCompletionSchema(table);
    return found.schema.toLowerCase() === table.schema.toLowerCase();
  }

  async function find(table: any, scope?: any): Promise<any> {
    const wanted = target(table, scope);
    const found: any[] = await host.findTables(wanted.database, wanted.schema ?? null, table.name, !!databaseType && isSchemaAware(databaseType));
    const match = found.find((item) => matches(item, table, wanted)) ?? null;
    if (match && !cachedTables.some((item) => item.name === match.name && item.schema === match.schema)) cachedTables.push(match);
    return match;
  }

  return {
    cachedTables,
    cachedColumnsByTable,
    loadedColumnsByTable,
    usesOracleSessionCompletionColumns: (schema?: string | null) => usesOracleSessionCompletionColumns({ databaseType, selectedSchema: props.schema, referenceSchema: schema }),
    completionCacheKey: cacheKey,
    async findExactSemanticDiagnosticTable(table: any, scope?: any) {
      const match = await find(table, scope);
      if (match || table.schema || table.database || (databaseType !== "oracle" && databaseType !== "oceanbase-oracle")) return match;
      return find({ ...table, schema: "PUBLIC" }, scope); // public synonyms
    },
    async ensureColumnsForTable(table: any, _reference: unknown, scope?: any) {
      const key = cacheKey(table, scope);
      const known = cachedColumnsByTable.get(key);
      if (known) return known;
      const wanted = target(table, scope);
      let schema = wanted.schema;
      // The columns are those of the table that the name was found to be.
      if (!schema && isSchemaAware(databaseType)) schema = cachedTables.find((item) => matches(item, table, wanted))?.schema;
      const columns: any[] = await host.listColumns(wanted.database, schema ?? "", databaseType === "postgres" ? postgresCompletionTableName(table) : table.name);
      if (columns.length > 0) {
        cachedColumnsByTable.set(key, columns);
        loadedColumnsByTable.add(key.toLowerCase());
      }
      return columns;
    },
    isMissingTableMetadataError(error: unknown) {
      const message = String(error instanceof Error ? error.message : error).toLowerCase();
      return message.includes("42s02") || message.includes("1146") || message.includes("doesn't exist") || message.includes("does not exist") || message.includes("unknown table");
    },
  };
}
