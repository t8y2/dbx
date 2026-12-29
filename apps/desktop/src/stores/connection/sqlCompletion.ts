import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { getCachedTableColumns } from "@/lib/metadata/tableMetadataCache";
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { containsHan, orderedSubsequenceSpan, pinyinFirstLetters } from "@/lib/common/pinyin";
import { ref, toRaw, type Ref } from "vue";
import type {
  ColumnInfo,
  CompletionAssistantCandidate,
  CompletionAssistantMatchMode,
  CompletionAssistantObjectKind,
  CompletionAssistantRequest,
  CompletionAssistantResponse,
  ConnectionConfig,
  DatabaseType,
  SchemaInfo,
  SqlServerCompletionContext,
  ForeignKeyInfo,
  ObjectInfo,
  TableInfo,
  TreeNode,
} from "@/types/database";
import type { SqlCompletionColumn, SqlCompletionForeignKey, SqlCompletionObject, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { usesOracleCurrentSchemaCompletion, isOracleCompletionDatabase, type OracleCompletionTableScope, oracleCompletionTablesForScope, oracleCompletionTableIdentity } from "@/lib/sql/oracleCompletionSession";
import { mergeSqlObjectNavigationType, sqlObjectNavigationTypeFromTableType } from "@/lib/sql/sqlNavigation";
import * as api from "@/lib/backend/api";
import { invalidateSchemaOptionsCache } from "@/lib/database/schemaOptionsCache";
import { connectionDatabaseMetadataSchema, connectionUsesConnectionRootSchemaMode, connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection, objectListSchemaForConnection } from "@/lib/database/jdbcDialect";
import { sortSidebarNames } from "@/lib/database/databaseTree";
import { filterDatabaseNamesForConnection, connectionUsesVisibleSchemaFilter, filterSchemaNamesForConnection } from "@/lib/database/visibleDatabases";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { formatMetadataColumnTypeLabel } from "@/lib/dataGrid/dataGridColumnType";
import { mergeRedisCommandDocumentation, parseRedisCommandCatalog, parseRedisCommandDocumentation, type RedisCommandDocumentation } from "@/lib/redis/redisCommandDocs";
import { formatMongoIndexKeyPattern, inferMongoCompletionFields, type MongoCompletionField, type MongoCompletionIndex } from "@/lib/mongo/mongoCompletion";
import type { SoqlCompletionField, SoqlCompletionObject } from "@/lib/soql/soqlCompletion";
import type { SalesforceCurrentUser } from "@/types/salesforce";
import { flattenElasticsearchMappingFields, type ElasticsearchCompletionField } from "@/lib/elasticsearch/elasticsearchCompletion";
import { completionSchemasFromTree, completionTableIdentity, completionTablesFromTree } from "@/lib/metadata/completionTreeIndex";
import { REDIS_SCAN_PAGE_SIZE_DEFAULT } from "@/lib/redis/redisKeyPattern";
import type { MetadataCacheInvalidation } from "@/lib/metadata/metadataResultCache";
import { MetadataTaskLimiter } from "@/lib/metadata/metadataTaskLimiter";
import {
  COMPLETION_COLUMNS_PERSIST_MAX,
  COMPLETION_MONGO_COLLECTIONS_PERSIST_MAX,
  COMPLETION_TABLE_PERSIST_MAX,
  completionCachePrefixForConnection,
  completionCachePrefixForDatabase,
  completionColumnsCacheKey,
  completionColumnsCacheKeyPrefix,
  completionTablesCacheKey,
  decodeCompletionColumnsCache,
  decodeCompletionTablesCache,
  decodeMongoCompletionCollectionsCache,
  decodeMongoCompletionFieldsCache,
  decodeMongoCompletionIndexesCache,
  encodeCompletionColumnsCache,
  encodeCompletionTablesCache,
  encodeMongoCompletionCollectionsCache,
  encodeMongoCompletionFieldsCache,
  encodeMongoCompletionIndexesCache,
  mongoCompletionCollectionsCacheKey,
  mongoCompletionFieldsCacheKey,
  mongoCompletionIndexesCacheKey,
  type PersistedCompletionTables,
} from "@/lib/metadata/completionCachePersistence";
import { quickOpenMetadataConnectionFingerprint } from "@/lib/quickOpen/quickOpenMetadataCache";
import { retryCompletionMetadata } from "@/lib/metadata/completionMetadataRetry";
import { isTdengineStableTableType } from "@/lib/table/tableEditing";

export const COMPLETION_METADATA_CONCURRENCY = 2;
export type CompletionRemoteObserver = (request: Promise<unknown>) => void;
export type TrackCompletionRequest = <T>(request: Promise<T>) => Promise<T>;
type CompletionRequestOptions = { activateConnection?: boolean; allowConnection?: boolean; requireComplete?: boolean; onRemote?: CompletionRemoteObserver };
type CompletionTableOptions = CompletionRequestOptions & { verifySchemaMetadata?: boolean; oracleScope?: OracleCompletionTableScope };

type DirectoryArgs = [connectionId: string, database: string, schema: string | undefined, globalSearch: boolean, catalog: string | undefined, oracleScope: OracleCompletionTableScope | undefined];

interface SqlCompletionOptions {
  hasPendingDirectories: () => boolean;
  connectionStateRevision: (connectionId: string) => number;
  metadataGenerationFor: (connectionId: string, database?: string) => number;
  schemaChoiceRevision: (connectionId: string, database?: string) => number;
  readSharedSchemaInfos: (connectionId: string, database: string, force: boolean, showSystem: boolean, freshOnly: boolean, onRemote?: CompletionRemoteObserver) => Promise<SchemaInfo[]>;
  readOracleMaintainedSchemas: (connectionId: string, database: string, force: boolean, showSystem: boolean) => Promise<ReadonlySet<string> | undefined>;
  cachedOracleMaintainedSchemas: (connectionId: string, config?: ConnectionConfig) => ReadonlySet<string> | undefined;
  completionTableDirectory: (...args: DirectoryArgs) => { tables: SqlCompletionTable[] } | undefined;
  waitForCompletionTableDirectory: (...args: [...DirectoryArgs, onRemote?: CompletionRemoteObserver]) => Promise<SqlCompletionTable[] | undefined>;
  invalidateMetadataCaches: (match: MetadataCacheInvalidation) => number;
  getConfig: (id: string) => ConnectionConfig | undefined;
  connectedIds: Ref<Set<string>>;
  ensureConnected: (id: string, options?: { activate?: boolean }) => Promise<void>;
  treeNodes: Ref<TreeNode[]>;
  findConnectionNode: (id: string) => TreeNode | null;
  setDatabaseCompatibilityModesFromDatabases: (id: string, databases: readonly { name: string; compatibility_mode?: string | null }[]) => void;
  isSchemaAwareDatabase: (id: string) => boolean;
  metadataQuerySchema: (id: string, database: string, schema?: string) => string;
}

export function createSqlCompletion({
  hasPendingDirectories,
  connectionStateRevision,
  metadataGenerationFor,
  schemaChoiceRevision,
  readSharedSchemaInfos,
  readOracleMaintainedSchemas,
  cachedOracleMaintainedSchemas,
  completionTableDirectory,
  waitForCompletionTableDirectory,
  invalidateMetadataCaches,
  getConfig,
  connectedIds,
  ensureConnected,
  treeNodes,
  findConnectionNode,
  setDatabaseCompatibilityModesFromDatabases,
  isSchemaAwareDatabase,
  metadataQuerySchema,
}: SqlCompletionOptions) {
  const completionTablesCache = ref<Record<string, SqlCompletionTable[]>>({});
  const completionObjectsCache = ref<Record<string, SqlCompletionObject[]>>({});
  const completionColumnsCache = ref<Record<string, ColumnInfo[]>>({});
  const completionForeignKeysCache = ref<Record<string, ForeignKeyInfo[]>>({});
  const completionDatabasesCache = ref<Record<string, string[]>>({});
  const sqlServerCompletionContextCache = ref<Record<string, SqlServerCompletionContext>>({});
  const elasticsearchCompletionIndicesCache = ref<Record<string, string[]>>({});
  const elasticsearchCompletionFieldsCache = ref<Record<string, ElasticsearchCompletionField[]>>({});
  const redisCompletionKeysCache = ref<Record<string, string[]>>({});
  const redisCommandDocsCache = ref<Record<string, RedisCommandDocumentation[]>>({});
  const redisCommandDocsCacheGeneration = new Map<string, number>();
  const mongoCompletionCollectionsCache = ref<Record<string, string[]>>({});
  const mongoCompletionFieldsCache = ref<Record<string, MongoCompletionField[]>>({});
  const mongoCompletionIndexesCache = ref<Record<string, MongoCompletionIndex[]>>({});
  const soqlCompletionObjectsCache = ref<Record<string, SoqlCompletionObject[]>>({});
  const soqlCompletionFieldsCache = ref<Record<string, SoqlCompletionField[]>>({});
  // One entry per connection: the authenticated Salesforce user never changes for
  // the life of a connection (token refreshes reuse the same identity).
  const salesforceCurrentUserCache = ref<Record<string, SalesforceCurrentUser>>({});
  const schemaListCache = ref<Record<string, string[]>>({});
  const completionTableIndex = new Map<string, { touched: number; tables: SqlCompletionTable[] }>();
  const dorisCompletionTableLists = new Map<string, { touched: number; tables: SqlCompletionTable[] }>();
  const completionObjectIndex = new Map<string, { touched: number; objects: SqlCompletionObject[] }>();
  const completionColumnIndex = new Map<string, { touched: number; columns: SqlCompletionColumn[] }>();
  const completionColumnPrefixIndex = new Map<string, { touched: number; columns: SqlCompletionColumn[]; complete: boolean }>();
  const completionForeignKeyIndex = new Map<string, { touched: number; foreignKeys: SqlCompletionForeignKey[] }>();
  const completionInFlight = new Map<string, { promise: Promise<unknown>; requests: Set<Promise<unknown>>; observers: Set<CompletionRemoteObserver> }>();
  // Persistent completion reads are memoized for the session. A miss is cached
  // too, otherwise every keystroke would reread SQLite for a table that has
  // never been fetched; the next remote save replaces the memoized payload.
  const persistedCompletionTablesMemo = new Map<string, PersistedCompletionTables | null>();
  const persistedCompletionTablesInFlight = new Map<string, Promise<PersistedCompletionTables | null>>();
  const persistedCompletionColumnsInFlight = new Map<string, Promise<SqlCompletionColumn[]>>();
  const pendingSchemaCacheDeletes = new Map<string, Promise<void>>();
  const pendingSchemaCacheWrites = new Map<string, Promise<void>>();
  const PERSISTED_COMPLETION_TABLES_MEMO_MAX = 32;
  // A persisted column/Mongo snapshot is served immediately and revalidated in
  // the background once per session, so an external ALTER or a newly added
  // field is picked up without making every popup wait for the network.
  const completionColumnsRevalidation = new Set<string>();
  const mongoCompletionCollectionsRevalidation = new Set<string>();
  const mongoCompletionFieldsRevalidation = new Set<string>();
  const mongoCompletionIndexesRevalidation = new Set<string>();
  const editorCompletionCaches = createEditorCompletionCachePool();
  const completionCacheRevisions = ref<Record<string, number>>({});
  const completionMetadataLimiter = new MetadataTaskLimiter(COMPLETION_METADATA_CONCURRENCY, (event) => {
    console.debug("[DBX][completion-metadata:limit]", event);
  });

  function completionTableDetail(comment: string | null | undefined): string | undefined {
    const normalized = comment?.trim();
    return normalized ? `→ ${normalized}` : undefined;
  }

  function tableCommentFromDetail(detail: string | null | undefined): string | undefined {
    if (!detail) return undefined;
    const arrowIndex = detail.indexOf("→");
    if (arrowIndex >= 0) {
      const comment = detail.slice(arrowIndex + 1).trim();
      if (comment) return comment;
    }
    return undefined;
  }

  function tableInfosToCompletionTables(tables: readonly TableInfo[], schema?: string, catalog?: string): SqlCompletionTable[] {
    return tables.map((table) => {
      const comment = table.comment?.trim();
      const detail = completionTableDetail(comment);
      return {
        name: table.name,
        catalog,
        schema,
        type: sqlObjectNavigationTypeFromTableType(table.table_type),
        ...(detail ? { detail, comment } : {}),
        ...completionTableTypeMetadata(table.table_type),
      };
    });
  }
  function completionTableTypeMetadata(tableType: string | null | undefined): Partial<Pick<SqlCompletionTable, "tableType">> {
    if (tableType?.trim().toUpperCase() === "SYNONYM") return { tableType: "SYNONYM" };
    if (!tableType || !isTdengineStableTableType(tableType)) return {};
    return { tableType: tableType.trim() };
  }

  function completionCacheRevision(connectionId?: string, database?: string): number {
    if (!connectionId) return 0;
    const connectionRevision = completionCacheRevisions.value[connectionId] ?? 0;
    if (database == null) return connectionRevision;
    return connectionRevision + (completionCacheRevisions.value[`${connectionId}:${database}`] ?? 0);
  }

  function bumpCompletionCacheRevision(connectionId: string, database?: string) {
    editorCompletionCaches.invalidate(connectionId, database);
    const key = database == null ? connectionId : `${connectionId}:${database}`;
    completionCacheRevisions.value[key] = (completionCacheRevisions.value[key] ?? 0) + 1;
  }

  function invalidateCompletionCache(connectionId: string, database?: string, options: { preservePersisted?: boolean } = {}) {
    bumpCompletionCacheRevision(connectionId, database);
    invalidateMetadataCaches({ connectionId, database });
    if (database == null) clearCompletionDatabases(connectionId);
    // The editor's schema picker caches the same names the completion schema list
    // does, so the two must drop together: every caller of this function is a
    // metadata freshness boundary (disconnect, edit, visible-database change,
    // refresh), and leaving the picker holding the old set is exactly #14582.
    invalidateSchemaOptionsCache(connectionId, database);
    const cachePrefix = database == null ? `${connectionId}:` : `${connectionId}:${database}:`;
    const exactCacheKey = database == null ? null : `${connectionId}:${database}`;
    for (const key of Object.keys(completionTablesCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionTablesCache.value[key];
    }
    for (const key of Object.keys(completionObjectsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionObjectsCache.value[key];
    }
    for (const key of Object.keys(completionColumnsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionColumnsCache.value[key];
    }
    for (const key of Object.keys(completionForeignKeysCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionForeignKeysCache.value[key];
    }
    clearSchemaNames(connectionId, database);
    for (const key of Object.keys(sqlServerCompletionContextCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete sqlServerCompletionContextCache.value[key];
    }
    for (const key of Object.keys(elasticsearchCompletionIndicesCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete elasticsearchCompletionIndicesCache.value[key];
    }
    for (const key of Object.keys(elasticsearchCompletionFieldsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete elasticsearchCompletionFieldsCache.value[key];
    }
    for (const key of Object.keys(redisCompletionKeysCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete redisCompletionKeysCache.value[key];
    }
    if (database == null) {
      delete redisCommandDocsCache.value[connectionId];
      redisCommandDocsCacheGeneration.set(connectionId, (redisCommandDocsCacheGeneration.get(connectionId) ?? 0) + 1);
    }
    for (const key of Object.keys(mongoCompletionCollectionsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete mongoCompletionCollectionsCache.value[key];
    }
    for (const key of Object.keys(mongoCompletionFieldsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete mongoCompletionFieldsCache.value[key];
    }
    for (const key of Object.keys(mongoCompletionIndexesCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete mongoCompletionIndexesCache.value[key];
    }
    for (const key of Object.keys(soqlCompletionObjectsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete soqlCompletionObjectsCache.value[key];
    }
    for (const key of Object.keys(soqlCompletionFieldsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete soqlCompletionFieldsCache.value[key];
    }
    for (const key of completionTableIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionTableIndex.delete(key);
    }
    for (const key of dorisCompletionTableLists.keys()) {
      if (key.startsWith(cachePrefix)) dorisCompletionTableLists.delete(key);
    }
    for (const key of completionObjectIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionObjectIndex.delete(key);
    }
    for (const key of completionColumnIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionColumnIndex.delete(key);
    }
    for (const key of completionColumnPrefixIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionColumnPrefixIndex.delete(key);
    }
    for (const key of completionForeignKeyIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionForeignKeyIndex.delete(key);
    }
    for (const key of completionInFlight.keys()) {
      if (key.startsWith(cachePrefix)) completionInFlight.delete(key);
    }
    for (const key of completionColumnsRevalidation) {
      if (key.startsWith(cachePrefix)) completionColumnsRevalidation.delete(key);
    }
    for (const seen of [mongoCompletionCollectionsRevalidation, mongoCompletionFieldsRevalidation, mongoCompletionIndexesRevalidation]) {
      for (const key of seen) {
        if (key === exactCacheKey || key.startsWith(cachePrefix)) seen.delete(key);
      }
    }
    if (!options.preservePersisted) {
      const persistedPrefix = database == null ? completionCachePrefixForConnection(connectionId) : completionCachePrefixForDatabase(connectionId, database);
      clearPersistedCompletionMemoPrefix(persistedPrefix);
      void deleteSchemaCachePrefixBestEffort(persistedPrefix);
    }
  }

  function rememberPersistedCompletionTables(key: string, value: PersistedCompletionTables | null): void {
    persistedCompletionTablesMemo.delete(key);
    persistedCompletionTablesMemo.set(key, value);
    while (persistedCompletionTablesMemo.size > PERSISTED_COMPLETION_TABLES_MEMO_MAX) {
      const oldest = persistedCompletionTablesMemo.keys().next().value;
      if (oldest === undefined) break;
      persistedCompletionTablesMemo.delete(oldest);
    }
  }

  function clearPersistedCompletionMemoPrefix(prefix: string): void {
    for (const key of persistedCompletionTablesMemo.keys()) {
      if (key.startsWith(prefix)) persistedCompletionTablesMemo.delete(key);
    }
    for (const key of persistedCompletionTablesInFlight.keys()) {
      if (key.startsWith(prefix)) persistedCompletionTablesInFlight.delete(key);
    }
    for (const key of persistedCompletionColumnsInFlight.keys()) {
      if (key.startsWith(prefix)) persistedCompletionColumnsInFlight.delete(key);
    }
  }

  function deleteSchemaCachePrefixBestEffort(prefix: string): Promise<void> {
    // Let older writes finish before deleting them. Reads bypass this scope
    // until deletion settles, while fresh writes wait behind it.
    const previousDeletes = [...pendingSchemaCacheDeletes].filter(([other]) => prefix.startsWith(other) || other.startsWith(prefix)).map(([, pending]) => pending);
    const previousWrites = [...pendingSchemaCacheWrites].filter(([key]) => key.startsWith(prefix)).map(([, pending]) => pending);
    const deletion = Promise.all([...previousDeletes, ...previousWrites])
      .then(async () => {
        const method = (api as unknown as Record<string, unknown>).deleteSchemaCachePrefix;
        if (typeof method === "function") await (method as (cachePrefix: string) => Promise<void>)(prefix);
      })
      .catch(() => undefined)
      .finally(() => {
        if (pendingSchemaCacheDeletes.get(prefix) === deletion) pendingSchemaCacheDeletes.delete(prefix);
      });
    pendingSchemaCacheDeletes.set(prefix, deletion);
    return deletion;
  }
  async function deletePersistedCompletionForConnection(connectionId: string): Promise<void> {
    const prefix = completionCachePrefixForConnection(connectionId);
    clearPersistedCompletionMemoPrefix(prefix);
    await deleteSchemaCachePrefixBestEffort(prefix);
  }

  const COMPLETION_CACHE_MAX = 50;
  // Column metadata is the expensive part of completion on a remote database:
  // keep a wider working set than the small table/object caches. The persistent
  // layer below is still the authoritative fallback when an entry is evicted.
  const COMPLETION_COLUMN_CACHE_MAX = 500;
  const COMPLETION_TABLE_CACHE_MAX = 200;

  function evictOldestCacheEntries(cache: Record<string, unknown>, max: number) {
    const keys = Object.keys(cache);
    if (keys.length <= max) return;
    const toRemove = keys.slice(0, keys.length - max);
    for (const key of toRemove) {
      delete cache[key];
    }
  }

  function completionScopeKey(connectionId: string, database: string, schema?: string): string {
    return `${connectionId}:${database}:${schema?.toLowerCase() ?? ""}`;
  }

  function completionTableScopeKey(connectionId: string, database: string, schema?: string, catalog?: string, exactSchema = false): string {
    const schemaKey = exactSchema ? schema : schema?.toLowerCase();
    return `${connectionId}:${database}:${catalog?.toLowerCase() ?? ""}:${schemaKey ?? ""}`;
  }

  // Schema names reaching the store are physical metadata names. PostgreSQL
  // can supply a mixed-case schema without any quotes in the original SQL.
  function columnCacheContext(databaseType: DatabaseType | undefined, table: string, schema?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }) {
    if (databaseType !== "postgres") return context;
    const tableQuoted = context?.tableQuoted ?? table !== table.toLowerCase();
    const schemaQuoted = context?.schemaQuoted || (!!schema && schema !== schema.toLowerCase());
    return { tableQuoted, schemaQuoted };
  }

  // Older snapshots recorded the requested name even when the driver returned
  // a different relation. Only PostgreSQL column snapshots need a new fingerprint.
  function columnFingerprint(connectionId: string): string {
    const fingerprint = completionConnectionFingerprint(connectionId);
    return fingerprint && effectiveDatabaseTypeForConnection(getConfig(connectionId)) === "postgres" ? "pg-identity-v1:" + fingerprint : fingerprint;
  }

  function matchesPostgresRelation(actual: string | undefined, requested: string | undefined, quoted: boolean | undefined, upperFolding: boolean): boolean {
    if (actual == null || actual === requested) return true;
    // OpenTenBase can fold bare SQL names to uppercase. Never relax a quoted name.
    return upperFolding && quoted === false && requested != null && requested === requested.toLowerCase() && actual === requested.toUpperCase();
  }

  function completionColumnsKey(connectionId: string, database: string, table: string, schema?: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): string {
    const config = getConfig(connectionId);
    const databaseType = config?.db_type;
    if (databaseType === "dameng" || (databaseType === "jdbc" && effectiveDatabaseTypeForConnection(config) === "dameng")) {
      const identifiers = damengCompletionColumnIdentifiers(config, table, schema, context);
      return `${connectionId}:${database}:${catalog ?? ""}:${identifiers.schema ?? ""}:${identifiers.table}`;
    }
    const effectiveDbType = effectiveDatabaseTypeForConnection(config);
    if (effectiveDbType === "oracle" || effectiveDbType === "oceanbase-oracle") {
      const normalizedTable = context?.tableQuoted === false ? table.toUpperCase() : table;
      const normalizedSchema = schema && context?.schemaQuoted === false ? schema.toUpperCase() : (schema ?? "");
      return `${connectionId}:${database}:${catalog ?? ""}:${normalizedSchema}:${normalizedTable}`;
    }
    const baseKey = `${completionTableScopeKey(connectionId, database, schema, catalog, effectiveDbType === "postgres")}:${table.toLowerCase()}`;
    context = columnCacheContext(effectiveDbType, table, schema, context);
    if (effectiveDbType !== "postgres" || (!context?.tableQuoted && !context?.schemaQuoted)) return baseKey;
    const quotedSchema = context.schemaQuoted ? encodeURIComponent(schema ?? "") : "";
    const quotedTable = context.tableQuoted ? encodeURIComponent(table) : "";
    return `${baseKey}:quoted:s=${quotedSchema}:t=${quotedTable}`;
  }

  function completionColumnPrefixKey(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): string {
    return `${completionColumnsKey(connectionId, database, table, schema, catalog, context)}:prefix:${prefix.trim().toLowerCase()}`;
  }

  function completionForeignKeysKey(connectionId: string, database: string, table: string, schema?: string, catalog?: string): string {
    return `${connectionId}:${database}:${catalog ?? ""}:${schema ?? ""}:${table}:fkeys`;
  }

  function completionTableCacheKeyMatches(key: string, connectionId: string, database: string, tableName: string, schema?: string, catalog?: string): boolean {
    const normalizedKey = key.toLowerCase();
    const prefix = `${connectionId}:${database}:`.toLowerCase();
    if (!normalizedKey.startsWith(prefix)) return false;
    const tableToken = `:${tableName.toLowerCase()}`;
    const tableOffset = normalizedKey.lastIndexOf(tableToken);
    if (tableOffset < prefix.length - 1) return false;
    const trailing = normalizedKey.slice(tableOffset + tableToken.length);
    if (trailing && !trailing.startsWith(":")) return false;
    const normalizedSchema = schema?.trim().toLowerCase();
    const normalizedCatalog = catalog?.trim().toLowerCase();
    const scope = normalizedKey.slice(prefix.length, tableOffset);
    if (normalizedCatalog) {
      const catalogScope = `${normalizedCatalog}:${normalizedSchema ?? ""}`;
      return scope === catalogScope || (!!normalizedSchema && scope === normalizedSchema);
    }
    if (!normalizedSchema) return true;
    return scope === normalizedSchema || scope.endsWith(`:${normalizedSchema}`);
  }

  function invalidateCompletionTableCache(connectionId: string, database: string, tableName: string, schema?: string, catalog?: string): number {
    bumpCompletionCacheRevision(connectionId, database);
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
    const exactScope = databaseType === "postgres" && schema ? completionTableScopeKey(connectionId, database, schema, catalog, true) : undefined;
    const matches = (key: string) => {
      if (exactScope && !key.startsWith(exactScope + ":")) return false;
      return completionTableCacheKeyMatches(key, connectionId, database, tableName, schema, catalog);
    };
    let removed = 0;
    for (const cache of [completionColumnsCache.value, completionForeignKeysCache.value, mongoCompletionFieldsCache.value, mongoCompletionIndexesCache.value]) {
      for (const key of Object.keys(cache)) {
        if (!matches(key)) continue;
        delete cache[key];
        removed++;
      }
    }
    for (const cache of [completionColumnIndex, completionForeignKeyIndex, completionInFlight]) {
      for (const key of cache.keys()) {
        if (!matches(key)) continue;
        cache.delete(key);
        removed++;
      }
    }
    for (const key of completionColumnPrefixIndex.keys()) {
      const prefixMarker = key.toLowerCase().lastIndexOf(":prefix:");
      const baseKey = prefixMarker >= 0 ? key.slice(0, prefixMarker) : key;
      if (!matches(baseKey)) continue;
      completionColumnPrefixIndex.delete(key);
      removed++;
    }
    // A table-level DDL invalidates the revalidation marker as well: the next
    // persisted read should be allowed to refresh its snapshot once.
    completionColumnsRevalidation.clear();
    mongoCompletionCollectionsRevalidation.clear();
    mongoCompletionFieldsRevalidation.clear();
    mongoCompletionIndexesRevalidation.clear();
    const scope = completionColumnsPersistScope(connectionId, tableName, schema, columnCacheContext(databaseType, tableName, schema));
    const persistedPrefixes = new Set([completionColumnsCacheKeyPrefix(connectionId, database, scope.table, scope.schema, catalog), completionColumnsCacheKeyPrefix(connectionId, database, tableName, schema, catalog)]);
    for (const persistedPrefix of persistedPrefixes) {
      for (const key of persistedCompletionColumnsInFlight.keys()) {
        if (key.startsWith(persistedPrefix)) persistedCompletionColumnsInFlight.delete(key);
      }
      void deleteSchemaCachePrefixBestEffort(persistedPrefix);
    }
    void deleteSchemaCachePrefixBestEffort(mongoCompletionFieldsCacheKey(connectionId, database, tableName));
    void deleteSchemaCachePrefixBestEffort(mongoCompletionIndexesCacheKey(connectionId, database, tableName));
    return removed;
  }

  function invalidateCompletionCachesForNode(node: TreeNode) {
    if (!node.connectionId) return;
    if (typeof node.database !== "string") {
      invalidateCompletionCache(node.connectionId);
      return;
    }
    if (node.tableName) {
      invalidateCompletionTableCache(node.connectionId, node.database, node.tableName, node.schema, node.catalog);
      return;
    }
    invalidateCompletionCache(node.connectionId, node.database);
  }

  function touchCompletionIndex<T>(index: Map<string, { touched: number } & T>, key: string, value: T, max = COMPLETION_CACHE_MAX) {
    index.set(key, { ...value, touched: Date.now() });
    if (index.size <= max) return;
    const oldest = [...index.entries()].sort(([, a], [, b]) => a.touched - b.touched).slice(0, index.size - max);
    for (const [oldKey] of oldest) index.delete(oldKey);
  }

  function completionLimiterScope(connectionId: string, database = ""): string {
    return `${connectionId}:${database}`;
  }

  function withCompletionInFlight<T>(key: string, load: (track: TrackCompletionRequest) => Promise<T>, limit?: { scope: string; kind: string }, onRemote?: CompletionRemoteObserver): Promise<T> {
    const existing = completionInFlight.get(key);
    if (existing) {
      if (onRemote && !existing.observers.has(onRemote)) {
        existing.observers.add(onRemote);
        for (const request of existing.requests) onRemote(request);
      }
      return existing.promise as Promise<T>;
    }
    const requests = new Set<Promise<unknown>>();
    const observers = new Set(onRemote ? [onRemote] : []);
    const track: TrackCompletionRequest = (request) => {
      if (requests.has(request)) return request;
      requests.add(request);
      for (const observer of observers) observer(request);
      const settled = () => requests.delete(request);
      void request.then(settled, settled);
      return request;
    };
    const start = () => load(track);
    const run = () => (limit ? completionMetadataLimiter.run(limit.scope, limit.kind, start) : start());
    // A busy metadata pool is transient: retry the read instead of returning an
    // empty candidate list, which would leave completion dead until the next
    // keystroke (#14075). Non-busy failures still surface on the first attempt.
    const promise = (
      limit
        ? retryCompletionMetadata(run, {
            kind: limit.kind,
            onRetry: (event) => console.debug("[DBX][completion-metadata:retry]", { ...event, scope: limit.scope }),
          })
        : run()
    ).finally(() => {
      if (completionInFlight.get(key)?.promise === promise) completionInFlight.delete(key);
    });
    completionInFlight.set(key, { promise, requests, observers });
    return promise;
  }

  function completionConnectionFingerprint(connectionId: string): string {
    const config = getConfig(connectionId);
    // Reuse the quick-open fingerprint: it strips the display name, password,
    // redis sentinel password and connection secrets. Hashing the raw config
    // would write an offline password oracle into schema_cache and would also
    // throw away every persisted entry on a rename or password rotation.
    return config ? quickOpenMetadataConnectionFingerprint(config) : "";
  }

  async function loadSchemaCacheOptional<T>(cacheKey: string): Promise<T | null> {
    if ([...pendingSchemaCacheDeletes.keys()].some((prefix) => cacheKey.startsWith(prefix))) return null;
    let method: unknown;
    try {
      // Vitest module mocks throw on missing exports; production bundles simply
      // expose undefined here. Keep the read optional either way.
      method = (api as unknown as Record<string, unknown>).loadSchemaCache;
    } catch {
      return null;
    }
    if (typeof method !== "function") return null;
    // A cold web backend can take longer than the editor's first keystroke.
    // Completion is always allowed to fall back to the network, so bound the
    // disk/HTTP read instead of letting a stuck cache block the popup.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = (method as (key: string) => Promise<T | null>)(cacheKey);
      return await Promise.race([
        read.catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 150);
        }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function saveSchemaCacheOptional(cacheKey: string, payload: unknown): void {
    let method: unknown;
    try {
      method = (api as unknown as Record<string, unknown>).saveSchemaCache;
    } catch {
      return;
    }
    if (typeof method !== "function") return;
    const previousDeletes = [...pendingSchemaCacheDeletes].filter(([prefix]) => cacheKey.startsWith(prefix)).map(([, pending]) => pending);
    const previousWrite = pendingSchemaCacheWrites.get(cacheKey);
    const save = method as (key: string, value: unknown) => Promise<void>;
    const write = Promise.all([...previousDeletes, previousWrite])
      .then(() => save(cacheKey, payload))
      .catch(() => undefined)
      .finally(() => {
        if (pendingSchemaCacheWrites.get(cacheKey) === write) pendingSchemaCacheWrites.delete(cacheKey);
      });
    pendingSchemaCacheWrites.set(cacheKey, write);
  }

  async function loadPersistedCompletionTables(connectionId: string, database: string, schema?: string, catalog?: string): Promise<PersistedCompletionTables | null> {
    const cacheKey = completionTablesCacheKey(connectionId, database, schema, catalog);
    if (persistedCompletionTablesMemo.has(cacheKey)) return persistedCompletionTablesMemo.get(cacheKey) ?? null;
    const existing = persistedCompletionTablesInFlight.get(cacheKey);
    if (existing) return existing;
    const requestRevision = completionCacheRevision(connectionId, database);
    const promise = (async () => {
      const payload = await loadSchemaCacheOptional<unknown>(cacheKey);
      if (requestRevision !== completionCacheRevision(connectionId, database)) return null;
      const decoded = decodeCompletionTablesCache(payload);
      const fingerprint = completionConnectionFingerprint(connectionId);
      if (!decoded || !fingerprint || decoded.connectionFingerprint !== fingerprint) {
        rememberPersistedCompletionTables(cacheKey, null);
        return null;
      }
      indexCompletionTables(connectionId, database, schema, decoded.tables, catalog);
      rememberPersistedCompletionTables(cacheKey, decoded);
      return decoded;
    })().finally(() => {
      if (persistedCompletionTablesInFlight.get(cacheKey) === promise) persistedCompletionTablesInFlight.delete(cacheKey);
    });
    persistedCompletionTablesInFlight.set(cacheKey, promise);
    return promise;
  }

  function savePersistedCompletionTables(connectionId: string, database: string, schema: string | undefined, catalog: string | undefined, tables: readonly SqlCompletionTable[], complete: boolean): void {
    if (tables.length === 0 || tables.length > COMPLETION_TABLE_PERSIST_MAX) return;
    const fingerprint = completionConnectionFingerprint(connectionId);
    if (!fingerprint) return;
    const cacheKey = completionTablesCacheKey(connectionId, database, schema, catalog);
    const payload = encodeCompletionTablesCache(fingerprint, tables, complete);
    rememberPersistedCompletionTables(cacheKey, payload);
    saveSchemaCacheOptional(cacheKey, payload);
  }

  function completionColumnsPersistScope(connectionId: string, table: string, schema?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): { table: string; schema?: string } {
    const config = getConfig(connectionId);
    const effectiveDbType = effectiveDatabaseTypeForConnection(config);
    if (effectiveDbType === "dameng") {
      const identifiers = damengCompletionColumnIdentifiers(config, table, schema, context);
      return { table: identifiers.table, schema: identifiers.schema };
    }
    if (effectiveDbType === "oracle" || effectiveDbType === "oceanbase-oracle") {
      return {
        table: context?.tableQuoted === false ? table.toUpperCase() : table,
        schema: schema && context?.schemaQuoted === false ? schema.toUpperCase() : schema,
      };
    }
    return {
      table: context?.tableQuoted ? table : table.toLowerCase(),
      schema: context?.schemaQuoted ? schema?.trim() : schema?.trim().toLowerCase(),
    };
  }

  async function loadPersistedCompletionColumns(connectionId: string, database: string, table: string, schema?: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): Promise<SqlCompletionColumn[]> {
    const local = lookupLocalCompletionColumns(connectionId, database, table, schema, catalog, context);
    if (local.length > 0) return local;
    context = columnCacheContext(effectiveDatabaseTypeForConnection(getConfig(connectionId)), table, schema, context);
    const scope = completionColumnsPersistScope(connectionId, table, schema, context);
    const cacheKey = completionColumnsCacheKey(connectionId, database, scope.table, scope.schema, catalog, context);
    const existing = persistedCompletionColumnsInFlight.get(cacheKey);
    if (existing) return existing;
    const requestRevision = completionCacheRevision(connectionId, database);
    const promise = (async () => {
      const payload = await loadSchemaCacheOptional<unknown>(cacheKey);
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      const decoded = decodeCompletionColumnsCache(payload);
      const fingerprint = columnFingerprint(connectionId);
      if (!decoded || !fingerprint || decoded.connectionFingerprint !== fingerprint || decoded.columns.length === 0) return [];
      // Older snapshots could contain mixed-case columns under a folded schema key.
      if (effectiveDatabaseTypeForConnection(getConfig(connectionId)) === "postgres" && decoded.columns.some((column) => column.schema != null && column.schema !== scope.schema)) return [];
      indexCompletionColumns(connectionId, database, table, schema, decoded.columns, catalog, context);
      return decoded.columns;
    })().finally(() => {
      if (persistedCompletionColumnsInFlight.get(cacheKey) === promise) persistedCompletionColumnsInFlight.delete(cacheKey);
    });
    persistedCompletionColumnsInFlight.set(cacheKey, promise);
    return promise;
  }

  function savePersistedCompletionColumns(connectionId: string, database: string, table: string, schema: string | undefined, catalog: string | undefined, columns: readonly SqlCompletionColumn[], context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): void {
    if (columns.length === 0 || columns.length > COMPLETION_COLUMNS_PERSIST_MAX) return;
    const fingerprint = columnFingerprint(connectionId);
    if (!fingerprint) return;
    context = columnCacheContext(effectiveDatabaseTypeForConnection(getConfig(connectionId)), table, schema, context);
    const scope = completionColumnsPersistScope(connectionId, table, schema, context);
    const cacheKey = completionColumnsCacheKey(connectionId, database, scope.table, scope.schema, catalog, context);
    saveSchemaCacheOptional(cacheKey, encodeCompletionColumnsCache(fingerprint, scope.table, scope.schema, catalog, columns));
  }

  function scheduleCompletionColumnsRevalidation(connectionId: string, database: string, table: string, schema?: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): void {
    if (!connectedIds.value.has(connectionId)) return;
    const key = completionColumnsKey(connectionId, database, table, schema, catalog, context);
    if (completionColumnsRevalidation.has(key)) return;
    completionColumnsRevalidation.add(key);
    void listCompletionColumns(connectionId, database, table, schema, context, catalog, { forceRefresh: true, activateConnection: false }).catch(() => {
      // A dropped request must not consume the once-per-session slot.
      completionColumnsRevalidation.delete(key);
    });
  }

  function scheduleMongoCompletionRevalidation(kind: "collections" | "fields" | "indexes", connectionId: string, database: string, collection: string, cacheKey: string): void {
    if (!connectedIds.value.has(connectionId)) return;
    const seen = kind === "collections" ? mongoCompletionCollectionsRevalidation : kind === "fields" ? mongoCompletionFieldsRevalidation : mongoCompletionIndexesRevalidation;
    if (seen.has(cacheKey)) return;
    seen.add(cacheKey);
    const cache = kind === "collections" ? mongoCompletionCollectionsCache.value : kind === "fields" ? mongoCompletionFieldsCache.value : mongoCompletionIndexesCache.value;
    const snapshot = cache[cacheKey];
    const refresh =
      kind === "collections"
        ? listMongoCompletionCollections(connectionId, database, { forceRefresh: true })
        : kind === "fields"
          ? listMongoCompletionFields(connectionId, database, collection, { forceRefresh: true })
          : listMongoCompletionIndexes(connectionId, database, collection, { forceRefresh: true });
    void refresh.catch(() => {
      // Let the next request reload the snapshot and retry. A memory hit
      // would otherwise return immediately without rescheduling the refresh.
      if (cache[cacheKey] === snapshot) {
        delete cache[cacheKey];
        seen.delete(cacheKey);
      }
    });
  }

  async function loadPersistedMongoCompletionCollections(connectionId: string, database: string): Promise<string[]> {
    const cacheKey = mongoCompletionCollectionsCacheKey(connectionId, database);
    const payload = await loadSchemaCacheOptional<unknown>(cacheKey);
    const decoded = decodeMongoCompletionCollectionsCache(payload);
    const fingerprint = completionConnectionFingerprint(connectionId);
    if (!decoded || !fingerprint || decoded.connectionFingerprint !== fingerprint) return [];
    return decoded.collections;
  }

  function savePersistedMongoCompletionCollections(connectionId: string, database: string, collections: readonly string[]): void {
    if (collections.length === 0 || collections.length > COMPLETION_MONGO_COLLECTIONS_PERSIST_MAX) return;
    const fingerprint = completionConnectionFingerprint(connectionId);
    if (!fingerprint) return;
    saveSchemaCacheOptional(mongoCompletionCollectionsCacheKey(connectionId, database), encodeMongoCompletionCollectionsCache(fingerprint, collections));
  }

  async function loadPersistedMongoCompletionFields(connectionId: string, database: string, collection: string): Promise<MongoCompletionField[]> {
    const cacheKey = mongoCompletionFieldsCacheKey(connectionId, database, collection);
    const payload = await loadSchemaCacheOptional<unknown>(cacheKey);
    const decoded = decodeMongoCompletionFieldsCache(payload);
    const fingerprint = completionConnectionFingerprint(connectionId);
    if (!decoded || !fingerprint || decoded.connectionFingerprint !== fingerprint || decoded.collection !== collection) return [];
    return decoded.fields;
  }

  function savePersistedMongoCompletionFields(connectionId: string, database: string, collection: string, fields: readonly MongoCompletionField[]): void {
    if (fields.length === 0) return;
    const fingerprint = completionConnectionFingerprint(connectionId);
    if (!fingerprint) return;
    saveSchemaCacheOptional(mongoCompletionFieldsCacheKey(connectionId, database, collection), encodeMongoCompletionFieldsCache(fingerprint, collection, fields));
  }

  async function loadPersistedMongoCompletionIndexes(connectionId: string, database: string, collection: string): Promise<MongoCompletionIndex[]> {
    const cacheKey = mongoCompletionIndexesCacheKey(connectionId, database, collection);
    const payload = await loadSchemaCacheOptional<unknown>(cacheKey);
    const decoded = decodeMongoCompletionIndexesCache(payload);
    const fingerprint = completionConnectionFingerprint(connectionId);
    if (!decoded || !fingerprint || decoded.connectionFingerprint !== fingerprint || decoded.collection !== collection) return [];
    return decoded.indexes;
  }

  function savePersistedMongoCompletionIndexes(connectionId: string, database: string, collection: string, indexes: readonly MongoCompletionIndex[]): void {
    if (indexes.length === 0) return;
    const fingerprint = completionConnectionFingerprint(connectionId);
    if (!fingerprint) return;
    saveSchemaCacheOptional(mongoCompletionIndexesCacheKey(connectionId, database, collection), encodeMongoCompletionIndexesCache(fingerprint, collection, indexes));
  }

  function completionAssistantRequestKey(request: CompletionAssistantRequest): string {
    return JSON.stringify({
      connection_id: request.connection_id,
      database: request.database,
      schema: request.schema ?? "",
      object_kinds: [...(request.object_kinds ?? [])].sort(),
      mask: request.mask ?? "",
      case_sensitive: !!request.case_sensitive,
      global_search: !!request.global_search,
      max_results: request.max_results ?? null,
      search_in_comments: !!request.search_in_comments,
      search_in_definitions: !!request.search_in_definitions,
      parent_schema: request.parent_schema ?? "",
      parent_name: request.parent_name ?? "",
      parent_type: request.parent_type ?? "",
      match_mode: request.match_mode ?? "prefix",
    });
  }

  async function completionAssistantSearch(request: CompletionAssistantRequest, requestRevision = completionCacheRevision(request.connection_id, request.database), options: CompletionRequestOptions = {}): Promise<CompletionAssistantResponse> {
    return withCompletionInFlight(
      `${request.connection_id}:${request.database}:assistant:${requestRevision}:${completionAssistantRequestKey(request)}`,
      async (track) => {
        if (options.allowConnection === false || options.activateConnection === false) {
          if (!connectedIds.value.has(request.connection_id)) return { candidates: [], incomplete: true, fallback_used: false };
        } else {
          await ensureConnected(request.connection_id);
        }
        return track(api.completionAssistantSearch(request));
      },
      undefined,
      options.onRemote,
    );
  }

  const ORACLE_SYSTEM_COMPLETION_SCHEMAS = new Set(["SYS", "SYSTEM", "SYSMAN", "DBSNMP", "OUTLN", "XDB", "MDSYS", "CTXSYS", "WMSYS"]);
  const FILTERED_ROUTINE_COMPLETION_DATABASES = new Set<DatabaseType>(["mysql", "postgres", "sqlserver", "oracle", "oceanbase-oracle", "opengauss"]);

  function completionPreferredSchema(connectionId: string, preferredSchema?: string): string | undefined {
    return preferredSchema?.trim() || getConfig(connectionId)?.username?.trim() || undefined;
  }

  function completionCandidateSchemaBoost(schema: string | null | undefined, preferredSchema?: string): number {
    if (schema && preferredSchema && schema.toLowerCase() === preferredSchema.toLowerCase()) return 2400;
    if (schema?.toUpperCase() === "PUBLIC") return 1200;
    if (schema && ORACLE_SYSTEM_COMPLETION_SCHEMAS.has(schema.toUpperCase())) return -1200;
    return 0;
  }

  function completionCandidateApplyName(name: string, schema: string | null | undefined, preferredSchema?: string): string {
    if (!schema || schema.toUpperCase() === "PUBLIC" || (preferredSchema && schema.toLowerCase() === preferredSchema.toLowerCase())) return name;
    return `${schema}.${name}`;
  }

  function completionAssistantTables(candidates: CompletionAssistantCandidate[], preferredSchema?: string, withOracleMetadata = false): SqlCompletionTable[] {
    return candidates
      .filter((candidate) => candidate.kind === "table" || candidate.kind === "view" || candidate.kind === "materialized_view")
      .map((candidate) => {
        const comment = candidate.comment?.trim();
        const detail = completionTableDetail(comment);
        const table: SqlCompletionTable = {
          name: candidate.name,
          schema: candidate.schema ?? undefined,
          type: sqlObjectNavigationTypeFromTableType(candidate.data_type || candidate.kind),
          ...(detail ? { detail, comment } : {}),
          ...completionTableTypeMetadata(candidate.data_type),
        };
        if (candidate.target_name) {
          const targetType = candidate.target_type ? sqlObjectNavigationTypeFromTableType(candidate.target_type) : undefined;
          table.target = {
            name: candidate.target_name,
            schema: candidate.target_schema ?? undefined,
            ...(targetType ? { type: targetType } : {}),
          };
        }
        if (!withOracleMetadata) return table;
        const kind = (candidate.data_type || candidate.kind).toLowerCase();
        const metadataDetail = candidate.schema ? `${candidate.schema} · ${kind}` : candidate.kind;
        return {
          ...table,
          detail: table.detail ? `${metadataDetail}  ${table.detail}` : metadataDetail,
          oraclePopupDetail: [kind === "table" ? undefined : kind, table.detail].filter(Boolean).join("  "),
          applyName: completionCandidateApplyName(candidate.name, candidate.schema, preferredSchema),
          boost: completionCandidateSchemaBoost(candidate.schema, preferredSchema),
        };
      });
  }

  function completionAssistantObjects(candidates: CompletionAssistantCandidate[], preferredSchema?: string, oracleMetadata = false): SqlCompletionObject[] {
    return candidates
      .map((candidate): SqlCompletionObject | null => {
        const candidateType = candidate.data_type?.toUpperCase();
        const type = candidate.kind === "procedure" ? "procedure" : candidate.kind === "function" ? "function" : candidate.kind === "sequence" ? "sequence" : candidate.kind === "object" && candidateType === "PACKAGE" ? "package" : null;
        if (!type) return null;
        const dataType = candidate.data_type && !["FUNCTION", "PROCEDURE", "PACKAGE", "SEQUENCE"].includes(candidateType ?? "") ? candidate.data_type : undefined;
        return {
          name: candidate.name,
          schema: candidate.schema ?? undefined,
          type,
          parentSchema: candidate.parent_schema ?? undefined,
          parentName: candidate.parent_name ?? undefined,
          dataType,
          signature: candidate.signature ?? undefined,
          routineId: candidate.routine_id ?? undefined,
          comment: candidate.comment ?? null,
          applyName: completionCandidateApplyName(candidate.name, candidate.schema, preferredSchema),
          boost: oracleMetadata ? completionCandidateSchemaBoost(candidate.schema, preferredSchema) : completionRoutineSchemaBoost(candidate.schema, preferredSchema),
        };
      })
      .filter((object): object is SqlCompletionObject => object != null);
  }

  function completionRoutineSchemaBoost(schema: string | null | undefined, preferredSchema?: string): number {
    if (schema && preferredSchema && schema.toLowerCase() === preferredSchema.toLowerCase()) return 1000;
    if (schema?.toUpperCase() === "PUBLIC") return 600;
    return 0;
  }

  function completionAssistantIdentifierMatches(candidate: string, requested: string, quoted?: boolean): boolean {
    return quoted ? candidate === requested : candidate.toLowerCase() === requested.toLowerCase();
  }

  function completionAssistantColumns(candidates: CompletionAssistantCandidate[], table: string, schema?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): SqlCompletionColumn[] {
    const requestedSchema = schema?.trim();
    return candidates
      .filter((candidate) => {
        if (candidate.kind !== "column") return false;
        const parentName = candidate.parent_name?.trim();
        if (parentName && !completionAssistantIdentifierMatches(parentName, table, context?.tableQuoted)) return false;
        const parentSchema = candidate.parent_schema?.trim() || candidate.schema?.trim();
        if (requestedSchema && parentSchema && !completionAssistantIdentifierMatches(parentSchema, requestedSchema, context?.schemaQuoted)) return false;
        return true;
      })
      .map((candidate) => ({
        name: candidate.name,
        table: candidate.parent_name ?? table,
        schema: candidate.parent_schema ?? candidate.schema ?? schema,
        dataType: candidate.data_type ?? undefined,
        comment: candidate.comment ?? null,
      }));
  }

  /**
   * The completion assistant matches names by prefix only, while the warm local
   * index also matches substrings. Without widening, the very first fuzzy lookup
   * of a connection (empty local index) returns far fewer candidates than the
   * same lookup once the index is warm. Widening to a substring search keeps the
   * two paths consistent whenever the prefix search left room in the result list.
   */
  function shouldWidenCompletionMatch(filter: string, resultCount: number, limit?: number): boolean {
    if (filter.trim().length < 3) return false;
    return limit === undefined || resultCount < limit;
  }

  async function listCompletionAssistantTables(
    connectionId: string,
    database: string,
    filter: string,
    limit?: number,
    schema?: string,
    globalSearch = false,
    currentSchema?: string,
    requestRevision = completionCacheRevision(connectionId, database),
    matchMode: CompletionAssistantMatchMode = "prefix",
    options: CompletionRequestOptions = {},
  ): Promise<SqlCompletionTable[]> {
    const oracleAssistant = isOracleCompletionDatabase(getConfig(connectionId)?.db_type);
    const effectiveSchema = globalSearch ? undefined : schema?.trim() || currentSchema?.trim() || undefined;
    const preferredSchema = oracleAssistant ? (globalSearch ? completionPreferredSchema(connectionId, currentSchema) : (schema ?? currentSchema)) : effectiveSchema;
    const objectKinds: CompletionAssistantObjectKind[] = ["table", "view"];
    const response = await completionAssistantSearch(
      {
        connection_id: connectionId,
        database,
        schema: preferredSchema ?? null,
        object_kinds: objectKinds,
        mask: filter.trim(),
        max_results: limit ?? 200,
        global_search: globalSearch,
        parent_schema: globalSearch ? null : oracleAssistant ? (schema ?? null) : (effectiveSchema ?? null),
        match_mode: matchMode,
      },
      requestRevision,
      options,
    );
    if (options.requireComplete && response.incomplete) throw new Error("Completion metadata is incomplete");
    const tables = completionAssistantTables(response.candidates, preferredSchema, oracleAssistant);
    if (requestRevision === completionCacheRevision(connectionId, database)) indexCompletionTables(connectionId, database, schema, tables);
    return tables;
  }

  async function listCompletionAssistantObjects(
    connectionId: string,
    database: string,
    filter: string,
    limit: number | undefined,
    schema: string | undefined,
    parentName: string | undefined,
    globalSearch: boolean,
    currentSchema: string | undefined,
    objectKinds: CompletionAssistantObjectKind[],
    caseSensitive: boolean,
    matchMode: CompletionAssistantMatchMode = "prefix",
    requestRevision = completionCacheRevision(connectionId, database),
    options: { requireComplete?: boolean } = {},
    onRemote?: CompletionRemoteObserver,
  ): Promise<SqlCompletionObject[]> {
    const databaseType = getConfig(connectionId)?.db_type;
    const oracleAssistant = isOracleCompletionDatabase(databaseType);
    const requestedSchema = schema?.trim() || currentSchema?.trim() || undefined;
    const sequenceOnly = objectKinds.length === 1 && objectKinds[0] === "sequence";
    const preferredSchema = oracleAssistant ? completionPreferredSchema(connectionId, currentSchema) : requestedSchema || (!sequenceOnly && databaseType === "postgres" ? "public" : databaseType === "mysql" ? database : undefined);
    const response = await completionAssistantSearch(
      {
        connection_id: connectionId,
        database,
        schema: oracleAssistant ? (preferredSchema ?? null) : (requestedSchema ?? null),
        object_kinds: objectKinds,
        mask: filter.trim(),
        case_sensitive: caseSensitive,
        max_results: limit ?? 200,
        global_search: globalSearch,
        parent_schema: globalSearch || sequenceOnly ? null : (schema ?? null),
        parent_name: parentName ?? null,
        match_mode: matchMode,
      },
      requestRevision,
      { onRemote },
    );
    if (options.requireComplete && response.incomplete) throw new Error("Completion metadata is incomplete");
    if (databaseType === "oceanbase-oracle" && response.fallback_used) throw new Error("OceanBase agent does not support filtered routine completion");
    const objects = completionAssistantObjects(response.candidates, preferredSchema, oracleAssistant).map((object) => ({
      ...object,
      applyName: databaseType === "oceanbase-oracle" ? undefined : databaseType === "sqlserver" && object.schema ? `${object.schema}.${object.name}` : object.applyName,
    }));
    if (requestRevision === completionCacheRevision(connectionId, database)) indexCompletionObjects(connectionId, database, schema, objects);
    return objects;
  }

  async function listCompletionAssistantColumns(
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    context?: { tableQuoted?: boolean; schemaQuoted?: boolean },
    requestRevision = completionCacheRevision(connectionId, database),
    options: CompletionRequestOptions = {},
  ): Promise<SqlCompletionColumn[]> {
    const response = await completionAssistantSearch(
      {
        connection_id: connectionId,
        database,
        schema: schema ?? null,
        object_kinds: ["column"],
        mask: "",
        case_sensitive: Boolean(context?.tableQuoted || context?.schemaQuoted),
        max_results: 500,
        parent_schema: schema ?? null,
        parent_name: table,
        match_mode: "prefix",
      },
      requestRevision,
      options,
    );
    if (options.requireComplete && response.incomplete) throw new Error("Completion metadata is incomplete");
    // A bounded assistant result cannot serve SELECT/INSERT field expansion.
    if (response.incomplete || response.candidates.length >= 500) return [];
    const columns = completionAssistantColumns(response.candidates, table, schema, context);
    if (columns.length > 0 && requestRevision === completionCacheRevision(connectionId, database)) indexCompletionColumns(connectionId, database, table, schema, columns, undefined, context);
    return columns;
  }

  function orderedSubsequenceScore(text: string, filter: string): number {
    let index = 0;
    let gaps = 0;
    for (const ch of filter) {
      const found = text.indexOf(ch, index);
      if (found < 0) return -1;
      gaps += found - index;
      index = found + 1;
    }
    return 1_000 - gaps - text.length;
  }

  function textMatchScore(candidate: string, normalized: string): number {
    const text = candidate.toLowerCase();
    if (text === normalized) return 9_000 - text.length;
    if (text.startsWith(normalized)) return 7_500 - text.length;
    // Scan the original spelling so camel-case initials survive the candidate cutoff.
    // Consume one segment at a time without allocating a split array for every table.
    const boundaries = /[\s_.:-]+|[a-z0-9]([A-Z])/g;
    let start = 0;
    let acronym = "";
    while (start < candidate.length) {
      const boundary = boundaries.exec(candidate);
      if (!boundary && start === 0) break; // A single word already failed the prefix check.
      // In "aB" the captured B starts the next segment. Skip other separators entirely.
      const end = boundary?.[1] ? boundary.index + 1 : (boundary?.index ?? candidate.length);
      if (start < end) {
        const segment = candidate.slice(start, end).toLowerCase();
        if (segment.startsWith(normalized)) return 7_200 - text.length;
        acronym += segment[0];
      }
      if (!boundary) break;
      start = boundary[1] ? end : boundaries.lastIndex;
    }
    if (acronym === normalized) return 7_100 - text.length;
    if (acronym.startsWith(normalized)) return 6_900 - text.length;
    // DataGrip-style pinyin initials for Han names, e.g. "zzj" → 总租金,
    // including ordered subsequences like "zj" → 总租金.
    if (/^[a-z0-9]+$/.test(normalized) && containsHan(text)) {
      const pinyinInitials = pinyinFirstLetters(text);
      if (pinyinInitials === normalized) return 7_050 - text.length;
      if (pinyinInitials.startsWith(normalized)) return 6_850 - text.length;
      const subsequence = orderedSubsequenceSpan(pinyinInitials, normalized);
      if (subsequence) return 5_000 - subsequence.first * 30 - subsequence.span * 10 - text.length;
    }
    if (text.includes(normalized)) return 4_000 - text.length;
    return orderedSubsequenceScore(text, normalized);
  }

  function tableMatchScore(table: SqlCompletionTable, normalized: string, preferredSchema?: string): number {
    const score = preferredSchema && table.schema?.toLowerCase() === preferredSchema ? 10_000 : 0;
    if (!normalized) return score;

    const nameScore = textMatchScore(table.name, normalized);
    const comment = table.comment?.trim() || tableCommentFromDetail(table.detail);
    const commentScore = comment ? textMatchScore(comment, normalized) : -1;

    const bestScore = Math.max(nameScore, commentScore > 0 ? commentScore - 50 : -1);
    return bestScore < 0 ? -1 : score + bestScore;
  }

  function objectMatchScore(object: SqlCompletionObject, filter: string, preferredSchema?: string): number {
    const tableLike: SqlCompletionTable = { name: object.name, schema: object.schema, comment: object.comment };
    return tableMatchScore(tableLike, filter, preferredSchema);
  }

  function indexCompletionTables(connectionId: string, database: string, schema: string | undefined, tables: SqlCompletionTable[], catalog?: string) {
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
    const exactSchema = databaseType === "postgres";
    const groups = new Map<string, SqlCompletionTable[]>();
    for (const table of tables) {
      const tableSchema = table.schema ?? schema;
      const tableCatalog = table.catalog ?? catalog;
      const key = completionTableScopeKey(connectionId, database, tableSchema, tableCatalog, exactSchema);
      const list = groups.get(key) ?? [];
      list.push({ ...table, catalog: tableCatalog, schema: tableSchema });
      groups.set(key, list);
    }
    for (const [key, group] of groups) {
      const previous = completionTableIndex.get(key)?.tables ?? [];
      touchCompletionIndex(completionTableIndex, key, {
        tables: dedupeCompletionTables([...previous, ...group], databaseType),
      });
    }
  }

  function indexCompletionObjects(connectionId: string, database: string, schema: string | undefined, objects: SqlCompletionObject[]) {
    const groups = new Map<string, SqlCompletionObject[]>();
    for (const object of objects) {
      const objectSchema = object.schema ?? schema;
      const key = completionScopeKey(connectionId, database, objectSchema);
      const list = groups.get(key) ?? [];
      list.push({ ...object, schema: objectSchema });
      groups.set(key, list);
    }
    for (const [key, group] of groups) {
      const previous = completionObjectIndex.get(key)?.objects ?? [];
      touchCompletionIndex(completionObjectIndex, key, {
        objects: dedupeCompletionObjects([...previous, ...group]),
      });
    }
  }

  function indexCompletionColumns(connectionId: string, database: string, table: string, schema: string | undefined, columns: SqlCompletionColumn[], catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }) {
    const key = completionColumnsKey(connectionId, database, table, schema, catalog, context);
    const existing = completionColumnIndex.get(key);
    const targetColumns = existing?.columns ?? columns;
    if (existing && existing.columns !== columns) {
      // Editors hold the exact array returned from the snapshot. Replace its
      // contents in place so a background revalidation reaches the tab that
      // already cached the old list without a revision event.
      existing.columns.splice(0, existing.columns.length, ...columns);
    }
    touchCompletionIndex(completionColumnIndex, key, { columns: targetColumns }, COMPLETION_COLUMN_CACHE_MAX);
    // Refresh prefix slices derived from this full list in place as well. The
    // editor caches the same arrays, so this is what makes a newly added
    // column visible in the same tab after revalidation.
    const prefixMarker = `${key}:prefix:`;
    for (const [prefixKey, entry] of completionColumnPrefixIndex) {
      if (!prefixKey.startsWith(prefixMarker)) continue;
      const prefix = prefixKey.slice(prefixMarker.length).toLowerCase();
      const filtered = targetColumns.filter((column) => column.name.toLowerCase().startsWith(prefix) || Boolean(column.comment?.toLowerCase().startsWith(prefix)));
      entry.columns.splice(0, entry.columns.length, ...filtered);
      entry.complete = true;
      entry.touched = Date.now();
    }
  }

  function indexCompletionColumnPrefix(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, columns: SqlCompletionColumn[], complete: boolean, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }) {
    touchCompletionIndex(completionColumnPrefixIndex, completionColumnPrefixKey(connectionId, database, table, schema, prefix, catalog, context), { columns, complete }, COMPLETION_COLUMN_CACHE_MAX);
  }

  // A sidebar load can finish after the connection or database cache was invalidated.
  function publishSidebarForeignKeys(connectionId: string, database: string, table: string, schema: string | undefined, catalog: string | undefined, revision: number, foreignKeys: ForeignKeyInfo[]) {
    if (revision !== completionCacheRevision(connectionId, database)) return;
    const key = completionForeignKeysKey(connectionId, database, table, schema, catalog);
    completionForeignKeysCache.value[key] = foreignKeys;
    evictOldestCacheEntries(completionForeignKeysCache.value, COMPLETION_CACHE_MAX);
    indexCompletionForeignKeys(connectionId, database, table, schema, sqlCompletionForeignKeys(foreignKeys), catalog);
  }

  function sqlCompletionForeignKeys(foreignKeys: ForeignKeyInfo[]): SqlCompletionForeignKey[] {
    return foreignKeys.map((foreignKey) => ({
      name: foreignKey.name,
      column: foreignKey.column,
      ref_schema: foreignKey.ref_schema,
      ref_table: foreignKey.ref_table,
      ref_column: foreignKey.ref_column,
    }));
  }

  function indexCompletionForeignKeys(connectionId: string, database: string, table: string, schema: string | undefined, foreignKeys: SqlCompletionForeignKey[], catalog?: string) {
    touchCompletionIndex(completionForeignKeyIndex, completionForeignKeysKey(connectionId, database, table, schema, catalog), {
      foreignKeys,
    });
  }

  function lookupLocalCompletionTables(connectionId: string, database: string, filter = "", limit?: number, schema?: string, catalog?: string, oracleScope?: OracleCompletionTableScope): SqlCompletionTable[] {
    const covered = lookupCompleteCompletionTables(connectionId, database, filter, limit, schema, false, catalog, oracleScope);
    if (covered !== undefined) return covered;
    const matchAnyDatabase = connectionUsesConnectionRootSchemaMode(getConfig(connectionId));
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
    const exactSchema = databaseType === "postgres";
    let indexedTables: SqlCompletionTable[];
    if (matchAnyDatabase) {
      // Connection-root-schema engines (Oracle, Dameng, OceanBase Oracle) share one database
      // even when tabs and sidebar tree nodes carry different database labels ("" vs schema vs service).
      const connectionPrefix = `${connectionId}:`;
      const preferredCatalog = catalog?.toLowerCase() ?? "";
      const preferredSchema = oracleScope ? undefined : schema?.toLowerCase();
      indexedTables = [...completionTableIndex.entries()]
        .filter(([key]) => key.startsWith(connectionPrefix))
        .flatMap(([, entry]) => entry.tables)
        .filter((table) => (table.catalog?.toLowerCase() ?? "") === preferredCatalog && (!preferredSchema || table.schema?.toLowerCase() === preferredSchema));
    } else {
      const scopePrefix = `${connectionId}:${database}:${catalog?.toLowerCase() ?? ""}:`;
      const allScopes = [...completionTableIndex.entries()].filter(([key]) => key.startsWith(scopePrefix)).map(([, entry]) => entry);
      const preferred = schema ? completionTableIndex.get(completionTableScopeKey(connectionId, database, schema, catalog, exactSchema)) : undefined;
      const scopes = schema && !oracleScope ? (preferred ? [preferred] : []) : allScopes;
      indexedTables = scopes.flatMap((entry) => entry.tables);
    }
    // This synchronous snapshot is consumed by an editor event. Tracking
    // every property in a large tree would retain a dependency per field.
    const treeTables = completionTablesFromTree(toRaw(treeNodes.value), connectionId, database, oracleScope ? undefined : schema, catalog, { matchAnyDatabase, exactSchema });
    // The tree snapshot already has distinct catalog/schema/name keys. Only merged
    // sources need another pass to reconcile duplicates and navigation types.
    if (!indexedTables.length) return rankCompletionTables(treeTables, filter, limit ?? 200, { schema, unique: true, oracleScope, databaseType });
    return rankCompletionTables(indexedTables.concat(treeTables), filter, limit ?? 200, { schema, oracleScope, databaseType });
  }

  function lookupCompleteCompletionTables(connectionId: string, database: string, filter = "", limit = 200, schema?: string, globalSearch = false, catalog?: string, oracleScope?: OracleCompletionTableScope): SqlCompletionTable[] | undefined {
    const complete = dorisCompletionTableLists.get(dorisCompletionTableListKey(connectionId, database, catalog));
    if (complete) return rankCompletionTables(complete.tables, filter, limit);
    const directory = completionTableDirectory(connectionId, database, schema, globalSearch, catalog, oracleScope);
    if (!directory) return undefined;
    return rankCompletionTables(directory.tables, filter, limit, { schema, oracleScope, databaseType: effectiveDatabaseTypeForConnection(getConfig(connectionId)) });
  }

  function cacheSchemaNames(key: string, names: string[]) {
    schemaListCache.value[key] = names;
    evictOldestCacheEntries(schemaListCache.value, COMPLETION_CACHE_MAX);
  }

  function clearSchemaNames(connectionId: string, database?: string) {
    if (database !== undefined) delete schemaListCache.value[`${connectionId}:${database}`];
    else {
      for (const key of Object.keys(schemaListCache.value)) {
        if (key.startsWith(`${connectionId}:`)) delete schemaListCache.value[key];
      }
    }
  }

  function clearCompletionDatabases(connectionId: string) {
    delete completionDatabasesCache.value[connectionId];
  }

  function rankCompletionTables(tables: SqlCompletionTable[], filter: string, limit: number, options: { schema?: string; unique?: boolean; oracleScope?: OracleCompletionTableScope; databaseType?: DatabaseType } = {}): SqlCompletionTable[] {
    const normalized = filter.trim().toLowerCase();
    const schema = options.schema?.toLowerCase();
    const ranked: Array<{ table: SqlCompletionTable; score: number }> = [];
    const scoped = options.oracleScope ? oracleCompletionTablesForScope(tables, options.oracleScope) : tables;
    for (const table of scoped) {
      const score = tableMatchScore(table, normalized, schema);
      if (score >= 0) ranked.push({ table, score });
    }
    ranked.sort((a, b) => b.score - a.score || a.table.name.localeCompare(b.table.name));
    if (options.unique) return ranked.slice(0, limit).map((entry) => entry.table);
    return dedupeCompletionTables(
      ranked.map((entry) => entry.table),
      options.databaseType,
    ).slice(0, limit);
  }

  function lookupLocalCompletionObjects(connectionId: string, database: string, filter = "", limit?: number, schema?: string): SqlCompletionObject[] {
    const allScopes = [...completionObjectIndex.entries()].filter(([key]) => key.startsWith(`${connectionId}:${database}:`)).map(([, entry]) => entry);
    const preferred = schema ? completionObjectIndex.get(completionScopeKey(connectionId, database, schema)) : undefined;
    const scopes = schema ? (preferred ? [preferred] : []) : allScopes;
    const normalized = filter.trim().toLowerCase();
    const preferredSchema = schema?.toLowerCase();
    const ranked = scopes
      .flatMap((entry) => entry?.objects ?? [])
      .filter((object) => getConfig(connectionId)?.db_type !== "oceanbase-oracle" || !schema || object.schema === schema)
      .map((object) => ({ object, score: objectMatchScore(object, normalized, preferredSchema) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score || a.object.name.localeCompare(b.object.name));
    return dedupeCompletionObjects(ranked.map((entry) => entry.object)).slice(0, limit ?? 200);
  }

  function lookupLocalCompletionSchemas(connectionId: string, database: string, filter = "", limit = 50): string[] {
    const config = getConfig(connectionId);
    const matchAnyDatabase = connectionUsesConnectionRootSchemaMode(config);
    const oracleMaintainedSchemas = cachedOracleMaintainedSchemas(connectionId, config);
    const exactSchema = effectiveDatabaseTypeForConnection(config) === "postgres";
    const schemas = dedupeCompletionQualifierNames([...(schemaListCache.value[`${connectionId}:${database}`] ?? []), ...completionSchemasFromTree(treeNodes.value, connectionId, database, { matchAnyDatabase, exactSchema })], exactSchema);
    const normalized = filter.trim().toLowerCase();
    return filterSchemaNamesForConnection(schemas, config, database, { oracleMaintainedSchemas })
      .filter((schema) => fuzzyTextMatch(schema, normalized))
      .sort((a, b) => tableMatchScore({ name: b }, normalized) - tableMatchScore({ name: a }, normalized))
      .slice(0, limit);
  }

  function lookupLocalCompletionDatabases(connectionId: string, filter = "", limit = 50): string[] {
    const databases = completionDatabasesCache.value[connectionId] ?? databaseNamesFromTree(connectionId);
    const normalized = filter.trim().toLowerCase();
    return databases
      .filter((database) => fuzzyTextMatch(database, normalized))
      .sort((a, b) => tableMatchScore({ name: b }, normalized) - tableMatchScore({ name: a }, normalized))
      .slice(0, limit);
  }

  function dedupeCompletionQualifierNames(names: string[], exactSchema: boolean): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const name of names) {
      const normalized = name.trim();
      if (!normalized) continue;
      const key = exactSchema ? normalized : normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(normalized);
    }
    return result;
  }

  function lookupLocalCompletionColumns(connectionId: string, database: string, table: string, schema?: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): SqlCompletionColumn[] {
    const indexed = completionColumnIndex.get(completionColumnsKey(connectionId, database, table, schema, catalog, context));
    if (indexed) return indexed.columns;
    const config = getConfig(connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(config);
    if (!schema || !isOracleCompletionDatabase(databaseType)) return [];
    const owner = context?.schemaQuoted === false ? schema.toUpperCase() : schema;
    const tableName = context?.tableQuoted === false ? table.toUpperCase() : table;
    const request = { connectionId, database, schema: owner, tableName, databaseType, catalog, driverProfile: config?.driver_profile };
    const treeUsesOwnerAsDatabase = config?.database === database && connectionUsesVisibleSchemaFilter(config);
    const cached = getCachedTableColumns(request) ?? (treeUsesOwnerAsDatabase ? getCachedTableColumns({ ...request, database: owner }) : undefined);
    return cached?.columns.map((column) => ({ name: column.name, table: tableName, schema: owner, dataType: column.data_type, isNullable: column.is_nullable, comment: column.comment })) ?? [];
  }

  function completionColumnPrefixEntry(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): { columns: SqlCompletionColumn[]; complete: boolean } | undefined {
    const normalizedPrefix = prefix.trim().toLowerCase();
    const exact = completionColumnPrefixIndex.get(completionColumnPrefixKey(connectionId, database, table, schema, normalizedPrefix, catalog, context));
    if (exact) return exact;

    const marker = `${completionColumnsKey(connectionId, database, table, schema, catalog, context)}:prefix:`;
    let reusable: { prefix: string; columns: SqlCompletionColumn[] } | undefined;
    for (const [key, entry] of completionColumnPrefixIndex) {
      if (!entry.complete || !key.startsWith(marker)) continue;
      const cachedPrefix = key.slice(marker.length);
      if (!normalizedPrefix.startsWith(cachedPrefix) || (reusable && cachedPrefix.length <= reusable.prefix.length)) continue;
      reusable = { prefix: cachedPrefix, columns: entry.columns };
    }
    if (!reusable) return undefined;
    return {
      columns: reusable.columns.filter((column) => column.name.toLowerCase().startsWith(normalizedPrefix) || Boolean(column.comment?.toLowerCase().startsWith(normalizedPrefix))),
      complete: true,
    };
  }

  function lookupLocalCompletionColumnsByPrefix(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): SqlCompletionColumn[] {
    return completionColumnPrefixEntry(connectionId, database, table, schema, prefix, catalog, context)?.columns ?? [];
  }

  function lookupLocalCompletionForeignKeys(connectionId: string, database: string, table: string, schema?: string, catalog?: string): SqlCompletionForeignKey[] {
    return completionForeignKeyIndex.get(completionForeignKeysKey(connectionId, database, table, schema, catalog))?.foreignKeys ?? [];
  }

  async function listCompletionColumnsByPrefix(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }, onRemote?: CompletionRemoteObserver): Promise<SqlCompletionColumn[]> {
    const normalizedPrefix = prefix.trim();
    if (normalizedPrefix.length < 2) return [];
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
    if (databaseType !== "postgres" && databaseType !== "mysql") return [];
    const completionTable = databaseType === "postgres" && context?.tableQuoted === false ? table.toLowerCase() : table;
    const completionSchema = schema?.trim() || (databaseType === "mysql" ? database : undefined);
    const cacheKey = completionColumnPrefixKey(connectionId, database, completionTable, completionSchema, normalizedPrefix, catalog, context);
    // Prefer a complete/full column list; it is authoritative and cheap to
    // filter locally. MySQL stores the full list without a schema
    // (database == schema), while this prefix path uses the database name, so
    // try both scopes before falling back to a prefix-only cache.
    const requestRevision = completionCacheRevision(connectionId, database);
    let fullColumnsSchema = completionSchema;
    let fullColumns = await loadPersistedCompletionColumns(connectionId, database, completionTable, completionSchema, catalog, context);
    if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
    if (fullColumns.length === 0 && completionSchema !== schema?.trim()) {
      fullColumns = await loadPersistedCompletionColumns(connectionId, database, completionTable, schema, catalog, context);
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      fullColumnsSchema = schema;
    }
    const normalized = normalizedPrefix.toLowerCase();
    function cacheFullColumnMatches(columns: SqlCompletionColumn[], resolvedSchema: string | undefined): SqlCompletionColumn[] {
      const filtered = columns.filter((column) => column.name.toLowerCase().startsWith(normalized) || Boolean(column.comment?.toLowerCase().startsWith(normalized)));
      if (!filtered.length) return [];
      // Editors retain this array across revalidation and external ALTERs.
      const key = completionColumnPrefixKey(connectionId, database, completionTable, resolvedSchema, normalizedPrefix, catalog, context);
      const existing = completionColumnPrefixIndex.get(key);
      if (existing) {
        existing.columns.splice(0, existing.columns.length, ...filtered);
        existing.complete = true;
        existing.touched = Date.now();
        return existing.columns;
      }
      indexCompletionColumnPrefix(connectionId, database, completionTable, resolvedSchema, normalizedPrefix, filtered, true, catalog, context);
      return filtered;
    }

    // PostgreSQL needs the visible relation's schema before it can load columns.
    const resolveSchema = databaseType === "postgres" && !completionSchema;
    const cold = fullColumns.length === 0;
    if (cold && !resolveSchema) {
      fullColumns = await listCompletionColumns(connectionId, database, completionTable, fullColumnsSchema, context, catalog, { forceRefresh: true });
    }
    if (fullColumns.length > 0) {
      const filtered = cacheFullColumnMatches(fullColumns, fullColumnsSchema);
      if (cold) return filtered;
      if (filtered.length > 0) {
        if (!completionColumnsCache.value[completionColumnsKey(connectionId, database, completionTable, fullColumnsSchema, catalog, context)]) {
          scheduleCompletionColumnsRevalidation(connectionId, database, completionTable, fullColumnsSchema, catalog, context);
        }
        return filtered;
      }
      const cached = completionColumnPrefixEntry(connectionId, database, completionTable, completionSchema, normalizedPrefix, catalog, context);
      if (cached?.columns.length) return cached.columns;
      // A complete local list with no match can still be stale after an
      // external ALTER. Fall through to the server rather than hiding a new
      // column for the lifetime of the cache.
    } else {
      const cached = completionColumnPrefixEntry(connectionId, database, completionTable, completionSchema, normalizedPrefix, catalog, context);
      if (cached) return cached.columns;
    }
    const matches = await withCompletionInFlight(
      `column-prefix:${requestRevision}:${cacheKey}`,
      async (track) => {
        if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
        const existing = completionColumnPrefixIndex.get(cacheKey);
        if (existing) return existing.columns;
        await ensureConnected(connectionId);
        const response = await completionAssistantSearch(
          {
            connection_id: connectionId,
            database,
            schema: completionSchema ?? null,
            object_kinds: ["column"],
            mask: normalizedPrefix,
            max_results: 128,
            parent_schema: completionSchema ?? null,
            parent_name: completionTable,
            match_mode: "prefix",
          },
          requestRevision,
          { onRemote: track },
        );
        const columns = completionAssistantColumns(response.candidates, completionTable, completionSchema, databaseType === "postgres" ? { tableQuoted: true, schemaQuoted: true } : context);
        if ((!columns.length || (!fullColumns.length && !resolveSchema)) && requestRevision === completionCacheRevision(connectionId, database)) {
          indexCompletionColumnPrefix(connectionId, database, completionTable, completionSchema, normalizedPrefix, columns, !response.incomplete, catalog, context);
        }
        return columns;
      },
      { scope: completionLimiterScope(connectionId, database), kind: "column-prefix" },
      onRemote,
    );
    if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
    if (!matches.length) return [];
    if (resolveSchema) {
      // The assistant resolves search_path. Never guess public or combine
      // identically named tables from different schemas.
      const visibleSchema = matches[0]?.schema;
      if (!visibleSchema) return matches.every((column) => !column.schema) ? matches : [];
      if (!matches.every((column) => column.schema === visibleSchema)) return [];
      fullColumnsSchema = visibleSchema;
    } else if (!fullColumns.length) {
      return matches;
    }

    // The probe is limited to 128 rows. Refilter the whole table outside the
    // prefix limiter so the column request can acquire its own slot.
    const refreshed = await listCompletionColumns(connectionId, database, completionTable, fullColumnsSchema, context, catalog, { forceRefresh: true, onRemote });
    if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
    return refreshed.length ? cacheFullColumnMatches(refreshed, fullColumnsSchema) : matches;
  }

  function databaseNamesFromTree(connectionId: string): string[] {
    const node = findConnectionNode(connectionId);
    if (!node?.children) return [];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const child of node.children) {
      if (child.type !== "database" || !child.database) continue;
      const key = child.database.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(child.database);
    }
    return names;
  }

  async function listCompletionDatabases(connectionId: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    if (completionDatabasesCache.value[connectionId]) {
      return completionDatabasesCache.value[connectionId];
    }
    return withCompletionInFlight(
      `${connectionId}:completion-databases`,
      async (track) => {
        await ensureConnected(connectionId);
        const revision = completionCacheRevision(connectionId);
        const config = getConfig(connectionId);
        const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
        const connectionRevision = connectionStateRevision(connectionId);
        const generation = metadataGenerationFor(connectionId);
        const databases = await track(api.listDatabases(connectionId));
        const current = getConfig(connectionId);
        if (!current || !connectedIds.value.has(connectionId) || revision !== completionCacheRevision(connectionId) || connectionRevision !== connectionStateRevision(connectionId) || generation !== metadataGenerationFor(connectionId) || fingerprint !== connectionConfigFingerprint(current))
          return [];
        setDatabaseCompatibilityModesFromDatabases(connectionId, databases);
        completionDatabasesCache.value[connectionId] = filterDatabaseNamesForConnection(
          databases.map((database) => database.name),
          current,
        );
        evictOldestCacheEntries(completionDatabasesCache.value, COMPLETION_CACHE_MAX);
        return completionDatabasesCache.value[connectionId];
      },
      { scope: completionLimiterScope(connectionId), kind: "databases" },
      onRemote,
    );
  }

  async function getSqlServerCompletionContext(connectionId: string, database: string): Promise<SqlServerCompletionContext> {
    const cacheKey = `${connectionId}:${database}`;
    if (sqlServerCompletionContextCache.value[cacheKey]) {
      return sqlServerCompletionContextCache.value[cacheKey];
    }
    return withCompletionInFlight(`${cacheKey}:sqlserver-completion-context`, async () => {
      await ensureConnected(connectionId);
      const context = await api.getSqlServerCompletionContext(connectionId, database);
      sqlServerCompletionContextCache.value[cacheKey] = context;
      evictOldestCacheEntries(sqlServerCompletionContextCache.value, COMPLETION_CACHE_MAX);
      return context;
    });
  }

  async function listCompletionSchemas(connectionId: string, database: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    const config = getConfig(connectionId);
    const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
    const showSystemSchemas = config?.show_system_schemas === true;
    const revision = schemaChoiceRevision(connectionId, database);
    const generation = metadataGenerationFor(connectionId, database);
    const connectionRevision = connectionStateRevision(connectionId);
    const [schemas, oracleMaintainedSchemas] = await Promise.all([readSharedSchemaInfos(connectionId, database, false, true, false, onRemote), readOracleMaintainedSchemas(connectionId, database, false, false)]);
    const currentConfig = getConfig(connectionId);
    if (
      revision !== schemaChoiceRevision(connectionId, database) ||
      generation !== metadataGenerationFor(connectionId, database) ||
      connectionRevision !== connectionStateRevision(connectionId) ||
      showSystemSchemas !== (currentConfig?.show_system_schemas === true) ||
      fingerprint !== (currentConfig ? connectionConfigFingerprint(currentConfig) : undefined)
    )
      return [];
    return filterSchemaNamesForConnection(
      schemas.map((schema) => schema.name),
      currentConfig,
      database,
      { oracleMaintainedSchemas },
    );
  }

  async function listElasticsearchCompletionIndices(connectionId: string, database: string, options: { activateConnection?: boolean; allowConnection?: boolean } = {}): Promise<string[]> {
    const cacheKey = `${connectionId}:${database}`;
    const cached = elasticsearchCompletionIndicesCache.value[cacheKey];
    if (cached) return cached;
    if (options.allowConnection !== false) {
      await ensureConnected(connectionId, { activate: options.activateConnection !== false });
    } else if (!connectedIds.value.has(connectionId)) {
      return [];
    }
    const revision = completionCacheRevision(connectionId, database);
    return withCompletionInFlight(`${cacheKey}:es-indices:${revision}`, async () => {
      const indices = await api.elasticsearchListIndices(connectionId);
      if (revision !== completionCacheRevision(connectionId, database)) return listElasticsearchCompletionIndices(connectionId, database, options);
      elasticsearchCompletionIndicesCache.value[cacheKey] = indices;
      evictOldestCacheEntries(elasticsearchCompletionIndicesCache.value, COMPLETION_CACHE_MAX);
      return indices;
    });
  }

  async function listElasticsearchCompletionFields(connectionId: string, index: string): Promise<ElasticsearchCompletionField[]> {
    if (!index) return [];
    const cacheKey = `${connectionId}:${index}`;
    const cached = elasticsearchCompletionFieldsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:es-fields`, async () => {
      await ensureConnected(connectionId);
      const mapping = await api.elasticsearchGetIndexMetadata(connectionId, index, "mapping");
      const fields = flattenElasticsearchMappingFields(mapping);
      elasticsearchCompletionFieldsCache.value[cacheKey] = fields;
      evictOldestCacheEntries(elasticsearchCompletionFieldsCache.value, COMPLETION_CACHE_MAX);
      return fields;
    });
  }

  // Upper bound on cached key names per db, to keep completion memory bounded
  // (Redis can hold far more keys than we ever want resident for autocomplete).
  const REDIS_COMPLETION_KEYS_MAX = 1000;
  // `\\xNN` is binary only when it has an even number of preceding slashes.
  const BINARY_REDIS_KEY_ESCAPE = /(^|[^\\])(?:\\\\)*\\x[0-9a-f]{2}/i;

  async function listRedisCompletionKeys(connectionId: string, database: string): Promise<string[]> {
    if (!database) return [];
    const cacheKey = `${connectionId}:${database}`;
    const cached = redisCompletionKeysCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:redis-keys`, async () => {
      await ensureConnected(connectionId);
      const pageSize = getConfig(connectionId)?.redis_scan_page_size ?? REDIS_SCAN_PAGE_SIZE_DEFAULT;
      // Bounded multi-round SCAN: trade coverage for latency/memory safety.
      const result = await api.redisScanKeysBatch(connectionId, Number(database), 0, "*", pageSize, 6, false);
      const keys = result.keys
        .map((key) => key.key_display)
        .filter((key) => !BINARY_REDIS_KEY_ESCAPE.test(key))
        .slice(0, REDIS_COMPLETION_KEYS_MAX);
      redisCompletionKeysCache.value[cacheKey] = keys;
      evictOldestCacheEntries(redisCompletionKeysCache.value, COMPLETION_CACHE_MAX);
      return keys;
    });
  }

  async function listRedisCompletionCommandDocs(connectionId: string, database: string): Promise<RedisCommandDocumentation[]> {
    const cached = redisCommandDocsCache.value[connectionId];
    if (cached) return cached;
    return withCompletionInFlight(`${connectionId}:redis-command-docs`, async () => {
      const generation = redisCommandDocsCacheGeneration.get(connectionId) ?? 0;
      await ensureConnected(connectionId);
      const db = Number.parseInt(database, 10) || 0;
      let docs: RedisCommandDocumentation[];
      try {
        // Redis recommends COMMAND DOCS for complete, version-aware client metadata.
        const docsResult = await api.redisExecuteCommand(connectionId, db, "COMMAND DOCS");
        docs = parseRedisCommandDocumentation(docsResult.value);
        try {
          const catalogResult = await api.redisExecuteCommand(connectionId, db, "COMMAND");
          docs = mergeRedisCommandDocumentation(docs, parseRedisCommandCatalog(catalogResult.value));
        } catch {
          // Documentation still provides useful grammar when COMMAND is restricted.
        }
      } catch (docsError) {
        // Redis before 7.0 lacks COMMAND DOCS; COMMAND still reports its actual command inventory.
        try {
          const result = await api.redisExecuteCommand(connectionId, db, "COMMAND");
          docs = parseRedisCommandCatalog(result.value);
        } catch {
          throw docsError;
        }
      }
      if ((redisCommandDocsCacheGeneration.get(connectionId) ?? 0) === generation) {
        redisCommandDocsCache.value[connectionId] = docs;
        evictOldestCacheEntries(redisCommandDocsCache.value, COMPLETION_CACHE_MAX);
      }
      return docs;
    });
  }

  async function listMongoCompletionCollections(connectionId: string, database: string, options: { forceRefresh?: boolean } = {}): Promise<string[]> {
    if (!database) return [];
    const cacheKey = `${connectionId}:${database}`;
    const requestRevision = completionCacheRevision(connectionId, database);
    if (!options.forceRefresh) {
      const cached = mongoCompletionCollectionsCache.value[cacheKey];
      if (cached) return cached;
      const persisted = await loadPersistedMongoCompletionCollections(connectionId, database);
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      if (persisted.length > 0) {
        mongoCompletionCollectionsCache.value[cacheKey] = persisted;
        evictOldestCacheEntries(mongoCompletionCollectionsCache.value, COMPLETION_COLUMN_CACHE_MAX);
        scheduleMongoCompletionRevalidation("collections", connectionId, database, "", cacheKey);
        return persisted;
      }
    }
    return withCompletionInFlight(`${cacheKey}:mongo-collections`, async () => {
      await ensureConnected(connectionId);
      const collections = sortSidebarNames((await api.mongoListCollections(connectionId, database)).map((c) => c.name));
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      if (collections.length > 0 || !options.forceRefresh) {
        mongoCompletionCollectionsCache.value[cacheKey] = collections;
        evictOldestCacheEntries(mongoCompletionCollectionsCache.value, COMPLETION_COLUMN_CACHE_MAX);
      }
      if (collections.length > 0) savePersistedMongoCompletionCollections(connectionId, database, collections);
      return collections;
    });
  }

  async function listMongoCompletionFields(connectionId: string, database: string, collection: string, options: { forceRefresh?: boolean } = {}): Promise<MongoCompletionField[]> {
    if (!database || !collection) return [];
    const cacheKey = `${connectionId}:${database}:${collection}`;
    const requestRevision = completionCacheRevision(connectionId, database);
    if (!options.forceRefresh) {
      const cached = mongoCompletionFieldsCache.value[cacheKey];
      if (cached) return cached;
      const persisted = await loadPersistedMongoCompletionFields(connectionId, database, collection);
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      if (persisted.length > 0) {
        mongoCompletionFieldsCache.value[cacheKey] = persisted;
        evictOldestCacheEntries(mongoCompletionFieldsCache.value, COMPLETION_COLUMN_CACHE_MAX);
        scheduleMongoCompletionRevalidation("fields", connectionId, database, collection, cacheKey);
        return persisted;
      }
    }
    return withCompletionInFlight(`${cacheKey}:mongo-fields`, async () => {
      await ensureConnected(connectionId);
      let result;
      try {
        result = await api.mongoAggregateDocuments(connectionId, database, collection, '[{"$sample":{"size":100}}]', 100, JSON.stringify({ maxTimeMS: 5000 }));
      } catch {
        // Field inference needs only the sample, so skip the separate collection count.
        result = await api.mongoFindDocuments(connectionId, database, collection, 0, 100, "{}", undefined, undefined, undefined, undefined, false);
      }
      const sampled = result.extended_documents?.length === result.documents.length ? result.extended_documents : result.documents;
      const fields = inferMongoCompletionFields(sampled ?? []);
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      if (fields.length > 0 || !options.forceRefresh) {
        mongoCompletionFieldsCache.value[cacheKey] = fields;
        evictOldestCacheEntries(mongoCompletionFieldsCache.value, COMPLETION_COLUMN_CACHE_MAX);
      }
      if (fields.length > 0) savePersistedMongoCompletionFields(connectionId, database, collection, fields);
      return fields;
    });
  }

  async function listMongoCompletionIndexes(connectionId: string, database: string, collection: string, options: { forceRefresh?: boolean } = {}): Promise<MongoCompletionIndex[]> {
    if (!database || !collection) return [];
    const cacheKey = `${connectionId}:${database}:${collection}`;
    const requestRevision = completionCacheRevision(connectionId, database);
    if (!options.forceRefresh) {
      const cached = mongoCompletionIndexesCache.value[cacheKey];
      if (cached) return cached;
      const persisted = await loadPersistedMongoCompletionIndexes(connectionId, database, collection);
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      if (persisted.length > 0) {
        mongoCompletionIndexesCache.value[cacheKey] = persisted;
        evictOldestCacheEntries(mongoCompletionIndexesCache.value, COMPLETION_COLUMN_CACHE_MAX);
        scheduleMongoCompletionRevalidation("indexes", connectionId, database, collection, cacheKey);
        return persisted;
      }
    }
    return withCompletionInFlight(`${cacheKey}:mongo-indexes`, async () => {
      await ensureConnected(connectionId);
      const specs = (await api.mongoListIndexSpecs(connectionId, database, collection)) ?? [];
      const indexes = specs.map((spec) => ({
        name: spec.name,
        keyPattern: formatMongoIndexKeyPattern(spec.keys),
      }));
      if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
      if (indexes.length > 0 || !options.forceRefresh) {
        mongoCompletionIndexesCache.value[cacheKey] = indexes;
        evictOldestCacheEntries(mongoCompletionIndexesCache.value, COMPLETION_COLUMN_CACHE_MAX);
      }
      if (indexes.length > 0) savePersistedMongoCompletionIndexes(connectionId, database, collection, indexes);
      return indexes;
    });
  }

  // Map a Salesforce describe column to a SOQL completion field. The backend packs
  // relationshipName / referenceTo / label into ColumnInfo.extra (JSON) and active
  // picklist values into enum_values; parse defensively since extra may be absent.
  function soqlFieldFromColumnInfo(column: ColumnInfo): SoqlCompletionField {
    let extra: { relationshipName?: string; referenceTo?: string[]; label?: string } | null = null;
    if (column.extra) {
      try {
        extra = JSON.parse(column.extra);
      } catch {
        extra = null;
      }
    }
    return {
      name: column.name,
      type: column.data_type || undefined,
      label: extra?.label ?? column.comment ?? undefined,
      picklistValues: column.enum_values?.length ? column.enum_values : undefined,
      relationshipName: extra?.relationshipName ?? undefined,
      referenceTo: extra?.referenceTo?.length ? extra.referenceTo : undefined,
    };
  }

  async function listSoqlCompletionObjects(connectionId: string, database: string): Promise<SoqlCompletionObject[]> {
    // No `database` guard: the Salesforce backend ignores the database parameter
    // (the whole org is one synthesized database), and a restored query tab can
    // legitimately carry an empty database while the connection still works.
    const cacheKey = `${connectionId}:${database}`;
    const cached = soqlCompletionObjectsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:soql-objects`, async () => {
      await ensureConnected(connectionId);
      const tables = await api.listTables(connectionId, database, "");
      const labelByName = new Map(tables.map((t) => [t.name, t.comment ?? undefined]));
      const objects = sortSidebarNames(tables.map((t) => t.name)).map((name) => ({ name, label: labelByName.get(name) }));
      // Never cache an empty list: a transient failure would otherwise stick for the
      // whole session and silently degrade SOQL completion to keywords-only.
      if (objects.length > 0) {
        soqlCompletionObjectsCache.value[cacheKey] = objects;
        evictOldestCacheEntries(soqlCompletionObjectsCache.value, COMPLETION_CACHE_MAX);
      }
      return objects;
    });
  }

  async function listSoqlCompletionFields(connectionId: string, database: string, objectName: string): Promise<SoqlCompletionField[]> {
    if (!objectName) return [];
    const cacheKey = `${connectionId}:${database}:${objectName}`;
    const cached = soqlCompletionFieldsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:soql-fields`, async () => {
      await ensureConnected(connectionId);
      // Backed by the driver's in-memory describe cache, so repeated loads (e.g. one
      // per keystroke while traversing a relationship) do not re-hit the Salesforce API.
      const columns = await tableReads.getColumns(connectionId, database, "", objectName);
      const fields = columns.map(soqlFieldFromColumnInfo);
      // Never cache an empty list: a transient describe failure would otherwise stick
      // and make field completion silently vanish for this object all session.
      if (fields.length > 0) {
        soqlCompletionFieldsCache.value[cacheKey] = fields;
        evictOldestCacheEntries(soqlCompletionFieldsCache.value, COMPLETION_CACHE_MAX);
      }
      return fields;
    });
  }

  /**
   * Identity behind a Salesforce connection (`GET /services/oauth2/userinfo` plus an
   * admin probe), resolved at most once per connection and cached for the session.
   * Deliberately failure-tolerant: the toolbar badge and the non-admin hint on the
   * DML confirmation are advisory, so a failed lookup returns null instead of
   * surfacing an error or blocking an edit.
   */
  async function loadSalesforceCurrentUser(connectionId: string): Promise<SalesforceCurrentUser | null> {
    if (!connectionId) return null;
    const cached = salesforceCurrentUserCache.value[connectionId];
    if (cached) return cached;
    try {
      return await withCompletionInFlight(`${connectionId}:salesforce-current-user`, async () => {
        await ensureConnected(connectionId);
        const user = await api.salesforceCurrentUser(connectionId);
        // Never cache an identity-less result: a partial failure would otherwise
        // stick for the session and keep the badge blank.
        if (user && (user.userId || user.username)) {
          salesforceCurrentUserCache.value[connectionId] = user;
          evictOldestCacheEntries(salesforceCurrentUserCache.value, COMPLETION_CACHE_MAX);
        }
        return user ?? null;
      });
    } catch (error) {
      console.debug("[salesforce] current user lookup failed", error);
      return null;
    }
  }

  /** Last known Salesforce identity for a connection, or null before it resolves. */
  function salesforceCurrentUser(connectionId: string): SalesforceCurrentUser | null {
    return salesforceCurrentUserCache.value[connectionId] ?? null;
  }

  function listCompletionTableMetadata(connectionId: string, database: string, schema: string, filter?: string, limit?: number, catalog?: string): Promise<TableInfo[]> {
    if (catalog) return api.listTables(connectionId, database, schema, filter, limit, undefined, undefined, catalog);
    return api.listTables(connectionId, database, schema, filter, limit);
  }

  function dorisCompletionTableListKey(connectionId: string, database: string, catalog?: string): string {
    return `${connectionId}:${database}:${JSON.stringify(catalog ?? "")}`;
  }

  async function listDorisCompletionTables(connectionId: string, database: string, filter: string, limit: number | undefined, catalog: string | undefined, options: CompletionTableOptions): Promise<SqlCompletionTable[]> {
    // Doris enumerates the whole database on the server even for a filtered
    // listTables call. Share that list across prefetch, tabs, and typed prefixes.
    const scopeKey = dorisCompletionTableListKey(connectionId, database, catalog);
    if (!dorisCompletionTableLists.has(scopeKey) && (options.allowConnection !== false || connectedIds.value.has(connectionId))) {
      const revision = completionCacheRevision(connectionId, database);
      await withCompletionInFlight(
        `${scopeKey}:doris-tables:${revision}`,
        async (track) => {
          if (options.allowConnection !== false) await ensureConnected(connectionId, { activate: options.activateConnection !== false });
          const querySchema = catalog ? "" : connectionDatabaseMetadataSchema(getConfig(connectionId), database);
          const tables = await track(listCompletionTableMetadata(connectionId, database, querySchema, undefined, undefined, catalog));
          if (revision === completionCacheRevision(connectionId, database)) {
            touchCompletionIndex(dorisCompletionTableLists, scopeKey, { tables: tableInfosToCompletionTables(tables, undefined, catalog) });
          }
        },
        { scope: completionLimiterScope(connectionId, database), kind: "tables" },
        options.onRemote,
      );
    }
    const complete = dorisCompletionTableLists.get(scopeKey);
    return complete ? rankCompletionTables(complete.tables, filter, limit ?? complete.tables.length) : lookupLocalCompletionTables(connectionId, database, filter, limit, undefined, catalog);
  }

  async function listCompletionTables(connectionId: string, database: string, filter = "", limit?: number, schema?: string, globalSearch = false, currentSchema?: string, catalog?: string, options: CompletionTableOptions = {}): Promise<SqlCompletionTable[]> {
    const trimmedFilter = filter.trim();
    const config = getConfig(connectionId);
    if (config?.db_type === "elasticsearch") {
      // The completion list includes aliases, which Elasticsearch SQL accepts as index names.
      const names = await listElasticsearchCompletionIndices(connectionId, database, options);
      const tables = tableInfosToCompletionTables(names.map((name) => ({ name, table_type: "INDEX" })));
      const matches = rankCompletionTables(tables, trimmedFilter, limit ?? tables.length);
      indexCompletionTables(connectionId, database, schema, matches, catalog);
      return matches;
    }
    if (config?.db_type === "doris" || (config?.db_type === "mysql" && config.driver_profile?.toLowerCase() === "doris")) {
      return listDorisCompletionTables(connectionId, database, trimmedFilter, limit, catalog, options);
    }
    const normalizedFilter = trimmedFilter.toLowerCase();
    const databaseType = effectiveDatabaseTypeForConnection(config);
    const oracleScope = isOracleCompletionDatabase(databaseType) && !globalSearch ? (options.oracleScope ?? { schema: schema?.toUpperCase() ?? currentSchema, includePublicSynonyms: !schema }) : undefined;
    if (!options.verifySchemaMetadata) {
      const covered = lookupCompleteCompletionTables(connectionId, database, trimmedFilter, limit, schema, globalSearch, catalog, oracleScope);
      if (covered !== undefined) return covered;
      if (hasPendingDirectories()) {
        const directory = await waitForCompletionTableDirectory(connectionId, database, schema, globalSearch, catalog, oracleScope, options.onRemote);
        if (directory !== undefined) return rankCompletionTables(directory, trimmedFilter, limit ?? 200, { schema, oracleScope, databaseType });
      }
    }
    const localTablesForScope = (mask: string, maximum = limit) => lookupLocalCompletionTables(connectionId, database, mask, maximum, schema, catalog, oracleScope);
    const scopeTables = (tables: SqlCompletionTable[]) => (oracleScope ? oracleCompletionTablesForScope(tables, oracleScope) : tables);
    const scopedTableMetadata = (tables: TableInfo[]) => (oracleScope?.schema && oracleScope.schema !== oracleScope.schema.toUpperCase() ? [] : tables);
    if (oracleScope && !oracleScope.schema) return localTablesForScope(trimmedFilter);
    // Remote queries (Dameng/Oracle) are case-sensitive, so the cache key must
    // preserve original casing — otherwise "TEST" and "test" collide and the
    // second lookup returns the first's stale results. Local lookups below stay
    // case-insensitive because rankCompletionTables normalizes internally.
    const relaxedFilter = relaxedCompletionTableFilter(trimmedFilter);
    const cacheKey = `${connectionId}:${database}:${catalog ?? ""}:${trimmedFilter}:${limit ?? ""}:${schema ?? ""}:${globalSearch ? "global" : "scoped"}:${currentSchema ?? ""}:${options.verifySchemaMetadata ? "verified" : "indexed"}:${JSON.stringify(oracleScope)}:${options.requireComplete ? "complete" : "best-effort"}`;
    const dedupeTables = (tables: SqlCompletionTable[]) => dedupeCompletionTables(tables, databaseType);
    const searchPathOnly = databaseType === "postgres" && !schema && !globalSearch && !currentSchema;
    const cachedTables = completionTablesCache.value[cacheKey];
    if (cachedTables) {
      // The local index also contains tables outside the active search_path.
      if (searchPathOnly) return cachedTables;
      const localTables = localTablesForScope(trimmedFilter);
      if (localTables.length === 0) return scopeTables(cachedTables);
      const mergedTables = dedupeTables(scopeTables([...localTables, ...cachedTables]));
      completionTablesCache.value[cacheKey] = limit ? mergedTables.slice(0, limit) : mergedTables;
      indexCompletionTables(connectionId, database, schema, completionTablesCache.value[cacheKey], catalog);
      return completionTablesCache.value[cacheKey];
    }
    const requestRevision = completionCacheRevision(connectionId, database);

    const result = await withCompletionInFlight(
      `${cacheKey}:tables:${requestRevision}`,
      async (track) => {
        const requestOptions = { ...options, onRemote: track };
        if (options.allowConnection === false) {
          if (!connectedIds.value.has(connectionId)) return localTablesForScope(trimmedFilter);
        } else {
          await ensureConnected(connectionId, { activate: options.activateConnection !== false });
        }

        if (isSchemaAwareDatabase(connectionId)) {
          if (normalizedFilter || limit) {
            let results: SqlCompletionTable[] = [];
            let assistantCompleted = false;
            try {
              results = await listCompletionAssistantTables(connectionId, database, trimmedFilter, limit, schema, globalSearch, currentSchema, requestRevision, "prefix", requestOptions);
              assistantCompleted = true;
              if (shouldWidenCompletionMatch(trimmedFilter, results.length, limit)) {
                try {
                  const widenedTables = await listCompletionAssistantTables(connectionId, database, trimmedFilter, limit, schema, globalSearch, currentSchema, requestRevision, "contains", requestOptions);
                  results = dedupeTables([...results, ...widenedTables]);
                } catch {
                  // Keep the prefix matches when the widened lookup is unavailable.
                }
              }
            } catch (error) {
              if (options.requireComplete) throw error;
              if (searchPathOnly) return [];
              const fallbackSchema = schema?.trim() || (!globalSearch ? currentSchema?.trim() || objectListSchemaForConnection(config) || undefined : undefined);
              if (fallbackSchema) {
                try {
                  const tables = await track(listCompletionTableMetadata(connectionId, database, fallbackSchema, trimmedFilter, limit, catalog));
                  results = tableInfosToCompletionTables(scopedTableMetadata(tables), fallbackSchema, catalog);
                } catch (error) {
                  if (!oracleScope) throw error;
                  results = localTablesForScope(trimmedFilter);
                }
              } else {
                results = localTablesForScope(normalizedFilter);
              }
            }
            if (assistantCompleted && schema && options.verifySchemaMetadata) {
              try {
                const tables = await track(listCompletionTableMetadata(connectionId, database, schema, trimmedFilter, limit, catalog));
                results = dedupeTables([...tableInfosToCompletionTables(scopedTableMetadata(tables), schema, catalog), ...results]);
              } catch {
                // The completion index still provides a best-effort result when
                // authoritative metadata is temporarily unavailable.
              }
            }
            if (results.length === 0 && relaxedFilter && !searchPathOnly) {
              if (globalSearch) {
                try {
                  results = await listCompletionAssistantTables(connectionId, database, relaxedFilter, expandedCompletionLimit(limit), schema, true, currentSchema, requestRevision, "prefix", requestOptions);
                } catch {
                  results = [];
                }
              } else if (schema) {
                try {
                  const tables = await track(listCompletionTableMetadata(connectionId, database, schema, relaxedFilter, expandedCompletionLimit(limit), catalog));
                  results = tableInfosToCompletionTables(scopedTableMetadata(tables), schema, catalog);
                } catch {
                  results = [];
                }
              } else {
                results = localTablesForScope(relaxedFilter, expandedCompletionLimit(limit));
              }
            }
            results = scopeTables(results);
            const limitedTables = limit ? dedupeTables(results).slice(0, limit) : results;
            if (requestRevision !== completionCacheRevision(connectionId, database)) return undefined;
            completionTablesCache.value[cacheKey] = limitedTables;
            indexCompletionTables(connectionId, database, undefined, limitedTables, catalog);
            evictOldestCacheEntries(completionTablesCache.value, COMPLETION_TABLE_CACHE_MAX);
            return completionTablesCache.value[cacheKey];
          }

          let scopedTables: SqlCompletionTable[];
          if (schema) {
            const tables = await track(listCompletionTableMetadata(connectionId, database, schema, undefined, undefined, catalog));
            scopedTables = tableInfosToCompletionTables(scopedTableMetadata(tables), schema, catalog);
          } else {
            scopedTables = localTablesForScope(normalizedFilter);
          }
          scopedTables = scopeTables(scopedTables);
          if (requestRevision !== completionCacheRevision(connectionId, database)) return undefined;
          completionTablesCache.value[cacheKey] = scopedTables;
          indexCompletionTables(connectionId, database, undefined, completionTablesCache.value[cacheKey], catalog);
          evictOldestCacheEntries(completionTablesCache.value, COMPLETION_TABLE_CACHE_MAX);
          return completionTablesCache.value[cacheKey];
        }

        const querySchema = catalog ? "" : connectionDatabaseMetadataSchema(config, database);
        let tables = await track(listCompletionTableMetadata(connectionId, database, querySchema, trimmedFilter, limit, catalog));
        const supportsPrefixSearch = config?.db_type === "sqlite" || (config?.db_type === "mysql" && effectiveDatabaseTypeForConnection(config) === "mysql");
        let leadingMatches: SqlCompletionTable[] = [];
        if (supportsPrefixSearch && !catalog && normalizedFilter && limit && tables.length >= limit) {
          // The generic metadata page can fill up with substring, fuzzy, or
          // comment matches before reaching a table whose name starts with the prefix.
          try {
            const response = await completionAssistantSearch({ connection_id: connectionId, database, schema: querySchema || null, object_kinds: ["table", "view"], mask: trimmedFilter, max_results: limit, match_mode: "prefix" }, requestRevision, requestOptions);
            leadingMatches = completionAssistantTables(response.candidates)
              .filter((table) => table.name.toLowerCase().startsWith(normalizedFilter))
              .map((table) => ({ ...table, schema: undefined }));
          } catch {
            // Retain the broad results if prefix search is unavailable.
          }
        }
        if (tables.length === 0 && relaxedFilter) {
          tables = await track(listCompletionTableMetadata(connectionId, database, querySchema, relaxedFilter, expandedCompletionLimit(limit), catalog));
        }
        if (requestRevision !== completionCacheRevision(connectionId, database)) return undefined;
        const broadMatches = tableInfosToCompletionTables(tables, undefined, catalog);
        const matches = leadingMatches.length > 0 ? dedupeTables([...leadingMatches, ...broadMatches]) : broadMatches;
        completionTablesCache.value[cacheKey] = limit ? matches.slice(0, limit) : matches;
        indexCompletionTables(connectionId, database, schema, completionTablesCache.value[cacheKey], catalog);
        evictOldestCacheEntries(completionTablesCache.value, COMPLETION_TABLE_CACHE_MAX);
        return completionTablesCache.value[cacheKey];
      },
      { scope: completionLimiterScope(connectionId, database), kind: "tables" },
      options.onRemote,
    );
    // Retry outside the limiter and the in-flight promise. A table-only
    // invalidation can change the revision while the listing is still queued.
    return result ?? listCompletionTables(connectionId, database, filter, limit, schema, globalSearch, currentSchema, catalog, options);
  }

  function relaxedCompletionTableFilter(filter: string): string | undefined {
    if (filter.length < 3) return undefined;
    return filter.slice(0, 2);
  }

  function expandedCompletionLimit(limit?: number): number | undefined {
    if (!limit) return limit;
    return Math.min(Math.max(limit * 3, limit), 1000);
  }

  function dedupeCompletionTables(tables: SqlCompletionTable[], databaseType?: DatabaseType): SqlCompletionTable[] {
    const indexByKey = new Map<string, number>();
    const deduped: SqlCompletionTable[] = [];
    for (const table of tables) {
      const key = isOracleCompletionDatabase(databaseType) ? oracleCompletionTableIdentity(table) : completionTableIdentity(table, databaseType === "postgres");
      const existingIndex = indexByKey.get(key);
      if (existingIndex != null) {
        const existing = deduped[existingIndex];
        // Loaded tree metadata can distinguish materialized views even when an older completion endpoint only reports VIEW.
        const detail = existing.detail ?? table.detail;
        deduped[existingIndex] = {
          ...table,
          ...existing,
          ...(detail ? { detail } : {}),
          type: mergeSqlObjectNavigationType(existing.type, table.type),
        };
        continue;
      }
      indexByKey.set(key, deduped.length);
      deduped.push(table);
    }
    return deduped;
  }

  function normalizeCompletionIdentifier(name?: string | null): string {
    if (!name) return "";
    const trimmed = name.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("`") && trimmed.endsWith("`")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      return trimmed.slice(1, -1);
    }
    return trimmed.toLowerCase();
  }

  async function listCompletionObjects(
    connectionId: string,
    database: string,
    filter = "",
    limit?: number,
    schema?: string,
    parentName?: string,
    globalSearch = false,
    currentSchema?: string,
    objectKinds: CompletionAssistantObjectKind[] = ["routine"],
    caseSensitive = false,
    request: CompletionRequestOptions | CompletionRemoteObserver = {},
  ): Promise<SqlCompletionObject[]> {
    const options = typeof request === "function" ? { onRemote: request } : request;
    const normalizedFilter = filter.trim().toLowerCase();
    const cacheFilter = caseSensitive ? filter.trim() : normalizedFilter;
    const databaseType = getConfig(connectionId)?.db_type;
    const filteredRoutineAssistant = !!databaseType && FILTERED_ROUTINE_COMPLETION_DATABASES.has(databaseType) && (!!normalizedFilter || typeof limit === "number" || !!parentName || globalSearch);
    const cacheScope =
      databaseType === "oceanbase-oracle" && filteredRoutineAssistant
        ? `${connectionId}:${database}:${JSON.stringify([schema, parentName, cacheFilter, limit, globalSearch, currentSchema, [...objectKinds].sort(), caseSensitive])}`
        : filteredRoutineAssistant
          ? `${connectionId}:${database}:${schema ?? ""}:${parentName ?? ""}:${cacheFilter}:${limit ?? ""}:${globalSearch ? "global" : "scoped"}:${currentSchema ?? ""}:${[...objectKinds].sort().join(",")}:${caseSensitive ? "case-sensitive" : "case-insensitive"}`
          : `${connectionId}:${database}:${schema ?? ""}`;
    const cacheKey = options.requireComplete ? `${cacheScope}:complete` : cacheScope;
    if (!completionObjectsCache.value[cacheKey]) {
      const requestRevision = completionCacheRevision(connectionId, database);
      await withCompletionInFlight(
        `${cacheKey}:objects:${requestRevision}`,
        async (track) => {
          await ensureConnected(connectionId);
          const listUnfiltered = () =>
            isSchemaAwareDatabase(connectionId) ? listSchemaAwareCompletionObjects(connectionId, database, schema, track, options.requireComplete) : track(api.listCompletionObjects(connectionId, database, connectionDatabaseMetadataSchema(getConfig(connectionId), database, schema)));
          let loadedObjects: SqlCompletionObject[];
          if (filteredRoutineAssistant) {
            try {
              let assistantObjects = await listCompletionAssistantObjects(connectionId, database, filter, limit, schema, parentName, globalSearch, currentSchema, objectKinds, caseSensitive, "prefix", requestRevision, options, track);
              if (shouldWidenCompletionMatch(filter, assistantObjects.length, limit)) {
                try {
                  const widenedObjects = await listCompletionAssistantObjects(connectionId, database, filter, limit, schema, parentName, globalSearch, currentSchema, objectKinds, caseSensitive, "contains", requestRevision, options, track);
                  assistantObjects = [...assistantObjects, ...widenedObjects];
                } catch {
                  // Keep the prefix matches when the widened lookup is unavailable.
                }
              }
              loadedObjects = dedupeCompletionObjects(assistantObjects);
            } catch (error) {
              if (requestRevision !== completionCacheRevision(connectionId, database)) return;
              if (databaseType === "oceanbase-oracle" && parentName) throw error;
              if (databaseType === "oceanbase-oracle" && !/does not support filtered routine completion|unknown method|method not found|not supported/i.test(String(error))) throw error;
              if (objectKinds.length === 1 && objectKinds[0] === "sequence") {
                const objects = await listUnfiltered();
                loadedObjects = dedupeCompletionObjects(objects.map(toSqlCompletionObject).filter((object): object is SqlCompletionObject => object?.type === "sequence"));
              } else {
                const objects = await listUnfiltered();
                loadedObjects = dedupeCompletionObjects(objects.map(toSqlCompletionObject).filter((object): object is SqlCompletionObject => object != null));
              }
            }
          } else {
            const objects = await listUnfiltered();
            loadedObjects = dedupeCompletionObjects(objects.map(toSqlCompletionObject).filter((object): object is SqlCompletionObject => object != null));
          }
          if (requestRevision !== completionCacheRevision(connectionId, database)) return;
          completionObjectsCache.value[cacheKey] = loadedObjects;
          indexCompletionObjects(connectionId, database, schema, loadedObjects);
          evictOldestCacheEntries(completionObjectsCache.value, COMPLETION_CACHE_MAX);
        },
        { scope: completionLimiterScope(connectionId, database), kind: "objects" },
        options.onRemote,
      );
    }

    const objects = completionObjectsCache.value[cacheKey] ?? [];
    const filtered = objects.filter((object) => {
      if (databaseType === "oceanbase-oracle") {
        if (object.type === "sequence") {
          if (!objectKinds.includes("sequence")) return false;
        } else if (object.type !== "procedure" && object.type !== "function") return false;
        else if (!objectKinds.includes("routine") && !objectKinds.includes(object.type)) return false;
        if (schema && !globalSearch && (!object.schema || normalizeCompletionIdentifier(object.schema) !== normalizeCompletionIdentifier(schema))) return false;
        if (parentName && (!object.parentName || normalizeCompletionIdentifier(object.parentName) !== normalizeCompletionIdentifier(parentName))) return false;
        if (caseSensitive) return object.name.includes(filter.trim());
      }
      return !normalizedFilter || fuzzyCompletionObjectMatch(object, normalizedFilter);
    });
    return typeof limit === "number" ? filtered.slice(0, limit) : filtered;
  }

  async function listSchemaAwareCompletionObjects(connectionId: string, database: string, schema: string | undefined, track: TrackCompletionRequest, requireComplete = false): Promise<ObjectInfo[]> {
    const schemas = schema ? [schema] : await listCompletionSchemas(connectionId, database, track);
    const batchSize = COMPLETION_METADATA_CONCURRENCY;
    const results: ObjectInfo[] = [];
    for (let i = 0; i < schemas.length; i += batchSize) {
      const batch = schemas.slice(i, i + batchSize);
      const groups = await Promise.all(
        batch.map(async (s) => {
          try {
            return await track(api.listCompletionObjects(connectionId, database, s));
          } catch (error) {
            if (requireComplete) throw error;
            return [] as ObjectInfo[];
          }
        }),
      );
      for (const group of groups) results.push(...group);
    }
    return results;
  }

  function toSqlCompletionObject(object: ObjectInfo): SqlCompletionObject | null {
    const objectType = object.object_type.toUpperCase();
    const type = objectType.includes("PROCEDURE") ? "procedure" : objectType.includes("FUNCTION") ? "function" : objectType.includes("TRIGGER") ? "trigger" : objectType.includes("PACKAGE") ? "package" : objectType.includes("SEQUENCE") ? "sequence" : null;
    if (!type) return null;
    return {
      name: object.name,
      schema: object.schema ?? undefined,
      type,
      parentSchema: object.parent_schema ?? undefined,
      parentName: object.parent_name ?? undefined,
      signature: object.signature ?? undefined,
      comment: object.comment ?? null,
    };
  }

  function fuzzyCompletionObjectMatch(object: SqlCompletionObject, filter: string): boolean {
    return fuzzyTextMatch(object.name, filter) || (!!object.schema && fuzzyTextMatch(object.schema, filter)) || (!!object.parentName && fuzzyTextMatch(object.parentName, filter)) || (!!object.parentSchema && fuzzyTextMatch(`${object.parentSchema}.${object.parentName ?? ""}`, filter));
  }

  function fuzzyTextMatch(value: string, filter: string): boolean {
    if (!filter) return true;
    const text = value.toLowerCase();
    if (text.includes(filter)) return true;
    // Pinyin initials, e.g. "zzj" or "zj" matches 总租金.
    if (/^[a-z0-9]+$/.test(filter) && containsHan(text)) {
      const pinyinInitials = pinyinFirstLetters(text);
      if (pinyinInitials.startsWith(filter) || orderedSubsequenceSpan(pinyinInitials, filter)) return true;
    }
    let index = 0;
    for (const ch of filter) {
      index = text.indexOf(ch, index);
      if (index < 0) return false;
      index++;
    }
    return true;
  }

  function dedupeCompletionObjects(objects: SqlCompletionObject[]): SqlCompletionObject[] {
    const seen = new Set<string>();
    const deduped: SqlCompletionObject[] = [];
    for (const object of objects) {
      const key = JSON.stringify([object.type, object.schema, object.name, object.parentName, object.routineId ?? object.signature?.trim()]);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(object);
    }
    return deduped;
  }

  function damengCompletionColumnIdentifiers(config: ConnectionConfig | undefined, table: string, schema?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }) {
    const loginSchema = config?.username?.trim() || undefined;
    // Parser-sourced identifiers carry quote flags; metadata and selection names
    // already have the exact spelling that must be sent to the driver.
    let owner = schema?.trim();
    if (!owner) owner = context?.tableQuoted === undefined ? loginSchema : loginSchema?.toUpperCase();
    else if (context?.schemaQuoted === false) owner = owner.toUpperCase();
    return { table: context?.tableQuoted === false ? table.toUpperCase() : table, schema: owner };
  }

  // Concurrent callers await one raw load. Reuse its projection too without
  // retaining any raw entries after eviction or a metadata refresh.
  const projectedColumns = new WeakMap<ColumnInfo[], { table: string; schema?: string; columns: SqlCompletionColumn[] }>();
  const projectedForeignKeys = new WeakMap<ForeignKeyInfo[], SqlCompletionForeignKey[]>();

  async function listCompletionColumns(
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    context?: { clientSessionId?: string; version?: number; tableQuoted?: boolean; schemaQuoted?: boolean; currentSchema?: string },
    catalog?: string,
    options: CompletionRequestOptions & { forceRefresh?: boolean } = {},
  ): Promise<SqlCompletionColumn[]> {
    if (options.activateConnection === false && !connectedIds.value.has(connectionId)) {
      if (options.requireComplete) throw new Error("Connection closed while loading columns");
      return [];
    }
    const config = getConfig(connectionId);
    // Use the effective database type (e.g. a JDBC connection whose URL is
    // `jdbc:oracle:...` resolves to "oracle") rather than the raw db_type.
    // Otherwise a JDBC-Oracle connection with no schema selected falls
    // through neither the Oracle current-schema completion path nor the
    // schema-required early return below finds a schema, and every star
    // expansion silently returns no columns.
    const effectiveDbType = effectiveDatabaseTypeForConnection(config);
    const damengIdentifiers = effectiveDbType === "dameng" ? damengCompletionColumnIdentifiers(config, table, schema, context) : undefined;
    const oracleIdentifier = effectiveDbType === "oracle" || effectiveDbType === "oceanbase-oracle";
    const uppercaseUnquotedIdentifier = oracleIdentifier || effectiveDbType === "saphana";
    const completionTable = damengIdentifiers?.table ?? (effectiveDbType === "postgres" && context?.tableQuoted === false ? table.toLowerCase() : uppercaseUnquotedIdentifier && context?.tableQuoted === false ? table.toUpperCase() : table);
    const normalizedSchema = schema?.trim();
    // DB2 defaults CURRENT SCHEMA to the session's authorization ID.
    const loginSchema = effectiveDbType === "db2" ? config?.username?.trim() || undefined : undefined;
    const rawCompletionSchema = effectiveDbType === "spanner" ? normalizedSchema : normalizedSchema || loginSchema;
    const completionSchema = damengIdentifiers ? damengIdentifiers.schema : uppercaseUnquotedIdentifier && rawCompletionSchema && context?.schemaQuoted === false ? rawCompletionSchema.toUpperCase() : rawCompletionSchema;
    const usesCurrentSchema = usesOracleCurrentSchemaCompletion(effectiveDbType, completionSchema);
    const hasCompletionSchema = completionSchema != null && (completionSchema !== "" || effectiveDbType === "spanner");
    if (isSchemaAwareDatabase(connectionId) && !connectionUsesDatabaseObjectTreeMode(config) && !hasCompletionSchema && !usesCurrentSchema) {
      if (options.requireComplete) throw new Error("A schema is required to load columns");
      return [];
    }
    const sessionCacheScope = usesCurrentSchema && context?.clientSessionId ? `:${context.clientSessionId}:${context.version ?? 0}` : "";
    const currentSchema = effectiveDbType === "oceanbase-oracle" && usesCurrentSchema ? context?.currentSchema : undefined;
    const contextCacheScope = currentSchema ? `:current=${JSON.stringify(currentSchema)}` : "";
    const cacheKey = `${completionColumnsKey(connectionId, database, completionTable, completionSchema, catalog, context)}${sessionCacheScope}${contextCacheScope}${options.requireComplete ? ":complete" : ""}`;
    let loadedFromRemote = false;
    if (options.forceRefresh || !completionColumnsCache.value[cacheKey]) {
      const requestRevision = completionCacheRevision(connectionId, database);
      if (!options.forceRefresh && !options.requireComplete && !usesCurrentSchema) {
        // A persisted list is enough to render the popup. Do not touch the
        // network (or require a live connection) for metadata we already have.
        // Revalidate it once per session in the background so an external
        // ALTER is not hidden for the lifetime of the 24h snapshot.
        const persistedColumns = await loadPersistedCompletionColumns(connectionId, database, completionTable, completionSchema, catalog, context);
        // A disconnect during the disk read must not start a new connection.
        if (requestRevision !== completionCacheRevision(connectionId, database)) return [];
        if (persistedColumns.length > 0) {
          scheduleCompletionColumnsRevalidation(connectionId, database, completionTable, completionSchema, catalog, context);
          return persistedColumns;
        }
      }
      if (options.activateConnection === false && !connectedIds.value.has(connectionId)) return [];
      const outcome = await withCompletionInFlight<"cached" | "empty" | "stale" | "skipped" | SqlCompletionColumn[]>(
        `${cacheKey}:columns`,
        async (track) => {
          if (requestRevision !== completionCacheRevision(connectionId, database)) return "skipped";
          if (options.activateConnection === false && !connectedIds.value.has(connectionId)) return "skipped";
          if (options.activateConnection !== false) await ensureConnected(connectionId);
          // Assistant candidates lack key and nullability metadata. Only SQL Server
          // temporary tables need its special name resolution. Keep unknowns unset.
          if (effectiveDbType === "sqlserver" && completionTable.startsWith("#") && !options.requireComplete && !options.forceRefresh && !catalog) {
            try {
              const columns = await listCompletionAssistantColumns(connectionId, database, completionTable, completionSchema, context, requestRevision, { ...options, onRemote: track });
              if (requestRevision !== completionCacheRevision(connectionId, database)) return "stale";
              if (columns.length > 0) return columns;
            } catch {
              // Fall back to the regular column query.
            }
          }
          const querySchema = usesCurrentSchema ? "" : metadataQuerySchema(connectionId, database, completionSchema);
          const columns = await track(
            currentSchema ? tableReads.getColumns(connectionId, database, querySchema, completionTable, catalog, context?.clientSessionId, currentSchema) : tableReads.getColumns(connectionId, database, querySchema, completionTable, catalog, usesCurrentSchema ? context?.clientSessionId : undefined),
          );
          if (requestRevision !== completionCacheRevision(connectionId, database)) return "stale";
          if (columns.length === 0) return "empty";
          if (effectiveDbType === "postgres") {
            const upperFolding = config?.driver_profile?.toLowerCase() === "opentenbase";
            if (columns.some((column) => !matchesPostgresRelation(column.resolved_schema, completionSchema, context?.schemaQuoted, upperFolding) || !matchesPostgresRelation(column.resolved_table, completionTable, context?.tableQuoted, upperFolding))) {
              // Never project the driver's fallback relation onto the requested name.
              if (options.requireComplete) throw new Error("PostgreSQL metadata resolved to a different relation");
              return [];
            }
          }
          completionColumnsCache.value[cacheKey] = columns;
          loadedFromRemote = true;
          evictOldestCacheEntries(completionColumnsCache.value, COMPLETION_COLUMN_CACHE_MAX);
          return "cached";
        },
        { scope: completionLimiterScope(connectionId, database), kind: "columns" },
        options.onRemote,
      );
      if (Array.isArray(outcome)) return outcome;
      if (!completionColumnsCache.value[cacheKey]) {
        if (outcome === "stale" && options.activateConnection !== false && !options.forceRefresh) {
          return listCompletionColumns(connectionId, database, table, schema, context, catalog, options);
        }
        if (options.requireComplete) throw new Error("Connection metadata changed while loading columns");
        return [];
      }
    }

    const raw = completionColumnsCache.value[cacheKey];
    const projection = projectedColumns.get(raw);
    const columns =
      projection && projection.table === completionTable && projection.schema === completionSchema
        ? projection.columns
        : raw.map((column) => {
            const displayDataType = column.data_type
              ? formatMetadataColumnTypeLabel({
                  dataType: column.data_type,
                  characterMaximumLength: column.character_maximum_length,
                  numericPrecision: column.numeric_precision,
                  numericScale: column.numeric_scale,
                  databaseType: effectiveDbType,
                })
              : undefined;
            return {
              name: column.name,
              table: completionTable,
              schema: completionSchema,
              dataType: column.data_type,
              ...(displayDataType && displayDataType !== column.data_type ? { displayDataType } : {}),
              ...(column.is_primary_key ? { isPrimaryKey: true } : {}),
              isNullable: column.is_nullable,
              comment: column.comment,
            };
          });
    projectedColumns.set(raw, { table: completionTable, schema: completionSchema, columns });
    if (!usesCurrentSchema) {
      indexCompletionColumns(connectionId, database, completionTable, completionSchema, columns, catalog, context);
      if (loadedFromRemote) savePersistedCompletionColumns(connectionId, database, completionTable, completionSchema, catalog, columns, context);
      if (!options.requireComplete) {
        const indexed = lookupLocalCompletionColumns(connectionId, database, completionTable, completionSchema, catalog, context);
        if (indexed.length > 0) return indexed;
      }
    }
    return columns;
  }

  async function listCompletionForeignKeys(connectionId: string, database: string, table: string, schema?: string, catalog?: string): Promise<SqlCompletionForeignKey[]> {
    if (isSchemaAwareDatabase(connectionId) && !connectionUsesDatabaseObjectTreeMode(getConfig(connectionId)) && !schema) {
      return [];
    }
    const metadataCapabilities = getTableMetadataCapabilities(effectiveDatabaseTypeForConnection(getConfig(connectionId)));
    if (!metadataCapabilities.foreignKeys) return [];

    const cacheKey = completionForeignKeysKey(connectionId, database, table, schema, catalog);
    if (!completionForeignKeysCache.value[cacheKey]) {
      const requestRevision = completionCacheRevision(connectionId, database);
      await withCompletionInFlight(
        `${cacheKey}:${requestRevision}`,
        async () => {
          await ensureConnected(connectionId);
          const querySchema = metadataQuerySchema(connectionId, database, schema);
          const foreignKeys = await tableReads.listForeignKeys(connectionId, database, querySchema, table, catalog);
          if (requestRevision !== completionCacheRevision(connectionId, database)) return;
          completionForeignKeysCache.value[cacheKey] = foreignKeys;
          evictOldestCacheEntries(completionForeignKeysCache.value, COMPLETION_CACHE_MAX);
        },
        { scope: completionLimiterScope(connectionId, database), kind: "foreignKeys" },
      );
    }
    if (!completionForeignKeysCache.value[cacheKey]) return listCompletionForeignKeys(connectionId, database, table, schema, catalog);

    const raw = completionForeignKeysCache.value[cacheKey];
    const previous = projectedForeignKeys.get(raw);
    const foreignKeys = previous ?? sqlCompletionForeignKeys(raw);
    if (!previous) projectedForeignKeys.set(raw, foreignKeys);
    indexCompletionForeignKeys(connectionId, database, table, schema, foreignKeys, catalog);
    return foreignKeys;
  }

  function refreshCompletionTables(connectionId: string, database: string, filter = "", limit?: number, schema?: string, globalSearch = false, currentSchema?: string, catalog?: string, options?: CompletionTableOptions): Promise<SqlCompletionTable[]> {
    return listCompletionTables(connectionId, database, filter, limit, schema, globalSearch, currentSchema, catalog, options);
  }

  function refreshCompletionObjects(connectionId: string, database: string, filter = "", limit?: number, schema?: string, parentName?: string, globalSearch = false, currentSchema?: string): Promise<SqlCompletionObject[]> {
    return listCompletionObjects(connectionId, database, filter, limit, schema, parentName, globalSearch, currentSchema);
  }

  function refreshCompletionSchemas(connectionId: string, database: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    return listCompletionSchemas(connectionId, database, onRemote);
  }

  function refreshCompletionDatabases(connectionId: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    return listCompletionDatabases(connectionId, onRemote);
  }

  function refreshCompletionColumns(
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    context?: { clientSessionId?: string; version?: number; tableQuoted?: boolean; schemaQuoted?: boolean; currentSchema?: string },
    catalog?: string,
    onRemote?: CompletionRemoteObserver,
  ): Promise<SqlCompletionColumn[]> {
    return listCompletionColumns(connectionId, database, table, schema, context, catalog, { onRemote });
  }

  function refreshCompletionForeignKeys(connectionId: string, database: string, table: string, schema?: string, catalog?: string): Promise<SqlCompletionForeignKey[]> {
    return listCompletionForeignKeys(connectionId, database, table, schema, catalog);
  }

  return {
    invalidateCompletionCache,
    loadPersistedCompletionTables,
    savePersistedCompletionTables,
    deletePersistedCompletionForConnection,
    indexCompletionTables,
    tableInfosToCompletionTables,
    listMongoCompletionFields,
    completionCacheRevision,
    invalidateCompletionCachesForNode,
    completionAssistantSearch,
    listCompletionTables,
    listCompletionObjects,
    listCompletionColumns,
    listCompletionColumnsByPrefix,
    listCompletionForeignKeys,
    listCompletionSchemas,
    listCompletionDatabases,
    getSqlServerCompletionContext,
    lookupLocalCompletionTables,
    lookupLocalCompletionObjects,
    lookupLocalCompletionColumns,
    lookupLocalCompletionColumnsByPrefix,
    lookupLocalCompletionForeignKeys,
    lookupLocalCompletionSchemas,
    lookupLocalCompletionDatabases,
    refreshCompletionTables,
    refreshCompletionObjects,
    refreshCompletionColumns,
    refreshCompletionForeignKeys,
    refreshCompletionSchemas,
    refreshCompletionDatabases,
    listElasticsearchCompletionIndices,
    listElasticsearchCompletionFields,
    listRedisCompletionKeys,
    listRedisCompletionCommandDocs,
    listMongoCompletionCollections,
    listMongoCompletionIndexes,
    listSoqlCompletionObjects,
    listSoqlCompletionFields,
    loadSalesforceCurrentUser,
    salesforceCurrentUser,
    invalidateCompletionTableCache,
    editorCompletionCaches,
    lookupCompleteCompletionTables,
    indexCompletionObjects,
    toSqlCompletionObject,
    withCompletionInFlight,
    fuzzyTextMatch,
    cacheSchemaNames,
    clearSchemaNames,
    clearCompletionDatabases,
    publishSidebarForeignKeys,
  };
}
