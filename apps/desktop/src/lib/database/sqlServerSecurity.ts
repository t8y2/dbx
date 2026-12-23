import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { SqlServerSecurityItem, SqlServerSecurityKind, SqlServerSecurityListing } from "@/types/sqlServerSecurity";
import { sqlServerUsesLegacyCompatibility } from "@/lib/connection/sqlServerLegacyCompatibility";

const SERVER_KINDS: readonly SqlServerSecurityKind[] = ["logins", "server_roles", "credentials"];
const DATABASE_KINDS: readonly SqlServerSecurityKind[] = ["users", "database_roles", "application_roles", "schemas"];

export function sqlServerSecurityKindLabel(kind: SqlServerSecurityKind): string {
  return `sqlServerSecurity.kinds.${kind}`;
}

/** The legacy driver exposes no security metadata, and simple mode keeps its flat layout. */
export function supportsSqlServerSecurityTree(config: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined, objectDisplay: "simple" | "grouped"): boolean {
  return config?.db_type === "sqlserver" && !sqlServerUsesLegacyCompatibility(config) && objectDisplay !== "simple";
}

export function buildSqlServerSecurityGroups(folder: Pick<TreeNode, "id" | "connectionId" | "database">): TreeNode[] {
  const kinds = folder.database === undefined ? SERVER_KINDS : DATABASE_KINDS;
  return kinds.map((kind) => ({
    id: `${folder.id}:${kind}`,
    label: sqlServerSecurityKindLabel(kind),
    type: "sqlserver-security-group" as const,
    sqlServerSecurityKind: kind,
    connectionId: folder.connectionId,
    ...(folder.database === undefined ? {} : { database: folder.database }),
    isExpanded: false,
    children: [],
  }));
}

/**
 * Builds the folder below a connection (no database) or below one database.
 * Loaded groups of the previous folder are kept: rebuilding them empty while
 * their "loaded" markers survive would show them as empty.
 */
export function buildSqlServerSecurityFolder(connectionId: string, database: string | undefined, siblings?: readonly TreeNode[]): TreeNode {
  const id = database === undefined ? `${connectionId}:__sqlserver_security` : `${connectionId}:${database}:__sqlserver_security`;
  const existing = siblings?.find((node) => node.type === "sqlserver-security" && node.id === id);
  const folder: TreeNode = {
    id,
    label: "sqlServerSecurity.title",
    type: "sqlserver-security",
    connectionId,
    ...(database === undefined ? {} : { database }),
    isExpanded: existing?.isExpanded ?? false,
  };
  folder.children = existing?.children?.length ? existing.children : buildSqlServerSecurityGroups(folder);
  return folder;
}

/** Principal names must not reach the persisted tree cache; folders are rebuilt after every load. */
export function stripSqlServerSecurityNodes(nodes: TreeNode[]): TreeNode[] {
  let changed = false;
  const kept = nodes.flatMap((node) => {
    if (node.type === "sqlserver-security") {
      changed = true;
      return [];
    }
    if (node.type !== "database" || !node.children) return [node];
    const children = stripSqlServerSecurityNodes(node.children);
    if (children === node.children) return [node];
    changed = true;
    return [{ ...node, children }];
  });
  return changed ? kept : nodes;
}

function itemComment(item: SqlServerSecurityItem): string | null {
  return [item.type_desc, item.detail, item.disabled ? "DISABLED" : null].filter(Boolean).join(" · ") || null;
}

export function buildSqlServerSecurityItems(group: TreeNode, listing: SqlServerSecurityListing): TreeNode[] {
  const common = {
    connectionId: group.connectionId,
    ...(group.database === undefined ? {} : { database: group.database }),
    sqlServerSecurityKind: group.sqlServerSecurityKind,
  };
  const notice = listing.unavailable ?? (listing.limited ? "limited" : null);
  const notices: TreeNode[] = notice ? [{ ...common, id: `${group.id}:__notice`, label: `sqlServerSecurity.notices.${notice}`, type: "sqlserver-security-notice" }] : [];
  return [
    ...notices,
    ...listing.items.map((item) => ({
      ...common,
      // Prefixed so that a principal called "__notice" keeps its own id.
      id: `${group.id}:item:${encodeURIComponent(item.name)}`,
      label: item.name,
      type: "sqlserver-security-item" as const,
      comment: itemComment(item),
      ...(item.built_in ? { sqlServerSecurityBuiltIn: true } : {}),
    })),
  ];
}
