import type { ConnectionConfig, QueryTab } from "@/types/database";

export type TabGroupingMode = "none" | "database-type" | "database" | "connection" | "sidebar";

export function isConnectionlessPluginTab(tab: QueryTab): boolean {
  return (tab.mode === "plugin-workbench" || tab.mode === "plugin-filesystem") && !tab.connectionId;
}

export function databaseTabGroupKey(tab: QueryTab, connection?: ConnectionConfig): string {
  const database = tab.database || "";
  if (connection?.db_type === "redis") {
    return JSON.stringify([tab.connectionId, tab.catalog || "", "redis"]);
  }
  // A connection-level tab has no database scope, so its catalog cannot split the group.
  return JSON.stringify([tab.connectionId, database ? tab.catalog || "" : "", database]);
}

export function tabGroupKeyFor(tab: QueryTab, connection: ConnectionConfig | undefined, mode: TabGroupingMode): string {
  // Standalone plugin pages must not share the unbound SQL tabs' empty key.
  if (isConnectionlessPluginTab(tab)) return "connectionless:plugin";
  if (mode === "sidebar" || mode === "connection") return tab.connectionId;
  if (mode === "database") return databaseTabGroupKey(tab, connection);
  return connection?.driver_profile || connection?.db_type || tab.connectionId || "unknown";
}
