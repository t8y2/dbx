import type { DatabaseType } from "@/types/database";
import { invalidateObjectDdlCache } from "@/lib/metadata/objectDdlCache";
import { invalidateObjectMetadataCache } from "@/lib/metadata/objectMetadataCache";
import { sqlMetadataRefreshTarget } from "@/lib/sql/sqlMetadataRefresh";

export interface SqlMetadataRefreshStore {
  schemaIntrospection?: { afterDdl(connectionId: string, database?: string): void };
  invalidateMetadataCache(connectionId: string, database?: string, schema?: string, tableName?: string): void;
  invalidateCompletionCache(connectionId: string, database?: string, options?: { preservePersisted?: boolean }): void;
  loadDatabases(connectionId: string, options?: { force?: boolean }): Promise<unknown>;
  refreshObjectListTreeNode(connectionId: string, database: string, schema?: string, catalog?: string, schemaOnly?: boolean): Promise<unknown>;
}

/**
 * Drop in-memory and persisted object metadata/DDL caches after SQL that can
 * change a schema. Shared by in-app execution and external (MCP) execution so
 * both surfaces invalidate the same cache namespaces and tree state.
 *
 * The persistent completion cache is invalidated through its store lifecycle
 * (`invalidateCompletionCache`) with the effective database resolved from the
 * batch, so `USE db` and cross-database DDL clear the right persisted prefix
 * and retire editor projections referencing that database.
 */
export async function refreshMetadataAfterSqlExecution(store: SqlMetadataRefreshStore, connectionId: string, database: string, sql: string, schema?: string, options?: { refreshTree?: boolean; databaseType?: DatabaseType }): Promise<void> {
  const target = sqlMetadataRefreshTarget(sql, { databaseType: options?.databaseType, database, schema });
  if (target.scope === "none") return;
  const refreshTree = options?.refreshTree !== false;
  if (target.scope === "connection") {
    store.invalidateMetadataCache(connectionId);
    store.invalidateCompletionCache(connectionId);
    store.schemaIntrospection?.afterDdl(connectionId);
    await Promise.all([invalidateObjectMetadataCache({ connectionId }), invalidateObjectDdlCache({ connectionId })]);
    if (refreshTree) await store.loadDatabases(connectionId, { force: true });
    return;
  }
  const targetDatabase = target.database ?? database;
  const targetSchema = target.schema;
  const match = { connectionId, database: targetDatabase, ...(targetSchema ? { schema: targetSchema } : {}) };
  store.invalidateMetadataCache(connectionId, targetDatabase, targetSchema);
  store.invalidateCompletionCache(connectionId, targetDatabase);
  store.schemaIntrospection?.afterDdl(connectionId, targetDatabase);
  await Promise.all([invalidateObjectMetadataCache(match), invalidateObjectDdlCache(match)]);
  if (refreshTree) await store.refreshObjectListTreeNode(connectionId, targetDatabase, targetSchema);
}
