import type { ConnectionConfig, DatabaseType, QueryTab } from "@/types/database";

export function isNativeMysqlTableConnection(config: ConnectionConfig | undefined, effectiveType: DatabaseType | undefined): boolean {
  return config?.db_type === "mysql" && effectiveType === "mysql" && (!config.driver_profile || config.driver_profile === "mysql") && !config.transport_layers?.some((layer) => layer.type === "http_tunnel");
}

// Recheck this at dispatch in case session state changed while building SQL.
export function canUseSharedMysqlPool(config: ConnectionConfig | undefined, effectiveType: DatabaseType | undefined, tab: QueryTab | undefined): boolean {
  return isNativeMysqlTableConnection(config, effectiveType) && tab?.mode === "data" && tab.autoCommit !== false && !tab.autoCommitOpenTransaction && !tab.txnSessionId;
}

// The sidebar passes on information_schema's spelling, `BASE TABLE`; other
// openers use `TABLE`.
export function isMysqlBaseTableType(tableType: string): boolean {
  return /^(?:BASE )?TABLE$/i.test(tableType.trim());
}

// Only the generated, unfiltered first page is session-independent. User SQL
// (including saved predicates) can depend on variables or an open transaction.
export function canShareMysqlTableRead(config: ConnectionConfig | undefined, effectiveType: DatabaseType | undefined, tab: QueryTab | undefined, tableType: string, sortMode: string, where?: string, orderBy?: string): boolean {
  return canUseSharedMysqlPool(config, effectiveType, tab) && isMysqlBaseTableType(tableType) && sortMode === "none" && !where && !orderBy;
}
