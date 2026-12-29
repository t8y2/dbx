import type { TreeNode, TreeNodeType } from "@/types/database";
import { createSidebarHighlightMatcher, type SidebarHighlightMatcher, type SidebarSearchHighlightRange, type SidebarSearchMatchMode } from "@/lib/sidebar/sidebarSearch";
import { hiddenSearchNodeTypes, localTableSearchChildTypes, localTableSearchParentTypes, qualifiedTableQueryMatchesScope, sidebarSearchTarget, splitQualifiedLocalTableQuery, type QualifiedSidebarTableQuery } from "@/lib/sidebar/sidebarSearchTree";
import { isTreeGroupNodeType } from "@/lib/sidebar/treeNodeGroup";

export interface SidebarSearchHighlightSegment {
  text: string;
  matched: boolean;
}

export interface SidebarNodeHighlightMatcher {
  matchLabel: (rawLabel: string) => SidebarSearchHighlightRange[];
  matchComment: ((comment: string) => SidebarSearchHighlightRange[]) | null;
  matchSecondary: ((secondary: string) => SidebarSearchHighlightRange[]) | null;
}

export type SidebarNodeHighlightResolver = (node: TreeNode) => SidebarNodeHighlightMatcher | null;

const NON_HIGHLIGHTABLE_SYNTHETIC_TYPES = new Set<TreeNodeType>(["table-search-control", "load-more", "object-browser", "saved-sql-root", "sqlserver-server-objects", "sqlserver-server-triggers", "linked-server-root"]);
const ELLIPSIS_PREFIX_LENGTH = 3;

export function isSidebarHighlightEligibleNode(node: TreeNode): boolean {
  return !isTreeGroupNodeType(node.type) && !hiddenSearchNodeTypes.has(node.type) && !NON_HIGHLIGHTABLE_SYNTHETIC_TYPES.has(node.type);
}

export function mergeHighlightRanges(ranges: readonly SidebarSearchHighlightRange[], maxLength?: number): SidebarSearchHighlightRange[] {
  const normalized: SidebarSearchHighlightRange[] = [];
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(0, maxLength !== undefined ? Math.min(rawStart, maxLength) : rawStart);
    const end = maxLength !== undefined ? Math.min(rawEnd, maxLength) : rawEnd;
    if (end > start) normalized.push([start, end]);
  }
  if (normalized.length <= 1) return normalized;

  normalized.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: SidebarSearchHighlightRange[] = [normalized[0]!];
  for (let i = 1; i < normalized.length; i++) {
    const prev = merged[merged.length - 1]!;
    const curr = normalized[i]!;
    if (curr[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push([curr[0], curr[1]]);
    }
  }
  return merged;
}

export function buildHighlightSegments(text: string, ranges: readonly SidebarSearchHighlightRange[]): SidebarSearchHighlightSegment[] | null {
  if (!text || ranges.length === 0) return null;
  const merged = mergeHighlightRanges(ranges, text.length);
  if (merged.length === 0) return null;

  const segments: SidebarSearchHighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) segments.push({ text: text.slice(cursor, start), matched: false });
    segments.push({ text: text.slice(start, end), matched: true });
    cursor = end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), matched: false });
  return segments;
}

/**
 * Projects match ranges computed against an original table/object name onto its
 * hidden-prefix display form (`"...suffix"`). When all matched characters sit
 * inside the hidden prefix itself, highlights the leading `"..."` ellipsis so
 * the user can still see why the row matched.
 */
export function projectHiddenPrefixHighlightRanges(rawLength: number, hiddenPrefixLength: number, ranges: readonly SidebarSearchHighlightRange[]): SidebarSearchHighlightRange[] {
  if (hiddenPrefixLength <= 0 || ranges.length === 0) return mergeHighlightRanges(ranges, rawLength);

  const projected: SidebarSearchHighlightRange[] = [];
  let matchedHiddenPrefix = false;
  for (const [start, end] of ranges) {
    if (end <= start) continue;
    if (start < hiddenPrefixLength) matchedHiddenPrefix = true;
    if (end > hiddenPrefixLength) {
      const visStart = Math.max(start, hiddenPrefixLength) - hiddenPrefixLength + ELLIPSIS_PREFIX_LENGTH;
      const visEnd = Math.min(end, rawLength) - hiddenPrefixLength + ELLIPSIS_PREFIX_LENGTH;
      if (visEnd > visStart) projected.push([visStart, visEnd]);
    }
  }
  if (matchedHiddenPrefix && projected.length === 0) {
    projected.push([0, ELLIPSIS_PREFIX_LENGTH]);
  }
  return mergeHighlightRanges(projected);
}

/**
 * Matches each non-empty alias individually and maps its ranges onto the
 * `", "`-joined display string produced by `elasticsearchIndexAliasLabel`.
 */
export function matchJoinedAliasHighlightRanges(aliases: readonly string[] | undefined, match: SidebarHighlightMatcher): SidebarSearchHighlightRange[] {
  const validAliases = aliases?.filter((alias) => alias.trim()) ?? [];
  if (validAliases.length === 0) return [];
  const ranges: SidebarSearchHighlightRange[] = [];
  let offset = 0;
  for (let i = 0; i < validAliases.length; i++) {
    const alias = validAliases[i]!;
    if (i > 0) offset += 2; // ", "
    for (const [start, end] of match(alias)) {
      if (end > start) ranges.push([offset + start, offset + end]);
    }
    offset += alias.length;
  }
  return mergeHighlightRanges(ranges);
}

export interface ScopedSidebarSearchQueries {
  scopedTableQueries: WeakMap<TreeNode, string> | null;
  scopedIndexQueries: WeakMap<TreeNode, string> | null;
}

export function collectScopedSidebarSearchQueries(options: { nodes: readonly TreeNode[]; tableQueries: Readonly<Record<string, string>>; indexQueries: Readonly<Record<string, string>>; indexSearchConnectionIds: ReadonlySet<string>; includeIndexSearch: boolean }): ScopedSidebarSearchQueries {
  const hasTableQuery = Object.values(options.tableQueries).some((q) => q.trim().length > 0);
  const hasIndexQuery = options.includeIndexSearch && Object.values(options.indexQueries).some((q) => q.trim().length > 0);
  if (!hasTableQuery && !hasIndexQuery) {
    return { scopedTableQueries: null, scopedIndexQueries: null };
  }

  const scopedTableQueries = hasTableQuery ? new WeakMap<TreeNode, string>() : null;
  const scopedIndexQueries = hasIndexQuery ? new WeakMap<TreeNode, string>() : null;

  const markTableChildren = (children: readonly TreeNode[] | undefined, query: string) => {
    if (!children || !scopedTableQueries) return;
    for (const child of children) {
      if (localTableSearchChildTypes.has(child.type)) {
        scopedTableQueries.set(child, query);
        const partitionGroup = child.children?.find((group) => group.type === "group-partitions");
        if (partitionGroup?.children?.length) markTableChildren(partitionGroup.children, query);
      } else if (child.type === "table-vgroup" && child.children?.length) {
        markTableChildren(child.children, query);
      }
    }
  };

  const visit = (nodes: readonly TreeNode[]) => {
    for (const node of nodes) {
      if (scopedTableQueries && localTableSearchParentTypes.has(node.type)) {
        const tableQuery = options.tableQueries[node.id]?.trim();
        if (tableQuery) markTableChildren(node.children, tableQuery);
      }
      if (scopedIndexQueries && node.type === "connection" && options.indexSearchConnectionIds.has(node.connectionId ?? node.id)) {
        const indexQuery = options.indexQueries[node.id]?.trim();
        if (indexQuery && node.children?.length) {
          for (const child of node.children) {
            if (child.type === "elasticsearch-index") scopedIndexQueries.set(child, indexQuery);
          }
        }
      }
      if (node.children?.length) visit(node.children);
    }
  };

  visit(options.nodes);
  return { scopedTableQueries, scopedIndexQueries };
}

function combineHighlightMatchers(matchers: readonly SidebarHighlightMatcher[], type: TreeNodeType): SidebarHighlightMatcher {
  const target = sidebarSearchTarget(type);
  if (matchers.length === 1) return (text) => matchers[0]!(text, target);
  return (text) => {
    const combined: SidebarSearchHighlightRange[] = [];
    for (const matcher of matchers) {
      const ranges = matcher(text, target);
      if (ranges.length > 0) combined.push(...ranges);
    }
    return combined.length > 0 ? mergeHighlightRanges(combined, text.length) : [];
  };
}

export interface SidebarSearchHighlightResolverOptions {
  globalQuery: string;
  regexMode: boolean;
  matchMode: SidebarSearchMatchMode;
  /** Match mode for database-inline table searches; defaults to `matchMode`. */
  tableMatchMode?: SidebarSearchMatchMode;
  qualifiedGlobalSearch: QualifiedSidebarTableQuery | null;
  searchableNodeTypes?: ReadonlySet<TreeNodeType>;
  scopedTableQueries: WeakMap<TreeNode, string> | null;
  scopedIndexQueries: WeakMap<TreeNode, string> | null;
}

export function createSidebarSearchHighlightResolver(options: SidebarSearchHighlightResolverOptions): SidebarNodeHighlightResolver | null {
  const { globalQuery, regexMode, matchMode, qualifiedGlobalSearch, searchableNodeTypes, scopedTableQueries, scopedIndexQueries } = options;
  const hasGlobal = globalQuery.length > 0;
  if (!hasGlobal && !scopedTableQueries && !scopedIndexQueries) return null;

  const exactNameOnly = !regexMode && matchMode === "exact";
  const tableMatchMode = options.tableMatchMode ?? matchMode;
  const tableExactNameOnly = tableMatchMode === "exact";
  const globalMatcher = hasGlobal && !qualifiedGlobalSearch ? createSidebarHighlightMatcher(globalQuery, { regexMode, matchMode }) : null;
  const qualifiedLiteralConnectionMatcher = hasGlobal && qualifiedGlobalSearch ? createSidebarHighlightMatcher(globalQuery, { regexMode: false, matchMode }) : null;
  const qualifiedDatabaseMatcher = hasGlobal && qualifiedGlobalSearch?.database ? createSidebarHighlightMatcher(qualifiedGlobalSearch.database, { regexMode: false, matchMode: "exact" }) : null;
  const qualifiedSchemaMatcher = hasGlobal && qualifiedGlobalSearch ? createSidebarHighlightMatcher(qualifiedGlobalSearch.schema, { regexMode: false, matchMode: "exact" }) : null;
  const qualifiedNameMatcher = hasGlobal && qualifiedGlobalSearch ? createSidebarHighlightMatcher(qualifiedGlobalSearch.name, { regexMode: false, matchMode }) : null;

  const tableMatcherCache = new Map<string, SidebarHighlightMatcher>();
  const getTableMatcher = (rawQuery: string): SidebarHighlightMatcher => {
    let matcher = tableMatcherCache.get(rawQuery);
    if (!matcher) {
      const qualified = splitQualifiedLocalTableQuery(rawQuery);
      if (qualified) {
        const rawMatcher = createSidebarHighlightMatcher(rawQuery, { matchMode: tableMatchMode });
        const nameMatcher = createSidebarHighlightMatcher(qualified.name, { matchMode: tableMatchMode });
        matcher = (text, target) => {
          const fullRanges = rawMatcher(text, target);
          return fullRanges.length > 0 ? fullRanges : nameMatcher(text, target);
        };
      } else {
        matcher = createSidebarHighlightMatcher(rawQuery, { matchMode: tableMatchMode });
      }
      tableMatcherCache.set(rawQuery, matcher);
    }
    return matcher;
  };

  const indexMatcherCache = new Map<string, SidebarHighlightMatcher>();
  const getIndexMatcher = (rawQuery: string): SidebarHighlightMatcher => {
    let matcher = indexMatcherCache.get(rawQuery);
    if (!matcher) {
      matcher = createSidebarHighlightMatcher(rawQuery, { matchMode: "contains" });
      indexMatcherCache.set(rawQuery, matcher);
    }
    return matcher;
  };

  const nodeMatcherCache = new WeakMap<TreeNode, SidebarNodeHighlightMatcher | null>();

  const resolveNodeMatcher = (node: TreeNode): SidebarNodeHighlightMatcher | null => {
    if (!isSidebarHighlightEligibleNode(node)) return null;

    const labelMatchers: SidebarHighlightMatcher[] = [];
    const commentMatchers: SidebarHighlightMatcher[] = [];
    const secondaryMatchers: SidebarHighlightMatcher[] = [];

    const globalAllowed = hasGlobal && (!searchableNodeTypes || searchableNodeTypes.has(node.type));
    if (globalAllowed) {
      if (qualifiedGlobalSearch) {
        if (node.type === "connection" && qualifiedLiteralConnectionMatcher) {
          labelMatchers.push(qualifiedLiteralConnectionMatcher);
          if (!exactNameOnly) commentMatchers.push(qualifiedLiteralConnectionMatcher);
        } else if (node.type === "connection-group") {
          // Connection groups do not participate in qualified database/schema.table matching.
        } else if (node.type === "doris-catalog") {
          const hasChildContainers = !!node.children?.some((child) => child.type === "database" || child.type === "schema" || child.type === "linked-server-schema");
          const scopeMatcher = qualifiedDatabaseMatcher ?? (!hasChildContainers ? qualifiedSchemaMatcher : null);
          if (scopeMatcher) labelMatchers.push(scopeMatcher);
        } else if (node.type === "mongo-db") {
          if (!qualifiedDatabaseMatcher && qualifiedSchemaMatcher) labelMatchers.push(qualifiedSchemaMatcher);
        } else if (node.type === "database") {
          const isFlatDatabase = !node.children?.some((child) => child.type === "schema" || child.type === "linked-server-schema");
          if (qualifiedDatabaseMatcher && node.catalog && isFlatDatabase) {
            if (qualifiedSchemaMatcher && qualifiedTableQueryMatchesScope(qualifiedGlobalSearch, node)) labelMatchers.push(qualifiedSchemaMatcher);
          } else {
            const scopeMatcher = qualifiedDatabaseMatcher ?? (isFlatDatabase ? qualifiedSchemaMatcher : null);
            if (scopeMatcher) labelMatchers.push(scopeMatcher);
          }
        } else if (node.type === "schema" || node.type === "linked-server-schema") {
          if (qualifiedSchemaMatcher && qualifiedTableQueryMatchesScope(qualifiedGlobalSearch, node)) labelMatchers.push(qualifiedSchemaMatcher);
        } else if (qualifiedNameMatcher && qualifiedTableQueryMatchesScope(qualifiedGlobalSearch, node)) {
          labelMatchers.push(qualifiedNameMatcher);
          if (!exactNameOnly) {
            commentMatchers.push(qualifiedNameMatcher);
            if (node.type === "elasticsearch-index") secondaryMatchers.push(qualifiedNameMatcher);
          }
        }
      } else if (globalMatcher) {
        labelMatchers.push(globalMatcher);
        if (!exactNameOnly) {
          commentMatchers.push(globalMatcher);
          if (node.type === "elasticsearch-index") secondaryMatchers.push(globalMatcher);
        }
      }
    }

    const scopedTableQuery = scopedTableQueries?.get(node);
    if (scopedTableQuery) {
      const matcher = getTableMatcher(scopedTableQuery);
      labelMatchers.push(matcher);
      if (!tableExactNameOnly) commentMatchers.push(matcher);
    }

    const scopedIndexQuery = scopedIndexQueries?.get(node);
    if (scopedIndexQuery) {
      const matcher = getIndexMatcher(scopedIndexQuery);
      labelMatchers.push(matcher);
      if (node.type === "elasticsearch-index") secondaryMatchers.push(matcher);
    }

    if (labelMatchers.length === 0 && commentMatchers.length === 0 && secondaryMatchers.length === 0) return null;

    return {
      matchLabel: combineHighlightMatchers(labelMatchers, node.type),
      matchComment: commentMatchers.length > 0 ? combineHighlightMatchers(commentMatchers, node.type) : null,
      matchSecondary: secondaryMatchers.length > 0 ? combineHighlightMatchers(secondaryMatchers, node.type) : null,
    };
  };

  return (node: TreeNode): SidebarNodeHighlightMatcher | null => {
    if (nodeMatcherCache.has(node)) return nodeMatcherCache.get(node) ?? null;
    const matcher = resolveNodeMatcher(node);
    nodeMatcherCache.set(node, matcher);
    return matcher;
  };
}
