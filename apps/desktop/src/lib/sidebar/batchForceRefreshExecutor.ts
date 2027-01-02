import type { ConnectionConfig, DatabaseType, TreeNode } from "@/types/database";
import * as api from "@/lib/backend/api";
import { isSchemaAware } from "@/lib/database/databaseFeatureSupport";
import { connectionObjectTreeQuerySchema, connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { oracleTriggerReadOptions } from "@/lib/database/oracleTriggerIdentity";
import { filterSchemaNamesForConnection } from "@/lib/database/visibleDatabases";
import { invalidateObjectDdlCache, loadObjectDdl } from "@/lib/metadata/objectDdlCache";
import { loadObjectMetadataFacet } from "@/lib/metadata/objectMetadataCache";
import { invalidateTableMetadataCache } from "@/lib/metadata/tableMetadataCache";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { getTableStructureCapabilities } from "@/lib/table/tableStructureCapabilities";
import { buildBatchRefreshTableTargets, tableTargetCacheScopes, type BatchStructureRefreshTableTarget } from "./batchForceRefreshTableStructures";

function createAbortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

export interface DiscoverBatchRefreshTablesOptions {
  node: Pick<TreeNode, "type" | "connectionId" | "database" | "schema" | "catalog">;
  connection: ConnectionConfig;
  ensureConnected: (connectionId: string) => Promise<void>;
  signal?: AbortSignal;
}

export async function discoverBatchRefreshTables(options: DiscoverBatchRefreshTablesOptions): Promise<BatchStructureRefreshTableTarget[]> {
  const { node, connection, signal } = options;
  const connectionId = node.connectionId || connection.id;
  const database = node.database ?? "";
  const dbType = effectiveDatabaseTypeForConnection(connection);

  throwIfAborted(signal);
  await options.ensureConnected(connectionId);
  throwIfAborted(signal);

  let schemasToQuery: string[] = [];
  let multiSchema = false;

  if (node.type === "database" && isSchemaAware(dbType) && !connectionUsesDatabaseObjectTreeMode(connection) && !node.catalog) {
    const rawSchemas = await api.listSchemas(connectionId, database);
    throwIfAborted(signal);
    const filtered = filterSchemaNamesForConnection(rawSchemas, connection, database, { showSystemSchemas: connection.show_system_schemas === true });
    if (filtered.length > 0) {
      schemasToQuery = filtered;
      multiSchema = filtered.length > 1;
    } else if (dbType === "spanner") {
      schemasToQuery = [""];
    } else {
      schemasToQuery = [node.schema ?? ""];
    }
  } else {
    schemasToQuery = [node.schema ?? ""];
  }

  const collected: Array<{ schema: string; metadataSchema: string; tableName: string; tableType?: string }> = [];
  for (const schema of schemasToQuery) {
    throwIfAborted(signal);
    const metadataSchema = connectionObjectTreeQuerySchema(connection, database, schema || undefined);
    const tables = await api.listTables(connectionId, database, metadataSchema, undefined, undefined, undefined, ["TABLE"], node.catalog);
    throwIfAborted(signal);
    for (const table of tables) {
      collected.push({
        schema,
        metadataSchema,
        tableName: table.name,
        tableType: table.table_type,
      });
    }
  }

  return buildBatchRefreshTableTargets({
    connectionId,
    database,
    catalog: node.catalog,
    multiSchema,
    tables: collected,
  });
}

export interface ForceRefreshSingleTableOptions {
  target: BatchStructureRefreshTableTarget;
  connection: ConnectionConfig;
  dbType?: DatabaseType;
  signal?: AbortSignal;
  onTableRefreshed?: (target: BatchStructureRefreshTableTarget) => void | Promise<void>;
}

export async function forceRefreshSingleTableStructure(options: ForceRefreshSingleTableOptions): Promise<void> {
  const { target, connection, signal } = options;
  const dbType = options.dbType ?? effectiveDatabaseTypeForConnection(connection);
  throwIfAborted(signal);

  const { connectionId, database, metadataSchema, tableName, catalog } = target;
  const queryTimeoutSecs = connection.query_timeout_secs;

  // Invalidate the entire table scope, including in-flight loads and viewer
  // variants (e.g. Oracle separate indexes) before warming the default keys.
  invalidateTableMetadataCache({
    connectionId,
    database,
    schema: metadataSchema || undefined,
    tableName,
  });
  await Promise.all(tableTargetCacheScopes(target).map((scope) => invalidateObjectDdlCache(scope, { exactTable: true })));
  throwIfAborted(signal);

  // 2. Force-refetch all supported table structure metadata facets & DDL.
  const metadataCaps = getTableMetadataCapabilities(dbType, { connectionType: connection.db_type });
  const structureCaps = getTableStructureCapabilities(dbType, connection.db_type);
  const metadataRequest = {
    connectionId,
    queryTimeoutSecs,
    database,
    schema: metadataSchema,
    tableName,
    catalog,
  };

  const facetTasks: Array<{ name: string; run: Promise<unknown> }> = [];
  if (metadataCaps.columns) {
    facetTasks.push({
      name: "columns",
      run: loadObjectMetadataFacet(metadataRequest, "columns", () => api.getColumns(connectionId, database, metadataSchema, tableName, catalog), { force: true }),
    });
  }
  if (metadataCaps.indexes) {
    facetTasks.push({
      name: "indexes",
      run: loadObjectMetadataFacet(metadataRequest, "indexes", () => api.listIndexes(connectionId, database, metadataSchema, tableName, catalog), { force: true }),
    });
  }
  if (metadataCaps.foreignKeys) {
    facetTasks.push({
      name: "foreignKeys",
      run: loadObjectMetadataFacet(metadataRequest, "foreign-keys", () => api.listForeignKeys(connectionId, database, metadataSchema, tableName, catalog), { force: true }),
    });
  }
  if (metadataCaps.constraints) {
    facetTasks.push({
      name: "constraints",
      run: loadObjectMetadataFacet(metadataRequest, "constraints", () => api.listConstraints(connectionId, database, metadataSchema, tableName, catalog), { force: true }),
    });
  }
  if (metadataCaps.triggers) {
    const oracleReadOptions = oracleTriggerReadOptions(dbType, catalog);
    facetTasks.push({
      name: "triggers",
      run: loadObjectMetadataFacet({ ...metadataRequest, ...(oracleTriggerReadOptions(dbType) ? { oracleTriggerContract: 1 as const } : {}) }, "triggers", () => api.listTriggers(connectionId, database, metadataSchema, tableName, catalog, oracleReadOptions), { force: true }),
    });
  }
  if (metadataCaps.ddl) {
    facetTasks.push({
      name: "ddl",
      run: loadObjectDdl(
        {
          connectionId,
          queryTimeoutSecs,
          database,
          schema: metadataSchema,
          tableName,
          catalog,
        },
        { force: true },
      ),
    });
  }

  // Table comment is best-effort (matches TableStructureEditor behavior).
  const commentTask = structureCaps.comment ? loadObjectMetadataFacet(metadataRequest, "comment", () => api.getTableComment(connectionId, database, metadataSchema, tableName, catalog).then((value) => value || ""), { force: true }).catch(() => undefined) : Promise.resolve(undefined);

  const [facetResults] = await Promise.all([Promise.allSettled(facetTasks.map((task) => task.run)), commentTask]);
  throwIfAborted(signal);

  const errors: string[] = [];
  for (let index = 0; index < facetResults.length; index++) {
    const settled = facetResults[index]!;
    if (settled.status === "rejected") {
      const reason = settled.reason instanceof Error ? settled.reason.message || String(settled.reason) : String(settled.reason);
      errors.push(`${facetTasks[index]!.name}: ${reason}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }

  await options.onTableRefreshed?.(target);
}
