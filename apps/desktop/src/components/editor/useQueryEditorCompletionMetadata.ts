import type { EditorState, Text } from "@codemirror/state";
import type { CompletionMetadataScope } from "./queryEditorTypes";
import { insertValueHintColumnNames } from "@/lib/sql/insertValueHintColumns";
import { COMPLETION_METADATA_CONCURRENCY } from "@/stores/connectionStore";
import { getSqlCompletionContext, oceanBaseCompletionCacheKey, oracleCompletionCacheKey, oracleCompletionReference, oracleCompletionTablesMatch, postgresCompletionCacheKey, postgresCompletionSchema, postgresCompletionTableName } from "@/lib/sql/sqlCompletion";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import type { SqlSemanticModel } from "@/lib/sql/semantic/types";
import type { SqlCompletionAnalysisResult } from "@/lib/sql/sqlCompletionAnalysis";
import { createSqlCompletionAnalysisWorker } from "@/lib/sql/sqlCompletionAnalysisWorker";
import { oracleCompletionTableIdentity, usesOracleSessionCompletionColumns as shouldUseOracleSessionCompletionColumns, isOracleCompletionDatabase, oracleCompletionTablesForScope, type OracleCompletionTableScope } from "@/lib/sql/oracleCompletionSession";
import { mergeSqlObjectNavigationType } from "@/lib/sql/sqlNavigation";
import { requestInsertValueHintsRefresh, supportsInsertValueHints } from "@/lib/editor/codemirrorInsertValueHints";
import { isSchemaAware, isSingleDatabase, supportsDatabaseSchemaQualifier } from "@/lib/database/databaseFeatureSupport";
import { metadataSchemaForConnection } from "@/lib/database/jdbcDialect";
import { usesLocalOnlyEditorCompletionMetadata, usesOnDemandOnlyEditorColumnMetadata } from "@/lib/metadata/completionMetadataPolicy";
import { completionTableIdentity } from "@/lib/metadata/completionTreeIndex";
import { COMPLETION_TABLE_PREFETCH_LIMIT } from "@/lib/metadata/completionCachePersistence";
import * as api from "@/lib/backend/api";
import { isSqlVirtualTableReference } from "@/lib/sql/semantic/diagnostics";
import type { SqlCompletionColumn, SqlCompletionObject, SqlCompletionReferencedTable, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { DatabaseType, SqlTableReference } from "@/types/database";
import { getCurrentScope, onScopeDispose, shallowRef, type ShallowRef } from "vue";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import type { EditorView } from "@codemirror/view";
import type { CompletionRemoteObserver, useConnectionStore } from "@/stores/connectionStore";
import type { QueryEditorProps } from "./queryEditorTypes";

export interface RoutineCompletionTarget {
  schema?: string;
  parentName?: string;
  globalSearch?: boolean;
}

interface QueryEditorCompletionMetadataOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorView | null>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  sqlBehaviorDialect: () => QueryEditorProps["dialect"];
  syntaxDialect?: () => QueryEditorProps["syntaxDialect"];
  parameterOptions?: () => SqlParameterOptions | undefined;
  remoteLatencyBudgetMs: number;
  maxCompletionTables: number;
  onDemandMinPrefix: number;
  semanticCompletionEnabled: boolean;
}

export function useQueryEditorCompletionMetadata(options: QueryEditorCompletionMetadataOptions) {
  const { props, view, connectionStore, sqlBehaviorDialect } = options;
  const COMPLETION_REMOTE_LATENCY_BUDGET_MS = options.remoteLatencyBudgetMs;
  const MAX_COMPLETION_TABLES = options.maxCompletionTables;
  const PRESTO_ON_DEMAND_TABLE_COMPLETION_MIN_PREFIX = options.onDemandMinPrefix;
  const SEMANTIC_SQL_COMPLETION_ENABLED = options.semanticCompletionEnabled;

  function scopeKey() {
    const { connectionId, database, catalog, schema, databaseType, clientSessionId, completionContextVersion } = props;
    if (!connectionId || database == null) return undefined;
    const config = connectionStore.getConfig(connectionId);
    // Most drivers use a connection metadata session. Oracle's current
    // schema and HANA's SET SCHEMA can instead depend on the tab session.
    const sessionScoped = databaseType === "oracle" || databaseType === "oceanbase-oracle" || databaseType === "saphana" || completionContextVersion != null;
    return JSON.stringify([connectionId, config?.username, config?.driver_profile, databaseType, sqlBehaviorDialect(), database, catalog, schema, sessionScoped ? clientSessionId : null, completionContextVersion, connectionStore.completionCacheRevision(connectionId, database)]);
  }

  function acquireCache() {
    if (!props.connectionId || props.database == null) return createEditorCompletionCachePool().acquire();
    return connectionStore.acquireEditorCompletionCache(scopeKey(), props.connectionId, props.database);
  }
  let lease = acquireCache();
  const cache = shallowRef(lease.cache);
  let completionCacheGeneration = 0;
  if (getCurrentScope())
    onScopeDispose(() => {
      completionCacheGeneration++;
      lease.release();
    });
  let oracleSchemaRead: { key: string; promise: Promise<string | undefined>; remote?: Promise<unknown> } | undefined;

  function oracleSchemaContextKey() {
    return JSON.stringify([props.connectionId, props.database, props.schema, props.clientSessionId, props.txnSessionId, props.autoCommit, props.isExecuting, props.isCancelling, props.completionContextVersion, completionCacheGeneration]);
  }

  async function resolveOracleCompletionSchema(onRemote?: CompletionRemoteObserver): Promise<string | undefined> {
    if (!isOracleCompletionDatabase(props.databaseType)) return props.schema;
    if (props.autoCommit === false && (props.isExecuting || props.isCancelling)) return undefined;
    if (props.autoCommit === false && !props.txnSessionId) return props.schema;
    if (!props.clientSessionId && !props.txnSessionId) return props.schema;
    if (!props.connectionId || props.database == null) return undefined;
    const key = oracleSchemaContextKey();
    if (oracleSchemaRead?.key !== key) {
      const read: NonNullable<typeof oracleSchemaRead> = { key, promise: Promise.resolve(undefined) };
      oracleSchemaRead = read;
      const sql = "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL";
      const result =
        props.autoCommit === false && props.txnSessionId
          ? api.executeInManualTransaction(props.txnSessionId, sql, props.database, undefined, 1).then((results) => results[0])
          : api.executeQuery(props.connectionId, props.database, sql, undefined, undefined, { clientSessionId: props.clientSessionId, maxRows: 1 });
      read.remote = result;
      read.promise = result
        .then((result) => {
          const schema = result?.rows[0]?.[0];
          if (key === oracleSchemaContextKey() && typeof schema === "string" && schema.length > 0) return schema;
          if (oracleSchemaRead === read) oracleSchemaRead = undefined;
          return undefined;
        })
        .catch(() => {
          if (oracleSchemaRead === read) oracleSchemaRead = undefined;
          return undefined;
        })
        .finally(() => {
          read.remote = undefined;
        });
    }
    if (oracleSchemaRead.remote) onRemote?.(oracleSchemaRead.remote);
    // A worksheet without a confirmed current schema cannot substitute a
    // different owner's cached objects. Wait for the session's own answer.
    return oracleSchemaRead.promise;
  }

  const completionAnalysisWorker = createSqlCompletionAnalysisWorker();

  function currentParameterOptions(): SqlParameterOptions | undefined {
    return options.parameterOptions?.();
  }

  function parameterOptionsCacheKey(parameterOptions?: SqlParameterOptions): string {
    return JSON.stringify(parameterOptions ?? null);
  }

  function sqlCompletionDialectOptions() {
    const parameterOptions = currentParameterOptions();
    return {
      databaseType: props.databaseType,
      dialect: sqlBehaviorDialect(),
      editorState: view.value?.state,
      ...(parameterOptions ? { parameterOptions } : {}),
    };
  }

  let editorCompletionContextCache: {
    doc: Text;
    editorState: EditorState | undefined;
    position: number;
    databaseType: DatabaseType | undefined;
    dialect: string | undefined;
    parameterKey: string;
    context: ReturnType<typeof getSqlCompletionContext>;
  } | null = null;

  function getEditorSqlCompletionContext(sql: string, position: number, editorState = view.value?.state): ReturnType<typeof getSqlCompletionContext> {
    const dialect = sqlBehaviorDialect();
    const doc = editorState?.doc;
    const parameterOptions = currentParameterOptions();
    const parameterKey = parameterOptionsCacheKey(parameterOptions);
    if (
      doc &&
      editorCompletionContextCache?.doc === doc &&
      editorCompletionContextCache.editorState === editorState &&
      editorCompletionContextCache.position === position &&
      editorCompletionContextCache.databaseType === props.databaseType &&
      editorCompletionContextCache.dialect === dialect &&
      editorCompletionContextCache.parameterKey === parameterKey
    ) {
      return editorCompletionContextCache.context;
    }

    const context = getSqlCompletionContext(sql, position, {
      databaseType: props.databaseType,
      dialect,
      editorState,
      ...(parameterOptions ? { parameterOptions } : {}),
    });
    if (doc) {
      editorCompletionContextCache = {
        doc,
        editorState,
        position,
        databaseType: props.databaseType,
        dialect,
        parameterKey,
        context,
      };
    }
    return context;
  }

  let editorCompletionAnalysisCache: {
    doc: Text;
    position: number;
    databaseType: DatabaseType | undefined;
    dialect: QueryEditorProps["dialect"];
    driverProfile: string | undefined;
    syntaxDialect: QueryEditorProps["syntaxDialect"];
    parameterKey: string;
    result: Promise<SqlCompletionAnalysisResult | null>;
  } | null = null;

  function getEditorSqlCompletionAnalysis(sql: string, position: number, editorState = view.value?.state): Promise<SqlCompletionAnalysisResult | null> {
    const dialect = sqlBehaviorDialect();
    const doc = editorState?.doc;
    const driverProfile = props.connectionId ? connectionStore.getConfig(props.connectionId)?.driver_profile : undefined;
    const syntaxDialect = options.syntaxDialect?.() ?? props.syntaxDialect;
    const parameterOptions = currentParameterOptions();
    const parameterKey = parameterOptionsCacheKey(parameterOptions);
    if (
      doc &&
      editorCompletionAnalysisCache?.doc === doc &&
      editorCompletionAnalysisCache.position === position &&
      editorCompletionAnalysisCache.databaseType === props.databaseType &&
      editorCompletionAnalysisCache.dialect === dialect &&
      editorCompletionAnalysisCache.driverProfile === driverProfile &&
      editorCompletionAnalysisCache.syntaxDialect === syntaxDialect &&
      editorCompletionAnalysisCache.parameterKey === parameterKey
    ) {
      return editorCompletionAnalysisCache.result;
    }

    const request = {
      sql,
      cursor: position,
      databaseType: props.databaseType,
      dialect,
      semanticCompletionEnabled: SEMANTIC_SQL_COMPLETION_ENABLED,
      syntaxDialect,
      driverProfile,
      ...(parameterOptions ? { parameterOptions } : {}),
    };
    const result = completionAnalysisWorker.analyze(request, editorState);
    if (doc && editorState) {
      editorCompletionAnalysisCache = {
        doc,
        position,
        databaseType: props.databaseType,
        dialect,
        driverProfile,
        syntaxDialect,
        parameterKey,
        result,
      };
    }
    return result;
  }

  function cancelEditorSqlCompletionAnalysis() {
    editorCompletionAnalysisCache = null;
    completionAnalysisWorker.cancel();
  }

  // CTE definition metadata is cursor-independent, but hover/ctrl-click models still carry the
  // position; memoize per (Text node, position, dialect, state) so hover and click at the same
  // position share one parse. Any edit swaps the Text node, invalidating the cache for free.
  let editorSemanticModelCache: {
    doc: Text;
    editorState: EditorState | undefined;
    position: number;
    databaseType: DatabaseType | undefined;
    dialect: string | undefined;
    parameterKey: string;
    model: SqlSemanticModel;
  } | null = null;

  function getEditorSemanticModel(sql: string, position: number, editorState = view.value?.state): SqlSemanticModel | null {
    if (!SEMANTIC_SQL_COMPLETION_ENABLED) return null;
    const dialect = sqlBehaviorDialect();
    const doc = editorState?.doc;
    const parameterOptions = currentParameterOptions();
    const parameterKey = parameterOptionsCacheKey(parameterOptions);
    if (
      doc &&
      editorSemanticModelCache?.doc === doc &&
      editorSemanticModelCache.editorState === editorState &&
      editorSemanticModelCache.position === position &&
      editorSemanticModelCache.databaseType === props.databaseType &&
      editorSemanticModelCache.dialect === dialect &&
      editorSemanticModelCache.parameterKey === parameterKey
    ) {
      return editorSemanticModelCache.model;
    }
    const model = buildSqlSemanticModel(sql, position, {
      databaseType: props.databaseType,
      dialect,
      editorState,
      ...(parameterOptions ? { parameterOptions } : {}),
    });
    if (doc) {
      editorSemanticModelCache = {
        doc,
        editorState,
        position,
        databaseType: props.databaseType,
        dialect,
        parameterKey,
        model,
      };
    }
    return model;
  }

  function usesOracleSessionCompletionColumns(schema?: string | null): boolean {
    return shouldUseOracleSessionCompletionColumns({
      databaseType: props.databaseType,
      selectedSchema: props.schema,
      referenceSchema: schema,
      clientSessionId: props.clientSessionId,
    });
  }

  function completionColumnRequestContext(reference?: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted">, scope?: CompletionMetadataScope) {
    return {
      clientSessionId: props.clientSessionId,
      version: props.completionContextVersion,
      tableQuoted: reference?.nameQuoted,
      schemaQuoted: reference?.schemaQuoted,
      ...(props.databaseType === "oceanbase-oracle" ? { currentSchema: scope ? scope.schema : props.schema } : {}),
    };
  }

  async function listCompletionColumnsForEditor(
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    catalog = props.catalog,
    reference?: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted">,
    prefix?: string,
    onRemote?: CompletionRemoteObserver,
    scope?: CompletionMetadataScope,
  ) {
    cache.value.trackDatabase(database);
    const requestedVersion = props.completionContextVersion;
    const sessionScoped = usesOracleSessionCompletionColumns(schema);
    let columns: SqlCompletionColumn[];
    if (prefix && prefix.length >= 2 && (props.databaseType === "postgres" || props.databaseType === "mysql")) {
      try {
        columns = onRemote
          ? await connectionStore.listCompletionColumnsByPrefix(connectionId, database, table, schema, prefix, catalog, completionColumnRequestContext(reference, scope), onRemote)
          : await connectionStore.listCompletionColumnsByPrefix(connectionId, database, table, schema, prefix, catalog, completionColumnRequestContext(reference, scope));
      } catch {
        columns = await listColumns();
      }
    } else {
      columns = await listColumns();
    }
    if (sessionScoped && requestedVersion !== props.completionContextVersion) throw new Error("Stale Oracle completion context");
    return columns;

    function listColumns() {
      const requestContext = completionColumnRequestContext(reference, scope);
      return onRemote ? connectionStore.listCompletionColumns(connectionId, database, table, schema, requestContext, catalog, { onRemote }) : connectionStore.listCompletionColumns(connectionId, database, table, schema, requestContext, catalog);
    }
  }

  async function refreshCompletionColumnsForEditor(connectionId: string, database: string, table: string, schema?: string, catalog = props.catalog, reference?: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted">, onRemote?: CompletionRemoteObserver, scope?: CompletionMetadataScope) {
    cache.value.trackDatabase(database);
    const requestedVersion = props.completionContextVersion;
    const sessionScoped = usesOracleSessionCompletionColumns(schema);
    const requestContext = completionColumnRequestContext(reference, scope);
    const columns = onRemote ? await connectionStore.refreshCompletionColumns(connectionId, database, table, schema, requestContext, catalog, onRemote) : await connectionStore.refreshCompletionColumns(connectionId, database, table, schema, requestContext, catalog);
    if (sessionScoped && requestedVersion !== props.completionContextVersion) throw new Error("Stale Oracle completion context");
    return columns;
  }

  function completionCacheKey(table: { name: string; catalog?: string | null; database?: string | null; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean }, scope?: CompletionMetadataScope) {
    if (props.databaseType === "postgres") return postgresCompletionCacheKey(table, scope?.schema ?? props.schema);
    if (props.databaseType === "oracle") return oracleCompletionCacheKey(table, scope ? scope.schema : props.schema);
    if (props.databaseType === "oceanbase-oracle") return oceanBaseCompletionCacheKey(table, scope ? scope.schema : props.schema);
    const schema = table.schema ?? scope?.schema ?? props.schema;
    const scopedDatabase = scope && scope.database !== props.database ? scope.database : undefined;
    const database = supportsDatabaseSchemaQualifierCompletion() ? (table.database ?? scopedDatabase) : undefined;
    const name = schema ? schema + "." + table.name : table.name;
    const baseKey = database ? database + "." + name : name;
    if (props.databaseType !== "dameng" || (!table.nameQuoted && !table.schemaQuoted)) return baseKey;
    return `${baseKey}:quoted:s=${table.schemaQuoted ? "1" : "0"}:t=${table.nameQuoted ? "1" : "0"}`;
  }

  /**
   * Look up cached columns for a referenced table, matching unquoted Dameng
   * identifiers across casing variations while preserving exact matching for quoted names.
   */
  function getCachedColumnsForTable(
    table: { name: string; catalog?: string | null; database?: string | null; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean },
    scope?: CompletionMetadataScope,
    insertTarget?: ReturnType<typeof completionMetadataTarget>,
  ): SqlCompletionColumn[] | undefined {
    const exactKey = completionCacheKey(table, scope);
    const exact = cache.value.cachedColumnsByTable.get(exactKey);
    if (exact) return exact;
    // Background revalidation writes into the connection store's completion
    // index. Use it when this editor tab has no local array yet, so another
    // tab's refresh can seed this one without an extra round trip.
    if (props.connectionId && props.database != null) {
      const target = insertTarget ?? completionMetadataTarget(table, scope);
      // An unqualified Oracle name can only reuse columns for the resolved owner.
      // Without one, leave synonym resolution to the worksheet session.
      const oracle = isOracleCompletionDatabase(props.databaseType);
      const schema = oracle ? (table.schema ?? (scope ? scope.schema : target?.schema)) : target?.schema;
      if (target && (!oracle || schema)) {
        const indexed = connectionStore.lookupLocalCompletionColumns(props.connectionId, target.database, table.name, schema, target.catalog, completionColumnRequestContext(table, scope));
        if (indexed.length > 0) {
          cache.value.cachedColumnsByTable.set(exactKey, indexed);
          cache.value.loadedColumnsByTable.add(exactKey.toLowerCase());
          return indexed;
        }
      }
    }
    if (props.databaseType !== "dameng" || table.nameQuoted || table.schemaQuoted) return undefined;
    const normalizedExactKey = exactKey.toLowerCase();
    for (const [key, columns] of cache.value.cachedColumnsByTable.entries()) {
      if (key.includes(":quoted:")) continue;
      if (key.toLowerCase() === normalizedExactKey) return columns;
    }
    return undefined;
  }

  function completionPrefixCacheKey(table: { name: string; catalog?: string | null; database?: string | null; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean }, scope: CompletionMetadataScope | undefined, prefix: string) {
    return `${completionCacheKey(table, scope)}:prefix:${prefix.trim().toLowerCase()}`;
  }

  function lookupCachedPrefixColumns(table: { name: string; catalog?: string | null; database?: string | null; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean }, scope: CompletionMetadataScope | undefined, prefix: string): SqlCompletionColumn[] | undefined {
    // Only the shared connection index knows whether the server truncated
    // a prefix. Reuse a shorter prefix there, never from this editor's response.
    return cache.value.cachedPrefixColumnsByTable.get(completionPrefixCacheKey(table, scope, prefix));
  }

  function cachePrefixColumns(key: string, columns: SqlCompletionColumn[]) {
    cache.value.cachedPrefixColumnsByTable.set(key, columns);
  }

  const pendingInsertValueHintColumnLoads = new Set<string>();

  function insertHintCacheKey(table: { name: string; schema?: string | null; database?: string | null }) {
    if (table.database) {
      return table.schema ? `${table.database}.${table.schema}.${table.name}` : `${table.database}.${table.name}`;
    }
    return completionCacheKey(table);
  }

  function insertHintMetadataTarget(table: { name: string; schema?: string | null; database?: string | null }): { database: string; schema?: string; catalog?: string } | null {
    if (props.database == null) return null;
    if (table.database) {
      return { database: table.database, schema: table.schema ?? undefined, catalog: props.catalog };
    }
    return completionMetadataTarget(table);
  }

  function getInsertValueHintTableColumns(table: string, schema?: string, database?: string): string[] | undefined {
    const cacheKey = insertHintCacheKey({ name: table, schema, database });
    if (props.databaseType === "sqlserver") return cache.value.cachedInsertValueHintColumnsByTable.get(cacheKey);
    // The store revalidates persisted columns in place, including renames.
    return cache.value.cachedColumnsByTable.get(cacheKey)?.map((column) => column.name);
  }

  function requestInsertValueHintTableColumns(table: string, schema?: string, database?: string) {
    if (!props.connectionId || props.database == null) return;
    if (!supportsInsertValueHints(props.databaseType)) return;
    const cacheKey = insertHintCacheKey({ name: table, schema, database });
    const hasCachedColumns = props.databaseType === "sqlserver" ? cache.value.cachedInsertValueHintColumnsByTable.has(cacheKey) : cache.value.cachedColumnsByTable.has(cacheKey);
    if (hasCachedColumns || pendingInsertValueHintColumnLoads.has(cacheKey)) return;
    const target = insertHintMetadataTarget({ name: table, schema, database });
    if (!target) return;
    const generation = completionCacheGeneration;
    const owner = cache.value;
    const connectionId = props.connectionId;
    const databaseType = props.databaseType;
    // Each participating editor refreshes its own decorations, even if
    // another editor started the load and was closed while it was pending.
    owner.trackDatabase(target.database);
    const requestKey = JSON.stringify([target.database, target.catalog, target.schema, table, cacheKey]);
    let request = owner.pendingHints.get(requestKey);
    if (!request) {
      const load = async () => {
        if (databaseType === "sqlserver") {
          const querySchema = metadataSchemaForConnection(connectionStore.getConfig(connectionId), target.database, target.schema);
          const columns = await api.getSqlServerColumnMetadata(connectionId, target.database, querySchema, table);
          if (owner.users && !owner.invalidated.value) owner.cachedInsertValueHintColumnsByTable.set(cacheKey, insertValueHintColumnNames(databaseType, columns));
        } else {
          const columns = await listCompletionColumnsForEditor(connectionId, target.database, table, target.schema, target.catalog);
          if (owner.users && !owner.invalidated.value && columns.length) {
            owner.cachedColumnsByTable.set(cacheKey, columns);
            owner.loadedColumnsByTable.add(cacheKey.toLowerCase());
          }
        }
      };
      request = load().finally(() => owner.pendingHints.delete(requestKey));
      owner.pendingHints.set(requestKey, request);
    }
    pendingInsertValueHintColumnLoads.add(cacheKey);
    void request
      .then(() => {
        if (generation === completionCacheGeneration && !owner.invalidated.value && view.value) requestInsertValueHintsRefresh(view.value);
      })
      .catch(() => {})
      .finally(() => {
        if (generation === completionCacheGeneration) pendingInsertValueHintColumnLoads.delete(cacheKey);
      });
  }

  function supportsDatabaseQualifierCompletion(): boolean {
    return !!props.databaseType && !isSchemaAware(props.databaseType) && !isSingleDatabase(props.databaseType);
  }

  function supportsDatabaseSchemaQualifierCompletion(): boolean {
    return supportsDatabaseSchemaQualifier(props.databaseType);
  }

  function usesLocalOnlyCompletionMetadata(): boolean {
    return usesLocalOnlyEditorCompletionMetadata(props.databaseType);
  }

  function usesOnDemandOnlyCompletionColumns(): boolean {
    return usesOnDemandOnlyEditorColumnMetadata(props.databaseType);
  }

  function allowsOnDemandQualifiedTableCompletion(prefix: string): boolean {
    if (!usesLocalOnlyCompletionMetadata()) return false;
    if (props.databaseType !== "prestosql" && props.databaseType !== "trino") return false;
    return prefix.trim().length >= PRESTO_ON_DEMAND_TABLE_COMPLETION_MIN_PREFIX;
  }

  function completionMetadataTarget(table: { name: string; catalog?: string | null; database?: string | null; schema?: string | null; schemaQuoted?: boolean }, scope?: CompletionMetadataScope): { database: string; schema?: string; catalog?: string } | null {
    const currentDatabase = scope?.database ?? props.database;
    if (currentDatabase == null) return null;
    // SQL Server metadata queries require a schema even when the SQL uses an
    // unqualified table name. The query editor commonly has no schema selected
    // when the user is working from a database-level tab, so use the same
    // default as the table/DDL metadata paths instead of returning no columns.
    const selectedSchema = props.databaseType === "oceanbase-oracle" ? table.schema : props.databaseType === "postgres" ? postgresCompletionSchema(table, scope?.schema ?? props.schema) : (table.schema ?? (scope ? scope.schema : props.schema));
    const effectiveSchema = selectedSchema ?? (props.databaseType === "sqlserver" ? metadataSchemaForConnection(connectionStore.getConfig(props.connectionId ?? ""), currentDatabase, undefined) : undefined);
    if (supportsDatabaseSchemaQualifierCompletion() && table.database) {
      cache.value.trackDatabase(table.database);
      return { database: table.database, schema: effectiveSchema, catalog: table.catalog ?? props.catalog };
    }
    if (supportsDatabaseQualifierCompletion() && effectiveSchema) {
      cache.value.trackDatabase(effectiveSchema);
      return { database: effectiveSchema, catalog: table.catalog ?? props.catalog };
    }
    cache.value.trackDatabase(currentDatabase);
    return { database: currentDatabase, schema: effectiveSchema, catalog: table.catalog ?? props.catalog };
  }

  function isVirtualCompletionTableReference(table: { name: string; database?: string | null; schema?: string | null }): boolean {
    return isSqlVirtualTableReference(table, props.databaseType);
  }

  function completionQualifiedTableTarget(completionContext: ReturnType<typeof getSqlCompletionContext>): { name: string; database?: string; schema: string; nameQuoted?: boolean; schemaQuoted?: boolean } | null {
    if (!completionContext.suggestColumns) return null;
    const parts = completionContext.qualifierParts ?? completionContext.qualifier?.split(".").filter(Boolean) ?? [];
    if (parts.length < 2) return null;
    const name = parts[parts.length - 1];
    const schema = parts[parts.length - 2];
    if (!name || !schema) return null;
    const database = supportsDatabaseSchemaQualifierCompletion() && parts.length >= 3 ? parts[parts.length - 3] : undefined;
    const quoted = completionContext.qualifierQuoted;
    const nameQuoted = quoted ? !!quoted[parts.length - 1] : undefined;
    const schemaQuoted = quoted ? !!quoted[parts.length - 2] : undefined;
    return { name, database, schema, ...(nameQuoted !== undefined ? { nameQuoted } : {}), ...(schemaQuoted !== undefined ? { schemaQuoted } : {}) };
  }

  function completionTablesMatch(
    left: { name: string; nameQuoted?: boolean; catalog?: string | null; database?: string | null; schema?: string | null; schemaQuoted?: boolean },
    right: { name: string; nameQuoted?: boolean; catalog?: string | null; database?: string | null; schema?: string | null; schemaQuoted?: boolean },
  ) {
    if (left.catalog && right.catalog && left.catalog.toLowerCase() !== right.catalog.toLowerCase()) return false;
    if (left.database && right.database && left.database.toLowerCase() !== right.database.toLowerCase()) return false;
    if (isOracleCompletionDatabase(props.databaseType)) return oracleCompletionTablesMatch(left, right);
    if (props.databaseType === "postgres" ? postgresCompletionTableName(left) !== postgresCompletionTableName(right) : left.name.toLowerCase() !== right.name.toLowerCase()) return false;
    if (!left.schema || !right.schema) return true;
    if (props.databaseType === "postgres") return postgresCompletionSchema(left) === postgresCompletionSchema(right);
    return left.schema.toLowerCase() === right.schema.toLowerCase();
  }

  async function findExactSemanticDiagnosticTable(table: SqlTableReference, scope?: CompletionMetadataScope): Promise<SqlCompletionTable | null> {
    const match = await findScopedSemanticDiagnosticTable(table, scope);
    if (match || table.schema || table.database || (props.databaseType !== "oracle" && props.databaseType !== "oceanbase-oracle")) return match;

    // Bare Oracle names fall back to public synonyms after the current schema.
    // Searching arbitrary schemas would accept inaccessible unqualified names.
    return findScopedSemanticDiagnosticTable({ ...table, schema: "PUBLIC" }, scope);
  }

  async function findScopedSemanticDiagnosticTable(table: SqlTableReference, scope?: CompletionMetadataScope): Promise<SqlCompletionTable | null> {
    if (!props.connectionId || props.database == null) return null;
    const target = completionMetadataTarget(table, scope);
    if (!target) return null;
    // Only SQL identifiers are folded. Catalog rows already carry the stored spelling.
    const oracleReference = isOracleCompletionDatabase(props.databaseType) ? oracleCompletionReference(table, target.schema) : undefined;
    const name = oracleReference?.name ?? table.name;
    const schema = oracleReference?.schema ?? target.schema;
    const localMatches = connectionStore.lookupLocalCompletionTables(props.connectionId, target.database, name, MAX_COMPLETION_TABLES, schema, target.catalog);
    const matchesReference = (item: SqlCompletionTable) => (oracleReference ? item.name === name && (!schema || item.schema === schema) : completionTablesMatch(item, table));
    const localExact = props.databaseType === "postgres" && !target.schema ? undefined : localMatches.find(matchesReference);
    if (localExact) {
      cache.value.cachedTables = mergeCompletionTables(cache.value.cachedTables, [localExact]);
      return localExact;
    }

    const generation = completionCacheGeneration;
    const remoteMatches = await connectionStore.listCompletionTables(props.connectionId, target.database, name, MAX_COMPLETION_TABLES, schema, false, scope?.schema ?? props.schema, target.catalog, {
      verifySchemaMetadata: !!schema,
      ...(oracleReference && schema ? { oracleScope: { schema, includePublicSynonyms: false } } : {}),
      // Only a complete search_path lookup can establish absence.
      ...(props.databaseType === "postgres" && !target.schema ? { requireComplete: true } : {}),
    });
    if (generation !== completionCacheGeneration || cache.value.invalidated.value) throw new Error("Stale diagnostic table lookup");
    cache.value.cachedTables = mergeCompletionTables(cache.value.cachedTables, remoteMatches);
    return remoteMatches.find(matchesReference) ?? null;
  }

  async function ensureColumnsForTable(
    table: { name: string; database?: string | null; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean },
    reference: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted"> = table,
    scope?: CompletionMetadataScope,
  ): Promise<SqlCompletionColumn[]> {
    if (isVirtualCompletionTableReference(table)) return [];
    const cacheTable = { ...table, ...reference };
    const cacheKey = completionCacheKey(cacheTable, scope);
    const cachedColumns = getCachedColumnsForTable(cacheTable, scope);
    if (cachedColumns && cachedColumns.length > 0) {
      // Diagnostics read the exact cache key, so share columns found
      // through a case-insensitive hit under that key instead of only reporting a hit.
      if (!cache.value.cachedColumnsByTable.has(cacheKey)) {
        cache.value.cachedColumnsByTable.set(cacheKey, cachedColumns);
        cache.value.loadedColumnsByTable.add(cacheKey.toLowerCase());
      }
      return cachedColumns;
    }
    const connectionId = props.connectionId;
    if (!connectionId || props.database == null) return [];
    const target = completionMetadataTarget(cacheTable, scope);
    if (!target) return [];
    const generation = completionCacheGeneration;
    const isCurrent = () => connectionId === props.connectionId && generation === completionCacheGeneration && !cache.value.invalidated.value;
    let columns = await listCompletionColumnsForEditor(connectionId, target.database, table.name, target.schema, target.catalog, reference, undefined, undefined, scope);
    if (!isCurrent()) return [];

    // A schema-aware connection can legitimately return an empty result when
    // the editor has no selected schema. Resolve the physical table from the
    // local/remote table cache and retry with its schema before reporting that
    // star expansion is unavailable. This is especially important for aliased
    // sources because the alias itself must never be sent as the table name.
    if (columns.length === 0 && !isOracleCompletionDatabase(props.databaseType) && !table.schema && !target.schema && !supportsDatabaseQualifierCompletion()) {
      const schemaCandidates: string[] = [];
      const seenSchemas = new Set<string>();
      const addSchema = (schema?: string | null) => {
        const normalized = schema?.trim();
        if (!normalized) return;
        const key = props.databaseType === "postgres" ? normalized : normalized.toLowerCase();
        if (seenSchemas.has(key)) return;
        seenSchemas.add(key);
        schemaCandidates.push(normalized);
      };

      if (props.databaseType === "sqlserver") {
        addSchema(metadataSchemaForConnection(connectionStore.getConfig(connectionId), target.database, undefined));
      }

      const localTables = props.databaseType === "postgres" ? [] : connectionStore.lookupLocalCompletionTables(connectionId, target.database, table.name, MAX_COMPLETION_TABLES, undefined, target.catalog);
      localTables.forEach((candidate) => {
        if (candidate.name.toLowerCase() === table.name.toLowerCase()) addSchema(candidate.schema);
      });
      if (schemaCandidates.length === 0 && !usesLocalOnlyCompletionMetadata()) {
        const remoteTables = await connectionStore.listCompletionTables(connectionId, target.database, table.name, MAX_COMPLETION_TABLES, undefined, false, undefined, target.catalog);
        if (!isCurrent()) return [];
        remoteTables.forEach((candidate) => {
          if (props.databaseType === "postgres" ? candidate.name === postgresCompletionTableName(cacheTable) : candidate.name.toLowerCase() === table.name.toLowerCase()) addSchema(candidate.schema);
        });
      }

      if (props.databaseType === "postgres" && schemaCandidates.length > 1) return [];
      for (const schema of schemaCandidates) {
        const schemaTarget = completionMetadataTarget({ ...table, schema, schemaQuoted: undefined }, scope);
        if (!schemaTarget) continue;
        const retryColumns = await listCompletionColumnsForEditor(connectionId, schemaTarget.database, table.name, schemaTarget.schema, schemaTarget.catalog, reference, undefined, undefined, scope);
        if (!isCurrent()) return [];
        if (retryColumns.length > 0) {
          columns = retryColumns;
          break;
        }
      }
    }
    // Do not memoize an empty response as a successful load. Empty results are
    // commonly caused by a temporarily unresolved schema; keeping that value
    // would prevent the next expansion attempt from retrying after metadata has
    // become available.
    if (columns.length > 0) {
      cache.value.cachedColumnsByTable.set(cacheKey, columns);
      cache.value.loadedColumnsByTable.add(cacheKey.toLowerCase());
    }
    return columns;
  }

  function isMissingTableMetadataError(error: unknown) {
    const message = String(error instanceof Error ? error.message : error).toLowerCase();
    return message.includes("42s02") || message.includes("1146") || message.includes("doesn't exist") || message.includes("does not exist") || message.includes("unknown table");
  }

  function completionForeignKeyTarget(table: SqlCompletionReferencedTable, scope: CompletionMetadataScope) {
    if (!isOracleCompletionDatabase(props.databaseType)) {
      const target = completionMetadataTarget(table, scope);
      return target ? { ...target, name: props.databaseType === "postgres" ? postgresCompletionTableName(table) : table.name } : null;
    }
    // Unlike column lookup through a synonym, the foreign-key API needs an explicit owner.
    const { name, schema } = oracleCompletionReference(table, scope.schema);
    return schema ? { database: scope.database, schema, name, catalog: props.catalog } : null;
  }

  async function ensureForeignKeysForTable(table: SqlCompletionReferencedTable, scope: CompletionMetadataScope, isCurrent: () => boolean) {
    if (isVirtualCompletionTableReference(table)) return;
    const cacheKey = completionCacheKey(table, scope);
    if (cache.value.cachedForeignKeysByTable.has(cacheKey) || !props.connectionId || props.database == null) return;
    const target = completionForeignKeyTarget(table, scope);
    if (!target) return;
    const generation = completionCacheGeneration;
    try {
      const foreignKeys = await connectionStore.listCompletionForeignKeys(props.connectionId, target.database, target.name, target.schema, target.catalog);
      if (!isCurrent() || generation !== completionCacheGeneration || cache.value.invalidated.value) return;
      cache.value.cachedForeignKeysByTable.set(cacheKey, foreignKeys);
    } catch (e) {
      if (!isCurrent()) return;
      console.warn(`[DBX] Failed to load foreign keys for ${cacheKey}:`, e);
    }
  }

  async function ensureForeignKeysForTables(tables: SqlCompletionReferencedTable[], scope: CompletionMetadataScope = { database: props.database ?? "", schema: props.schema }, isCurrentRequest: () => boolean = () => true) {
    const generation = completionCacheGeneration;
    const isCurrent = () => generation === completionCacheGeneration && !cache.value.invalidated.value && isCurrentRequest();
    const seen = new Set<string>();
    const uniqueTables = tables.filter((table) => {
      const key = completionCacheKey(table, scope);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    for (let index = 0; index < uniqueTables.length; index += COMPLETION_METADATA_CONCURRENCY) {
      if (!isCurrent()) return;
      await Promise.all(uniqueTables.slice(index, index + COMPLETION_METADATA_CONCURRENCY).map((table) => ensureForeignKeysForTable(table, scope, isCurrent)));
    }
  }

  function mergeCompletionTables(existing: SqlCompletionTable[], incoming: SqlCompletionTable[]): SqlCompletionTable[] {
    const merged = [...existing];
    const identity = (table: SqlCompletionTable) => (isOracleCompletionDatabase(props.databaseType) ? oracleCompletionTableIdentity(table) : completionTableIdentity(table, props.databaseType === "postgres", true));
    const indexes = new Map(existing.map((table, index) => [identity(table), index]));
    for (const table of incoming) {
      const key = identity(table);
      const index = indexes.get(key);
      if (index == null) {
        indexes.set(key, merged.length);
        merged.push(table);
      } else {
        const existing = merged[index];
        // Preserve the more specific tree type if an older metadata endpoint reports a materialized view as VIEW.
        merged[index] = {
          ...existing,
          ...table,
          type: mergeSqlObjectNavigationType(existing.type, table.type),
        };
      }
    }
    return merged;
  }

  function withCompletionLatencyBudget<T>(remote: Promise<T>, local: T): Promise<T> {
    return Promise.race([remote, new Promise<T>((resolve) => setTimeout(() => resolve(local), COMPLETION_REMOTE_LATENCY_BUDGET_MS))]);
  }

  /**
   * Warm the active database's table index after a tab/database switch so the
   * first keystroke can use local metadata instead of waiting for a cold remote
   * query. Best effort: a failed prefetch must never affect editing.
   *
   * When the tab has a database, the listing is scoped to the tab schema
   * (props.schema) instead of being left undefined: schema-aware backends then
   * query `schema = tab` directly, so the results are indexed under the schema
   * scope that `lookupLocalCompletionTables` reads for this tab. An unscoped
   * listing only covers search_path-visible relations (Postgres) or the whole
   * database, which leaves tabs pinned to a schema outside the search path
   * with a permanently cold local index. Root-schema editors (Dameng) keep the
   * unscoped listing and resolve the schema through `currentSchema` (#15630).
   */
  async function prefetchCompletionTables(): Promise<void> {
    if (!props.connectionId || props.database == null || usesLocalOnlyCompletionMetadata()) return;
    const owner = cache.value;
    if (owner.prefetch) return owner.prefetch;
    if (owner.warmed && owner.cachedTables.length) return;
    const { connectionId, database, schema, catalog } = props;
    const requestRevision = connectionStore.completionCacheRevision(connectionId, database);
    const oracle = isOracleCompletionDatabase(props.databaseType);
    const oracleContext = oracle ? oracleSchemaContextKey() : undefined;
    const live = () => owner.users > 0 && !owner.invalidated.value && requestRevision === connectionStore.completionCacheRevision(connectionId, database) && (!oracle || (owner === cache.value && oracleContext === oracleSchemaContextKey()));
    const load = async () => {
      void connectionStore.refreshCompletionSchemas(connectionId, database).catch(() => {});
      const currentSchema = oracle ? await resolveOracleCompletionSchema() : schema;
      if (!live() || (oracle && !currentSchema)) return;
      const persistedPromise = typeof connectionStore.loadPersistedCompletionTables === "function" ? connectionStore.loadPersistedCompletionTables(connectionId, database, currentSchema, catalog).catch(() => null) : Promise.resolve(null);
      const tablesPromise = connectionStore.listCompletionTables(connectionId, database, "", COMPLETION_TABLE_PREFETCH_LIMIT, database && !oracle ? schema : undefined, false, currentSchema, catalog, { activateConnection: false }).catch(() => [] as SqlCompletionTable[]);
      const persisted = await persistedPromise;
      if (!live()) return;
      if (persisted?.tables.length) {
        const scopedTables = persisted.tables.map((table) => ({ ...table, catalog: table.catalog ?? catalog, database: table.database ?? database }));
        owner.cachedTables = mergeCompletionTables(owner.cachedTables, scopedTables);
      }
      const tables = await tablesPromise;
      if (!live() || !tables.length) return;
      owner.warmed = true;
      const scopedTables = tables.map((table) => ({ ...table, catalog: table.catalog ?? catalog, database: table.database ?? database }));
      owner.cachedTables = mergeCompletionTables(owner.cachedTables, scopedTables);
      if (typeof connectionStore.savePersistedCompletionTables === "function") connectionStore.savePersistedCompletionTables(connectionId, database, currentSchema, catalog, scopedTables, tables.length < COMPLETION_TABLE_PREFETCH_LIMIT);
    };
    owner.prefetch = load()
      .catch(() => {})
      .finally(() => {
        owner.prefetch = undefined;
      });
    return owner.prefetch;
  }

  function listCompletionTablesWithLatencyBudget(
    connectionId: string,
    database: string,
    filter: string,
    limit: number,
    schema?: string,
    globalSearch = false,
    catalog = props.catalog,
    currentSchema = props.schema,
    oracleScope?: OracleCompletionTableScope,
    allowLocalFallback = true,
    onRemote?: CompletionRemoteObserver,
  ): Promise<SqlCompletionTable[]> {
    const generation = completionCacheGeneration;
    cache.value.trackDatabase(database);
    const contextKey = oracleSchemaContextKey();
    const scoped = (tables: SqlCompletionTable[]) => (oracleScope ? oracleCompletionTablesForScope(tables, oracleScope) : tables);
    const localTables = oracleScope ? connectionStore.lookupLocalCompletionTables(connectionId, database, filter, limit, schema, catalog, oracleScope) : connectionStore.lookupLocalCompletionTables(connectionId, database, filter, limit, globalSearch ? undefined : schema, catalog);
    const local = scoped(localTables).map((table) => ({ ...table, catalog: table.catalog ?? catalog, database: table.database ?? database }));
    const request =
      oracleScope || onRemote
        ? connectionStore.listCompletionTables(connectionId, database, filter, limit, schema, globalSearch, currentSchema, catalog, { oracleScope, onRemote })
        : connectionStore.listCompletionTables(connectionId, database, filter, limit, schema, globalSearch, currentSchema, catalog);
    const remote = request
      .then((tables) => {
        // A database/schema switch clears the cache while this request is still in
        // flight; never merge the old result into the new scope.
        if (generation !== completionCacheGeneration || cache.value.invalidated.value || (oracleScope && contextKey !== oracleSchemaContextKey())) return [];
        const scopedTables = scoped(tables).map((table) => ({ ...table, catalog: table.catalog ?? catalog, database: table.database ?? database }));
        cache.value.cachedTables = mergeCompletionTables(cache.value.cachedTables, scopedTables);
        return scopedTables;
      })
      .catch((error) => {
        if (!oracleScope) throw error;
        return contextKey === oracleSchemaContextKey() ? local : [];
      });
    if (!allowLocalFallback || local.length === 0) return remote;
    return withCompletionLatencyBudget(remote, local).then((tables) => (oracleScope && contextKey !== oracleSchemaContextKey() ? [] : tables));
  }

  function mergeCompletionObjects(existing: SqlCompletionObject[], incoming: SqlCompletionObject[]) {
    const merged = [...existing];
    const indexes = new Map(existing.map((object, index) => [completionObjectIdentityKey(object), index]));
    for (const object of incoming) {
      const key = completionObjectIdentityKey(object);
      const index = indexes.get(key);
      if (index == null) {
        indexes.set(key, merged.length);
        merged.push(object);
      } else {
        merged[index] = { ...merged[index], ...object };
      }
    }
    return merged;
  }

  function completionObjectScopeKey(scope: CompletionMetadataScope): string {
    cache.value.trackDatabase(scope.database);
    return JSON.stringify([scope.database, scope.schema]);
  }

  function completionObjectsForScope(scope: CompletionMetadataScope): SqlCompletionObject[] {
    return cache.value.cachedCompletionObjectsByScope.get(completionObjectScopeKey(scope)) ?? [];
  }

  function completionObjectIdentityKey(object: SqlCompletionObject): string {
    const key = JSON.stringify([object.type, object.schema, object.name, object.parentName, object.routineId ?? object.signature?.trim()]);
    return props.databaseType === "oceanbase-oracle" ? key : key.toLowerCase();
  }

  function completionObjectsDiffer(existing: SqlCompletionObject[], incoming: SqlCompletionObject[]): boolean {
    if (existing.length !== incoming.length) return true;
    return existing.some((object, index) => {
      const other = incoming[index];
      return (
        !other ||
        object.name !== other.name ||
        object.schema !== other.schema ||
        object.type !== other.type ||
        object.parentSchema !== other.parentSchema ||
        object.parentName !== other.parentName ||
        object.dataType !== other.dataType ||
        object.signature !== other.signature ||
        object.comment !== other.comment ||
        object.applyName !== other.applyName ||
        object.boost !== other.boost
      );
    });
  }

  function refreshCompletionCache() {
    completionCacheGeneration++;
    cancelEditorSqlCompletionAnalysis();
    pendingInsertValueHintColumnLoads.clear();
    lease.release();
    lease = acquireCache();
    cache.value = lease.cache;
  }

  return {
    resolveOracleCompletionSchema,
    sqlCompletionDialectOptions,
    getEditorSqlCompletionContext,
    getEditorSqlCompletionAnalysis,
    cancelEditorSqlCompletionAnalysis,
    disposeCompletionAnalysis: completionAnalysisWorker.dispose,
    ensureColumnsForTable,
    get cachedColumnsByTable() {
      return cache.value.cachedColumnsByTable;
    },
    completionCacheKey,
    getCachedColumnsForTable,
    getEditorSemanticModel,
    completionMetadataTarget,
    mergeCompletionTables,
    usesLocalOnlyCompletionMetadata,
    supportsDatabaseSchemaQualifierCompletion,
    supportsDatabaseQualifierCompletion,
    completionObjectsForScope,
    usesOracleSessionCompletionColumns,
    completionQualifiedTableTarget,
    completionTablesMatch,
    lookupCachedPrefixColumns,
    completionColumnRequestContext,
    isVirtualCompletionTableReference,
    get cachedForeignKeysByTable() {
      return cache.value.cachedForeignKeysByTable;
    },
    completionForeignKeyTarget,
    usesOnDemandOnlyCompletionColumns,
    ensureForeignKeysForTables,
    mergeCompletionObjects,
    completionObjectsDiffer,
    get cachedCompletionObjectsByScope() {
      return cache.value.cachedCompletionObjectsByScope;
    },
    completionObjectScopeKey,
    refreshCompletionColumnsForEditor,
    get loadedColumnsByTable() {
      return cache.value.loadedColumnsByTable;
    },
    findExactSemanticDiagnosticTable,
    isMissingTableMetadataError,
    listCompletionColumnsForEditor,
    listCompletionTablesWithLatencyBudget,
    prefetchCompletionTables,
    allowsOnDemandQualifiedTableCompletion,
    completionPrefixCacheKey,
    cachePrefixColumns,
    getInsertValueHintTableColumns,
    requestInsertValueHintTableColumns,
    refreshCompletionCache,
    get invalidated() {
      return cache.value.invalidated.value;
    },
    get generation() {
      return completionCacheGeneration;
    },
    get cachedTables() {
      return cache.value.cachedTables;
    },
    set cachedTables(tables: SqlCompletionTable[]) {
      cache.value.cachedTables = tables;
    },
  };
}
