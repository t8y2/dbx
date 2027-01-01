import { refreshNaturalTreeNodeOrder } from "@/lib/app/pinnedItems";
import type { DatabaseType, ObjectInfo, OracleTriggerMetadata, TableInfo, TreeNode, TreeNodeType, TriggerInfo } from "@/types/database";
import { isTableLikeObjectKind, normalizeSidebarObjectKind, supportsSchemaIndexManagement, type SidebarObjectKind } from "@/lib/database/databaseObjectCapabilities";
import { exactOracleTriggerMetadata, exactOracleTriggerObjectMetadata, oracleTriggerIdentityKey } from "@/lib/database/oracleTriggerIdentity";

const databaseObjectNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function normalizeDatabaseObjectName(name: string): string {
  return name.trim();
}

export function buildTableTreeNodes({ nodeId, connectionId, database, schema, tables, catalog, includeSchemaInId = false }: { nodeId: string; connectionId: string; database: string; schema?: string; tables: TableInfo[]; catalog?: string; includeSchemaInId?: boolean }): TreeNode[] {
  const entries = tables.flatMap((table) => {
    // Keep the driver-reported table identifier: quoted names may contain
    // leading or trailing spaces, and trimming would merge two distinct tables
    // into one node and send later actions to the wrong table (#14905).
    const objectType = normalizeObjectType(table.table_type);
    const preserveIdentifier = isTableLikeObjectKind(objectType);
    const name = preserveIdentifier ? table.name : normalizeDatabaseObjectName(table.name);
    if (!name.trim()) return [];
    const rawSchema = table.schema ?? schema;
    const childSchema = preserveIdentifier ? rawSchema : rawSchema ? normalizeDatabaseObjectName(rawSchema) : undefined;
    return [
      makeTableTreeEntry({
        nodeId,
        connectionId,
        database,
        schema: childSchema,
        includeSchemaInId,
        name,
        objectType,
        tableType: table.table_type,
        comment: table.comment,
        valid: table.valid,
        parentSchema: table.parent_schema,
        parentName: table.parent_name,
        catalog,
        preserveIdentifier,
      }),
    ];
  });

  return buildPartitionTree(entries, connectionId, database);
}

type TableTreeEntry = {
  key: string;
  objectType: DatabaseObjectTreeKind;
  schema?: string;
  parentSchema?: string;
  parentName?: string;
  node: TreeNode;
};

function makeTableTreeEntry({
  nodeId,
  connectionId,
  database,
  schema,
  includeSchemaInId,
  name,
  objectType,
  tableType,
  comment,
  valid,
  parentSchema,
  parentName,
  catalog,
  preserveIdentifier = false,
}: {
  nodeId: string;
  connectionId: string;
  database: string;
  schema?: string;
  includeSchemaInId?: boolean;
  name: string;
  objectType: DatabaseObjectTreeKind;
  tableType?: string;
  comment?: string | null;
  valid?: boolean | null;
  parentSchema?: string | null;
  parentName?: string | null;
  catalog?: string;
  preserveIdentifier?: boolean;
}): TableTreeEntry {
  // Partition parents are DDL targets too: a space-padded parent table must not
  // be folded into its trimmed sibling.
  const exactParentSchema = preserveIdentifier ? parentSchema || undefined : undefined;
  const exactParentName = preserveIdentifier ? parentName || undefined : undefined;
  const normalizedParentSchema = exactParentSchema ?? (parentSchema ? normalizeDatabaseObjectName(parentSchema) : undefined);
  const normalizedParentName = exactParentName ?? (parentName ? normalizeDatabaseObjectName(parentName) : undefined);
  const nodeIdSchemaSuffix = includeSchemaInId !== false && schema ? `${schema}:` : "";
  const node: TreeNode = {
    id: `${nodeId}:${nodeIdSchemaSuffix}${name}`,
    label: name,
    type: objectType === "VIEW" ? ("view" as const) : objectType === "MATERIALIZED_VIEW" ? ("materialized_view" as const) : ("table" as const),
    tableType,
    comment,
    valid,
    connectionId,
    database,
    schema,
    catalog,
    ...(objectType === "TABLE" ? { tableName: name } : {}),
    isExpanded: false,
    children: [],
  };
  if (normalizedParentSchema) node.partitionParentSchema = normalizedParentSchema;
  if (normalizedParentName) node.partitionParentName = normalizedParentName;

  return {
    key: exactObjectIdentityKey(objectType, schema, name),
    objectType,
    schema,
    parentSchema: normalizedParentSchema,
    parentName: normalizedParentName,
    node,
  };
}

function exactObjectIdentityKey(objectType: string, schema: string | undefined, name: string, signature = "") {
  return `${objectType}\0${schema || ""}\0${name}\0${signature}`;
}

function foldedPartitionObjectLookupKey(objectType: string, schema: string | undefined, name: string) {
  return `${objectType}\0${(schema || "").toLowerCase()}\0${name.toLowerCase()}`;
}

/**
 * Folded identity of one row of a paged object list. Paged loads remember the
 * row that was expected to open the next page (the peek row the previous page
 * fetched but did not show) so a window that shifted under concurrent DDL can be
 * detected before an unaligned page is appended. Kept case-insensitive on
 * purpose: an anchor must never look "changed" because the server cased a name
 * differently between two responses.
 */
export function tablePageRowAnchorKey(name: string, schema?: string | null, parentName?: string | null, trigger?: TriggerInfo | null) {
  const metadata = exactOracleTriggerMetadata(trigger);
  if (metadata && metadata.name === name) return JSON.stringify(["oracle-trigger/v1", metadata.owner, metadata.name, metadata.objectId ?? null]);
  return `${(schema || "").toLowerCase()}\0${(parentName || "").toLowerCase()}\0${name.toLowerCase()}`;
}

type PrefixSortInfo = {
  rootName: string;
  leadingSegments: number;
};

function nameSegments(name: string): string[] {
  return name.toLowerCase().split("_").filter(Boolean);
}

function findSubsequence(haystack: readonly string[], needle: readonly string[]): number {
  if (!needle.length || needle.length > haystack.length) return -1;

  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }

  return -1;
}

function buildPrefixSortIndex(names: readonly string[]): Map<string, PrefixSortInfo> {
  const segmentsByName = new Map<string, string[]>();
  const nameBySegmentKey = new Map<string, string>();
  for (const name of names) {
    const normalized = name.toLowerCase();
    if (segmentsByName.has(normalized)) continue;

    const segments = nameSegments(name);
    segmentsByName.set(normalized, segments);
    const segmentKey = segments.join("_");
    if (!nameBySegmentKey.has(segmentKey)) nameBySegmentKey.set(segmentKey, normalized);
  }

  const resolved = new Map<string, PrefixSortInfo>();

  const resolve = (name: string): PrefixSortInfo => {
    const cached = resolved.get(name);
    if (cached) return cached;

    const segments = segmentsByName.get(name) ?? [];
    let bestAnchor: { name: string; segmentCount: number; start: number } | undefined;

    for (let segmentCount = segments.length - 1; segmentCount > 0 && !bestAnchor; segmentCount -= 1) {
      for (let start = 0; start <= segments.length - segmentCount; start += 1) {
        const candidateName = nameBySegmentKey.get(segments.slice(start, start + segmentCount).join("_"));
        if (!candidateName || candidateName === name) continue;
        bestAnchor = { name: candidateName, segmentCount, start };
        break;
      }
    }

    if (!bestAnchor) {
      const info = { rootName: name, leadingSegments: 0 };
      resolved.set(name, info);
      return info;
    }

    const anchor = resolve(bestAnchor.name);
    const rootSegments = segmentsByName.get(anchor.rootName) ?? [];
    const rootStart = findSubsequence(segments, rootSegments);
    const info = {
      rootName: anchor.rootName,
      leadingSegments: rootStart >= 0 ? rootStart : bestAnchor.start + anchor.leadingSegments,
    };
    resolved.set(name, info);
    return info;
  };

  for (const name of segmentsByName.keys()) resolve(name);
  return resolved;
}

function comparePrefixPriorityNames(left: string, right: string, index: ReadonlyMap<string, PrefixSortInfo>): number {
  const leftName = left.toLowerCase();
  const rightName = right.toLowerCase();
  const leftInfo = index.get(leftName) ?? { rootName: leftName, leadingSegments: 0 };
  const rightInfo = index.get(rightName) ?? { rootName: rightName, leadingSegments: 0 };

  const rootCompared = databaseObjectNameCollator.compare(leftInfo.rootName, rightInfo.rootName);
  if (rootCompared !== 0) return rootCompared;

  if (leftInfo.leadingSegments !== rightInfo.leadingSegments) {
    return leftInfo.leadingSegments - rightInfo.leadingSegments;
  }

  return databaseObjectNameCollator.compare(left, right);
}

export function createDatabaseObjectNameComparator(names: readonly string[]): (left: string, right: string) => number {
  const index = buildPrefixSortIndex(names);
  return (left, right) => comparePrefixPriorityNames(left, right, index);
}

export function sortDatabaseObjectsByPrefixPriority<T>(items: readonly T[], getName: (item: T) => string): T[] {
  const compareNames = createDatabaseObjectNameComparator(items.map(getName));
  return [...items].sort((left, right) => compareNames(getName(left), getName(right)));
}

export function sortDatabaseObjectsByName<T>(items: readonly T[], getName: (item: T) => string): T[] {
  return [...items].sort((left, right) => databaseObjectNameCollator.compare(getName(left), getName(right)));
}

// Shared with the object browser so both sides of the UI list objects in the
// same natural visible-name order as the sidebar tree (issue #3604).
export function compareDatabaseObjectNames(left: string, right: string): number {
  return databaseObjectNameCollator.compare(left, right);
}

export function mergeTableInfosIntoObjects(objects: readonly ObjectInfo[], tables: readonly TableInfo[], schema?: string): ObjectInfo[] {
  const merged = [...objects];
  const objectName = (obj: ObjectInfo, objectType: string) => (isTableLikeObjectKind(objectType) ? obj.name : normalizeDatabaseObjectName(obj.name));
  const objectSchema = (obj: ObjectInfo, objectType: string): string | undefined => (isTableLikeObjectKind(objectType) ? (obj.schema ?? undefined) : obj.schema ? normalizeDatabaseObjectName(obj.schema) : undefined);
  const seen = new Set(
    merged.map((obj) => {
      const objectType = normalizeObjectType(obj.object_type);
      return exactObjectIdentityKey(objectType, objectSchema(obj, objectType) ?? (schema || ""), objectName(obj, objectType));
    }),
  );

  for (const table of tables) {
    const objectType = normalizeObjectType(table.table_type);
    if (objectType !== "TABLE" && objectType !== "VIEW" && objectType !== "MATERIALIZED_VIEW") continue;
    const preserveIdentifier = isTableLikeObjectKind(objectType);
    const name = preserveIdentifier ? table.name : normalizeDatabaseObjectName(table.name);
    if (!name.trim()) continue;
    const matchingObject = objects.find((obj) => {
      if (normalizeObjectType(obj.object_type) !== objectType) return false;
      return objectName(obj, objectType) === name;
    });
    const matchingSchema = matchingObject ? objectSchema(matchingObject, objectType) : undefined;
    const tableSchema = schema != null ? (preserveIdentifier ? schema : normalizeDatabaseObjectName(schema)) : matchingSchema;
    const key = exactObjectIdentityKey(objectType, tableSchema, name);
    if (seen.has(key)) {
      // Table already in objects — merge comment if missing
      if (matchingObject && table.comment && !matchingObject.comment) {
        matchingObject.comment = table.comment;
      }
      if (matchingObject && matchingObject.valid == null && table.valid != null) {
        matchingObject.valid = table.valid;
      }
      continue;
    }
    seen.add(key);
    merged.push({
      name,
      // Keep original driver-reported type (e.g. TDengine STABLE) so
      // downstream template strategies can distinguish special table kinds.
      object_type: table.table_type,
      schema: tableSchema,
      valid: table.valid,
      comment: table.comment,
      created_at: undefined,
      updated_at: undefined,
      parent_schema: table.parent_schema,
      parent_name: table.parent_name,
    });
  }

  return merged;
}

/**
 * Selects the rows of one root-paged table window. Root paging counts only
 * top-level relations (`parent_name` empty) against the page size, and the
 * backend returns every partition below each counted root plus one probe root
 * so the caller can detect another page. Drop the probe root and its whole
 * subtree here so a page never renders more roots than the configured size.
 */
export function partitionPageTables(tables: readonly TableInfo[], pageSize: number): TableInfo[] {
  const rootCount = tables.reduce((count, table) => count + (table.parent_name ? 0 : 1), 0);
  if (rootCount <= pageSize) return [...tables];

  // The window is scoped to one schema, where relation names are unique, so the
  // server-provided names identify a root and its descendants unambiguously.
  const retainedRoots = new Set<string>();
  for (const table of tables) {
    if (table.parent_name) continue;
    if (retainedRoots.size >= pageSize) break;
    retainedRoots.add(table.name);
  }

  const byName = new Map<string, TableInfo>();
  for (const table of tables) byName.set(table.name, table);

  const rootNameOf = (table: TableInfo): string | undefined => {
    let current = table;
    const seen = new Set<string>();
    while (current.parent_name) {
      if (seen.has(current.parent_name)) return undefined;
      seen.add(current.parent_name);
      const parent = byName.get(current.parent_name);
      if (!parent) return undefined;
      current = parent;
    }
    return current.name;
  };

  return tables.filter((table) => {
    const rootName = rootNameOf(table);
    return rootName !== undefined && retainedRoots.has(rootName);
  });
}

export function filterSimpleSidebarSupplementalObjects(objects: readonly ObjectInfo[]): ObjectInfo[] {
  return objects.filter((object) => {
    const objectType = normalizeObjectType(object.object_type);
    return objectType !== "TABLE" && objectType !== "VIEW" && objectType !== "MATERIALIZED_VIEW";
  });
}

function buildPartitionTree(entries: TableTreeEntry[], connectionId: string, database: string): TreeNode[] {
  const orderedEntries = sortDatabaseObjectsByName(entries, (entry) => entry.node.label);
  if (!orderedEntries.some((entry) => entry.objectType === "TABLE" && entry.parentName)) {
    return orderedEntries.map((entry) => entry.node);
  }
  const byKey = new Map<string, TableTreeEntry>();
  const uniqueByFoldedKey = new Map<string, TableTreeEntry | null>();
  for (const entry of orderedEntries) {
    byKey.set(entry.key, entry);
    const foldedKey = foldedPartitionObjectLookupKey(entry.objectType, entry.schema, entry.node.label);
    if (!uniqueByFoldedKey.has(foldedKey)) {
      uniqueByFoldedKey.set(foldedKey, entry);
    } else if (uniqueByFoldedKey.get(foldedKey)?.key !== entry.key) {
      uniqueByFoldedKey.set(foldedKey, null);
    }
  }

  const childrenByParent = new Map<string, TableTreeEntry[]>();
  const childKeys = new Set<string>();
  for (const entry of orderedEntries) {
    if (entry.objectType !== "TABLE" || !entry.parentName) continue;
    const parentSchema = entry.parentSchema || entry.schema;
    const parentKey = exactObjectIdentityKey("TABLE", parentSchema, entry.parentName);
    const parent = byKey.get(parentKey) ?? uniqueByFoldedKey.get(foldedPartitionObjectLookupKey("TABLE", parentSchema, entry.parentName));
    if (!parent || parent.key === entry.key) continue;
    const children = childrenByParent.get(parent.key) ?? [];
    children.push(entry);
    childrenByParent.set(parent.key, children);
    childKeys.add(entry.key);
  }

  const materialize = (entry: TableTreeEntry): TreeNode => {
    const partitionChildren = childrenByParent.get(entry.key);
    if (!partitionChildren?.length) return entry.node;

    const partitionGroup: TreeNode = {
      id: `${entry.node.id}:__partitions`,
      label: childTableGroupLabel(entry.node),
      type: "group-partitions",
      connectionId,
      database,
      schema: entry.schema,
      catalog: entry.node.catalog,
      tableName: entry.node.label,
      objectCount: partitionChildren.length,
      isExpanded: isSuperTable(entry.node),
      children: partitionChildren.map(materialize),
    };
    entry.node.children = [partitionGroup];
    entry.node.hiddenChildren = [partitionGroup];
    return entry.node;
  };

  return orderedEntries.filter((entry) => !childKeys.has(entry.key)).map(materialize);
}

function isSuperTable(parent: TreeNode): boolean {
  return parent.tableType?.trim().toUpperCase() === "STABLE";
}

function childTableGroupLabel(parent: TreeNode): string {
  return isSuperTable(parent) ? "tree.childTables" : "tree.partitions";
}

function partitionGroupChildren(node: TreeNode): TreeNode[] {
  const children = node.children?.filter((child) => child.type === "group-partitions") ?? [];
  if (children.length) return children;
  return node.hiddenChildren?.filter((child) => child.type === "group-partitions") ?? [];
}

export function tablePartitionGroups(node: TreeNode): TreeNode[] {
  return partitionGroupChildren(node);
}

// Saved-SQL decoration and persisted-tree decoding can clone visible children
// independently of hiddenChildren. Before mutating or releasing a table, retain
// its visible partition groups as the authoritative loaded state (including the
// load-more cursor), rather than resurrecting an older hidden snapshot.
export function syncTablePartitionGroups(node: TreeNode): void {
  if (node.type !== "table") return;
  const groups = node.children?.filter((child) => child.type === "group-partitions") ?? [];
  if (!groups.length) return;
  const hiddenGroups = node.hiddenChildren?.filter((child) => child.type === "group-partitions") ?? [];
  if (groups.length === hiddenGroups.length && groups.every((group, index) => group === hiddenGroups[index])) return;
  node.hiddenChildren = [...(node.hiddenChildren?.filter((child) => child.type !== "group-partitions") ?? []), ...groups];
}

export function hasTablePartitionGroups(node: TreeNode): boolean {
  return partitionGroupChildren(node).length > 0;
}

export type TableTreeLoadMoreParent = {
  schema?: string | null;
  name: string;
};

function findTableTreeNode(nodes: readonly TreeNode[], parent: TableTreeLoadMoreParent): TreeNode | undefined {
  const candidates: TreeNode[] = [];
  for (const node of nodes) {
    if (node.type === "table") candidates.push(node);
    candidates.push(...collectTableTreeNodes(node.children ?? []));
    candidates.push(...collectTableTreeNodes(node.hiddenChildren?.filter((item) => !(node.children ?? []).includes(item)) ?? []));
  }

  const exactMatches = candidates.filter((node) => (!parent.schema || (node.schema || "") === parent.schema) && node.label === parent.name);
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) return undefined;

  const foldedMatches = candidates.filter((node) => {
    const sameSchema = !parent.schema || (node.schema || "").toLowerCase() === parent.schema.toLowerCase();
    return sameSchema && node.label.toLowerCase() === parent.name.toLowerCase();
  });
  return foldedMatches.length === 1 ? foldedMatches[0] : undefined;
}

function collectTableTreeNodes(nodes: readonly TreeNode[]): TreeNode[] {
  const tables: TreeNode[] = [];
  for (const node of nodes) {
    if (node.type === "table") tables.push(node);
    tables.push(...collectTableTreeNodes(node.children ?? []));
    tables.push(...collectTableTreeNodes(node.hiddenChildren?.filter((item) => !(node.children ?? []).includes(item)) ?? []));
  }
  return tables;
}

export function appendTableTreeLoadMoreNode(children: TreeNode[], loadMoreNode: TreeNode, parent?: TableTreeLoadMoreParent): TreeNode[] {
  const parentNode = parent ? findTableTreeNode(children, parent) : undefined;
  // Only TDengine pages are scoped to a STABLE's child-table group. PostgreSQL
  // paginates the whole schema, so nesting its global cursor under whichever
  // partition happens to end the page can hide all remaining schema objects.
  const childGroup = parentNode && isSuperTable(parentNode) ? tablePartitionGroups(parentNode)[0] : undefined;
  if (!childGroup || !parentNode) return [...children, loadMoreNode];

  syncTablePartitionGroups(parentNode);
  childGroup.children = [...(childGroup.children ?? []), loadMoreNode];
  return children;
}

const isKeptTableTreeNode = (node: TreeNode) => node.type !== "load-more" || node.loadMore?.objectType === "INDEX";

// Returns `nodes` itself when nothing was removed, and only reassigns a child list that changed,
// so a long page of childless table rows is not rebuilt (and re-triggered) on every page load.
function pruneTableTreeLoadMoreNodes(nodes: TreeNode[]): TreeNode[] {
  const kept = nodes.every(isKeptTableTreeNode) ? nodes : nodes.filter(isKeptTableTreeNode);
  for (const node of kept) {
    if (node.children?.length) {
      const children = pruneTableTreeLoadMoreNodes(node.children);
      if (children !== node.children) node.children = children;
    }
    if (node.hiddenChildren?.length) {
      const hiddenChildren = pruneTableTreeLoadMoreNodes(node.hiddenChildren);
      if (hiddenChildren !== node.hiddenChildren) node.hiddenChildren = hiddenChildren;
    }
  }
  return kept;
}

export function withoutTableTreeLoadMoreNodes(nodes: TreeNode[] | undefined): TreeNode[] {
  const pruned = pruneTableTreeLoadMoreNodes(nodes ?? []);
  return pruned === nodes ? [...pruned] : pruned;
}

export function mergeTableTreePageChildren(currentChildren: TreeNode[], pageChildren: TreeNode[], connectionId: string, database: string): TreeNode[] {
  const roots = [...currentChildren];
  const nodesByKey = new Map<string, TreeNode>();
  const rootKeys = new Set<string>();
  // Non-table children (e.g. views in simple-display pagination) have no key
  // bucket of their own; dedupe them by id so paging drift can never insert
  // the same node twice. Duplicate ids break the sidebar scroller's key-field.
  const rootNodeIds = new Set<string>(roots.map((node) => node.id));

  const nodeKey = (node: TreeNode) => exactObjectIdentityKey("TABLE", node.schema, node.label);
  const collect = (nodes: readonly TreeNode[]) => {
    for (const node of nodes) {
      // Do not let a cloned hidden parent overwrite its visible counterpart in
      // the index when a later page adds another level of partitions.
      syncTablePartitionGroups(node);
      if (node.type === "table") {
        nodesByKey.set(nodeKey(node), node);
      }
      collect(node.children ?? []);
      collect(node.hiddenChildren?.filter((child) => !(node.children ?? []).includes(child)) ?? []);
    }
  };

  collect(roots);
  for (const node of roots) {
    if (node.type === "table") rootKeys.add(nodeKey(node));
  }

  const flattenIncomingTables = (node: TreeNode): TreeNode[] => {
    if (node.type !== "table") return [node];
    const descendants = partitionGroupChildren(node)
      .flatMap((group) => group.children ?? [])
      .flatMap(flattenIncomingTables);
    node.children = (node.children ?? []).filter((child) => child.type !== "group-partitions");
    node.hiddenChildren = (node.hiddenChildren ?? []).filter((child) => child.type !== "group-partitions");
    return [node, ...descendants];
  };
  const incomingNodes = pageChildren.flatMap(flattenIncomingTables);
  const allNodesByKey = new Map(nodesByKey);
  for (const node of incomingNodes) {
    if (node.type === "table" && !allNodesByKey.has(nodeKey(node))) {
      allNodesByKey.set(nodeKey(node), node);
    }
  }
  const uniqueByFoldedKey = new Map<string, TreeNode | null>();
  for (const node of allNodesByKey.values()) {
    const foldedKey = foldedPartitionObjectLookupKey("TABLE", node.schema, node.label);
    if (!uniqueByFoldedKey.has(foldedKey)) {
      uniqueByFoldedKey.set(foldedKey, node);
    } else if (uniqueByFoldedKey.get(foldedKey) !== node) {
      uniqueByFoldedKey.set(foldedKey, null);
    }
  }

  const ensurePartitionGroup = (parent: TreeNode): TreeNode => {
    const existing = partitionGroupChildren(parent)[0];
    if (existing) return existing;
    const group: TreeNode = {
      id: `${parent.id}:__partitions`,
      label: childTableGroupLabel(parent),
      type: "group-partitions",
      connectionId,
      database,
      schema: parent.schema,
      tableName: parent.label,
      objectCount: 0,
      isExpanded: isSuperTable(parent),
      children: [],
    };
    parent.children = [...(parent.children ?? []), group];
    parent.hiddenChildren = [...(parent.hiddenChildren ?? []), group];
    return group;
  };

  // Accumulate a page per parent: scanning/copying/sorting the growing group
  // for every child makes large STABLEs quadratic, especially through Vue proxies.
  const pendingGroups = new Map<TreeNode, { children: TreeNode[]; keys: Set<string> }>();
  const addToParent = (parent: TreeNode, child: TreeNode) => {
    const group = ensurePartitionGroup(parent);
    let pending = pendingGroups.get(group);
    if (!pending) {
      const children = [...(group.children ?? [])];
      pending = { children, keys: new Set(children.map(nodeKey)) };
      pendingGroups.set(group, pending);
    }
    const key = nodeKey(child);
    if (!pending.keys.has(key)) {
      pending.keys.add(key);
      pending.children.push(child);
    }
  };

  const addNode = (node: TreeNode) => {
    if (node.type !== "table") {
      if (!rootNodeIds.has(node.id)) {
        roots.push(node);
        rootNodeIds.add(node.id);
      }
      return;
    }

    const key = nodeKey(node);
    if (nodesByKey.has(key)) return;

    const parentName = node.partitionParentName;
    const parentSchema = node.partitionParentSchema || node.schema;
    let parent: TreeNode | null | undefined;
    if (parentName) {
      const parentKey = exactObjectIdentityKey("TABLE", parentSchema, parentName);
      parent = allNodesByKey.get(parentKey) ?? uniqueByFoldedKey.get(foldedPartitionObjectLookupKey("TABLE", parentSchema, parentName));
    }
    nodesByKey.set(key, node);
    if (parent && parent !== node) {
      addToParent(parent, node);
      return;
    }

    if (!rootKeys.has(key)) {
      roots.push(node);
      rootKeys.add(key);
    }
  };

  for (const node of incomingNodes) {
    addNode(node);
  }
  for (const [group, pending] of pendingGroups) {
    group.children = refreshNaturalTreeNodeOrder(sortDatabaseObjectsByName(pending.children, (node) => node.label));
    group.objectCount = group.children.length;
  }

  return refreshNaturalTreeNodeOrder(sortDatabaseObjectsByName(roots, (node) => node.label));
}

export type DatabaseObjectTreeKind = SidebarObjectKind;

function buildObjectTreeEntries({ nodeId, connectionId, database, schema, objects, objectType }: { nodeId: string; connectionId: string; database: string; schema?: string; objects: ObjectInfo[]; objectType: "TABLE" | "VIEW" | "MATERIALIZED_VIEW" }): TreeNode[] {
  const preserveIdentifier = isTableLikeObjectKind(objectType);
  const entries = objects.flatMap((obj) => {
    const name = preserveIdentifier ? obj.name : normalizeDatabaseObjectName(obj.name);
    if (!name.trim()) return [];
    const rawSchema = obj.schema ?? schema;
    const childSchema = preserveIdentifier ? rawSchema : rawSchema ? normalizeDatabaseObjectName(rawSchema) : undefined;
    return [
      makeTableTreeEntry({
        nodeId,
        connectionId,
        database,
        schema: childSchema,
        name,
        objectType,
        tableType: obj.object_type,
        comment: obj.comment,
        valid: obj.valid,
        parentSchema: obj.parent_schema,
        parentName: obj.parent_name,
        preserveIdentifier,
      }),
    ];
  });

  return buildPartitionTree(entries, connectionId, database);
}

type XuguPackageObjectInfo = ObjectInfo & {
  xugu_package_body_available?: boolean | null;
  xugu_package_body_valid?: boolean | null;
};

function packageObjectIdentity(schema: string | undefined, name: string): string {
  return `${schema || ""}\0${name}`;
}

/**
 * Xugu exposes a package specification and body as two rows in ALL_PACKAGES,
 * while they are one logical package in the schema tree. Keep the two source
 * kinds available through metadata on the specification node, but coalesce
 * their visible tree entry only for Xugu connections.
 */
function coalesceXuguPackageObjects(objects: readonly ObjectInfo[], databaseType?: DatabaseType): ObjectInfo[] {
  if (databaseType !== "xugu") return [...objects];

  const packageBodies = new Map<string, ObjectInfo>();
  for (const object of objects) {
    if (normalizeObjectType(object.object_type) !== "PACKAGE_BODY") continue;
    const schema = object.schema ? normalizeDatabaseObjectName(object.schema) : undefined;
    const name = normalizeDatabaseObjectName(object.name);
    if (name) packageBodies.set(packageObjectIdentity(schema, name), object);
  }

  const result: ObjectInfo[] = [];
  const emittedPackages = new Set<string>();
  for (const object of objects) {
    const type = normalizeObjectType(object.object_type);
    const schema = object.schema ? normalizeDatabaseObjectName(object.schema) : undefined;
    const name = normalizeDatabaseObjectName(object.name);
    if (!name) continue;

    if (type === "PACKAGE_BODY") {
      const key = packageObjectIdentity(schema, name);
      if (emittedPackages.has(key)) continue;
      // A restricted metadata response may contain only PACKAGE_BODY. Keep it
      // visible as a package so the body source is not silently lost.
      if (!objects.some((candidate) => normalizeObjectType(candidate.object_type) === "PACKAGE" && packageObjectIdentity(candidate.schema ? normalizeDatabaseObjectName(candidate.schema) : undefined, normalizeDatabaseObjectName(candidate.name)) === key)) {
        result.push({
          ...object,
          object_type: "PACKAGE",
          schema,
          name,
          valid: object.valid,
          xugu_package_body_available: true,
          xugu_package_body_valid: object.valid,
        });
        emittedPackages.add(key);
      }
      continue;
    }

    if (type !== "PACKAGE") {
      result.push({ ...object, schema, name });
      continue;
    }

    const key = packageObjectIdentity(schema, name);
    if (emittedPackages.has(key)) continue;
    const body = packageBodies.get(key);
    const bodyValid = body?.valid ?? null;
    result.push({
      ...object,
      schema,
      name,
      valid: object.valid === false || body?.valid === false ? false : (object.valid ?? body?.valid ?? null),
      xugu_package_body_available: !!body,
      xugu_package_body_valid: bodyValid,
    } satisfies XuguPackageObjectInfo);
    emittedPackages.add(key);
  }

  return result;
}

export function buildSimpleObjectTreeNodes({ nodeId, connectionId, database, schema, catalog, objects, databaseType }: { nodeId: string; connectionId: string; database: string; schema?: string; catalog?: string; objects: ObjectInfo[]; databaseType?: DatabaseType }): TreeNode[] {
  const seen = new Set<string>();
  const tableEntries: TableTreeEntry[] = [];
  const objectNodes: TreeNode[] = [];

  for (const obj of coalesceXuguPackageObjects(objects, databaseType)) {
    const exactTrigger = exactOracleTriggerObjectMetadata(obj);
    if (exactTrigger) {
      const key = oracleTriggerIdentityKey(exactTrigger, catalog);
      if (seen.has(key)) continue;
      seen.add(key);
      objectNodes.push(exactTriggerTreeNode(nodeId, connectionId, database, obj, exactTrigger, catalog));
      continue;
    }
    const objectType = normalizeObjectType(obj.object_type);
    const schemaIndex = objectType === "INDEX" && supportsSchemaIndexManagement(databaseType);
    const postgresSequence = objectType === "SEQUENCE" && databaseType === "postgres";
    if (!schemaIndex && !["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "EVENT", "SEQUENCE", "SYNONYM", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY"].includes(objectType)) {
      continue;
    }

    // The simple (non-grouped) display must preserve table identifiers for the
    // same reason the grouped one does: ` orders` and `orders` are two tables,
    // and folding them here drops one node and points the survivor at the wrong
    // table. Any other object kind keeps the normalized identity it always had.
    const exactTableIdentifier = isTableLikeObjectKind(objectType) || (objectType === "SEQUENCE" && databaseType === "sundb");
    const name = schemaIndex || postgresSequence || exactTableIdentifier ? obj.name : normalizeDatabaseObjectName(obj.name);
    if (!name.trim()) continue;

    const childSchema = schemaIndex || postgresSequence || exactTableIdentifier ? (obj.schema ?? schema) : obj.schema ? normalizeDatabaseObjectName(obj.schema) : schema;
    const signature = obj.signature?.trim() || "";
    const triggerParentName = schemaIndex ? (obj.parent_name ?? undefined) : objectType === "TRIGGER" && obj.parent_name ? normalizeDatabaseObjectName(obj.parent_name) : undefined;
    const triggerParentSchema = schemaIndex ? (obj.parent_schema ?? undefined) : objectType === "TRIGGER" && obj.parent_schema ? normalizeDatabaseObjectName(obj.parent_schema) : undefined;
    const dedupeKey = `${exactObjectIdentityKey(objectType, childSchema, name, signature)}\0${triggerParentName || ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const entry = makeTableTreeEntry({
      nodeId,
      connectionId,
      database,
      schema: childSchema,
      name,
      objectType,
      tableType: obj.object_type,
      comment: obj.comment,
      valid: obj.valid,
      parentSchema: obj.parent_schema,
      parentName: obj.parent_name,
      preserveIdentifier: exactTableIdentifier,
    });
    if (objectType === "TABLE") {
      tableEntries.push(entry);
    } else {
      const simpleNodeType = simpleObjectNodeType(objectType);
      objectNodes.push({
        id: schemaIndex
          ? `${nodeId}:index:${JSON.stringify([childSchema, name, triggerParentSchema, triggerParentName])}`
          : objectType === "VIEW" || objectType === "MATERIALIZED_VIEW"
            ? entry.node.id
            : `${nodeId}:${childSchema ? `${childSchema}:` : ""}${name}:${signature}:${triggerParentName || ""}:${objectType}`,
        label: signature && (objectType === "FUNCTION" || objectType === "PROCEDURE") ? `${name}(${signature})` : triggerParentName ? `${name} (${triggerParentName})` : postgresSequence ? normalizeDatabaseObjectName(name) || name : name,
        type: simpleNodeType,
        objectName: name,
        ...(postgresSequence ? { postgresSequenceExactIdentity: true as const } : {}),
        objectScope: schemaIndex ? "schema" : undefined,
        signature: objectType === "FUNCTION" || objectType === "PROCEDURE" ? (obj.signature == null ? undefined : signature) : signature || undefined,
        customTypeKind: obj.custom_type_kind ?? undefined,
        hasMembers: obj.has_members ?? undefined,
        comment: obj.comment,
        valid: obj.valid ?? undefined,
        meta: objectType === "TRIGGER" ? (obj.trigger ?? undefined) : undefined,
        xuguTypeMembersExpandable: objectType === "TYPE" && obj.xugu_type_members_expandable === true,
        xuguPackageBodyAvailable: objectType === "PACKAGE" && obj.xugu_package_body_available === true ? true : undefined,
        xuguPackageBodyValid: objectType === "PACKAGE" && obj.xugu_package_body_available === true ? (obj.xugu_package_body_valid ?? null) : undefined,
        connectionId,
        database,
        schema: childSchema,
        parentSchema: triggerParentSchema,
        parentName: triggerParentName,
        tableName: triggerParentName,
        isExpanded: false,
        children: undefined,
      });
    }
  }

  return [...buildPartitionTree(tableEntries, connectionId, database), ...sortDatabaseObjectsByName(objectNodes, (node) => node.label)];
}

function exactTriggerTreeNode(nodeId: string, connectionId: string, database: string, object: ObjectInfo, metadata: OracleTriggerMetadata, catalog?: string): TreeNode {
  const parent = metadata.scope === "TABLE" || metadata.scope === "VIEW" ? metadata.parent : undefined;
  return {
    id: `${nodeId}:${oracleTriggerIdentityKey(metadata, catalog)}`,
    label: parent ? `${metadata.name} (${parent.name})` : metadata.name,
    type: "trigger",
    connectionId,
    database,
    catalog,
    schema: metadata.owner,
    objectName: metadata.name,
    parentSchema: parent?.owner,
    parentName: parent?.name,
    parentType: parent?.objectType === "VIEW" ? "view" : parent?.objectType === "TABLE" ? "table" : undefined,
    tableName: parent?.name,
    valid: object.trigger?.valid ?? object.valid,
    comment: object.comment,
    meta: object.trigger ?? undefined,
    isExpanded: false,
    children: undefined,
  };
}

function simpleObjectNodeType(objectType: DatabaseObjectTreeKind): TreeNodeType {
  if (objectType === "VIEW") return "view";
  if (objectType === "MATERIALIZED_VIEW") return "materialized_view";
  if (objectType === "PROCEDURE") return "procedure";
  if (objectType === "FUNCTION") return "function";
  if (objectType === "FUNCTION_INTERNAL" || objectType === "FUNCTION_UDF" || objectType === "FUNCTION_TABLE_VALUED" || objectType === "FUNCTION_SCALAR") return "function";
  if (objectType === "INDEX") return "index";
  if (objectType === "TRIGGER") return "trigger";
  if (objectType === "EVENT") return "event";
  if (objectType === "SEQUENCE") return "sequence";
  if (objectType === "SYNONYM") return "synonym";
  if (objectType === "PACKAGE_BODY") return "package-body";
  if (objectType === "PACKAGE") return "package";
  if (objectType === "TYPE_BODY") return "type-body";
  if (objectType === "TYPE") return "type";
  return "table";
}

function normalizeObjectType(type: string): DatabaseObjectTreeKind {
  return normalizeSidebarObjectKind(type);
}

const groupDefs: Array<{
  key: string;
  label: string;
  objectTypes: DatabaseObjectTreeKind[];
  nodeType: TreeNodeType;
  childType: TreeNodeType | ((objectType: DatabaseObjectTreeKind) => TreeNodeType);
  profileOnly?: boolean;
}> = [
  { key: "__tables", label: "tree.tables", objectTypes: ["TABLE"], nodeType: "group-tables", childType: "table" },
  { key: "__dolt_system_tables", label: "tree.tables", objectTypes: ["TABLE"], nodeType: "group-dolt-system-tables", childType: "table", profileOnly: true },
  { key: "__views", label: "tree.views", objectTypes: ["VIEW"], nodeType: "group-views", childType: "view" },
  {
    key: "__materialized_views",
    label: "tree.materializedViews",
    objectTypes: ["MATERIALIZED_VIEW"],
    nodeType: "group-materialized-views",
    childType: "materialized_view",
  },
  {
    key: "__procedures",
    label: "tree.procedures",
    objectTypes: ["PROCEDURE"],
    nodeType: "group-procedures",
    childType: "procedure",
  },
  {
    key: "__functions",
    label: "tree.functions",
    objectTypes: ["FUNCTION"],
    nodeType: "group-functions",
    childType: "function",
  },
  {
    key: "__internal_functions",
    label: "tree.internalFunctions",
    objectTypes: ["FUNCTION_INTERNAL"],
    nodeType: "group-internal-functions",
    childType: "function",
  },
  {
    key: "__udf_functions",
    label: "tree.udfFunctions",
    objectTypes: ["FUNCTION_UDF"],
    nodeType: "group-udf-functions",
    childType: "function",
  },
  // Nested below `group-function-kinds`, never direct children of a schema.
  {
    key: "__table_valued_functions",
    label: "tree.tableValuedFunctions",
    objectTypes: ["FUNCTION_TABLE_VALUED"],
    nodeType: "group-table-valued-functions",
    childType: "function",
    profileOnly: true,
  },
  {
    key: "__scalar_functions",
    label: "tree.scalarFunctions",
    objectTypes: ["FUNCTION_SCALAR"],
    nodeType: "group-scalar-functions",
    childType: "function",
    profileOnly: true,
  },
  {
    key: "__triggers",
    label: "tree.triggers",
    objectTypes: ["TRIGGER"],
    nodeType: "group-triggers",
    childType: "trigger",
  },
  {
    key: "__events",
    label: "tree.events",
    objectTypes: ["EVENT"],
    nodeType: "group-events",
    childType: "event",
  },
  {
    key: "__sequences",
    label: "tree.sequences",
    objectTypes: ["SEQUENCE"],
    nodeType: "group-sequences",
    childType: "sequence",
  },
  {
    key: "__indexes",
    label: "tree.indexes",
    objectTypes: ["INDEX"],
    nodeType: "group-database-indexes",
    childType: "index",
  },
  {
    key: "__synonyms",
    label: "tree.synonyms",
    objectTypes: ["SYNONYM"],
    nodeType: "group-synonyms",
    childType: "synonym",
  },
  {
    key: "__jobs",
    label: "tree.schedulerJobs",
    objectTypes: ["JOB"],
    nodeType: "group-jobs",
    childType: "job",
  },
  {
    key: "__packages",
    label: "tree.packages",
    objectTypes: ["PACKAGE"],
    nodeType: "group-packages",
    childType: "package",
  },
  {
    // #13239: package bodies live in their own group (PL/SQL Developer style)
    // so browsing/editing the body no longer risks picking the spec.
    key: "__package_bodies",
    label: "tree.packageBodies",
    objectTypes: ["PACKAGE_BODY"],
    nodeType: "group-package-bodies",
    childType: "package-body",
  },
  {
    key: "__types",
    label: "tree.types",
    objectTypes: ["TYPE", "TYPE_BODY"],
    nodeType: "group-types",
    childType: (objectType) => (objectType === "TYPE_BODY" ? "type-body" : "type"),
  },
];

const objectGroupNodeTypes = new Set<TreeNodeType>([
  "group-tables",
  "group-dolt-system-tables",
  "group-views",
  "group-materialized-views",
  "group-procedures",
  "group-functions",
  "group-internal-functions",
  "group-udf-functions",
  "group-table-valued-functions",
  "group-scalar-functions",
  "group-triggers",
  "group-events",
  "group-sequences",
  "group-database-indexes",
  "group-synonyms",
  "group-jobs",
  "group-packages",
  "group-package-bodies",
  "group-types",
]);

const functionKindGroupTypes: TreeNodeType[] = ["group-table-valued-functions", "group-scalar-functions"];

/** The fixed folders of a `group-function-kinds` container; each one loads its own functions. */
export function buildFunctionKindGroupNodes(container: Pick<TreeNode, "id" | "connectionId" | "database" | "schema">): TreeNode[] {
  return groupDefs
    .filter((def) => functionKindGroupTypes.includes(def.nodeType))
    .map((def) => ({
      id: `${container.id}:${def.key}`,
      label: def.label,
      type: def.nodeType,
      connectionId: container.connectionId,
      database: container.database,
      schema: container.schema,
      isExpanded: false,
      children: [],
    }));
}

export function buildObjectGroupPlaceholderNodes({
  nodeId,
  connectionId,
  database,
  schema,
  objectTypes,
  groupOverrides = [],
  splitFunctionKinds = false,
}: {
  nodeId: string;
  connectionId: string;
  database: string;
  schema?: string;
  objectTypes: DatabaseObjectTreeKind[];
  groupOverrides?: Array<{ nodeType: TreeNodeType; label?: string }>;
  splitFunctionKinds?: boolean;
}): TreeNode[] {
  const supported = new Set(objectTypes);
  const overrides = new Map(groupOverrides.map((override) => [override.nodeType, override]));
  return groupDefs
    .filter((def) => def.objectTypes.some((objectType) => supported.has(objectType)) && (!def.profileOnly || overrides.has(def.nodeType)))
    .map((def) => {
      const override = overrides.get(def.nodeType);
      const node: TreeNode = {
        id: `${nodeId}:${def.key}`,
        label: override?.label ?? def.label,
        type: def.nodeType,
        connectionId,
        database,
        schema,
        isExpanded: false,
        children: [],
      };
      return splitFunctionKinds && def.nodeType === "group-functions" ? { ...node, type: "group-function-kinds", children: buildFunctionKindGroupNodes(node) } : node;
    });
}

export function objectGroupRefreshParentId(node: TreeNode): string | null {
  if (node.tableName) return null;
  if (!objectGroupNodeTypes.has(node.type)) return null;
  const suffixStart = node.id.lastIndexOf(":__");
  if (suffixStart < 0) return null;
  return node.id.slice(0, suffixStart);
}

/**
 * #13239: Xugu folds a package body into its package spec node, so the packages
 * group must still fetch and keep PACKAGE_BODY rows — a body that only arrives
 * on a later page then collapses into the spec child through
 * `coalesceXuguPackageObjects`. Other drivers keep bodies in their own
 * `__package_bodies` group.
 */
export function objectTypesForGroupNode(type: TreeNodeType, databaseType?: DatabaseType): DatabaseObjectTreeKind[] | null {
  const objectTypes = groupDefs.find((def) => def.nodeType === type)?.objectTypes ?? null;
  return objectTypes && type === "group-packages" && databaseType === "xugu" ? ["PACKAGE", "PACKAGE_BODY"] : objectTypes;
}

export function buildGroupedObjectTreeNodes({
  nodeId,
  connectionId,
  database,
  schema,
  catalog,
  objects,
  databaseType,
  groupNodeType,
}: {
  nodeId: string;
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
  objects: ObjectInfo[];
  databaseType?: DatabaseType;
  groupNodeType?: TreeNodeType;
}): TreeNode[] {
  const buckets = new Map<string, ObjectInfo[]>();
  const seen = new Set<string>();
  for (const obj of coalesceXuguPackageObjects(objects, databaseType)) {
    const exactTrigger = exactOracleTriggerObjectMetadata(obj);
    if (exactTrigger) {
      const key = oracleTriggerIdentityKey(exactTrigger, catalog);
      if (seen.has(key)) continue;
      seen.add(key);
      const bucket = buckets.get("TRIGGER") ?? [];
      bucket.push(obj);
      buckets.set("TRIGGER", bucket);
      continue;
    }
    const t = normalizeObjectType(obj.object_type);
    const schemaIndex = t === "INDEX" && supportsSchemaIndexManagement(databaseType);
    const postgresSequence = t === "SEQUENCE" && databaseType === "postgres";
    // Table-like rows keep the driver-reported identifier through the group
    // bucket so the child builders below cannot fold `\` orders \`` into
    // `\`orders\``.
    const exactIdentifier = isTableLikeObjectKind(t) || (t === "SEQUENCE" && databaseType === "sundb");
    const exactIdentity = schemaIndex || postgresSequence || exactIdentifier;
    const name = exactIdentity ? obj.name : normalizeDatabaseObjectName(obj.name);
    if (!name.trim()) continue;
    const objectSchema = exactIdentity ? (obj.schema ?? schema ?? "") : obj.schema ? normalizeDatabaseObjectName(obj.schema) : schema || "";
    const signature = (obj.signature ?? "").trim();
    const triggerParentName = t === "TRIGGER" && obj.parent_name ? normalizeDatabaseObjectName(obj.parent_name) : "";
    const key = `${exactObjectIdentityKey(t, objectSchema, name, signature)}\0${triggerParentName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const arr = buckets.get(t) ?? [];
    arr.push({ ...obj, name, schema: exactIdentity ? obj.schema : obj.schema ? normalizeDatabaseObjectName(obj.schema) : obj.schema });
    buckets.set(t, arr);
  }

  const groups: TreeNode[] = [];
  for (const def of groupDefs) {
    if (groupNodeType ? def.nodeType !== groupNodeType : def.profileOnly) continue;
    const items = def.objectTypes.flatMap((objectType) => buckets.get(objectType) ?? []);
    if (!items?.length) continue;
    const isExpandable = def.nodeType === "group-tables" || def.nodeType === "group-dolt-system-tables" || def.nodeType === "group-views" || def.nodeType === "group-materialized-views";
    const children = isExpandable
      ? buildObjectTreeEntries({
          nodeId: `${nodeId}:${def.key}`,
          connectionId,
          database,
          schema,
          objects: items,
          objectType: def.objectTypes[0] as "TABLE" | "VIEW" | "MATERIALIZED_VIEW",
        })
      : sortDatabaseObjectsByName(items, (obj) => obj.name).map((obj) => {
          const exactTrigger = exactOracleTriggerObjectMetadata(obj);
          if (exactTrigger) return exactTriggerTreeNode(`${nodeId}:${def.key}`, connectionId, database, obj, exactTrigger, catalog);
          const objectType = normalizeObjectType(obj.object_type);
          const schemaIndex = objectType === "INDEX" && supportsSchemaIndexManagement(databaseType);
          const postgresSequence = objectType === "SEQUENCE" && databaseType === "postgres";
          const exactChildIdentifier = isTableLikeObjectKind(objectType) || (objectType === "SEQUENCE" && databaseType === "sundb");
          const childSchema = schemaIndex || postgresSequence || exactChildIdentifier ? (obj.schema ?? schema) : obj.schema ? normalizeDatabaseObjectName(obj.schema) : schema;
          const childType = typeof def.childType === "function" ? def.childType(objectType) : def.childType;
          const objectTypeSuffix = objectType === "PACKAGE" || objectType === "PACKAGE_BODY" || objectType === "TYPE" || objectType === "TYPE_BODY" ? `:${objectType}` : "";
          const signature = obj.signature?.trim() || "";
          const signatureIdPart = signature && (objectType === "FUNCTION" || objectType === "PROCEDURE") ? `:${signature}` : "";
          const triggerParentName = schemaIndex ? (obj.parent_name ?? undefined) : (objectType === "TRIGGER" || objectType === "INDEX") && obj.parent_name ? normalizeDatabaseObjectName(obj.parent_name) : undefined;
          const triggerParentSchema = schemaIndex ? (obj.parent_schema ?? undefined) : objectType === "TRIGGER" && obj.parent_schema ? normalizeDatabaseObjectName(obj.parent_schema) : undefined;
          return {
            id: schemaIndex ? `${nodeId}:${def.key}:${JSON.stringify([childSchema, obj.name, triggerParentSchema, triggerParentName])}` : `${nodeId}:${def.key}:${childSchema ? `${childSchema}:` : ""}${obj.name}${signatureIdPart}${triggerParentName ? `:${triggerParentName}` : ""}${objectTypeSuffix}`,
            label: signature && (objectType === "FUNCTION" || objectType === "PROCEDURE") ? `${obj.name}(${signature})` : triggerParentName ? `${obj.name} (${triggerParentName})` : postgresSequence ? normalizeDatabaseObjectName(obj.name) || obj.name : obj.name,
            type: childType,
            objectName: obj.name,
            ...(postgresSequence ? { postgresSequenceExactIdentity: true as const } : {}),
            objectScope: schemaIndex ? ("schema" as const) : undefined,
            signature: objectType === "FUNCTION" || objectType === "PROCEDURE" ? (obj.signature == null ? undefined : signature) : signature || undefined,
            customTypeKind: obj.custom_type_kind ?? undefined,
            hasMembers: obj.has_members ?? undefined,
            comment: obj.comment,
            valid: obj.valid ?? undefined,
            meta: objectType === "TRIGGER" ? (obj.trigger ?? undefined) : undefined,
            xuguTypeMembersExpandable: objectType === "TYPE" && obj.xugu_type_members_expandable === true,
            xuguPackageBodyAvailable: objectType === "PACKAGE" && obj.xugu_package_body_available === true ? true : undefined,
            xuguPackageBodyValid: objectType === "PACKAGE" && obj.xugu_package_body_available === true ? (obj.xugu_package_body_valid ?? null) : undefined,
            connectionId,
            database,
            schema: childSchema,
            parentSchema: triggerParentSchema,
            parentName: triggerParentName,
            tableName: triggerParentName,
            isExpanded: false,
            children: undefined,
          };
        });
    groups.push({
      id: `${nodeId}:${def.key}`,
      label: def.label,
      type: def.nodeType,
      connectionId,
      database,
      schema,
      objectCount: items.length,
      isExpanded: false,
      children,
    });
  }
  return groups;
}

export function expandCachedObjectBrowserNodes(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => {
    if (node.type === "object-browser") return node.hiddenChildren ?? [];

    if (!node.children) return [node];

    return [
      {
        ...node,
        children: expandCachedObjectBrowserNodes(node.children),
      },
    ];
  });
}
