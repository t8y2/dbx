import type { ConnectionConfig, DatabaseStorageInfo, ObjectStatistics, TreeNode } from "@/types/database";
import { databaseVGroupMembers } from "@/lib/table/tableVGroup";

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

type TableStatistics = Pick<TreeNode, "sizeBytes" | "estimatedRows">;

export function indexSidebarTableStorage(scope: SidebarTableStorageScope, statistics: readonly ObjectStatistics[]): Map<string, TableStatistics> {
  return new Map(statistics.filter((item) => !scope.schema || !item.schema || item.schema === scope.schema).map((item) => [item.name, { sizeBytes: item.total_bytes ?? null, estimatedRows: item.estimated_rows ?? null }] as const));
}

export function applySidebarTableStorage(nodes: readonly TreeNode[] | undefined, scope: SidebarTableStorageScope, statistics: readonly ObjectStatistics[] | Map<string, TableStatistics>): boolean {
  if (!nodes?.length) return false;
  const statsByName = statistics instanceof Map ? statistics : indexSidebarTableStorage(scope, statistics);
  if (!statsByName.size) return false;
  let changed = false;
  const visit = (items: readonly TreeNode[]) => {
    for (const node of items) {
      if ((node.type === "table" || node.type === "materialized_view") && !node.catalog && node.connectionId === scope.connectionId && node.database === scope.database && (node.schema || "") === scope.schema) {
        const stats = statsByName.get(node.label);
        if (stats && (node.sizeBytes !== stats.sizeBytes || node.estimatedRows !== stats.estimatedRows)) {
          node.sizeBytes = stats.sizeBytes;
          node.estimatedRows = stats.estimatedRows;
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

export function formatSidebarTableStatistics(stats: TableStatistics | undefined, formatRows: (count: number) => string): string {
  const size = formatSidebarObjectStorage(stats?.sizeBytes);
  const count = stats?.estimatedRows;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return size;
  const rows = `≈${formatRows(count)}`;
  return size ? `${rows} · ${size}` : rows;
}
