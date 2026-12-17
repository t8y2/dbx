import type { QueryResult } from "@/types/database";

export const SQL_SERVER_REPLICA_HEALTH_LIMIT = 5000;

// Older servers also filter cluster database names by database visibility.
const capabilitySql = `SELECT
  CONVERT(int, SERVERPROPERTY('IsHadrEnabled')) AS hadr_enabled,
  CASE WHEN server_version.major_version >= 16
    THEN HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER PERFORMANCE STATE')
    ELSE HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE') END AS can_view_state,
  CASE
    WHEN server_version.major_version >= 16
      THEN HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY PERFORMANCE DEFINITION')
    WHEN HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DEFINITION') = 1
      AND (
        HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DATABASE') = 1
        OR HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY DATABASE') = 1
        OR HAS_PERMS_BY_NAME('master', 'DATABASE', 'CREATE DATABASE') = 1
      )
      THEN 1
    ELSE 0
  END AS can_view_metadata
FROM (VALUES (CONVERT(int, SERVERPROPERTY('ProductMajorVersion')))) AS server_version(major_version)`;

const healthSql = `SELECT
  ag.name AS group_name,
  ags.primary_replica AS primary_replica,
  ar.replica_server_name AS replica_name,
  ars.role_desc AS replica_role,
  ars.connected_state_desc AS connected_state,
  local_state.role_desc AS local_role,
  COALESCE(adc.database_name, CASE WHEN drs.is_local = 1 THEN DB_NAME(drs.database_id) END) AS database_name,
  drs.synchronization_state_desc AS synchronization_state,
  drs.synchronization_health_desc AS synchronization_health,
  CONVERT(varchar(20), drs.log_send_queue_size) AS log_send_kib,
  CONVERT(varchar(20), drs.redo_queue_size) AS redo_kib
FROM sys.dm_hadr_availability_replica_states AS ars
JOIN sys.availability_groups AS ag ON ag.group_id = ars.group_id
JOIN sys.availability_replicas AS ar ON ar.replica_id = ars.replica_id AND ar.group_id = ars.group_id
LEFT JOIN sys.dm_hadr_availability_replica_states AS local_state ON local_state.group_id = ars.group_id AND local_state.is_local = 1
LEFT JOIN sys.dm_hadr_availability_group_states AS ags ON ags.group_id = ars.group_id
LEFT JOIN sys.dm_hadr_database_replica_states AS drs ON drs.replica_id = ars.replica_id AND drs.group_id = ars.group_id
LEFT JOIN sys.availability_databases_cluster AS adc ON adc.group_database_id = drs.group_database_id AND adc.group_id = drs.group_id
ORDER BY ag.name, ar.replica_server_name, database_name`;

type Query = (sql: string, maxRows: number) => Promise<Pick<QueryResult, "columns" | "rows">>;

export type SqlServerReplicaHealth =
  | { status: "unsupported" | "permission" | "empty" }
  | { status: "ready"; partial: boolean; limited: boolean; rows: Array<{ group: string; primary: string; replica: string; role: string; connected: string; database: string; synchronization: string; health: string; sendQueue: string; redoQueue: string }> };

function getCell(result: Pick<QueryResult, "columns" | "rows">) {
  const columns = new Map(result.columns.map((name, index) => [name.toLowerCase(), index]));
  return (row: QueryResult["rows"][number], name: string) => row[columns.get(name) ?? -1];
}

export async function loadSqlServerReplicaHealth(query: Query): Promise<SqlServerReplicaHealth> {
  const capability = await query(capabilitySql, 1);
  const capabilityRow = capability.rows[0];
  const capabilityCell = getCell(capability);
  if (!capabilityRow || Number(capabilityCell(capabilityRow, "hadr_enabled")) !== 1) return { status: "unsupported" };
  if (Number(capabilityCell(capabilityRow, "can_view_state")) !== 1 || Number(capabilityCell(capabilityRow, "can_view_metadata")) !== 1) return { status: "permission" };

  const result = await query(healthSql, SQL_SERVER_REPLICA_HEALTH_LIMIT + 1);
  if (!result.rows.length) return { status: "empty" };
  const cell = getCell(result);
  const partial = result.rows.some((row) => cell(row, "local_role") !== "PRIMARY");
  const rows = result.rows.slice(0, SQL_SERVER_REPLICA_HEALTH_LIMIT).map((row) => {
    const value = (name: string) => String(cell(row, name) ?? "");
    return {
      group: value("group_name"),
      primary: value("primary_replica"),
      replica: value("replica_name"),
      role: value("replica_role"),
      connected: value("connected_state"),
      database: value("database_name"),
      synchronization: value("synchronization_state"),
      health: value("synchronization_health"),
      sendQueue: value("log_send_kib"),
      redoQueue: value("redo_kib"),
    };
  });
  return { status: "ready", partial, limited: result.rows.length > SQL_SERVER_REPLICA_HEALTH_LIMIT, rows };
}
