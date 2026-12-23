import { invalidateObjectDdlCache } from "@/lib/metadata/objectDdlCache";
import { invalidateObjectMetadataCache } from "@/lib/metadata/objectMetadataCache";
import { sqlMetadataRefreshTarget } from "@/lib/sql/sqlMetadataRefresh";

export interface SqlMetadataRefreshStore {
  invalidateMetadataCache(connectionId: string, database?: string, schema?: string, tableName?: string): void;
  loadDatabases(connectionId: string, options?: { force?: boolean }): Promise<unknown>;
  refreshObjectListTreeNode(connectionId: string, database: string, schema?: string, catalog?: string, schemaOnly?: boolean): Promise<unknown>;
}

/**
 * Drop in-memory and persisted object metadata/DDL caches after SQL that can
 * change a schema. Shared by in-app execution and external (MCP) execution so
 * both surfaces invalidate the same cache namespaces and tree state.
 */
export async function refreshMetadataAfterSqlExecution(
  store: SqlMetadataRefreshStore,
  connectionId: string,
  database: string,
  sql: string,
  schema?: string,
  options?: { refreshTree?: boolean },
): Promise<void> {
  const target = sqlMetadataRefreshTarget(sql, schema);
  if (target.scope === "none") return;
  const refreshTree = options?.refreshTree !== false;
  if (target.scope === "connection") {
    store.invalidateMetadataCache(connectionId);
    await Promise.all([invalidateObjectMetadataCache({ connectionId }), invalidateObjectDdlCache({ connectionId })]);
    if (refreshTree) await store.loadDatabases(connectionId, { force: true });
    return;
  }
  const match = { connectionId, database, ...(target.schema ? { schema: target.schema } : {}) };
  store.invalidateMetadataCache(connectionId, database, target.schema);
  await Promise.all([invalidateObjectMetadataCache(match), invalidateObjectDdlCache(match)]);
  if (refreshTree) await store.refreshObjectListTreeNode(connectionId, database, target.schema);
}
