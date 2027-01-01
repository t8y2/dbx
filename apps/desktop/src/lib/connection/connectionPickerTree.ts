import { matchPlainSidebarLabel } from "@/lib/sidebar/sidebarSearch";
import type { ConnectionGroup, SidebarLayout, SidebarOrderEntry } from "@/types/database";
import { normalizeConnectionGroupColor, normalizeConnectionGroupIcon } from "@/lib/sidebar/connectionGroupMeta";

export interface ConnectionPickerConnection {
  id: string;
  name: string;
}

export interface ConnectionPickerRow {
  /** Stable key for list rendering. */
  key: string;
  kind: "group" | "connection";
  id: string;
  label: string;
  /** Nesting depth used for indentation; top-level entries are 0. */
  depth: number;
  /** Only meaningful for group rows: whether the group is currently collapsed. */
  collapsed: boolean;
  /** Optional normalized custom color for group rows. */
  color?: string;
  /** Optional normalized custom icon preset key for group rows. */
  icon?: string;
}

function groupRow(group: ConnectionGroup, depth: number, collapsed: boolean): ConnectionPickerRow {
  const groupColor = normalizeConnectionGroupColor(group.color);
  const groupIcon = normalizeConnectionGroupIcon(group.icon);
  return {
    key: `group:${group.id}`,
    kind: "group",
    id: group.id,
    label: group.name,
    depth,
    collapsed,
    ...(groupColor ? { color: groupColor } : {}),
    ...(groupIcon ? { icon: groupIcon } : {}),
  };
}

function groupEntryChildren(entry: Extract<SidebarOrderEntry, { type: "group" }>): SidebarOrderEntry[] {
  return entry.children ?? entry.connectionIds?.map((id) => ({ type: "connection" as const, id })) ?? [];
}

function collectLayoutConnectionIds(entries: SidebarOrderEntry[], into: Set<string>) {
  for (const entry of entries) {
    if (entry.type === "connection") {
      into.add(entry.id);
    } else {
      collectLayoutConnectionIds(groupEntryChildren(entry), into);
    }
  }
}

interface PickerSearchResult {
  nameScore: number;
  groupScore: number;
  rows: ConnectionPickerRow[];
}

/**
 * Flattens the sidebar layout into renderable rows for the toolbar connection
 * picker. Groups are shown as non-selectable rows that mirror the sidebar tree;
 * connections missing from the layout are appended at the top level so they
 * stay reachable. With a search query the tree is fully expanded and only
 * connections matching by name or group path (plus their ancestor groups) are
 * kept.
 */
export function buildConnectionPickerRows(layout: SidebarLayout, connections: readonly ConnectionPickerConnection[], collapsedGroupIds: ReadonlySet<string>, searchQuery: string): ConnectionPickerRow[] {
  const connectionById = new Map(connections.map((connection) => [connection.id, connection]));
  const groupById = new Map(layout.groups.map((group) => [group.id, group]));
  const query = searchQuery.trim();
  const layoutConnectionIds = new Set<string>();
  collectLayoutConnectionIds(layout.order, layoutConnectionIds);
  const roots = [...layout.order];
  for (const connection of connections) {
    if (!layoutConnectionIds.has(connection.id)) roots.push({ type: "connection", id: connection.id });
  }

  if (query) {
    const score = (label: string) => matchPlainSidebarLabel(label, query)?.score ?? 0;
    const visitSearch = (entries: SidebarOrderEntry[], depth: number, parentPath: string, ancestorMatched: boolean): PickerSearchResult[] => {
      const results: PickerSearchResult[] = [];
      for (const entry of entries) {
        if (entry.type === "connection") {
          const connection = connectionById.get(entry.id);
          if (!connection) continue;
          const label = connection.name || connection.id;
          const nameScore = score(label);
          if (nameScore || ancestorMatched) {
            results.push({ nameScore, groupScore: 0, rows: [{ key: `connection:${connection.id}`, kind: "connection", id: connection.id, label, depth, collapsed: false }] });
          }
          continue;
        }
        const group = groupById.get(entry.id);
        if (!group) continue;
        const path = parentPath ? `${parentPath} / ${group.name}` : group.name;
        const groupScore = score(group.name) || (parentPath && !ancestorMatched ? score(path) : 0);
        const children = visitSearch(groupEntryChildren(entry), depth + 1, path, ancestorMatched || groupScore > 0);
        if (!children.length) continue;
        const row = groupRow(group, depth, false);
        const best = children[0]!;
        results.push({ nameScore: best.nameScore, groupScore: Math.max(groupScore, best.groupScore), rows: [row, ...children.flatMap((child) => child.rows)] });
      }
      // Keep each subtree together and prefer selectable names over group-only hits.
      return results.sort((a, b) => b.nameScore - a.nameScore || b.groupScore - a.groupScore);
    };
    return visitSearch(roots, 0, "", false).flatMap((result) => result.rows);
  }

  const rows: ConnectionPickerRow[] = [];
  const subtreeHasConnection = (entries: SidebarOrderEntry[]): boolean => {
    for (const entry of entries) {
      if (entry.type === "connection") {
        if (connectionById.has(entry.id)) return true;
        continue;
      }
      if (!groupById.has(entry.id)) continue;
      if (subtreeHasConnection(groupEntryChildren(entry))) return true;
    }
    return false;
  };
  const visitTree = (entries: SidebarOrderEntry[], depth: number) => {
    for (const entry of entries) {
      if (entry.type === "connection") {
        const connection = connectionById.get(entry.id);
        if (!connection) continue;
        rows.push({ key: `connection:${connection.id}`, kind: "connection", id: connection.id, label: connection.name || connection.id, depth, collapsed: false });
        continue;
      }
      const group = groupById.get(entry.id);
      if (!group) continue;
      // Skip groups that hold none of the picker's connections (e.g. when the
      // caller passes a filtered list such as transfer-capable connections).
      if (!subtreeHasConnection(groupEntryChildren(entry))) continue;
      const collapsed = collapsedGroupIds.has(group.id);
      rows.push(groupRow(group, depth, collapsed));
      if (!collapsed) visitTree(groupEntryChildren(entry), depth + 1);
    }
  };
  visitTree(roots, 0);
  return rows;
}

/** Selectable rows in display order, used for keyboard navigation. */
export function connectionPickerSelectableRows(rows: readonly ConnectionPickerRow[]): ConnectionPickerRow[] {
  return rows.filter((row) => row.kind === "connection");
}
