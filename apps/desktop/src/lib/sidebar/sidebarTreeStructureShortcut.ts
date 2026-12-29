import type { DatabaseType, TreeNode } from "@/types/database";
import { isSqlServerLinkedNode } from "@/lib/database/sqlServerLinkedServers";
import { supportsTableStructureEditing } from "@/lib/database/databaseFeatureSupport";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { hasTableStructureDatabaseContext } from "@/lib/table/tableStructureCapabilities";

/**
 * 侧边栏中支持“编辑表结构”的节点类型与条件，与右键菜单的
 * “编辑表结构”菜单项可见条件保持一致。
 */
export function sidebarNodeSupportsStructureEdit(node: TreeNode, dbType?: DatabaseType): boolean {
  const isPartitionChild = (node.type === "partition" || node.type === "subpartition") && !!node.tableName && getTableMetadataCapabilities(dbType).partitions;
  const editableNode = node.type === "table" || ((node.type === "column" || node.type === "index" || node.type === "constraint") && !!node.tableName) || isPartitionChild;
  const constraintMetadataAvailable = node.type !== "constraint" || getTableMetadataCapabilities(dbType).constraints;
  return editableNode && constraintMetadataAvailable && !isSqlServerLinkedNode(node) && !!node.connectionId && hasTableStructureDatabaseContext(dbType, node.database, node.schema) && supportsTableStructureEditing(dbType);
}
