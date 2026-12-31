import type { TreeNode } from "@/types/database";
import { sidebarDdlTargetsForExecutionContext } from "@/lib/sidebar/sidebarDdlTemplate";

export interface SidebarDatabaseExportSource {
  connectionId: string;
  database: string;
  schema?: string;
  tableName?: string;
  tableNames?: string[];
  allDatabases?: boolean;
}

export function databaseExportSourceForNode(node: TreeNode): SidebarDatabaseExportSource | null {
  if (!node.connectionId || !node.database) return null;
  const objectNode = node.type === "table" || node.type === "view" || node.type === "materialized_view";
  return {
    connectionId: node.connectionId,
    database: node.database,
    schema: node.type === "schema" || objectNode ? node.schema : undefined,
    tableName: objectNode ? node.label : undefined,
  };
}

export function allDatabasesExportSourceForNode(node: TreeNode): SidebarDatabaseExportSource | null {
  if (node.type !== "connection" || !node.connectionId) return null;
  return { connectionId: node.connectionId, database: "", allDatabases: true };
}

export type SidebarStructureExportTarget = TreeNode & { connectionId: string; database: string };

function canStructureExport(node: TreeNode): node is SidebarStructureExportTarget {
  return (node.type === "table" || node.type === "view" || node.type === "materialized_view") && !!node.connectionId && !!node.database;
}

/** connection + database + catalog + schema identity for diagram and database-export prefills. */
export function sidebarStructureTargetSchemaContext(node: TreeNode): string {
  if (!node.connectionId || !node.database) return "";
  return `${node.connectionId}\0${node.database}\0${node.catalog ?? ""}\0${node.schema ?? ""}`;
}

function selectedExportTargets<T extends TreeNode>(activeNode: TreeNode, treeNodes: readonly TreeNode[], selectedNodeIds: readonly string[], canExport: (node: TreeNode) => node is T): T[] {
  if (!canExport(activeNode)) return [];
  if (selectedNodeIds.length < 2 || !selectedNodeIds.includes(activeNode.id)) return [activeNode];

  const selected = new Set(selectedNodeIds);
  const targets: T[] = [];
  const visit = (nodes: readonly TreeNode[]) => {
    for (const node of nodes) {
      if (selected.has(node.id) && canExport(node)) targets.push(node);
      if (node.children) visit(node.children);
      if (node.hiddenChildren) visit(node.hiddenChildren);
    }
  };
  visit(treeNodes);
  return targets.length > 1 && targets.some((node) => node.id === activeNode.id) ? targets : [activeNode];
}

export function sidebarStructureExportTargets(activeNode: TreeNode, treeNodes: readonly TreeNode[], selectedNodeIds: readonly string[]): SidebarStructureExportTarget[] {
  return selectedExportTargets(activeNode, treeNodes, selectedNodeIds, canStructureExport);
}

export function sidebarMongoCollectionExportTargets(activeNode: TreeNode, treeNodes: readonly TreeNode[], selectedNodeIds: readonly string[]): SidebarStructureExportTarget[] {
  return selectedExportTargets(activeNode, treeNodes, selectedNodeIds, (node): node is SidebarStructureExportTarget => node.type === "mongo-collection" && !!node.connectionId && !!node.database && node.connectionId === activeNode.connectionId && node.database === activeNode.database);
}

/** Keeps multi-select only when every target shares the active node's schema context. */
export function sidebarSameSchemaStructureTargets(activeNode: TreeNode, treeNodes: readonly TreeNode[], selectedNodeIds: readonly string[]): SidebarStructureExportTarget[] {
  if (!canStructureExport(activeNode)) return [];
  const targets = sidebarStructureExportTargets(activeNode, treeNodes, selectedNodeIds);
  if (targets.length <= 1) return targets;
  const activeContext = sidebarStructureTargetSchemaContext(activeNode);
  const sameContext = targets.filter((target) => sidebarStructureTargetSchemaContext(target) === activeContext);
  return sameContext.length > 1 && sameContext.some((target) => target.id === activeNode.id) ? sameContext : [activeNode];
}

/** Batch data export includes tables only and stays inside the active execution context; single-target fallback still allows one view/materialized view. */
export function sidebarTableDataExportTargets(activeNode: TreeNode, treeNodes: readonly TreeNode[], selectedNodeIds: readonly string[]): SidebarStructureExportTarget[] {
  const targets = canStructureExport(activeNode) ? sidebarDdlTargetsForExecutionContext(activeNode, sidebarStructureExportTargets(activeNode, treeNodes, selectedNodeIds)) : [];
  const tables = targets.filter((node) => node.type === "table");
  if (tables.length > 1 && tables.some((node) => node.id === activeNode.id)) return tables;
  if (activeNode.type === "table" && canStructureExport(activeNode)) return [activeNode];
  if (canStructureExport(activeNode) && targets.some((node) => node.id === activeNode.id)) return [activeNode];
  return tables;
}

/** 数据泵使用逗号分隔的模式名和表名，不能把不完整的选择降级成整库任务。 */
export function sidebarDumpSource(activeNode: TreeNode, treeNodes: readonly TreeNode[], selectedNodeIds: readonly string[]) {
  if (activeNode.type !== "table" || !activeNode.connectionId || !activeNode.database) return;
  const targets = sidebarStructureExportTargets(activeNode, treeNodes, selectedNodeIds);
  if (selectedNodeIds.includes(activeNode.id) && targets.length !== new Set(selectedNodeIds).size) return;
  const context = sidebarStructureTargetSchemaContext(activeNode);
  const database = activeNode.schema || activeNode.database;
  // 原生工具会将未加引号的名称转成大写，不能将大小写敏感的表指向同名大写对象。
  const validName = (name: string) => name === name.toUpperCase() && /^[\p{L}_][\p{L}\p{N}_$#]*$/u.test(name);
  if (!validName(database) || targets.some((node) => node.type !== "table" || sidebarStructureTargetSchemaContext(node) !== context || !validName(node.label))) return;
  return { connectionId: activeNode.connectionId, database, tables: targets.map((node) => `${database}.${node.label}`) };
}
