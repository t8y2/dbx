import type { DatabaseType, TreeNode, TreeNodeType } from "@/types/database";
import { customTypeCapabilities, supportsOracleTypeAttributeExpansion } from "@/lib/database/databaseObjectCapabilities";
import { isUnavailableSqlServerDatabase } from "@/lib/sidebar/sqlServerDatabaseStatus";

const leafTypes: Set<TreeNodeType> = new Set([
  "column",
  "index",
  "fkey",
  "trigger",
  "constraint",
  "partition",
  "subpartition",
  "event",
  "procedure",
  "function",
  "postgres-aggregate-functions",
  "synonym",
  "oracle-db-link",
  "package",
  "package-body",
  "type-body",
  "type-member",
  "type-attribute",
  "type-method",
  "object-browser",
  "mqtt-topic",
  "mq-tenant",
  "etcd-root",
  "etcd-dashboard",
  "etcd-access-control",
  "nacos-namespace",
  "nacos-access-control",
  "zookeeper-root",
  "consul-root",
  "consul-overview",
  "mongo-gridfs",
  "mongo-bucket",
  "dynamodb-table",
  "vector-collection",
  "elasticsearch-index",
  "meilisearch-system",
  "user-admin",
  "dameng-users",
  "dameng-roles",
  "dameng-job-admin",
  "database-job-admin",
  "saved-sql-file",
  "table-search-control",
  "load-more",
  "extension",
  "sqlserver-security-item",
  "sqlserver-security-notice",
  "datafile",
]);

// Controls stay viewport-sized. Names, including connections and groups, may
// contribute their natural width when the user allows horizontal scrolling.
const nonNaturalWidthTypes: Set<TreeNodeType> = new Set(["table-search-control", "load-more"]);

const emptyContainerTypes: Set<TreeNodeType> = new Set(["connection-group", "table-vgroup", "redis-db", "saved-sql-root", "saved-sql-folder", "type"]);

const pinnableTypes: Set<TreeNodeType> = new Set([
  "connection-group",
  "database",
  "linked-server",
  "linked-server-catalog",
  "linked-server-schema",
  "doris-catalog",
  "schema",
  "table",
  "view",
  "materialized_view",
  "redis-db",
  "mongo-db",
  "mongo-gridfs",
  "mongo-bucket",
  "mongo-collection",
  "dynamodb-table",
  "vector-collection",
  "elasticsearch-index",
  "nacos-namespace",
  "saved-sql-root",
  "oracle-db-links",
]);

const commentTypes: Set<TreeNodeType> = new Set([
  "connection",
  "schema",
  "table",
  "view",
  "materialized_view",
  "column",
  "procedure",
  "function",
  "trigger",
  "sequence",
  "synonym",
  "package",
  "mongo-collection",
  "dynamodb-table",
  "vector-collection",
  "elasticsearch-index",
  "sqlserver-security-item",
]);

export const SIDEBAR_INDENT_DEFAULT_PX = 16;

export function treeItemPaddingLeft(depth: number, indentPx = SIDEBAR_INDENT_DEFAULT_PX): string {
  return `${depth * indentPx + 8}px`;
}

export const trailingCommentGapPx = 8;
export const sidebarRightCommentMaxWidthPx = 240;
export const sidebarPinnedActionSlotWidthPx = 24;

export function trailingCommentAvailableWidth(containerWidth: number, leadingWidth: number): number {
  return Math.max(0, Math.floor(containerWidth - leadingWidth - trailingCommentGapPx));
}

export function alignedCommentLeadingWidth(labelWidth: number | undefined, reservePinnedAction: boolean): number | undefined {
  if (labelWidth === undefined) return undefined;
  return labelWidth + (reservePinnedAction ? sidebarPinnedActionSlotWidthPx : 0);
}

export interface SidebarCommentAlignmentItem {
  id: string;
  depth: number;
  alignable: boolean;
  hasComment: boolean;
  labelWidth: number;
}

export interface SidebarTreeNaturalWidthItem {
  depth: number;
  label: string;
  usesNaturalWidth: boolean;
  trailingText?: string;
  trailingWidth?: number;
  leadingWidth?: number;
  comment?: string;
  rightAlignedComment?: boolean;
}

// Right padding, expander/icon widths and the two flex gaps before the label.
const sidebarTreeRowChromeWidth = 54;

export function sidebarTreeNaturalContentWidth(items: readonly SidebarTreeNaturalWidthItem[], measureText: (text: string) => number, indentPx = SIDEBAR_INDENT_DEFAULT_PX): number {
  let width = 0;
  for (const item of items) {
    if (!item.usesNaturalWidth) continue;
    const paddingLeft = item.depth * indentPx + 8;
    const labelWidth = Math.max(measureText(item.label), item.leadingWidth ?? 0);
    const commentWidth = item.comment ? (item.rightAlignedComment ? trailingCommentGapPx + Math.min(sidebarRightCommentMaxWidthPx, measureText(item.comment)) : 16 + measureText(item.comment)) : 0;
    const trailingWidth = item.trailingText ? trailingCommentGapPx + measureText(item.trailingText) : 0;
    width = Math.max(width, Math.ceil(paddingLeft + sidebarTreeRowChromeWidth + labelWidth + commentWidth + trailingWidth + (item.trailingWidth ?? 0)));
  }
  return width;
}

export function alignedSidebarCommentLabelWidths(items: readonly SidebarCommentAlignmentItem[]): Map<string, number> {
  const ancestorIds: string[] = [];
  const parentIdByCommentId = new Map<string, string>();
  const maxWidthByParentId = new Map<string, number>();

  for (const item of items) {
    ancestorIds.length = item.depth;
    const parentId = item.depth > 0 ? (ancestorIds[item.depth - 1] ?? "__root__") : "__root__";
    ancestorIds[item.depth] = item.id;
    if (!item.alignable) continue;

    maxWidthByParentId.set(parentId, Math.max(maxWidthByParentId.get(parentId) ?? 0, Math.ceil(item.labelWidth)));
    if (item.hasComment) parentIdByCommentId.set(item.id, parentId);
  }

  const widths = new Map<string, number>();
  for (const [id, parentId] of parentIdByCommentId) {
    widths.set(id, maxWidthByParentId.get(parentId) ?? 0);
  }
  return widths;
}

export function sidebarTreeNodeComment(node: TreeNode, showConnectionNotes: boolean): string | null {
  if (!commentTypes.has(node.type)) return null;
  if (node.type === "connection" && !showConnectionNotes) return null;
  if (node.type === "column" && node.meta && "comment" in node.meta) {
    const comment = node.meta.comment;
    return typeof comment === "string" && comment ? comment : null;
  }
  return node.comment || null;
}

export function sidebarTreeCommentBelowName(node: TreeNode): boolean {
  return (node.type === "table" || node.type === "view" || node.type === "materialized_view") && !!node.comment?.trim();
}

export function isSidebarCommentSupportedType(type: TreeNodeType): boolean {
  return commentTypes.has(type);
}

export function isSidebarCommentAlignableNode(node: TreeNode): boolean {
  return isSidebarCommentSupportedType(node.type);
}

export function usesFullWidthTreeLabel(type: TreeNodeType, allowHorizontalScroll: boolean, hasTrailingComment = false): boolean {
  void hasTrailingComment;
  return allowHorizontalScroll && !nonNaturalWidthTypes.has(type) && !type.startsWith("group-") && type !== "type-attributes" && type !== "type-methods";
}

export function treeLabelWidthClass({ fullWidth, hasTrailingComment, hasInlineAction = false, alignLeading = false }: { fullWidth: boolean; hasTrailingComment: boolean; hasInlineAction?: boolean; alignLeading?: boolean }): string {
  if (fullWidth) return "shrink-0 whitespace-nowrap";
  if (hasTrailingComment && hasInlineAction) return "min-w-0 shrink truncate";
  // aligned 模式靠 leading 块固定宽度对齐 comment 列，label 需 flex-1 撑满 leading 块；
  // inline/right 模式 label 用 shrink 让 comment 紧跟，避免 label 撑满把 comment 推到最右。
  if (hasTrailingComment) return alignLeading ? "min-w-0 flex-1 truncate" : "min-w-0 shrink truncate";
  return "min-w-0 truncate";
}

export function canTreeNodeExpand(type: TreeNodeType): boolean {
  return !leafTypes.has(type);
}

export function canTreeNodeShowExpander({ type, childCount, explicitContainer = false, childrenLoaded = false }: { type: TreeNodeType; childCount?: number; explicitContainer?: boolean; childrenLoaded?: boolean }): boolean {
  if (!canTreeNodeExpand(type) && !((type === "package" || type === "type") && explicitContainer)) return false;
  // Empty static containers and loaded nodes with zero children have nothing to
  // expand. Unloaded lazy containers keep their expander so users can fetch
  // children via click or ArrowRight.
  if (childCount === 0 && (childrenLoaded || (emptyContainerTypes.has(type) && !explicitContainer))) return false;
  return true;
}

export function canSidebarTreeNodeShowExpander(
  node: TreeNode,
  options?: {
    databaseType?: DatabaseType;
    childrenLoaded?: boolean;
    hasActiveChildSearch?: boolean;
  },
): boolean {
  if (node.type === "connection" && options?.databaseType === "mqtt") return false;
  if (isUnavailableSqlServerDatabase(node)) return false;
  const childCount = node.children?.length ?? 0;
  const childrenLoaded = Boolean(options?.childrenLoaded) && !node.isLoading && !options?.hasActiveChildSearch;
  // PostgreSQL-family custom types: only show the expander when the type has
  // loadable members; types without members (enum/domain/range/base) do not
  // expand even if the catalog row lists child metadata.
  if (node.type === "type" && customTypeCapabilities(options?.databaseType).details) {
    if (childCount === 0 && childrenLoaded) return false;
    return node.hasMembers === true || (node.hasMembers === undefined && supportsOracleTypeAttributeExpansion(options?.databaseType));
  }
  return canTreeNodeShowExpander({
    type: node.type,
    childCount,
    childrenLoaded,
    explicitContainer: node.type === "oracle-db-links" || (node.type === "package" && node.children !== undefined) || node.xuguTypeMembersExpandable === true,
  });
}

export function canTreeNodePin(type: TreeNodeType): boolean {
  return pinnableTypes.has(type);
}
