import { tableReads, invalidatePendingTableReads } from "@/lib/metadata/tableMetadataReads";
import { exactOracleTriggerMetadata, oracleTriggerIdentityKey, oracleTriggerObjectReadOptions } from "@/lib/database/oracleTriggerIdentity";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import * as api from "@/lib/backend/api";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { gaussdbMTypeDisplayName } from "@/lib/table/postgresDataTypeHelp";
import { displayColumnDataType } from "@/lib/database/postgresTypeDisplay";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { formatIndexKeys } from "@/lib/table/mysqlIndexOrder";
import { constraintsForConstraintsTab } from "@/lib/table/constraintPresentation";
import { mongoCollectionKindFromNode } from "@/lib/sidebar/mongoCollectionMutation";
import { loadTableIndexes } from "@/lib/metadata/tableMetadataCache";
import { buildColumnIndexMap, columnIndexNameKey } from "@/lib/dataGrid/dataGridColumnIndexIcon";
import type { TreeNodeLoadHandle } from "@/lib/metadata/treeNodeLoadHandle";
import i18n from "@/i18n";
import type { createTreeLoads } from "./treeLoads";
import type { createSqlCompletion } from "./sqlCompletion";

type TableDetailsOptions = Pick<ReturnType<typeof createTreeLoads>, "findTableDetailNode" | "beginTreeNodeLoad" | "treeNodeLoadTarget" | "finishTreeNodeLoad"> &
  Pick<ReturnType<typeof createSqlCompletion>, "listMongoCompletionFields" | "completionCacheRevision" | "publishSidebarForeignKeys"> & {
    getConfig: (id: string) => ConnectionConfig | undefined;
    setLoadedTableMetadataChildren: (parent: TreeNode, children: TreeNode[]) => void;
    metadataQuerySchema: (id: string, database: string, schema?: string) => string;
    recordMetadataLoadError: (id: string, error: unknown, load?: TreeNodeLoadHandle) => void;
  };

export function createTableDetails({
  getConfig,
  setLoadedTableMetadataChildren,
  metadataQuerySchema,
  recordMetadataLoadError,
  findTableDetailNode,
  beginTreeNodeLoad,
  treeNodeLoadTarget,
  finishTreeNodeLoad,
  listMongoCompletionFields,
  completionCacheRevision,
  publishSidebarForeignKeys,
}: TableDetailsOptions) {
  function triggerObjectReadOptions(connectionId: string, objectTypes?: readonly string[], catalog?: string) {
    return oracleTriggerObjectReadOptions(getConfig(connectionId), objectTypes, catalog);
  }

  async function loadColumns(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string, options?: { preserveExpansion?: boolean }) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__columns` : `${connectionId}:${database}:${table}:__columns`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      if (effectiveDatabaseTypeForConnection(getConfig(connectionId)) === "mongodb") {
        const fields = await listMongoCompletionFields(connectionId, database, table);
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(
          targetNode,
          fields.map((field) => {
            const column = {
              name: field.name,
              data_type: field.type || "unknown",
              is_nullable: true,
              column_default: null,
              is_primary_key: field.name === "_id",
              extra: "sampled",
            };
            return {
              id: `${parentId}:${field.name}`,
              label: `${field.name} (${column.data_type})`,
              type: "column" as const,
              connectionId,
              database,
              tableName: table,
              meta: column,
            };
          }),
        );
        if (!options?.preserveExpansion) targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      if (options?.preserveExpansion) invalidatePendingTableReads({ connectionId, database, schema: querySchema, tableName: table });
      const columns = await tableReads.getColumns(connectionId, database, querySchema, table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const connConfig = getConfig(connectionId);
      const databaseType = effectiveDatabaseTypeForConnection(connConfig);
      const isGaussdbM = databaseType === "gaussdb" && connConfig?.driver_profile?.toLowerCase() === "gaussdb-m";
      const columnNodes: TreeNode[] = columns.map((col) => ({
        id: `${parentId}:${col.name}`,
        label: `${col.name} (${isGaussdbM ? gaussdbMTypeDisplayName(col.data_type) : displayColumnDataType(connConfig?.db_type, col.data_type)})`,
        type: "column",
        connectionId,
        database,
        schema,
        catalog: catalog || targetNode.catalog,
        tableName: table,
        meta: col,
        columnIndexKind: col.is_primary_key ? "primary" : undefined,
      }));
      setLoadedTableMetadataChildren(targetNode, columnNodes);
      if (!options?.preserveExpansion) targetNode.isExpanded = true;

      if (databaseType && columns.length && getTableMetadataCapabilities(databaseType).indexes) {
        void loadTableIndexes({ connectionId, database, schema: querySchema, catalog, tableName: table, databaseType, driverProfile: connConfig?.driver_profile })
          .then((indexes) => {
            const current = treeNodeLoadTarget(load);
            if (!current || !indexes.length) return;
            const indexByName = buildColumnIndexMap(indexes);
            const indexedColumns = columnNodes.map((node, index) => {
              const indexKind = node.columnIndexKind ?? indexByName.get(columnIndexNameKey(columns[index].name));
              return indexKind && indexKind !== "none" ? { ...node, columnIndexKind: indexKind } : node;
            });
            setLoadedTableMetadataChildren(current, indexedColumns);
          })
          .catch(() => {
            // Index visibility and permissions vary. The column list is already usable.
          });
      }
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadIndexes(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__indexes` : `${connectionId}:${database}:${table}:__indexes`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      const effectiveDbType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
      const metadataCapabilities = getTableMetadataCapabilities(effectiveDbType);
      const isMongoView = effectiveDbType === "mongodb" && node.type === "group-indexes" && mongoCollectionKindFromNode(node) === "view";
      if (!metadataCapabilities.indexes || isMongoView) {
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(targetNode, []);
        targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      const indexes = await tableReads.listIndexes(connectionId, database, querySchema, table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const mongoCollectionKind = effectiveDbType === "mongodb" && targetNode.type === "group-indexes" ? mongoCollectionKindFromNode(targetNode) : undefined;
      setLoadedTableMetadataChildren(
        targetNode,
        indexes.map((idx) => ({
          id: `${parentId}:${idx.name}`,
          label: `${idx.name} (${formatIndexKeys(idx.columns, idx.key_directions, idx.key_prefix_lengths)})`,
          type: "index" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: mongoCollectionKind ? { ...idx, collectionKind: mongoCollectionKind } : idx,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadForeignKeys(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__fkeys` : `${connectionId}:${database}:${table}:__fkeys`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      const metadataCapabilities = getTableMetadataCapabilities(effectiveDatabaseTypeForConnection(getConfig(connectionId)));
      if (!metadataCapabilities.foreignKeys) {
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(targetNode, []);
        targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      const revision = completionCacheRevision(connectionId, database);
      const fkeys = await tableReads.listForeignKeys(connectionId, database, querySchema, table, catalog);
      publishSidebarForeignKeys(connectionId, database, table, schema, catalog, revision, fkeys);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        fkeys.map((fk) => ({
          id: `${parentId}:${fk.name}`,
          label: `${fk.column} → ${fk.ref_table}.${fk.ref_column}`,
          type: "fkey" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: fk,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadTriggers(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__triggers` : `${connectionId}:${database}:${table}:__triggers`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      const metadataCapabilities = getTableMetadataCapabilities(effectiveDatabaseTypeForConnection(getConfig(connectionId)));
      if (!metadataCapabilities.triggers) {
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(targetNode, []);
        targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      const readOptions = triggerObjectReadOptions(connectionId, undefined, catalog);
      const triggers = readOptions ? await api.listTriggers(connectionId, database, querySchema, table, catalog, readOptions) : await api.listTriggers(connectionId, database, querySchema, table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const isXugu = effectiveDatabaseTypeForConnection(getConfig(connectionId)) === "xugu";
      setLoadedTableMetadataChildren(
        targetNode,
        triggers.map((tr) => {
          const exact = exactOracleTriggerMetadata(tr);
          const parent = exact && (exact.scope === "TABLE" || exact.scope === "VIEW") ? exact.parent : undefined;
          const xuguDetails = isXugu ? [tr.timing, tr.event, tr.level, tr.enabled === false ? i18n.global.t("objects.disabled") : null, tr.valid === false ? i18n.global.t("objects.invalid") : null].filter(Boolean).join(" · ") : `${tr.timing} ${tr.event}`;
          return {
            id: `${parentId}:${exact ? oracleTriggerIdentityKey(exact, catalog) : tr.name}`,
            label: `${tr.name} (${xuguDetails})`,
            objectName: tr.name,
            type: "trigger" as const,
            connectionId,
            database,
            schema: exact?.owner ?? schema,
            catalog,
            parentSchema: exact ? parent?.owner : undefined,
            parentName: exact ? parent?.name : undefined,
            parentType: parent?.objectType === "VIEW" ? "view" : parent?.objectType === "TABLE" ? "table" : undefined,
            tableName: exact ? parent?.name : table,
            comment: isXugu ? tr.comment : undefined,
            valid: isXugu || exact ? tr.valid : undefined,
            meta: tr,
          };
        }),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadConstraints(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? `${connectionId}:${database}:${schema || ""}:${table}:__constraints`;
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;
    const load = beginTreeNodeLoad(node);
    try {
      const databaseType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
      const metadataCapabilities = getTableMetadataCapabilities(databaseType);
      const constraints = constraintsForConstraintsTab(await api.listConstraints(connectionId, database, metadataQuerySchema(connectionId, database, schema), table, catalog), metadataCapabilities.foreignKeys);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        constraints.map((constraint) => ({
          id: `${parentId}:${constraint.name}`,
          label: `${constraint.name} (${constraint.constraint_type})${constraint.valid ? "" : " · INVALID"}`,
          type: "constraint" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: constraint,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadPartitions(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? `${connectionId}:${database}:${schema || ""}:${table}:__table-partitions`;
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;
    const load = beginTreeNodeLoad(node);
    try {
      const partitions = await api.listPartitions(connectionId, database, metadataQuerySchema(connectionId, database, schema), table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        partitions.map((partition) => {
          const detail = partition.partition_type ? `${partition.partition_type}${partition.value ? `: ${partition.value}` : ""}` : partition.value;
          return {
            id: `${parentId}:${partition.name}`,
            label: detail ? `${partition.name} (${detail})` : partition.name,
            objectName: partition.name,
            type: "partition" as const,
            connectionId,
            database,
            schema,
            tableName: table,
            meta: partition,
          };
        }),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadSubpartitions(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? `${connectionId}:${database}:${schema || ""}:${table}:__table-subpartitions`;
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;
    const load = beginTreeNodeLoad(node);
    try {
      const partitions = await api.listSubpartitions(connectionId, database, metadataQuerySchema(connectionId, database, schema), table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        partitions.map((partition) => {
          const detail = partition.partition_type ? `${partition.partition_type}${partition.value ? `: ${partition.value}` : ""}` : partition.value;
          return {
            id: `${parentId}:${partition.name}`,
            label: detail ? `${partition.name} (${detail})` : partition.name,
            objectName: partition.name,
            type: "subpartition" as const,
            connectionId,
            database,
            schema,
            tableName: table,
            meta: partition,
          };
        }),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  return {
    triggerObjectReadOptions,
    loadColumns,
    loadIndexes,
    loadForeignKeys,
    loadTriggers,
    loadConstraints,
    loadPartitions,
    loadSubpartitions,
  };
}
