import type { TableInfo, TreeNode, TreeNodeType } from "@/types/database";
import { sidebarDatabaseAlias } from "@/lib/sidebar/sidebarDatabaseAlias";
import { createSidebarLabelMatcher, type SidebarLabelMatcher, type SidebarSearchMatcherOptions, type SidebarSearchMatchMode } from "@/lib/sidebar/sidebarSearch";
import { buildTableTreeNodes } from "@/lib/table/tableTree";
import { stripTableVGroupsFromChildren } from "@/lib/table/tableVGroup";

const preserveMatchedSubtreeTypes = new Set(["connection", "database", "schema", "table", "view", "mongo-db", "mongo-collection"]);
// Synthetic connection utility entries (the isConnectionUtilityNode types in
// connectionStore) are admin/navigation shortcuts, not schema objects. Their
// labels are i18n keys that can never match a text query, so they never
// self-match — but a few of them (oracle-db-links, group-tablespaces) are
// groups whose children ARE real objects, so their children stay searchable
// and the group only survives through a child hit. saved-sql-root is exempt:
// its saved queries are real searchable files rather than a shortcut.
export const hiddenSearchNodeTypes = new Set<TreeNodeType>(["user-admin", "xugu-user-admin", "dameng-users", "dameng-roles", "dameng-job-admin", "database-job-admin", "group-tablespaces", "oracle-db-links"]);

// Table indexes and paged object lists can contain thousands of Chinese comments.
// Only connection and group searches should expand these labels to pinyin.
export function sidebarSearchTarget(type: TreeNodeType) {
  return type === "connection" || type === "connection-group" ? "connection" : "object";
}

function searchAliases(node: TreeNode) {
  const alias = sidebarDatabaseAlias(node);
  return alias ? [...(node.searchAliases ?? []), alias] : node.searchAliases;
}

function bestMatch(matchLabel: SidebarLabelMatcher, node: TreeNode, label: string, exactNameOnly: boolean) {
  const target = sidebarSearchTarget(node.type);
  let best = matchLabel(label, target);
  if (exactNameOnly) return best;
  for (const candidate of [node.comment, ...(searchAliases(node) ?? [])]) {
    if (!candidate) continue;
    const match = matchLabel(candidate, target);
    if (match && (!best || match.score > best.score)) best = match;
  }
  return best;
}

function normalizedLabel(node: TreeNode, resolveLabel?: (node: TreeNode) => string): string {
  // Keep the original case. The matcher lowercases internally for comparison;
  // preserving case here lets it tokenize camelCase labels ("camelCaseTable"
  // -> "camel" | "Case" | "Table") instead of treating them as one lowercase
  // blob.
  return resolveLabel?.(node) ?? node.label;
}

function findNodePath(nodes: readonly TreeNode[], targetNodeId: string, ancestors: readonly TreeNode[] = []): readonly TreeNode[] | undefined {
  for (const node of nodes) {
    const path = [...ancestors, node];
    if (node.id === targetNodeId) return path;
    if (node.children) {
      const childPath = findNodePath(node.children, targetNodeId, path);
      if (childPath) return childPath;
    }
  }
  return undefined;
}

function nodePreservesSearchSubtree(node: TreeNode, matchLabel: SidebarLabelMatcher, searchableNodeTypes?: ReadonlySet<TreeNodeType>, exactNameOnly = false): boolean {
  if (searchableNodeTypes && !searchableNodeTypes.has(node.type)) return false;
  return preserveMatchedSubtreeTypes.has(node.type) && (!exactNameOnly || node.type === "table" || node.type === "view") && !!bestMatch(matchLabel, node, normalizedLabel(node), exactNameOnly);
}

export function createSidebarSearchSubtreePreserver(query: string, searchableNodeTypes?: ReadonlySet<TreeNodeType>, options?: SidebarSearchMatcherOptions): (node: TreeNode) => boolean {
  const matchLabel = query ? createSidebarLabelMatcher(query, options) : undefined;
  return (node) => !!matchLabel && nodePreservesSearchSubtree(node, matchLabel, searchableNodeTypes, options?.matchMode === "exact" && !options.regexMode);
}

export function resolveSidebarObjectSearchFilter(nodes: readonly TreeNode[], targetNodeId: string, query: string, searchableNodeTypes?: ReadonlySet<TreeNodeType>, options?: SidebarSearchMatcherOptions): string {
  if (!query) return query;
  const matchLabel = createSidebarLabelMatcher(query, options);
  const path = findNodePath(nodes, targetNodeId);
  const preservesSubtree = path?.some((node) => nodePreservesSearchSubtree(node, matchLabel, searchableNodeTypes, options?.matchMode === "exact" && !options.regexMode));
  return preservesSubtree ? "" : query;
}

export interface SidebarTreeSearchMatcherOptions extends SidebarSearchMatcherOptions {
  resolveLabel?: (node: TreeNode) => string;
  /** Search rows reachable through expanded ancestors in the live tree. */
  expandedOnly?: boolean;
  keepNavigation?: boolean;
  /** Nodes explicitly expanded during the current search projection. */
  searchExpandedIds?: ReadonlySet<string>;
  scopeControlConnectionIds?: ReadonlySet<string>;
}

export function filterSidebarTree(nodes: TreeNode[], query: string, collapsedIds: ReadonlySet<string>, searchableNodeTypes?: ReadonlySet<TreeNodeType>, options?: SidebarTreeSearchMatcherOptions | ((node: TreeNode) => string)): TreeNode[] {
  // Accept the pre-regex label resolver form as well as the options object so
  // callers can use localized synthetic labels without losing regex matching.
  const resolveLabel = typeof options === "function" ? options : options?.resolveLabel;
  const matcherOptions = typeof options === "function" ? undefined : options;
  const matchLabel = query ? createSidebarLabelMatcher(query, matcherOptions) : undefined;
  if (!matchLabel && searchableNodeTypes === undefined) return nodes;
  const qualified = matcherOptions?.expandedOnly && !matcherOptions.regexMode ? splitQualifiedTableQuery(query) : null;
  return filterSidebarTreeWithMatcher(nodes, {
    matchLabel,
    navigationOnly: matchLabel && matcherOptions?.keepNavigation && !matcherOptions.expandedOnly && !searchableNodeTypes ? new WeakSet<TreeNode>() : undefined,
    // Global search can remember a collapse after the live branch is reopened.
    // Expanded-only filtering follows the live tree, including preserved children.
    collapsedIds: matcherOptions?.expandedOnly ? new Set<string>() : collapsedIds,
    searchableNodeTypes,
    resolveLabel,
    query,
    exactNameOnly: matcherOptions?.matchMode === "exact" && !matcherOptions.regexMode,
    scopeControlConnectionIds: matcherOptions?.scopeControlConnectionIds,
    searchExpandedIds: matcherOptions?.searchExpandedIds,
    expandedOnly: matcherOptions?.expandedOnly,
    qualified: qualified ? { ...qualified, matchName: createSidebarLabelMatcher(qualified.name, matcherOptions) } : undefined,
  });
}

export function reuseLiveSidebarTreeNodes(indexedNodes: TreeNode[], liveNodes: readonly TreeNode[]): TreeNode[] {
  const liveNodesById = new Map(liveNodes.map((node) => [node.id, node]));
  return indexedNodes.map((node) => liveNodesById.get(node.id) ?? node);
}

export const localTableSearchParentTypes = new Set<TreeNodeType>(["database", "schema", "linked-server-schema", "group-tables", "group-views", "group-materialized-views"]);
export const localTableSearchChildTypes = new Set<TreeNodeType>(["table", "view", "materialized_view"]);

export interface LocalTableSearchOptions {
  enabled: boolean;
  queries: Readonly<Record<string, string>>;
  indexedResults: Readonly<Record<string, TableInfo[] | null>>;
  matchMode?: SidebarSearchMatchMode;
  resolveIndexedTable?: (node: TreeNode) => TreeNode;
}

export interface RemoteTableSearchNarrowOptions {
  enabled: boolean;
  queries: Readonly<Record<string, string>>;
  matchMode?: SidebarSearchMatchMode;
}

/**
 * Splits a `schema.table` local-search query into its qualifier and object name.
 * Null for an unqualified query (or an empty side), so plain matching is untouched.
 */
export function splitQualifiedLocalTableQuery(query: string): { qualifier: string; name: string } | null {
  const dot = query.lastIndexOf(".");
  if (dot <= 0 || dot === query.length - 1) return null;
  const qualifier = query.slice(0, dot).trim();
  const name = query.slice(dot + 1).trim();
  return qualifier && name ? { qualifier, name } : null;
}

export interface QualifiedSidebarTableQuery {
  /** Optional database/catalog qualifier from a three-part `database.schema.table` query. */
  database?: string;
  /** Schema (Oracle: user) the trailing table name is qualified with. */
  schema: string;
  /** The object name to match inside that schema. */
  name: string;
}

/**
 * Splits a fully qualified table query into its scope and object name. Accepts
 * `schema.table` and `database.schema.table`; the last segment is always the
 * object name, the one before it the schema, and any segment before that the
 * database. Returns null for unqualified (or malformed) queries so plain label
 * matching is untouched.
 */
export function splitQualifiedTableQuery(query: string): QualifiedSidebarTableQuery | null {
  const parts = query.split(".").map((part) => part.trim());
  // Two parts (schema.table) or three (database.schema.table); more than that is
  // ambiguous, so fall back to plain label matching instead of guessing.
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part)) return null;
  const name = parts[parts.length - 1]!;
  const schema = parts[parts.length - 2]!;
  const database = parts.length >= 3 ? parts[parts.length - 3] : undefined;
  return database ? { database, schema, name } : { schema, name };
}

/**
 * True when a search scope (or an index entry's attribution) belongs to the
 * schema — and, for three-part queries, the database — named by a qualified
 * query. Comparisons are case-insensitive because Oracle reports schema users
 * in upper case while users typically type lower case.
 */
export function qualifiedTableQueryMatchesScope(qualified: QualifiedSidebarTableQuery, scope: { database?: string | null; schema?: string | null; catalog?: string | null }): boolean {
  const requested = qualified.schema.trim().toLowerCase();
  if (!requested) return false;
  // Leveled engines address the schema; flat engines (MySQL/MariaDB) have no
  // schema level so the database node is the qualifier, and Doris-style trees
  // put a catalog above the database. Fall back only when the level is absent so
  // `sales.orders` cannot widen to every schema of a database named "sales".
  const schemaLevel = (scope.schema ?? "").trim().toLowerCase();
  const candidates = schemaLevel ? [schemaLevel] : [scope.database, scope.catalog].map((value) => (value ?? "").trim().toLowerCase()).filter(Boolean);
  if (!candidates.includes(requested)) return false;
  if (qualified.database === undefined) return true;
  const database = qualified.database.trim().toLowerCase();
  return [scope.database, scope.catalog].map((value) => (value ?? "").trim().toLowerCase()).includes(database);
}

type LocalTableSearchEntryMatcher = (name: string, comment?: string | null, schema?: string | null) => boolean;

function createLocalTableSearchEntryMatcher(node: TreeNode, query: string, matchMode: SidebarSearchMatchMode = "fuzzy", allowLiteralQualifiedFallback = false): LocalTableSearchEntryMatcher {
  // A "schema.table" query names the scope it wants, so only that schema's objects
  // match; a plain query keeps the historical name/comment matching (#14316).
  // The schema comes from the entry's own attribution, never from `parent_schema`
  // (that field is the partitioned parent's schema).
  const qualified = splitQualifiedLocalTableQuery(query);
  const nameQuery = qualified?.name ?? query;
  const qualifierLower = qualified?.qualifier.toLowerCase();
  const matchLabel = createSidebarLabelMatcher(nameQuery, { matchMode });
  const matchFullQuery = allowLiteralQualifiedFallback && qualified ? createSidebarLabelMatcher(query, { matchMode }) : null;
  const includeComment = matchMode !== "exact";
  const scopeMatches = (schema: string | null | undefined) => {
    if (qualifierLower === undefined) return true;
    const scope = (schema ?? node.schema ?? node.database ?? node.catalog ?? "").toLowerCase();
    return scope === qualifierLower;
  };
  // createSidebarLabelMatcher compares case-insensitively internally and needs
  // the ORIGINAL label (and entry name) so camelCase boundaries stay detectable.
  // Table comments participate in fuzzy/contains matching (mirroring global
  // sidebar search and the backend metadata filter) and are skipped in exact mode.
  return (name, comment, schema) => {
    if (scopeMatches(schema) && (!!matchLabel(name, "object") || (includeComment && !!comment && !!matchLabel(comment, "object")))) {
      return true;
    }
    return !!matchFullQuery && (!!matchFullQuery(name, "object") || (includeComment && !!comment && !!matchFullQuery(comment, "object")));
  };
}

function filterLoadedTableSearchChild(child: TreeNode, entryMatches: LocalTableSearchEntryMatcher): TreeNode | null {
  if (entryMatches(child.label, child.comment, child.schema)) return child;
  if (!child.children?.length) return null;
  let matchedPartitions = false;
  const nextChildren = child.children.map((group) => {
    if (group.type !== "group-partitions" || !group.children?.length) return group;
    const partitions = group.children.flatMap((partition) => {
      const matched = filterLoadedTableSearchChild(partition, entryMatches);
      return matched ? [matched] : [];
    });
    if (partitions.length === 0) return group;
    matchedPartitions = true;
    return { ...group, isExpanded: true, children: partitions };
  });
  return matchedPartitions ? { ...child, isExpanded: true, children: nextChildren } : null;
}

function filterLoadedTableSearchChildren(children: readonly TreeNode[], entryMatches: LocalTableSearchEntryMatcher): TreeNode[] {
  const matching: TreeNode[] = [];
  for (const child of children) {
    if (!localTableSearchChildTypes.has(child.type)) continue;
    const matched = filterLoadedTableSearchChild(child, entryMatches);
    if (matched) matching.push(matched);
  }
  return matching;
}

export function filterLocallySearchedTables(nodes: TreeNode[], options: LocalTableSearchOptions): TreeNode[] {
  // Avoid cloning and tracking the entire reactive tree when there is no local
  // search. Check the query map once, not at each recursive subtree.
  if (!options.enabled || !Object.values(options.queries).some((query) => query.trim())) return nodes;
  return filterLocallySearchedTableNodes(nodes, options);
}

function filterLocallySearchedTableNodes(nodes: TreeNode[], options: LocalTableSearchOptions): TreeNode[] {
  const matchMode = options.matchMode ?? "fuzzy";
  return nodes.map((node) => {
    const children = node.children ? filterLocallySearchedTableNodes(node.children, options) : undefined;
    const query = options.enabled && localTableSearchParentTypes.has(node.type) ? options.queries[node.id]?.trim() : "";
    if (!query || !children) return children === node.children ? node : { ...node, children };

    const indexed = options.indexedResults[node.id];
    const entryMatches = createLocalTableSearchEntryMatcher(node, query, matchMode);
    // Grouped tables are flattened before matching so virtual groups stay
    // transparent during local table search.
    const flatChildren = stripTableVGroupsFromChildren(children);
    const matchingChildren =
      indexed === null
        ? filterLoadedTableSearchChildren(flatChildren, entryMatches)
        : indexed
          ? reuseLiveSidebarTreeNodes(
              buildSidebarIndexedTableNodes({
                parentNodeId: node.id,
                nodeType: node.type,
                connectionId: node.connectionId || "",
                database: node.database || "",
                schema: node.schema,
                catalog: node.catalog,
                entries: indexed.filter((entry) => entryMatches(entry.name, entry.comment, entry.schema)),
              }).map((table) => options.resolveIndexedTable?.(table) ?? table),
              flatChildren,
            )
          : filterLoadedTableSearchChildren(flatChildren, entryMatches);
    return { ...node, children: matchingChildren };
  });
}

/**
 * Narrows remote per-database table search results when a stricter match mode
 * (`contains` / `exact`) is active. Backend table filters return a fuzzy
 * superset (`LIKE '%q%' OR LIKE '%c1%c2%...'`), so client-side narrowing keeps
 * remote database table search consistent with local mode across all drivers.
 */
export function narrowRemotelySearchedTables(nodes: TreeNode[], options: RemoteTableSearchNarrowOptions): TreeNode[] {
  const matchMode = options.matchMode ?? "fuzzy";
  if (!options.enabled || matchMode === "fuzzy" || !Object.values(options.queries).some((query) => query.trim())) return nodes;
  return narrowRemotelySearchedTableNodes(nodes, options.queries, matchMode);
}

function narrowRemotelySearchedTableNodes(nodes: TreeNode[], queries: Readonly<Record<string, string>>, matchMode: SidebarSearchMatchMode): TreeNode[] {
  let changed = false;
  const nextNodes = nodes.map((node) => {
    const children = node.children ? narrowRemotelySearchedTableNodes(node.children, queries, matchMode) : undefined;
    if (children !== node.children) changed = true;
    const query = localTableSearchParentTypes.has(node.type) ? queries[node.id]?.trim() : "";
    if (!query || !children) return children === node.children ? node : { ...node, children };

    const entryMatches = createLocalTableSearchEntryMatcher(node, query, matchMode, true);
    const flatChildren = stripTableVGroupsFromChildren(children);
    const narrowedChildren: TreeNode[] = [];
    for (const child of flatChildren) {
      if (!localTableSearchChildTypes.has(child.type)) {
        narrowedChildren.push(child);
        continue;
      }
      const matched = filterLoadedTableSearchChild(child, entryMatches);
      if (matched) narrowedChildren.push(matched);
    }
    const childrenUnchanged = narrowedChildren.length === children.length && narrowedChildren.every((child, index) => child === children[index]);
    if (childrenUnchanged) return children === node.children ? node : { ...node, children };
    changed = true;
    return { ...node, children: narrowedChildren };
  });
  return changed ? nextNodes : nodes;
}

export interface SidebarRegexIndexScope {
  parentNodeId: string;
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
  nodeType: string;
  stale?: boolean;
  path?: Array<Pick<TreeNode, "id" | "label" | "type" | "connectionId" | "database" | "catalog" | "schema" | "linkedServer" | "linkedCatalog" | "linkedSchema">>;
  entries: TableInfo[];
}

/**
 * Composite identity of a regex index parent scope. TreeNode ids are not
 * unique across the whole tree (a database named "a:b" and a schema "b" under
 * a database "a" can both produce "connectionId:a:b"), so index lookups,
 * manifest backfills, and result merging must match on id plus the full
 * database context instead of the bare id.
 */
export interface SidebarRegexScopeIdentity {
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
  nodeType: string;
}

function identityFieldMatches(nodeValue: string | undefined, expected: string | undefined): boolean {
  return nodeValue === expected;
}

export function nodeMatchesRegexScopeIdentity(node: TreeNode, id: string, identity: SidebarRegexScopeIdentity): boolean {
  if (node.id !== id) return false;
  if (node.type !== identity.nodeType) return false;
  if (node.connectionId !== identity.connectionId) return false;
  // Connection roots deliberately carry no database scope; all actual index
  // parents below them must match every database-context field strictly.
  if (node.type === "connection") return true;
  if (!identityFieldMatches(node.database, identity.database)) return false;
  if (!identityFieldMatches(node.schema, identity.schema)) return false;
  if (!identityFieldMatches(node.catalog, identity.catalog)) return false;
  return true;
}

export function findNodePathByIdentity(nodes: readonly TreeNode[], id: string, identity: SidebarRegexScopeIdentity, ancestors: readonly TreeNode[] = []): readonly TreeNode[] | undefined {
  for (const node of nodes) {
    const path = [...ancestors, node];
    if (node.id === id) {
      // Same-id nodes can exist in different branches; only the one matching
      // the full database context counts as the target parent.
      if (nodeMatchesRegexScopeIdentity(node, id, identity)) return path;
      continue;
    }
    if (node.children) {
      const childPath = findNodePathByIdentity(node.children, id, identity, path);
      if (childPath) return childPath;
    }
  }
  return undefined;
}

export function buildSidebarIndexedTableNodes(scope: SidebarRegexIndexScope): TreeNode[] {
  // Reuse the regular table-node builder so index hits share live-node id
  // rules, normalized object types, name sorting, catalog/schema fields, and
  // partition parent/child nesting instead of hand-rolled node literals.
  return buildTableTreeNodes({
    nodeId: scope.parentNodeId,
    connectionId: scope.connectionId,
    database: scope.database,
    schema: scope.schema,
    catalog: scope.catalog,
    tables: scope.entries,
    // Grouped object lists include the schema in each child id; simple table
    // lists do not. Search must use the same id because persisted pin keys
    // include it, even when an index hit has not been loaded into the live tree.
    includeSchemaInId: scope.nodeType.startsWith("group-"),
  });
}

function syntheticRegexParent(scope: SidebarRegexIndexScope, resolveTable: (node: TreeNode) => TreeNode): TreeNode {
  const snapshot = scope.path?.find((node) => node.id === scope.parentNodeId);
  return {
    id: scope.parentNodeId,
    label: snapshot?.label || (scope.nodeType === "group-tables" ? "tree.tables" : scope.schema || scope.database),
    type: (snapshot?.type || scope.nodeType) as TreeNodeType,
    connectionId: scope.connectionId,
    database: scope.database,
    schema: scope.schema,
    catalog: scope.catalog,
    ...(snapshot?.linkedServer ? { linkedServer: snapshot.linkedServer } : {}),
    ...(snapshot?.linkedCatalog ? { linkedCatalog: snapshot.linkedCatalog } : {}),
    ...(snapshot?.linkedSchema ? { linkedSchema: snapshot.linkedSchema } : {}),
    isExpanded: true,
    children: buildSidebarIndexedTableNodes(scope).map(resolveTable),
  };
}

function pathNode(pathNode: NonNullable<SidebarRegexIndexScope["path"]>[number]): TreeNode {
  return { ...pathNode, isExpanded: true, children: [] };
}

function mergeRegexTreeNode(live: TreeNode | undefined, indexed: TreeNode): TreeNode {
  if (!live) return indexed;
  const children = mergeRegexTreeNodes(live.children ?? [], indexed.children ?? []);
  return children.length === (live.children ?? []).length && children.every((child, index) => child === live.children?.[index]) ? live : { ...live, children };
}

function mergeRegexTreeNodes(liveNodes: readonly TreeNode[], indexedNodes: readonly TreeNode[]): TreeNode[] {
  const byId = new Map(liveNodes.map((node) => [node.id, node]));
  const merged = [...liveNodes];
  for (const indexed of indexedNodes) {
    const existing = byId.get(indexed.id);
    if (existing) {
      const next = mergeRegexTreeNode(existing, indexed);
      if (next !== existing) merged[merged.indexOf(existing)] = next;
    } else {
      merged.push(indexed);
      byId.set(indexed.id, indexed);
    }
  }
  return merged;
}

/**
 * Add complete local-index results to a display-only tree. The live tree is
 * never mutated. Existing node identities are reused, and missing ancestors
 * are synthesized from manifest scope metadata. The search projection opens
 * paths to indexed matches. Duplicate table identities prefer the narrowest scope.
 */
export function mergeSidebarRegexIndexScopes(liveNodes: readonly TreeNode[], scopes: readonly SidebarRegexIndexScope[], resolveTable: (node: TreeNode) => TreeNode = (node) => node, options?: { scopesOnly?: boolean; literalConnectionMatches?: readonly TreeNode[] }): TreeNode[] {
  const selected = new Map<string, { rank: number; scope: SidebarRegexIndexScope; entry: TableInfo }>();
  const rankFor = (scope: SidebarRegexIndexScope) => (scope.nodeType.startsWith("group-") ? 3 : scope.nodeType === "schema" ? 2 : 1);
  for (const scope of scopes) {
    for (const entry of scope.entries) {
      const key = `${scope.connectionId}\0${scope.catalog || ""}\0${scope.database}\0${scope.schema || ""}\0${entry.table_type}\0${entry.name}`;
      const rank = rankFor(scope);
      if (!selected.has(key) || selected.get(key)!.rank < rank) selected.set(key, { rank, scope, entry });
    }
  }

  const scopeIdentity = (scope: SidebarRegexIndexScope): SidebarRegexScopeIdentity => ({
    connectionId: scope.connectionId,
    database: scope.database,
    schema: scope.schema,
    catalog: scope.catalog,
    nodeType: scope.nodeType,
  });
  const anchoredParents: Array<{ node: TreeNode; identity: SidebarRegexScopeIdentity }> = [];

  const grouped = new Map<string, SidebarRegexIndexScope>();
  for (const { scope, entry } of selected.values()) {
    const key = JSON.stringify([scope.parentNodeId, scope.connectionId, scope.database, scope.schema ?? null, scope.catalog ?? null, scope.nodeType]);
    const previous = grouped.get(key);
    if (previous) previous.entries.push(entry);
    else grouped.set(key, { ...scope, entries: [entry] });
  }

  const liveScopeParentExists = (scope: SidebarRegexIndexScope): boolean => !!findNodePathByIdentity(liveNodes, scope.parentNodeId, scopeIdentity(scope));

  for (const scope of grouped.values()) {
    // Prefer the actual holding node regardless of its current folder path.
    if (liveScopeParentExists(scope)) {
      anchoredParents.push({ node: syntheticRegexParent(scope, resolveTable), identity: scopeIdentity(scope) });
      continue;
    }
    const path = scope.path?.filter((node) => node.type !== "table-vgroup");
    // A legacy index without a live parent or a manifest path cannot safely
    // reconstruct its ancestry; never guess namespace boundaries from its id.
    if (!path) continue;
    const connectionPath = path.find((node) => node.type === "connection");
    if (!connectionPath) continue;
    // A removed connection must never come back as a ghost result: manifest
    // scopes only render when their recorded connection is still in the tree.
    // Same-id lookups are disambiguated by the database context.
    if (!findNodePathByIdentity(liveNodes, connectionPath.id, { ...scopeIdentity(scope), nodeType: "connection" })) continue;
    // Descendants may be unloaded while the database has moved into a folder.
    // Rebuild only the missing suffix, anchored to the deepest live metadata ancestor.
    let branch = syntheticRegexParent(scope, resolveTable);
    const parentIndex = path.findIndex((node) => nodeMatchesRegexScopeIdentity(node as TreeNode, scope.parentNodeId, scopeIdentity(scope)));
    const ancestors = path.slice(
      path.findIndex((node) => node.type === "connection"),
      parentIndex >= 0 ? parentIndex : path.length,
    );
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const ancestor = ancestors[index]!;
      const identity: SidebarRegexScopeIdentity = { connectionId: ancestor.connectionId ?? scope.connectionId, database: ancestor.database ?? "", schema: ancestor.schema, catalog: ancestor.catalog, nodeType: ancestor.type };
      branch = { ...pathNode(ancestor), children: [branch] };
      if (findNodePathByIdentity(liveNodes, ancestor.id, identity)) {
        anchoredParents.push({ node: branch, identity });
        break;
      }
    }
  }

  let merged = options?.scopesOnly ? [...(options.literalConnectionMatches ?? [])] : [...liveNodes];
  // An unqualified search can preserve the entire subtree of a matching
  // database or schema. Open the indexed hit's path in the projection so
  // that preserving the subtree doesn't leave the hit behind a collapsed group.
  const expandMatchPath = !options?.scopesOnly;
  // Same-id nodes can live in different branches (database "a:b" vs schema
  // "b" under database "a"), so every merge target is matched by id plus its
  // composite database context, never by the bare id.
  const mergeRoot = (nodes: readonly TreeNode[], indexed: TreeNode, identity: SidebarRegexScopeIdentity): { nodes: TreeNode[]; found: boolean } => {
    const direct = nodes.findIndex((node) => nodeMatchesRegexScopeIdentity(node, indexed.id, identity));
    if (direct >= 0) {
      const merged = mergeRegexTreeNode(nodes[direct], indexed);
      const parent = expandMatchPath && !merged.isExpanded ? { ...merged, isExpanded: true } : merged;
      return { nodes: nodes.map((node, index) => (index === direct ? parent : node)), found: true };
    }
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index];
      if (!node.children) continue;
      const result = mergeRoot(node.children, indexed, identity);
      if (!result.found) continue;
      return { nodes: nodes.map((candidate, candidateIndex) => (candidateIndex === index ? { ...candidate, children: result.nodes, isExpanded: expandMatchPath || candidate.isExpanded } : candidate)), found: true };
    }
    return { nodes: [...nodes], found: false };
  };
  for (const { node, identity } of anchoredParents) {
    const result = mergeRoot(merged, node, identity);
    if (result.found) merged = result.nodes;
    // The scoped projection can omit a parent, including for indexes without
    // a recorded path. Keep its matched scope visible at the root.
    else if (options?.scopesOnly) merged = mergeRegexTreeNodes(merged, [node]);
  }
  return merged;
}

function applySearchCollapsedState(node: TreeNode, collapsedIds: ReadonlySet<string>): TreeNode {
  // With nothing collapsed no node can change, so a matched database or schema holding thousands of
  // tables is not walked (and every leaf is not re-allocated) on each keystroke.
  if (collapsedIds.size === 0) return node;
  let children: TreeNode[] | undefined;
  const source = node.children;
  if (source && source.length > 0) {
    for (let index = 0; index < source.length; index++) {
      const child = applySearchCollapsedState(source[index], collapsedIds);
      if (child !== source[index] && !children) children = source.slice(0, index);
      children?.push(child);
    }
  }
  const collapsed = collapsedIds.has(node.id);
  if (!collapsed && !children) return node;

  return {
    ...node,
    children: children ?? node.children,
    isExpanded: collapsed ? false : node.isExpanded,
  };
}

function preservedSearchChildren(node: TreeNode, { collapsedIds, searchExpandedIds, expandedOnly }: SidebarTreeFilter): TreeNode[] | undefined {
  if (!node.children) return undefined;
  return node.children
    .filter((child) => !hiddenSearchNodeTypes.has(child.type))
    .map((child) => {
      const projected = applySearchCollapsedState(child, collapsedIds);
      // Global search starts with partitions collapsed. When filtering the
      // expanded tree, keep the partitions the user already opened visible.
      if (!expandedOnly && child.type === "group-partitions" && !collapsedIds.has(child.id) && !searchExpandedIds?.has(child.id)) return { ...projected, isExpanded: false };
      return projected;
    });
}

const typeFilterDatabaseDescendantTypes = new Set<TreeNodeType>([
  "database",
  "redis-db",
  "mq-tenant",
  "nacos-namespace",
  "consul-root",
  "mongo-db",
  "doris-catalog",
  "linked-server",
  "linked-server-catalog",
  "linked-server-schema",
  "schema",
  "table",
  "mongo-collection",
  "mongo-bucket",
  "dynamodb-table",
  "vector-collection",
  "elasticsearch-index",
  "view",
  "materialized_view",
]);

const typeFilterSchemaDescendantTypes = new Set<TreeNodeType>(["schema", "linked-server-schema", "table", "mongo-collection", "mongo-bucket", "dynamodb-table", "vector-collection", "elasticsearch-index", "view", "materialized_view"]);

const typeFilterTableDescendantTypes = new Set<TreeNodeType>(["table", "mongo-collection", "mongo-bucket", "dynamodb-table", "vector-collection", "elasticsearch-index", "view", "materialized_view"]);

function isUnloadedTypeFilterContainer(node: TreeNode, searchableNodeTypes: ReadonlySet<TreeNodeType>): boolean {
  if (node.children && node.children.length > 0) return false;
  if (searchableNodeTypes.has(node.type)) return false;

  if (node.type === "connection") {
    for (const type of searchableNodeTypes) {
      if (typeFilterDatabaseDescendantTypes.has(type)) return true;
    }
    return false;
  }

  if (node.type === "database" || node.type === "redis-db" || node.type === "mongo-db" || node.type === "doris-catalog" || node.type === "linked-server") {
    for (const type of searchableNodeTypes) {
      if (typeFilterSchemaDescendantTypes.has(type)) return true;
    }
    return false;
  }

  if (node.type === "schema" || node.type === "linked-server-schema" || node.type === "group-tables" || node.type === "group-views" || node.type === "table-vgroup") {
    for (const type of searchableNodeTypes) {
      if (typeFilterTableDescendantTypes.has(type)) return true;
    }
    return false;
  }

  return false;
}

const navigationTypes = new Set<TreeNodeType>([
  "connection-group",
  "connection",
  "database",
  "schema",
  "mongo-db",
  "redis-db",
  "doris-catalog",
  "vector-database",
  "mq-tenant",
  "nacos-namespace",
  "etcd-root",
  "zookeeper-root",
  "consul-root",
  "mongo-gridfs",
  "mongo-buckets",
  "linked-server-root",
  "linked-server",
  "linked-server-catalog",
  "linked-server-schema",
  "table-vgroup",
  "saved-sql-root",
  "saved-sql-folder",
]);

interface SidebarTreeFilter extends SidebarTreeSearchMatcherOptions {
  navigationOnly?: WeakSet<TreeNode>;
  matchLabel?: SidebarLabelMatcher;
  collapsedIds: ReadonlySet<string>;
  searchableNodeTypes?: ReadonlySet<TreeNodeType>;
  query: string;
  exactNameOnly: boolean;
  qualified?: QualifiedSidebarTableQuery & { matchName: SidebarLabelMatcher };
}

function filterSidebarTreeWithMatcher(nodes: TreeNode[], filter: SidebarTreeFilter): TreeNode[] {
  const { matchLabel, collapsedIds, searchableNodeTypes, resolveLabel, query, exactNameOnly, expandedOnly, qualified, scopeControlConnectionIds, navigationOnly, searchExpandedIds } = filter;
  const filteredNodes: { node: TreeNode; score: number }[] = [];

  for (const node of nodes) {
    if (node.type === "relational-scope") {
      if (scopeControlConnectionIds && (!node.connectionId || !scopeControlConnectionIds.has(node.connectionId))) continue;
      navigationOnly?.add(node);
      filteredNodes.push({ node, score: Number.POSITIVE_INFINITY });
      if (matchLabel && node.relationalNavigationRanges) {
        // Keep the picker intact and surface matching database/schema names as search hits.
        for (const range of node.relationalNavigationRanges) {
          if (searchableNodeTypes && !searchableNodeTypes.has(range.type)) continue;
          const match = bestMatch(matchLabel, range, normalizedLabel(range, resolveLabel), exactNameOnly);
          if (match) filteredNodes.push({ node: { ...range, children: undefined, isExpanded: false }, score: match.score });
        }
      }
      continue;
    }
    if (node.type === "load-more" && node.loadMore?.searchQuery !== undefined && node.loadMore.searchQuery === query && (!searchableNodeTypes || nodes.some((sibling) => searchableNodeTypes.has(sibling.type)))) {
      filteredNodes.push({ node, score: -1 });
      continue;
    }
    // Utility groups never match by their own label; groups without children
    // (or not yet loaded) drop out entirely, while groups that hold real
    // objects (db links, tablespaces) survive through a matching child.
    const hiddenUtility = !!matchLabel && hiddenSearchNodeTypes.has(node.type);
    if (hiddenUtility && !node.children?.length) continue;
    if (node.type === "object-browser" && node.hiddenChildren) {
      if (expandedOnly) continue;
      const matches = node.hiddenChildren.flatMap((child) => {
        if (searchableNodeTypes && !searchableNodeTypes.has(child.type)) return [];
        const match = matchLabel?.(normalizedLabel(child, resolveLabel), "object");
        if (matchLabel && !match) return [];
        return [{ node: child, score: match?.score ?? 0 }];
      });
      filteredNodes.push(...matches);
      continue;
    }

    const label = normalizedLabel(node, resolveLabel);
    // A dotted connection name still matches literally. Other qualified hits
    // must belong to the requested namespace, even without a table index.
    const scope = node.type === "connection" ? undefined : qualified;
    const matcher = scope?.matchName ?? matchLabel;
    const canSelfMatch = (!searchableNodeTypes || searchableNodeTypes.has(node.type)) && !hiddenUtility && (!scope || (localTableSearchChildTypes.has(node.type) && qualifiedTableQueryMatchesScope(scope, node)));
    const selfMatch = canSelfMatch ? (matcher ? bestMatch(matcher, node, label, exactNameOnly) : { score: 0 }) : null;

    if (navigationOnly && (navigationTypes.has(node.type) || (node.type.startsWith("group-") && !node.tableName && !hiddenUtility))) {
      const children = node.children ? filterSidebarTreeWithMatcher(node.children, filter) : undefined;
      // Retained folders alone must not auto-expand every branch on each keystroke.
      const hasMatch = children?.some((child) => !navigationOnly.has(child));
      const isExpanded = !collapsedIds.has(node.id) && (hasMatch || !!node.isExpanded || !!searchExpandedIds?.has(node.id));
      const projected = { ...node, children, isExpanded };
      // A matching folder reveals its ancestors without exposing unrelated objects below it.
      if (!hasMatch && !selfMatch) navigationOnly.add(projected);
      filteredNodes.push({ node: projected, score: 0 });
      continue;
    }

    // A collapsed row is itself visible, but none of its cached children are.
    if (expandedOnly && !node.isExpanded) {
      if (selfMatch) filteredNodes.push({ node, score: selfMatch.score });
      continue;
    }
    // Type-only filtering keeps matching rows and their ancestor path, but not
    // unrelated descendants that would make the selected type appear ignored.
    const preservesSubtree = !!matchLabel && !!selfMatch && preserveMatchedSubtreeTypes.has(node.type) && (!exactNameOnly || node.type === "table" || node.type === "view");
    // A type-matched table keeps its loaded detail groups after the text query
    // is cleared instead of being rebuilt with an empty filtered child list.
    const preservesTypeMatchedTable = !matchLabel && !!selfMatch && node.type === "table";
    // Unloaded container nodes (such as unexpanded connections or database-level containers)
    // must be preserved during type-only filtering so the user can access and expand them.
    const isUnloadedContainer = !matchLabel && !!searchableNodeTypes && isUnloadedTypeFilterContainer(node, searchableNodeTypes);
    // Connection utility entries are synthetic navigation actions, not schema
    // search results. Keep real loaded descendants for connection-name matches,
    // but do not let those actions make a disconnected result look expanded.
    const filteredChildren = preservesSubtree ? preservedSearchChildren(node, filter) : node.children ? filterSidebarTreeWithMatcher(node.children, filter) : undefined;

    if (selfMatch || (filteredChildren && filteredChildren.length > 0) || isUnloadedContainer) {
      if (!node.children || preservesTypeMatchedTable || isUnloadedContainer) {
        filteredNodes.push({ node, score: selfMatch?.score ?? 0 });
      } else {
        const children = filteredChildren ?? [];
        // An unopened database can already carry its Queries folder. Matching
        // the database name should not reveal the folder on its own.
        const onlySavedQueries = preservesSubtree && node.type === "database" && children.every((child) => child.type === "saved-sql-root");
        filteredNodes.push({
          node: {
            ...node,
            children,
            isLoading: node.isLoading,
            isExpanded: children.length > 0 && !collapsedIds.has(node.id) && (!onlySavedQueries || !!node.isExpanded),
          },
          score: selfMatch?.score ?? 0,
        });
      }
    }
  }

  // 置顶优先（issue #11386）：store 已把置顶节点排在兄弟列表最前，但这里按匹配得分
  // 重排会把置顶节点压到匹配度更高的兄弟之后。改为置顶节点恒在前，且置顶节点之间
  // 保持 store 里用户自定义的置顶顺序（相等即稳定，不参与得分重排）；未置顶节点仍
  // 按得分从高到低排序。
  filteredNodes.sort((a, b) => {
    const pinnedDiff = Number(b.node.pinned === true) - Number(a.node.pinned === true);
    if (pinnedDiff !== 0) return pinnedDiff;
    if (a.node.pinned === true) return 0;
    return b.score - a.score;
  });
  return filteredNodes.map((match) => match.node);
}

export function filterSidebarSearchRootsByConnectionState(nodes: TreeNode[], connectedIds: ReadonlySet<string>): TreeNode[] {
  return nodes.filter((node) => {
    if (node.type === "connection-group" || node.type === "connection") return true;
    return node.connectionId ? connectedIds.has(node.connectionId) : true;
  });
}

export function resolveSidebarFilterGuards(showConnectedConnectionsOnly: boolean, searchQuery: string, hasSearchScopeFilter: boolean) {
  const isTreeSearchFiltering = !!searchQuery.trim() || hasSearchScopeFilter;
  return {
    isTreeSearchFiltering,
    isRootListPartial: showConnectedConnectionsOnly || isTreeSearchFiltering,
  };
}

/**
 * Produces a display-only connection tree containing connected connections and
 * the groups that contain them. Connection descendants stay intact because
 * this filter controls the connection list, not database-object visibility.
 */
export function filterSidebarTreeToConnectedConnections(nodes: readonly TreeNode[], connectedIds: ReadonlySet<string>): TreeNode[] {
  let changed = false;
  const filtered: TreeNode[] = [];

  for (const node of nodes) {
    if (node.type === "connection") {
      if (node.connectionId && connectedIds.has(node.connectionId)) {
        filtered.push(node);
      } else {
        changed = true;
      }
      continue;
    }

    if (node.type !== "connection-group") {
      filtered.push(node);
      continue;
    }

    const children = filterSidebarTreeToConnectedConnections(node.children ?? [], connectedIds);
    if (children.length === 0) {
      changed = true;
      continue;
    }
    if (children !== node.children) {
      changed = true;
      filtered.push({ ...node, children });
    } else {
      filtered.push(node);
    }
  }

  return changed ? filtered : (nodes as TreeNode[]);
}
