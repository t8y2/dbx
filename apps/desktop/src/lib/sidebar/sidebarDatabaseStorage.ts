import type { ConnectionConfig, DatabaseStorageInfo, ObjectStatistics, TreeNode } from "@/types/database";
import { databaseVGroupMembers } from "@/lib/table/tableVGroup";

export const SIDEBAR_TABLE_STORAGE_CACHE_MAX_ENTRIES = 64;

const sidebarTableStorageTypes = new Set<ConnectionConfig["db_type"]>(["mysql", "postgres", "sqlserver", "oracle", "clickhouse", "dameng", "gaussdb", "kingbase", "gbase", "doris", "starrocks"]);

export function supportsSidebarDatabaseStorage(connection: ConnectionConfig | undefined): boolean {
  return connection?.db_type === "postgres" && connection.driver_profile !== "cockroachdb";
}

export function supportsSidebarTableStorage(connection: ConnectionConfig | undefined): boolean {
  if (!connection || !sidebarTableStorageTypes.has(connection.db_type)) return false;
  return connection.db_type !== "postgres" || connection.driver_profile !== "cockroachdb";
}

export function sidebarDatabaseNames(nodes: readonly TreeNode[] | undefined): string[] {
  if (!nodes) return [];
  return databaseVGroupMembers(nodes).flatMap((node) => (node.type === "database" && !node.catalog && node.database ? [node.database] : []));
}

export function applySidebarDatabaseStorage(nodes: readonly TreeNode[] | undefined, storage: readonly DatabaseStorageInfo[]): boolean {
  if (!nodes?.length || !storage.length) return false;
  const byName = new Map(storage.map((item) => [item.name, item.size_bytes] as const));
  let changed = false;
  for (const node of databaseVGroupMembers(nodes)) {
    if (node.type !== "database" || node.catalog || !node.database || !byName.has(node.database)) continue;
    const sizeBytes = byName.get(node.database) ?? null;
    if (node.sizeBytes === sizeBytes) continue;
    node.sizeBytes = sizeBytes;
    changed = true;
  }
  return changed;
}

export interface SidebarTableStorageScope {
  connectionId: string;
  database: string;
  schema: string;
}

export function sidebarTableStorageScopeForNode(node: TreeNode): SidebarTableStorageScope | undefined {
  // Doris / StarRocks multi-catalog: the statistics RPC carries no catalog, so
  // a request can only address the connection's default (internal) catalog.
  // External-catalog tables are skipped instead of being filled from a
  // same-named database in another catalog (#14758).
  if ((node.type !== "table" && node.type !== "materialized_view") || node.catalog || !node.connectionId || !node.database) return;
  return { connectionId: node.connectionId, database: node.database, schema: node.schema || "" };
}

export function sidebarTableStorageScopes(nodes: readonly TreeNode[]): SidebarTableStorageScope[] {
  const scopes = new Map<string, SidebarTableStorageScope>();
  for (const node of nodes) {
    const scope = sidebarTableStorageScopeForNode(node);
    if (scope) scopes.set(`${scope.connectionId}\0${scope.database}\0${scope.schema}`, scope);
  }
  return [...scopes.values()];
}

export function indexSidebarTableStorage(scope: SidebarTableStorageScope, statistics: readonly ObjectStatistics[]): Map<string, number | null> {
  return new Map(statistics.filter((item) => !scope.schema || !item.schema || item.schema === scope.schema).map((item) => [item.name, item.total_bytes ?? null] as const));
}

// Table names must retain their case. Duplicate keys can occur when the driver
// lists several owners in a database-wide response. Never guess the owner.
export function indexSidebarTableEstimates(scope: SidebarTableStorageScope, statistics: readonly ObjectStatistics[], databaseType?: ConnectionConfig["db_type"]): Map<string, number | undefined> {
  const estimates = new Map<string, number | undefined>();
  const schema = scope.schema || (databaseType === "postgres" || databaseType === "gaussdb" ? "public" : scope.database);
  for (const item of statistics) {
    if (item.schema && item.schema !== schema) continue;
    const count = item.estimated_rows;
    estimates.set(item.name, !estimates.has(item.name) && typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined);
  }
  return estimates;
}

const compactEstimate = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function formatSidebarTableEstimate(value: number | null | undefined): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? `≈${compactEstimate.format(value)}` : "";
}

export function applySidebarTableStorage(nodes: readonly TreeNode[] | undefined, scope: SidebarTableStorageScope, statistics: readonly ObjectStatistics[] | Map<string, number | null>): boolean {
  if (!nodes?.length) return false;
  const sizeByName = statistics instanceof Map ? statistics : indexSidebarTableStorage(scope, statistics);
  if (!sizeByName.size) return false;
  let changed = false;
  const visit = (items: readonly TreeNode[]) => {
    for (const node of items) {
      if ((node.type === "table" || node.type === "materialized_view") && !node.catalog && node.connectionId === scope.connectionId && node.database === scope.database && (node.schema || "") === scope.schema && sizeByName.has(node.label)) {
        const sizeBytes = sizeByName.get(node.label) ?? null;
        if (node.sizeBytes !== sizeBytes) {
          node.sizeBytes = sizeBytes;
          changed = true;
        }
      }
      if (node.children?.length) visit(node.children);
      if (node.hiddenChildren?.length) visit(node.hiddenChildren);
    }
  };
  visit(nodes);
  return changed;
}

export function formatSidebarObjectStorage(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  const fractionDigits = unitIndex === 0 || size >= 100 ? 0 : size >= 10 ? 1 : 2;
  const rounded = size.toFixed(fractionDigits);
  const displaySize = rounded.includes(".") ? rounded.replace(/0+$/, "").replace(/\.$/, "") : rounded;
  return `${displaySize} ${units[unitIndex]}`;
}
