import type { ConnectionConfig, TreeNode } from "@/types/database";
import { missingTableVGroupMemberNames, stripTableVGroupsFromChildren, tableVGroupScopeKey, type TableVGroupLayout } from "@/lib/table/tableVGroup";
import { createPagedTreeList, newPagedTreeNodeIds, projectPagedTreeList, revealPagedTreeList, showMorePagedTreeList, type PagedTreeList } from "@/lib/sidebar/pagedTreeList";
import { sidebarDatabaseAlias } from "@/lib/sidebar/sidebarDatabaseAlias";
import { createSidebarLabelMatcher, type SidebarSearchMatcherOptions } from "@/lib/sidebar/sidebarSearch";
import { useSettingsStore } from "@/stores/settingsStore";
import type { Ref } from "vue";
import type { LoadTreeOptions } from "./treeLoads";

export function sidebarObjectGroupPageSize(): number {
  const settingsStore = useSettingsStore();
  const size = settingsStore.desktopSettings.sidebar_table_page_size;
  return typeof size === "number" && size > 0 ? size : 500;
}

interface TreePagingOptions {
  sidebarSearchQuery: Ref<string>;
  isTreeNodeChildrenLoaded: (id: string) => boolean;
  tableVGroupLayouts: Ref<Record<string, TableVGroupLayout>>;
  isTreeNodePinned: (node: TreeNode | string) => boolean;
  isFixedPriorityTreeNode: (node: TreeNode) => boolean;
  getConfig: (id: string) => ConnectionConfig | undefined;
  findNode: (nodes: TreeNode[], id: string) => TreeNode | null;
  treeNodes: Ref<TreeNode[]>;
  setChildren: (parent: TreeNode, children: TreeNode[], options?: { reprojectingPagedList?: boolean; trustEmptyConnectionChildren?: boolean }) => void;
  withSavedSqlRoot: (id: string, children: TreeNode[], existing?: TreeNode) => TreeNode[];
  connectionMetadataChildren: (children: TreeNode[] | undefined) => TreeNode[];
  loadTreeNodeChildren: (node: TreeNode, options?: LoadTreeOptions) => Promise<void>;
  connectedIds: Ref<Set<string>>;
}

export function createTreePaging({ sidebarSearchQuery, isTreeNodeChildrenLoaded, tableVGroupLayouts, isTreeNodePinned, isFixedPriorityTreeNode, getConfig, findNode, treeNodes, setChildren, withSavedSqlRoot, connectionMetadataChildren, loadTreeNodeChildren, connectedIds }: TreePagingOptions) {
  /** Child lists too large for the tree, by parent node id; only their projected page lives in treeNodes. */
  const pagedTreeLists = new Map<string, PagedTreeList>();
  /** The sidebar search as a label predicate, so hidden matches can be mounted. */
  let pagedTreeSearch: ((label: string, node: TreeNode) => boolean) | null = null;
  /** Children brought into view past the page, by parent node id: located, created, or new since the previous list. */
  const requestedPagedTreeNodeIds = new Map<string, Set<string>>();
  /** Requests for children of a list that is not loaded yet (a created database, a page restored from cache), consumed by the next load. */
  const pendingPagedTreeRequests = new Map<string, Array<(node: TreeNode) => boolean>>();

  function buildLoadMoreNode(parent: TreeNode, offset: number, pageSize: number, anchor?: string, searchFilter?: string, objectType?: "INDEX"): TreeNode {
    return {
      id: `${parent.id}:__load_more:${objectType ? `${objectType}:` : ""}${offset}`,
      label: "tree.loadMore",
      type: "load-more",
      connectionId: parent.connectionId,
      database: parent.database,
      schema: parent.schema,
      catalog: parent.catalog,
      isLoading: false,
      loadMore: {
        parentId: parent.id,
        ...(objectType ? { objectType } : {}),
        offset,
        pageSize,
        ...(searchFilter !== undefined ? { searchFilter, searchQuery: sidebarSearchQuery.value || "" } : {}),
        ...(anchor ? { anchor } : {}),
      },
    };
  }

  /** Node types whose name a sidebar folder ("databases" scope) can hold. */
  function isDatabaseFolderMemberType(node: TreeNode): boolean {
    return node.type === "database" || node.type === "mongo-db" || node.type === "schema";
  }

  /**
   * Children that stay mounted past the page: pinned ones, the pinned default
   * database or schema, sidebar folder members, opened or loaded children, and
   * children requested by name (locate in sidebar, creation, appearing on refresh).
   */
  function keepPagedTreeNode(parent: TreeNode | null | undefined, parentId: string): (node: TreeNode) => boolean {
    const kept = new Set(requestedPagedTreeNodeIds.get(parentId) ?? []);
    for (const child of stripTableVGroupsFromChildren(parent?.children ?? [])) {
      if (child.type !== "load-more" && (child.isExpanded || isTreeNodeChildrenLoaded(child.id))) kept.add(child.id);
    }
    let folderNames: Set<string> | undefined;
    if (parent?.type === "connection" && parent.connectionId) {
      const vgroupKey = tableVGroupScopeKey({ connectionId: parent.connectionId, objectType: "databases" });
      folderNames = new Set(missingTableVGroupMemberNames(vgroupKey ? tableVGroupLayouts.value[vgroupKey] : undefined, new Set()));
    }
    return (node) => kept.has(node.id) || (!!folderNames?.size && isDatabaseFolderMemberType(node) && folderNames.has(node.database ?? "")) || isTreeNodePinned(node) || isFixedPriorityTreeNode(node);
  }

  function revealKeptAndSearchedTreeNodes(parentId: string, list: PagedTreeList, parent: TreeNode | null | undefined): PagedTreeList {
    return revealPagedTreeList(list, keepPagedTreeNode(parent, parentId), pagedTreeSearch, sidebarObjectGroupPageSize());
  }

  function requestPagedTreeNodeId(parentId: string, id: string) {
    const requested = requestedPagedTreeNodeIds.get(parentId);
    if (requested) requested.add(id);
    else requestedPagedTreeNodeIds.set(parentId, new Set([id]));
  }

  /** Keeps the first child of `parentId` matching `matches` in view, now or once the list loads. */
  function requestPagedTreeChild(parentId: string, matches: (node: TreeNode) => boolean) {
    const target = pagedTreeLists.get(parentId)?.nodes.find(matches);
    if (target) {
      requestPagedTreeNodeId(parentId, target.id);
      return;
    }
    const pending = pendingPagedTreeRequests.get(parentId);
    if (pending) pending.push(matches);
    else pendingPagedTreeRequests.set(parentId, [matches]);
  }

  function isPagedTreeLoadMore(parent: TreeNode, child: TreeNode): boolean {
    if (child.type !== "load-more") return false;
    if (child.loadMore?.pagedList) return true;
    // Database pages cached before the marker existed sit directly under the connection.
    return parent.type === "connection" && !!parent.connectionId && getConfig(parent.connectionId)?.db_type !== "redis";
  }

  /** A node showing a page restored from the persisted tree cache, whose full list is not loaded yet. */
  function showsRestoredPagedTreePage(parent: TreeNode): boolean {
    return !pagedTreeLists.has(parent.id) && !!parent.children?.some((child) => isPagedTreeLoadMore(parent, child));
  }

  function pagedTreeListChildren(parent: TreeNode, list: PagedTreeList): TreeNode[] {
    const { nodes, hasMore } = projectPagedTreeList(list);
    if (!hasMore) return nodes;
    const loadMore = buildLoadMoreNode(parent, list.shown, sidebarObjectGroupPageSize());
    return [...nodes, { ...loadMore, loadMore: { ...loadMore.loadMore!, pagedList: true } }];
  }

  /**
   * Pages a loader's full child list: returns the children to mount (the list
   * itself when it fits in one page) and keeps the rest for "load more", search
   * and navigation. A refresh keeps how far the user paged and keeps children
   * that appeared since the previous list in view.
   */
  function pageTreeChildren(parent: TreeNode, nodes: TreeNode[], continuingDirectory = false): TreeNode[] {
    const pageSize = sidebarObjectGroupPageSize();
    const previous = pagedTreeLists.get(parent.id);
    if (previous && !continuingDirectory) for (const id of newPagedTreeNodeIds(previous, nodes, pageSize)) requestPagedTreeNodeId(parent.id, id);
    const pending = pendingPagedTreeRequests.get(parent.id);
    if (pending) {
      pendingPagedTreeRequests.delete(parent.id);
      for (const matches of pending) {
        const target = nodes.find(matches);
        if (target) requestPagedTreeNodeId(parent.id, target.id);
      }
    }
    const previousShown = previous?.shown ?? parent.children?.find((child) => isPagedTreeLoadMore(parent, child))?.loadMore?.offset;
    const created = createPagedTreeList(nodes, pageSize, previousShown);
    if (!created) {
      pagedTreeLists.delete(parent.id);
      return nodes;
    }
    const list = revealKeptAndSearchedTreeNodes(parent.id, created, parent);
    pagedTreeLists.set(parent.id, list);
    return pagedTreeListChildren(parent, list);
  }

  /**
   * Re-projects a paged list into the live parent node, keeping its other
   * children in place. Never persisted: the tree cache keeps the page the loader
   * wrote, so paging deep in one session cannot slow down the next start.
   */
  function applyPagedTreeList(parentId: string, list: PagedTreeList) {
    pagedTreeLists.set(parentId, list);
    const parent = findNode(treeNodes.value, parentId);
    if (!parent) return;
    const listIds = new Set(list.nodes.map((node) => node.id));
    const isPaged = (child: TreeNode) => listIds.has(child.id) || isPagedTreeLoadMore(parent, child);
    const current = stripTableVGroupsFromChildren(parent.children ?? []);
    const firstPaged = current.findIndex(isPaged);
    const insertAt = firstPaged < 0 ? current.length : firstPaged;
    const others = current.filter((child) => !isPaged(child));
    const before = current.slice(0, insertAt).filter((child) => !isPaged(child));
    const children = [...before, ...pagedTreeListChildren(parent, list), ...others.slice(before.length)];
    setChildren(parent, parent.type === "connection" && parent.connectionId ? withSavedSqlRoot(parent.connectionId, connectionMetadataChildren(children), parent) : children, { reprojectingPagedList: true });
  }

  async function showMorePagedTreeChildren(parent: TreeNode) {
    // A page rendered from the persisted tree cache has no full list yet.
    if (!pagedTreeLists.has(parent.id)) await loadTreeNodeChildren(parent, { force: true });
    const list = pagedTreeLists.get(parent.id);
    if (!list) return;
    applyPagedTreeList(parent.id, revealKeptAndSearchedTreeNodes(parent.id, showMorePagedTreeList(list, sidebarObjectGroupPageSize()), findNode(treeNodes.value, parent.id)));
  }

  /**
   * Mounts a child the sidebar must show even when it sorts past the loaded page
   * (locate in sidebar, opening a tab on it). No-op for unpaged lists.
   */
  async function revealPagedTreeChild(parentId: string, matches: (node: TreeNode) => boolean) {
    const parent = findNode(treeNodes.value, parentId);
    if (!parent) return;
    const list = pagedTreeLists.get(parentId);
    if (list) {
      requestPagedTreeChild(parentId, matches);
      const next = revealKeptAndSearchedTreeNodes(parentId, list, parent);
      if (next !== list) applyPagedTreeList(parentId, next);
    } else if (parent.connectionId && connectedIds.value.has(parent.connectionId) && showsRestoredPagedTreePage(parent)) {
      // Loading the full list consumes the request while projecting.
      requestPagedTreeChild(parentId, matches);
      await loadTreeNodeChildren(parent, { force: true });
    }
  }

  // Expanded rows are merged into fresh objects by setChildren. The backing
  // page can therefore hold a separate copy even while the row is mounted.
  function renamePagedDatabase(connectionId: string, oldName: string, newName: string) {
    const oldId = `${connectionId}:${oldName}`;
    // Only this database's schema page is obsolete. A sibling database can
    // have a literal colon in its name and share the same id prefix.
    pagedTreeLists.delete(oldId);
    requestedPagedTreeNodeIds.delete(oldId);
    pendingPagedTreeRequests.delete(oldId);
    const list = pagedTreeLists.get(connectionId);
    if (!list) return;
    const id = `${connectionId}:${newName}`;
    const nodes = list.nodes.map((node) => (node.type === "database" && node.database === oldName ? { ...node, id, database: newName, label: newName, children: [], hiddenChildren: undefined, isLoading: false } : node));
    pagedTreeLists.set(connectionId, { ...list, nodes });
    requestedPagedTreeNodeIds.get(connectionId)?.delete(oldId);
    requestPagedTreeNodeId(connectionId, id);
  }

  function revealPagedDatabase(connectionId: string, database: string) {
    return revealPagedTreeChild(connectionId, (node) => isDatabaseFolderMemberType(node) && node.database === database);
  }

  /** Schemas page under their database node, or directly under the connection for schema-scoped engines (Oracle). */
  async function revealPagedSchema(connectionId: string, database: string, schema: string) {
    const matches = (node: TreeNode) => node.type === "schema" && node.schema === schema;
    const databaseNodeId = `${connectionId}:${database}`;
    if (findNode(treeNodes.value, databaseNodeId)) await revealPagedTreeChild(databaseNodeId, matches);
    await revealPagedTreeChild(connectionId, matches);
  }

  function revealPagedMongoCollection(connectionId: string, database: string, collection: string) {
    return revealPagedTreeChild(`${connectionId}:${database}`, (node) => node.type === "mongo-collection" && node.label === collection);
  }

  function revealPagedDocumentIndex(connectionId: string, index: string) {
    return revealPagedTreeChild(connectionId, (node) => node.type === "elasticsearch-index" && node.label === index);
  }

  function restoredPagedTreePages(nodes: TreeNode[], found: TreeNode[] = []): TreeNode[] {
    for (const node of nodes) {
      if (node.connectionId && connectedIds.value.has(node.connectionId) && showsRestoredPagedTreePage(node)) found.push(node);
      if (node.children?.length) restoredPagedTreePages(node.children, found);
    }
    return found;
  }

  /** Mounts hidden children matching the sidebar search; an empty query unmounts earlier hits. */
  async function revealSidebarPagedSearchMatches(query: string, options: SidebarSearchMatcherOptions) {
    const trimmed = query.trim();
    const matcher = trimmed ? createSidebarLabelMatcher(trimmed, options) : null;
    const exactNameOnly = options.matchMode === "exact" && !options.regexMode;
    pagedTreeSearch = matcher
      ? (label, node) => {
          if (matcher(label, "object")) return true;
          const alias = !exactNameOnly && sidebarDatabaseAlias(node);
          return !!alias && !!matcher(alias, "object");
        }
      : null;
    if (pagedTreeSearch) {
      // A page restored from the persisted tree cache has no full list to search
      // yet; loading it applies the search while projecting.
      await Promise.all(restoredPagedTreePages(treeNodes.value).map((node) => loadTreeNodeChildren(node, { force: true }).catch(() => undefined)));
    }
    for (const [parentId, list] of pagedTreeLists) {
      const next = revealKeptAndSearchedTreeNodes(parentId, list, findNode(treeNodes.value, parentId));
      if (next !== list) applyPagedTreeList(parentId, next);
    }
  }

  /** Drops every paged list and request below a connection; parent ids are the connection id or start with it. */
  function forgetPagedTreeLists(connectionId: string) {
    for (const map of [pagedTreeLists, requestedPagedTreeNodeIds, pendingPagedTreeRequests] as Map<string, unknown>[]) {
      // Deleting the visited entry while iterating a Map is safe.
      for (const parentId of map.keys()) {
        if (parentId === connectionId || parentId.startsWith(`${connectionId}:`)) map.delete(parentId);
      }
    }
  }

  function withoutLoadMoreNodes(children: TreeNode[] | undefined): TreeNode[] {
    return (children || []).filter((child) => child.type !== "load-more");
  }

  return {
    withoutLoadMoreNodes,
    buildLoadMoreNode,
    requestPagedTreeChild,
    isDatabaseFolderMemberType,
    forgetPagedTreeLists,
    pagedTreeNodes: (id: string) => pagedTreeLists.get(id)?.nodes,
    pageTreeChildren,
    isPagedTreeLoadMore,
    showMorePagedTreeChildren,
    revealSidebarPagedSearchMatches,
    renamePagedDatabase,
    revealPagedDatabase,
    revealPagedSchema,
    revealPagedMongoCollection,
    revealPagedDocumentIndex,
  };
}
