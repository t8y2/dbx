import { supportsSqlFileExecution } from "@/lib/database/databaseFeatureSupport";
import { findTreeNodeById } from "@/lib/sql/newQueryContext";
import { isSqlFilePath } from "@/lib/sql/sqlFileOpen";
import type { ConnectionConfig, TreeNode } from "@/types/database";

export interface DropPosition {
  x: number;
  y: number;
}

export interface SidebarSqlFileDropTarget {
  nodeId: string;
  connectionId: string;
  database: string;
  schema?: string;
}

export function logicalDropPosition(position: DropPosition | undefined, scaleFactor: number): DropPosition | null {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    x: position.x / safeScale,
    y: position.y / safeScale,
  };
}

export function extractDroppedSqlFilePaths(paths: readonly string[] | undefined): string[] {
  if (!paths?.length) return [];
  return paths.filter((path) => typeof path === "string" && path.trim().length > 0 && isSqlFilePath(path));
}

export function resolveSidebarSqlFileDropTarget(nodeId: string | null | undefined, treeNodes: readonly TreeNode[], getConnectionConfig: (connectionId: string) => Pick<ConnectionConfig, "db_type"> | undefined): SidebarSqlFileDropTarget | null {
  const normalizedId = nodeId?.trim();
  if (!normalizedId) return null;
  const node = findTreeNodeById(treeNodes as TreeNode[], normalizedId);
  if (!node?.connectionId) return null;
  const config = getConnectionConfig(node.connectionId);
  if (!config || !supportsSqlFileExecution(config.db_type)) return null;
  return {
    nodeId: node.id,
    connectionId: node.connectionId,
    database: node.database ?? "",
    ...(node.schema ? { schema: node.schema } : {}),
  };
}

export function findSidebarDropNodeElementAtPoint(position: DropPosition | undefined, scaleFactor: number, elementFromPoint: (x: number, y: number) => Element | null = (x, y) => (typeof document !== "undefined" ? document.elementFromPoint(x, y) : null)): HTMLElement | null {
  const logical = logicalDropPosition(position, scaleFactor);
  if (!logical) return null;
  const hit = elementFromPoint(logical.x, logical.y);
  if (!hit || typeof hit.closest !== "function") return null;
  return hit.closest<HTMLElement>("[data-node-id]");
}
