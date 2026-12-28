import type { TreeNode } from "@/types/database";

/**
 * The children of one sidebar tree node when the list is too large to mount at
 * once (a ProxySQL front end with tens of thousands of databases, a
 * schema-per-tenant PostgreSQL database, a cluster with thousands of indices).
 * Only the projection enters the reactive tree: every tree-wide pass (search
 * scopes, quick-open indexing, flattening, persistence) then scales with the
 * page instead of the server's object count.
 *
 * Children are identified by their tree node id, so the same list works for
 * any tree level.
 */
export interface PagedTreeList {
  /** Every visible child, in sidebar order. Kept out of Vue reactivity. */
  readonly nodes: readonly TreeNode[];
  /** Number of leading children paged in through "load more". */
  readonly shown: number;
  /** Ids of children shown beyond `shown`: kept ones and current search hits. */
  readonly revealed: ReadonlySet<string>;
}

/** Returns null when the whole list fits in one page; a refresh keeps how far the user paged. */
export function createPagedTreeList(nodes: readonly TreeNode[], pageSize: number, previousShown = 0): PagedTreeList | null {
  if (nodes.length <= pageSize) return null;
  return { nodes, shown: Math.min(nodes.length, Math.max(pageSize, previousShown)), revealed: new Set() };
}

export function projectPagedTreeList(list: PagedTreeList): { nodes: TreeNode[]; hasMore: boolean } {
  const nodes = list.nodes.slice(0, list.shown);
  if (list.revealed.size) {
    for (let index = list.shown; index < list.nodes.length; index++) {
      if (list.revealed.has(list.nodes[index].id)) nodes.push(list.nodes[index]);
    }
  }
  return { nodes, hasMore: list.shown < list.nodes.length };
}

export function showMorePagedTreeList(list: PagedTreeList, pageSize: number): PagedTreeList {
  const shown = Math.min(list.nodes.length, list.shown + pageSize);
  if (!list.revealed.size) return { ...list, shown };
  // Revealed children now inside the page are shown by position.
  const revealed = new Set(list.revealed);
  for (let index = list.shown; index < shown; index++) revealed.delete(list.nodes[index].id);
  return { ...list, shown, revealed };
}

/**
 * Recomputes the children shown past the page: every kept one (pinned, default,
 * opened, located, created or placed in a sidebar folder, so a search or a
 * refresh never hides them) plus at most `searchLimit` search hits. Returns
 * `list` itself when nothing changed.
 */
export function revealPagedTreeList(list: PagedTreeList, keep: (node: TreeNode) => boolean, matches: ((label: string, node: TreeNode) => boolean) | null, searchLimit: number): PagedTreeList {
  const revealed = new Set<string>();
  let hits = 0;
  for (let index = list.shown; index < list.nodes.length; index++) {
    const node = list.nodes[index];
    if (keep(node)) {
      revealed.add(node.id);
    } else if (matches && hits < searchLimit && matches(node.label, node)) {
      revealed.add(node.id);
      hits++;
    }
  }
  if (revealed.size === list.revealed.size && [...revealed].every((id) => list.revealed.has(id))) return list;
  return { ...list, revealed };
}

/** Ids of `nodes` absent from the previous list, in list order, at most `limit`: objects created since the last load. */
export function newPagedTreeNodeIds(previous: PagedTreeList, nodes: readonly TreeNode[], limit: number): string[] {
  const known = new Set(previous.nodes.map((node) => node.id));
  const added: string[] = [];
  for (const node of nodes) {
    if (added.length >= limit) break;
    if (!known.has(node.id)) added.push(node.id);
  }
  return added;
}
