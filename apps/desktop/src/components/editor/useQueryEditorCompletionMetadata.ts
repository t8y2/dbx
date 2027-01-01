import type { EditorState, Text } from "@codemirror/state";
import type { CompletionMetadataScope } from "./queryEditorTypes";
import { insertValueHintColumnNames } from "@/lib/sql/insertValueHintColumns";
import { COMPLETION_METADATA_CONCURRENCY } from "@/stores/connectionStore";
import { getSqlCompletionContext, oceanBaseCompletionCacheKey, oracleCompletionCacheKey, postgresCompletionCacheKey, postgresCompletionSchema, postgresCompletionTableName } from "@/lib/sql/sqlCompletion";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import type { SqlSemanticModel } from "@/lib/sql/semantic/types";
import type { SqlCompletionAnalysisResult } from "@/lib/sql/sqlCompletionAnalysis";
import { createSqlCompletionAnalysisWorker } from "@/lib/sql/sqlCompletionAnalysisWorker";
import { isOracleCompletionDatabase, usesOracleSessionCompletionColumns as shouldUseOracleSessionCompletionColumns } from "@/lib/sql/oracleCompletionSession";
import { mergeSqlObjectNavigationType } from "@/lib/sql/sqlNavigation";
import { requestInsertValueHintsRefresh, supportsInsertValueHints } from "@/lib/editor/codemirrorInsertValueHints";
import { isDorisFamilyCatalogCapable, isSchemaAware, isSingleDatabase, normalizeDorisExternalCatalogName, supportsDatabaseSchemaQualifier } from "@/lib/database/databaseFeatureSupport";
import { metadataSchemaForConnection } from "@/lib/database/jdbcDialect";
import { usesLocalOnlyEditorCompletionMetadata, usesOnDemandOnlyEditorColumnMetadata } from "@/lib/metadata/completionMetadataPolicy";
import { completionTableIdentity } from "@/lib/metadata/completionTreeIndex";
import { supportsSchemaIntrospection } from "@/lib/metadata/schemaIntrospection";
import { COMPLETION_TABLE_PREFETCH_LIMIT } from "@/lib/metadata/completionCachePersistence";
import * as api from "@/lib/backend/api";
import { isSqlVirtualTableReference } from "@/lib/sql/semantic/diagnostics";
import type { SqlCompletionColumn, SqlCompletionObject, SqlCompletionReferencedTable, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { DatabaseType, SqlTableReference } from "@/types/database";
import { getCurrentScope, onScopeDispose, shallowRef, type ShallowRef } from "vue";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import type { EditorView } from "@codemirror/view";
import type { useConnectionStore } from "@/stores/connectionStore";
import type { QueryEditorProps } from "./queryEditorTypes";

const insertColumnNames = new WeakMap<SqlCompletionColumn[], string[]>();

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

  function completionColumnRequestContext(reference?: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted">) {
    return {
      clientSessionId: props.clientSessionId,
      version: props.completionContextVersion,
      tableQuoted: reference?.nameQuoted,
      schemaQuoted: reference?.schemaQuoted,
      ...(props.databaseType === "oceanbase-oracle" ? { currentSchema: props.schema } : {}),
    };
  }

  function introspectionIndex(schema?: string, quoted?: boolean) {
    if (!supportsSchemaIntrospection(props.databaseType) || !props.connectionId || props.database == null) return;
    // ALTER SESSION can change the resolution of unqualified references in just this tab.
    if (props.databaseType === "oracle" && !schema && props.completionContextVersion) return;
    return connectionStore.schemaIntrospection?.lookup(props.connectionId, props.database, schema, quoted);
  }

  function introspectedColumns(database: string, table: string, schema?: string, reference?: { nameQuoted?: boolean; schemaQuoted?: boolean }) {
    const index = introspectionIndex(props.databaseType === "mysql" ? database : schema, reference?.schemaQuoted);
    if (!index) return;
    if (reference?.nameQuoted || props.databaseType === "mysql") return index.columns.get(table);
    return index.columns.get(props.databaseType === "postgres" ? table.toLowerCase() : table.toUpperCase());
  }

  async function listCompletionColumnsForEditor(connectionId: string, database: string, table: string, schema?: string, catalog: string | null = props.catalog ?? null, reference?: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted">, prefix?: string) {
    cache.value.trackDatabase(database);
    const local = introspectedColumns(database, table, schema, reference);
    if (local) return local;
    const requestedVersion = props.completionContextVersion;
    const sessionScoped = usesOracleSessionCompletionColumns(schema);
    const context = completionColumnRequestContext(reference);
    const effectiveCatalog = catalog || undefined;
    let columns: SqlCompletionColumn[];
    if (prefix && prefix.length >= 2 && (props.databaseType === "postgres" || props.databaseType === "mysql")) {
      try {
        columns = await connectionStore.listCompletionColumnsByPrefix(connectionId, database, table, schema, prefix, effectiveCatalog, context);
      } catch {
        columns = await connectionStore.listCompletionColumns(connectionId, database, table, schema, context, effectiveCatalog);
      }
    } else {
      columns = await connectionStore.listCompletionColumns(connectionId, database, table, schema, context, effectiveCatalog);
    }
    if (sessionScoped && requestedVersion !== props.completionContextVersion) throw new Error("Stale Oracle completion context");
    return columns;
  }

  async function refreshCompletionColumnsForEditor(connectionId: string, database: string, table: string, schema?: string, catalog: string | null = props.catalog ?? null, reference?: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted">) {
    cache.value.trackDatabase(database);
    const local = introspectedColumns(database, table, schema, reference);
    if (local) return local;
    const requestedVersion = props.completionContextVersion;
    const sessionScoped = usesOracleSessionCompletionColumns(schema);
    const columns = await connectionStore.refreshCompletionColumns(connectionId, database, table, schema, completionColumnRequestContext(reference), catalog || undefined);
    if (sessionScoped && requestedVersion !== props.completionContextVersion) throw new Error("Stale Oracle completion context");
    return columns;
  }

  function completionCacheKey(table: { name: string; catalog?: string | null; database?: string | null; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean }, scope?: CompletionMetadataScope, resolvedTarget?: ReturnType<typeof completionMetadataTarget>) {
    if (props.databaseType === "postgres") return postgresCompletionCacheKey(table, scope?.schema ?? props.schema);
    if (props.databaseType === "oracle") return oracleCompletionCacheKey(table, scope?.schema ?? props.schema);
    if (props.databaseType === "oceanbase-oracle") return oceanBaseCompletionCacheKey(table, scope?.schema ?? props.schema);
    if (supportsCatalogDatabaseQualifierCompletion()) {
      const target = resolvedTarget ?? completionMetadataTarget(table, scope);
      if (target) {
        // 旧引用把目录和库分别放在 database、schema，新引用使用 catalog、database。
        // 无限定名称由编辑器的目录和数据库作用域隔离，跨目录引用必须带上实际目标。
        if (table.catalog !== undefined || (table.database && table.schema)) {
          const explicitCatalog = table.catalog !== undefined ? table.catalog : table.database;
          const catalog = target.catalog ?? explicitCatalog?.trim() ?? "internal";
          return `${catalog.toLowerCase()}.${target.database}.${table.name}`;
        }
        return table.database || table.schema || target.database !== props.database ? `${target.database}.${table.name}` : table.name;
      }
    }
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
    target = completionMetadataTarget(table, scope),
    exactKey = completionCacheKey(table, scope, target),
  ): SqlCompletionColumn[] | undefined {
    const local = target && introspectedColumns(target.database, table.name, target.schema, table);
    if (local) return local;
    const exact = cache.value.cachedColumnsByTable.get(exactKey);
    if (exact) return exact;
    // Background revalidation writes into the connection store's completion
    // index. Use it when this editor tab has no local array yet, so another
    // tab's refresh can seed this one without an extra round trip.
    if (props.connectionId && props.database != null) {
      if (target && !usesOracleSessionCompletionColumns(target.schema) && !(props.databaseType === "oceanbase-oracle" && !table.schema)) {
        const indexed = connectionStore.lookupLocalCompletionColumns(props.connectionId, target.database, table.name, target.schema, target.catalog, completionColumnRequestContext(table));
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
    if (table.database && !supportsCatalogDatabaseQualifierCompletion()) {
      return table.schema ? `${table.database}.${table.schema}.${table.name}` : `${table.database}.${table.name}`;
    }
    return completionCacheKey(table);
  }

  function insertHintMetadataTarget(table: { name: string; schema?: string | null; database?: string | null }): { database: string; schema?: string; catalog?: string } | null {
    if (props.database == null) return null;
    if (table.database && !supportsCatalogDatabaseQualifierCompletion()) {
      return { database: table.database, schema: table.schema ?? undefined, catalog: props.catalog };
    }
    return completionMetadataTarget(table);
  }

  function getInsertValueHintTableColumns(table: string, schema?: string, database?: string): string[] | undefined {
    const cacheKey = insertHintCacheKey({ name: table, schema, database });
    if (props.databaseType === "sqlserver") return cache.value.cachedInsertValueHintColumnsByTable.get(cacheKey);
    const cached = cache.value.cachedColumnsByTable.get(cacheKey);
    if (!cached) return undefined;
    let names = insertColumnNames.get(cached);
    if (!names) {
      names = cached.map((column) => column.name);
      insertColumnNames.set(cached, names);
    }
    return names;
  }

  function requestInsertValueHintTableColumns(table: string, schema?: string, database?: string) {
    if (!props.connectionId || props.database == null) return;
    if (!supportsInsertValueHints(props.databaseType) || connectionStore.isConnectionClosedByUser(props.connectionId)) return;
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
          const columns = await listCompletionColumnsForEditor(connectionId, target.database, table, target.schema, target.catalog ?? null);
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

  function supportsCatalogDatabaseQualifierCompletion(): boolean {
    const config = props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined;
    return isDorisFamilyCatalogCapable(props.databaseType, config?.driver_profile);
  }

  function normalizeCatalogForCompletion(catalog?: string | null): string | undefined {
    if (!catalog) return undefined;
    const knownCatalogs = props.connectionId ? connectionStore.lookupLocalCompletionCatalogs?.(props.connectionId) : undefined;
    return normalizeDorisExternalCatalogName(catalog, knownCatalogs);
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
    const selectedSchema = props.databaseType === "oceanbase-oracle" ? table.schema : props.databaseType === "postgres" ? postgresCompletionSchema(table, scope?.schema ?? props.schema) : (table.schema ?? scope?.schema ?? props.schema);
    const effectiveSchema = selectedSchema ?? (props.databaseType === "sqlserver" ? metadataSchemaForConnection(connectionStore.getConfig(props.connectionId ?? ""), currentDatabase, undefined) : undefined);
    if (supportsCatalogDatabaseQualifierCompletion()) {
      let database = table.database || effectiveSchema || currentDatabase;
      let catalog = table.catalog !== undefined ? table.catalog : props.catalog;
      if (table.catalog === undefined && table.database && table.schema) {
        database = table.schema;
        catalog = table.database;
      }
      cache.value.trackDatabase(database);
      return { database, catalog: normalizeCatalogForCompletion(catalog) };
    }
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
    const database = (supportsDatabaseSchemaQualifierCompletion() || supportsCatalogDatabaseQualifierCompletion()) && parts.length >= 3 ? parts[parts.length - 3] : undefined;
    const quoted = completionContext.qualifierQuoted;
    const nameQuoted = quoted ? !!quoted[parts.length - 1] : undefined;
    const schemaQuoted = quoted ? !!quoted[parts.length - 2] : undefined;
    return { name, database, schema, ...(nameQuoted !== undefined ? { nameQuoted } : {}), ...(schemaQuoted !== undefined ? { schemaQuoted } : {}) };
  }

  function completionTablesMatch(
    left: { name: string; nameQuoted?: boolean; catalog?: string | null; database?: string | null; schema?: string | null; schemaQuoted?: boolean },
    right: { name: string; nameQuoted?: boolean; catalog?: string | null; database?: string | null; schema?: string | null; schemaQuoted?: boolean },
  ) {
    if (props.databaseType === "postgres" ? postgresCompletionTableName(left) !== postgresCompletionTableName(right) : left.name.toLowerCase() !== right.name.toLowerCase()) return false;
    if (left.catalog && right.catalog && left.catalog.toLowerCase() !== right.catalog.toLowerCase()) return false;
    if (left.database && right.database && left.database.toLowerCase() !== right.database.toLowerCase()) return false;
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
    const indexed = introspectionIndex(props.databaseType === "mysql" ? target.database : target.schema)?.tables.find((item) => item.name === table.name);
    if (indexed) return indexed;
    const localMatches = connectionStore.lookupLocalCompletionTables(props.connectionId, target.database, table.name, MAX_COMPLETION_TABLES, target.schema, target.catalog);
    const matchTarget = supportsCatalogDatabaseQualifierCompletion() ? { name: table.name, catalog: target.catalog, database: target.database } : table;
    // Native Oracle diagnostic references have already been folded using their SQL quote flags.
    const matchesReference = (item: SqlCompletionTable) => (props.databaseType === "oracle" ? item.name === table.name && (!target.schema || item.schema === target.schema) : completionTablesMatch(item, matchTarget));
    const localExact = props.databaseType === "postgres" && !target.schema ? undefined : localMatches.find(matchesReference);
    if (localExact) {
      cache.value.cachedTables = mergeCompletionTables(cache.value.cachedTables, [localExact]);
      return localExact;
    }

    const generation = completionCacheGeneration;
    const remoteMatches = await connectionStore.listCompletionTables(props.connectionId, target.database, table.name, MAX_COMPLETION_TABLES, target.schema, false, scope?.schema ?? props.schema, target.catalog, {
      verifySchemaMetadata: !!target.schema,
      // Only a complete search_path lookup can establish absence.
      ...(props.databaseType === "postgres" && !target.schema ? { requireComplete: true } : {}),
    });
    if (generation !== completionCacheGeneration || cache.value.invalidated.value) throw new Error("Stale diagnostic table lookup");
    cache.value.cachedTables = mergeCompletionTables(cache.value.cachedTables, remoteMatches);
    return remoteMatches.find(matchesReference) ?? null;
  }

  async function ensureColumnsForTable(
    table: { name: string; catalog?: string | null; database?: string | null; schema?: string | null; nameQuoted?: boolean; schemaQuoted?: boolean },
    reference: Pick<SqlCompletionReferencedTable, "nameQuoted" | "schemaQuoted"> = table,
    scope?: CompletionMetadataScope,
  ): Promise<SqlCompletionColumn[]> {
    if (isVirtualCompletionTableReference(table)) return [];
    const cacheTable = { ...table, ...reference };
    if (!props.connectionId || props.database == null) return [];
    const target = completionMetadataTarget(cacheTable, scope);
    if (!target) return [];
    const cacheKey = completionCacheKey(cacheTable, scope, target);
    const cachedColumns = getCachedColumnsForTable(cacheTable, scope, target, cacheKey);
    if (cachedColumns && cachedColumns.length > 0) {
      // Diagnostics read the exact cache key, so share columns found
      // through a case-insensitive hit under that key instead of only reporting a hit.
      if (!cache.value.cachedColumnsByTable.has(cacheKey)) {
        cache.value.cachedColumnsByTable.set(cacheKey, cachedColumns);
        cache.value.loadedColumnsByTable.add(cacheKey.toLowerCase());
      }
      return cachedColumns;
    }
    const generation = completionCacheGeneration;
    let columns = await listCompletionColumnsForEditor(props.connectionId, target.database, table.name, target.schema, target.catalog ?? null, reference);
    if (generation !== completionCacheGeneration || cache.value.invalidated.value) return [];

    // A schema-aware connection can legitimately return an empty result when
    // the editor has no selected schema. Resolve the physical table from the
    // local/remote table cache and retry with its schema before reporting that
    // star expansion is unavailable. This is especially important for aliased
    // sources because the alias itself must never be sent as the table name.
    if (columns.length === 0 && props.databaseType !== "oceanbase-oracle" && !table.schema && !target.schema && !supportsDatabaseQualifierCompletion()) {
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
        addSchema(metadataSchemaForConnection(connectionStore.getConfig(props.connectionId), target.database, undefined));
      }

      const localTables = props.databaseType === "postgres" ? [] : connectionStore.lookupLocalCompletionTables(props.connectionId, target.database, table.name, MAX_COMPLETION_TABLES, undefined, target.catalog);
      localTables.forEach((candidate) => {
        if (candidate.name.toLowerCase() === table.name.toLowerCase()) addSchema(candidate.schema);
      });
      if (schemaCandidates.length === 0 && !usesLocalOnlyCompletionMetadata()) {
        const remoteTables = await connectionStore.listCompletionTables(props.connectionId, target.database, table.name, MAX_COMPLETION_TABLES, undefined, false, undefined, target.catalog);
        if (generation !== completionCacheGeneration || cache.value.invalidated.value) return [];
        remoteTables.forEach((candidate) => {
          if (props.databaseType === "postgres" ? candidate.name === postgresCompletionTableName(cacheTable) : candidate.name.toLowerCase() === table.name.toLowerCase()) addSchema(candidate.schema);
        });
      }

      if (props.databaseType === "postgres" && schemaCandidates.length > 1) return [];
      for (const schema of schemaCandidates) {
        const schemaTarget = completionMetadataTarget({ ...table, schema, schemaQuoted: undefined }, scope);
        if (!schemaTarget) continue;
        const retryColumns = await listCompletionColumnsForEditor(props.connectionId, schemaTarget.database, table.name, schemaTarget.schema, schemaTarget.catalog ?? null, reference);
        if (generation !== completionCacheGeneration || cache.value.invalidated.value) return [];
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

  async function ensureForeignKeysForTable(table: { name: string; nameQuoted?: boolean; schemaQuoted?: boolean; database?: string | null; schema?: string | null }) {
    if (isVirtualCompletionTableReference(table)) return;
    const cacheKey = completionCacheKey(table);
    if (cache.value.cachedForeignKeysByTable.has(cacheKey) || !props.connectionId || props.database == null) return;
    const target = completionMetadataTarget(table);
    if (!target) return;
    const generation = completionCacheGeneration;
    try {
      const name = props.databaseType === "postgres" ? postgresCompletionTableName(table) : table.name;
      const foreignKeys = await connectionStore.listCompletionForeignKeys(props.connectionId, target.database, name, target.schema, target.catalog);
      if (generation === completionCacheGeneration && !cache.value.invalidated.value) cache.value.cachedForeignKeysByTable.set(cacheKey, foreignKeys);
    } catch (e) {
      console.warn(`[DBX] Failed to load foreign keys for ${cacheKey}:`, e);
    }
  }

  async function ensureForeignKeysForTables(tables: Array<{ name: string; nameQuoted?: boolean; schemaQuoted?: boolean; database?: string | null; schema?: string | null }>) {
    const seen = new Set<string>();
    const uniqueTables = tables.filter((table) => {
      const key = completionCacheKey(table);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const generation = completionCacheGeneration;
    for (let index = 0; index < uniqueTables.length; index += COMPLETION_METADATA_CONCURRENCY) {
      if (generation !== completionCacheGeneration || cache.value.invalidated.value) return;
      await Promise.all(uniqueTables.slice(index, index + COMPLETION_METADATA_CONCURRENCY).map((table) => ensureForeignKeysForTable(table)));
    }
  }

  function mergeCompletionTables(existing: SqlCompletionTable[], incoming: SqlCompletionTable[]): SqlCompletionTable[] {
    const merged = [...existing];
    const exactNames = props.databaseType === "postgres" || isOracleCompletionDatabase(props.databaseType);
    const identity = (table: SqlCompletionTable) => completionTableIdentity(table, exactNames, true);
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
    if (!props.connectionId || props.database == null || usesLocalOnlyCompletionMetadata() || connectionStore.isConnectionClosedByUser(props.connectionId)) return;
    const owner = cache.value;
    if (supportsSchemaIntrospection(props.databaseType) && connectionStore.schemaIntrospection) {
      const { connectionId, database } = props;
      if (!connectionStore.connectedIds.has(connectionId)) {
        if (props.databaseType === "oracle") return;
        try {
          await connectionStore.ensureConnected(connectionId, { activate: false });
        } catch {
          return;
        }
      }
      if (owner === cache.value && !connectionStore.isConnectionClosedByUser(connectionId)) return connectionStore.schemaIntrospection.warm(connectionId, database);
      return;
    }
    if (owner.prefetch) return owner.prefetch;
    if (owner.warmed && owner.cachedTables.length) return;
    const { connectionId, database, schema, catalog } = props;
    const requestRevision = connectionStore.completionCacheRevision(connectionId, database);
    const live = () => owner.users > 0 && !owner.invalidated.value && requestRevision === connectionStore.completionCacheRevision(connectionId, database);
    const load = async () => {
      void connectionStore.refreshCompletionSchemas(connectionId, database).catch(() => {});
      const persistedPromise = typeof connectionStore.loadPersistedCompletionTables === "function" ? connectionStore.loadPersistedCompletionTables(connectionId, database, schema, catalog).catch(() => null) : Promise.resolve(null);
      const tablesPromise = connectionStore.listCompletionTables(connectionId, database, "", COMPLETION_TABLE_PREFETCH_LIMIT, database ? schema : undefined, false, schema, catalog, { activateConnection: false }).catch(() => [] as SqlCompletionTable[]);
      // A slow local snapshot must not hold back fresh names from the server.
      // A snapshot arriving after successful prefetch must not overwrite them.
      const hydrate = persistedPromise
        .then((persisted) => {
          if (!live() || owner.warmed || !persisted?.tables.length) return;
          const scopedTables = persisted.tables.map((table) => ({ ...table, catalog: table.catalog ?? catalog, database: table.database ?? database }));
          owner.cachedTables = mergeCompletionTables(owner.cachedTables, scopedTables);
        })
        .catch(() => {});
      const tables = await tablesPromise;
      if (!live() || !tables.length) return hydrate;
      owner.warmed = true;
      const scopedTables = tables.map((table) => ({ ...table, catalog: table.catalog ?? catalog, database: table.database ?? database }));
      owner.cachedTables = mergeCompletionTables(owner.cachedTables, scopedTables);
      if (typeof connectionStore.savePersistedCompletionTables === "function") connectionStore.savePersistedCompletionTables(connectionId, database, schema, catalog, scopedTables, tables.length < COMPLETION_TABLE_PREFETCH_LIMIT);
    };
    owner.prefetch = load()
      .catch(() => {})
      .finally(() => {
        owner.prefetch = undefined;
      });
    return owner.prefetch;
  }

  function listCompletionTablesWithLatencyBudget(connectionId: string, database: string, filter: string, limit: number, schema?: string, globalSearch = false, catalog: string | null = props.catalog ?? null, currentSchema = props.schema, allowLocalFallback = true): Promise<SqlCompletionTable[]> {
    const generation = completionCacheGeneration;
    const effectiveCatalog = catalog || undefined;
    cache.value.trackDatabase(database);
    const remote = connectionStore.listCompletionTables(connectionId, database, filter, limit, schema, globalSearch, currentSchema, effectiveCatalog).then((tables) => {
      // A database/schema switch clears the cache while this request is still in
      // flight; never merge the old result into the new scope.
      if (generation !== completionCacheGeneration || cache.value.invalidated.value) return [];
      const scopedTables = tables.map((table) => ({ ...table, catalog: table.catalog ?? effectiveCatalog, database: table.database ?? database }));
      cache.value.cachedTables = mergeCompletionTables(cache.value.cachedTables, scopedTables);
      return scopedTables;
    });
    // The local index can return fuzzy rows which the editor cannot display in
    // the current context. Wait for remote data if there was no local result.
    if (!allowLocalFallback) return remote;
    const local = connectionStore.lookupLocalCompletionTables(connectionId, database, filter, limit, globalSearch ? undefined : schema, effectiveCatalog).map((table) => ({ ...table, catalog: table.catalog ?? effectiveCatalog, database: table.database ?? database }));
    return local.length === 0 ? remote : withCompletionLatencyBudget(remote, local);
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
    supportsCatalogDatabaseQualifierCompletion,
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
    introspectionIndex,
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
