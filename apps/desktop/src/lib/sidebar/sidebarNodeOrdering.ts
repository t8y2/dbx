import type { DatabaseType, TreeNode } from "@/types/database";
import { hasExplicitTreeLayoutOrder } from "@/lib/app/pinnedItems";

const sidebarTreeCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function sortByLabel(nodes: readonly TreeNode[]): TreeNode[] {
  return [...nodes].sort((left, right) => sidebarTreeCollator.compare(left.label, right.label));
}

function sortRecursive(node: TreeNode, databaseType?: DatabaseType): TreeNode {
  const children = node.children ? sortSidebarTreeChildrenForParent(node, node.children, databaseType) : node.children;
  const hiddenChildren = node.hiddenChildren ? sortSidebarTreeChildrenForParent(node, node.hiddenChildren, databaseType) : node.hiddenChildren;
  if (children === node.children && hiddenChildren === node.hiddenChildren) return node;
  return {
    ...node,
    children,
    hiddenChildren,
  };
}

/**
 * Virtual table groups are a display-level projection (see
 * `applyTableVGroupsToChildren`) whose order comes from the stored layout, not
 * from the alphabet. Every ordering pass therefore has to leave them ahead of
 * the flat rows: a name-sorted metadata merge would otherwise drop a group back
 * to its alphabetical slot, and the row would visibly jump from the top of the
 * list to the bottom until the next projection ran (issues #9644 / #9653).
 */
function hoistTableVGroupChildren(nodes: TreeNode[]): TreeNode[] {
  if (!nodes.some((node) => node.type === "table-vgroup")) return nodes;
  return [...nodes.filter((node) => node.type === "table-vgroup"), ...nodes.filter((node) => node.type !== "table-vgroup")];
}

export function sortSidebarTreeChildrenForParent(parent: Pick<TreeNode, "type">, children: readonly TreeNode[], databaseType?: DatabaseType): TreeNode[] {
  if (hasExplicitTreeLayoutOrder(children) || children.some((node) => node.type === "table-vgroup" && node.vgroupKind === "databases")) {
    return children.map((node) => sortRecursive(node, databaseType));
  }
  return hoistTableVGroupChildren(orderSidebarTreeChildrenForParent(parent, children, databaseType));
}

/**
 * Orders a container whose rows are merged from paged metadata: only the flat
 * rows are sorted by label, while projected virtual table groups keep the
 * position (and relative order) the layout projection gave them. Sorting the
 * groups by name would move them out of the top slot they were projected into
 * (issues #9644 / #9653).
 */
export function sortSidebarTreeChildrenByNameKeepingTableVGroups(parent: Pick<TreeNode, "type">, children: readonly TreeNode[], databaseType?: DatabaseType): TreeNode[] {
  if (hasExplicitTreeLayoutOrder(children)) return sortSidebarTreeChildrenForParent(parent, children, databaseType);
  const groups = children.filter((node) => node.type === "table-vgroup");
  const flat = children.filter((node) => node.type !== "table-vgroup");
  const orderedFlat = [...flat].sort((left, right) => sidebarTreeCollator.compare(left.label, right.label));
  return sortSidebarTreeChildrenForParent(parent, [...groups, ...orderedFlat], databaseType);
}

function isBottomConnectionUtilityNode(child: TreeNode): boolean {
  return (
    child.type === "oracle-db-links" ||
    child.type === "oracle-shared-objects" ||
    child.type === "database-job-admin" ||
    child.type === "user-admin" ||
    child.type === "xugu-user-admin" ||
    child.type === "dameng-users" ||
    child.type === "dameng-roles" ||
    child.type === "dameng-job-admin" ||
    child.type === "group-tablespaces"
  );
}

function connectionChildSections(children: readonly TreeNode[]) {
  const savedSqlNodes = children.filter((child) => child.type === "saved-sql-root");
  const extensionNodes = children.filter((child) => child.type === "connection-extensions");
  const bottomUtilityNodes = children.filter(isBottomConnectionUtilityNode);
  const utilityOrder = ["oracle-db-links", "oracle-shared-objects", "database-job-admin", "user-admin", "xugu-user-admin"];
  const utilityRank = (child: TreeNode) => (utilityOrder.includes(child.type) ? utilityOrder.indexOf(child.type) : utilityOrder.length);
  bottomUtilityNodes.sort((left, right) => utilityRank(left) - utilityRank(right));
  const regularChildren = children.filter((child) => child.type !== "saved-sql-root" && child.type !== "connection-extensions" && !isBottomConnectionUtilityNode(child));
  return { savedSqlNodes, extensionNodes, bottomUtilityNodes, regularChildren };
}

export function orderSidebarConnectionUtilitiesForDisplay(nodes: TreeNode[]): TreeNode[] {
  const ordered = nodes.map((node) => {
    if (!node.children) return node;
    let children = node.children;
    if (node.type === "connection-group") children = orderSidebarConnectionUtilitiesForDisplay(children);
    else if (node.type === "connection") {
      const { savedSqlNodes, extensionNodes, regularChildren, bottomUtilityNodes } = connectionChildSections(children);
      // A pinned link must stay reachable even when the first schema is expanded.
      const pinnedLinks = bottomUtilityNodes.filter((child) => {
        if (child.type === "oracle-db-links") return child.pinned;
        return child.type === "oracle-shared-objects" && child.children?.some((entry) => entry.type === "oracle-db-links" && entry.pinned);
      });
      const next = [...pinnedLinks, ...savedSqlNodes, ...extensionNodes, ...orderSidebarConnectionUtilitiesForDisplay(regularChildren), ...bottomUtilityNodes.filter((child) => !pinnedLinks.includes(child))];
      if (!next.every((child, index) => child === children[index])) children = next;
    }
    return children === node.children ? node : { ...node, children };
  });
  return ordered.every((node, index) => node === nodes[index]) ? nodes : ordered;
}

function orderSidebarTreeChildrenForParent(parent: Pick<TreeNode, "type">, children: readonly TreeNode[], databaseType?: DatabaseType): TreeNode[] {
  const normalized = children.map((child) => sortRecursive(child, databaseType));

  if (parent.type === "mongo-db") {
    const gridFsNodes = normalized.filter((child) => child.type === "mongo-gridfs");
    const collections = normalized.filter((child) => child.type !== "mongo-gridfs");
    return [...gridFsNodes, ...sortByLabel(collections)];
  }

  if (parent.type === "vector-database") {
    return sortByLabel(normalized);
  }

  if (parent.type === "mongo-buckets") {
    return sortByLabel(normalized);
  }

  if (parent.type === "connection") {
    const { savedSqlNodes, extensionNodes, bottomUtilityNodes, regularChildren } = connectionChildSections(normalized);
    const withConnectionUtilityOrder = (children: TreeNode[]) => [...savedSqlNodes, ...extensionNodes, ...children, ...bottomUtilityNodes];

    if (
      databaseType === "mongodb" ||
      databaseType === "elasticsearch" ||
      databaseType === "easysearch" ||
      databaseType === "meilisearch" ||
      databaseType === "solr" ||
      databaseType === "couchdb" ||
      databaseType === "qdrant" ||
      databaseType === "milvus" ||
      databaseType === "weaviate" ||
      databaseType === "chromadb" ||
      databaseType === "salesforce"
    ) {
      const meilisearchSystem = regularChildren.filter((child) => child.type === "meilisearch-system");
      const databaseObjects = regularChildren.filter((child) => child.type !== "meilisearch-system");
      return withConnectionUtilityOrder([...sortByLabel(databaseObjects), ...meilisearchSystem]);
    }

    if (databaseType === "duckdb") {
      const schemas = sortByLabel(regularChildren.filter((child) => child.type === "schema"));
      const databases = sortByLabel(regularChildren.filter((child) => child.type === "database"));
      const rest = regularChildren.filter((child) => child.type !== "schema" && child.type !== "database");
      return withConnectionUtilityOrder([...schemas, ...databases, ...rest]);
    }

    if (regularChildren.every((child) => child.type === "database")) {
      return withConnectionUtilityOrder(sortByLabel(regularChildren));
    }

    if (regularChildren.every((child) => child.type === "schema")) {
      return withConnectionUtilityOrder(sortByLabel(regularChildren));
    }

    return withConnectionUtilityOrder(regularChildren);
  }

  if (parent.type === "database") {
    if (databaseType === "sqlserver") {
      const objectGroups = normalized.filter((child) => child.type.startsWith("group-"));
      const schemas = sortByLabel(normalized.filter((child) => child.type === "schema"));
      const rest = normalized.filter((child) => !child.type.startsWith("group-") && child.type !== "schema");
      return [...objectGroups, ...schemas, ...rest];
    }

    if (normalized.every((child) => child.type === "schema")) return sortByLabel(normalized);
  }

  return normalized;
}
