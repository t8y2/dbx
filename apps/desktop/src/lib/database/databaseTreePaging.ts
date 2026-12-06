import type { TreeNode } from "@/types/database";

/**
 * A connection's database list when it is too large to mount in the sidebar
 * tree at once (a ProxySQL front end can report tens of thousands of schemas).
 * Only the projection enters the reactive tree: every tree-wide pass (search
 * scopes, quick-open indexing, flattening, persistence) then scales with the
 * page instead of the server's schema count.
 */
export interface PagedDatabaseList {
  /** Every visible database node, in sidebar order. Kept out of Vue reactivity. */
  readonly nodes: readonly TreeNode[];
  /** Number of leading nodes paged in through "load more". */
  readonly shown: number;
  /** Databases shown beyond `shown`: pinned ones and current search hits. */
  readonly revealed: ReadonlySet<string>;
}

/** Returns null when the whole list fits in one page; a refresh keeps how far the user paged. */
export function createPagedDatabaseList(nodes: readonly TreeNode[], pageSize: number, previousShown = 0): PagedDatabaseList | null {
  if (nodes.length <= pageSize) return null;
  return { nodes, shown: Math.min(nodes.length, Math.max(pageSize, previousShown)), revealed: new Set() };
}

export function projectPagedDatabaseNodes(list: PagedDatabaseList): { nodes: TreeNode[]; hasMore: boolean } {
  const nodes = list.nodes.slice(0, list.shown);
  if (list.revealed.size) {
    for (let index = list.shown; index < list.nodes.length; index++) {
      if (list.revealed.has(databaseKey(list.nodes[index]))) nodes.push(list.nodes[index]);
    }
  }
  return { nodes, hasMore: list.shown < list.nodes.length };
}

export function showMorePagedDatabases(list: PagedDatabaseList, pageSize: number): PagedDatabaseList {
  const shown = Math.min(list.nodes.length, list.shown + pageSize);
  if (!list.revealed.size) return { ...list, shown };
  // Revealed databases now inside the page are shown by position.
  const revealed = new Set(list.revealed);
  for (let index = list.shown; index < shown; index++) revealed.delete(databaseKey(list.nodes[index]));
  return { ...list, shown, revealed };
}

/**
 * Recomputes the databases shown past the page: every kept one (pinned, default,
 * opened, located, created or placed in a sidebar folder, so a search or a
 * refresh never hides them) plus at most `searchLimit` search hits. Returns
 * `list` itself when nothing changed.
 */
export function revealPagedDatabases(list: PagedDatabaseList, keep: (node: TreeNode) => boolean, matches: ((label: string) => boolean) | null, searchLimit: number): PagedDatabaseList {
  const revealed = new Set<string>();
  let hits = 0;
  for (let index = list.shown; index < list.nodes.length; index++) {
    const node = list.nodes[index];
    const name = databaseKey(node);
    if (keep(node)) {
      revealed.add(name);
    } else if (matches && hits < searchLimit && matches(node.label)) {
      revealed.add(name);
      hits++;
    }
  }
  if (revealed.size === list.revealed.size && [...revealed].every((name) => list.revealed.has(name))) return list;
  return { ...list, revealed };
}

function databaseKey(node: TreeNode): string {
  return node.database ?? node.label;
}
