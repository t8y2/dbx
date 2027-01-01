import type { ConnectionConfig, DatabaseType, QueryTab } from "@/types/database";

export function isNativeMysqlTableConnection(config: ConnectionConfig | undefined, effectiveType: DatabaseType | undefined): boolean {
  return config?.db_type === "mysql" && effectiveType === "mysql" && (!config.driver_profile || config.driver_profile === "mysql") && !config.transport_layers?.some((layer) => layer.type === "http_tunnel");
}

// Recheck this at dispatch in case session state changed while building SQL.
export function canUseSharedMysqlPool(config: ConnectionConfig | undefined, effectiveType: DatabaseType | undefined, tab: QueryTab | undefined): boolean {
  return isNativeMysqlTableConnection(config, effectiveType) && tab?.mode === "data" && tab.autoCommit !== false && !tab.autoCommitOpenTransaction && !tab.txnSessionId;
}

// Only the generated, unfiltered first page is session-independent. User SQL
// (including saved predicates) can depend on variables or an open transaction.
export function canShareMysqlTableRead(config: ConnectionConfig | undefined, effectiveType: DatabaseType | undefined, tab: QueryTab | undefined, tableType: string, sortMode: string, where?: string, orderBy?: string): boolean {
  return canUseSharedMysqlPool(config, effectiveType, tab) && tableType === "TABLE" && sortMode === "none" && !where && !orderBy;
}
