//! What the dashboard of a server and the list of its sessions show, and ending a session.
//!
//! It follows `postgresServerStatus.ts` and `postgresProcessList.ts` for PostgreSQL, openGauss
//! and KingbaseES, and `mysqlServerStatus.ts` and `mysqlProcessList.ts` for MySQL. Change both
//! sides together.

use std::collections::HashMap;

use dbx_core::models::connection::ConnectionConfig;
use dbx_core::types::QueryResult;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::{Session, Target};
use crate::tree::database_type;

/// One scan of each view, because it runs every few seconds. It leaves out itself, and
/// sessions the user may not look into. A standby has no current WAL position.
const STATUS: &str = "WITH db_stats AS (
  SELECT coalesce(sum(xact_commit),0) AS xact_commit, coalesce(sum(xact_rollback),0) AS xact_rollback,
    coalesce(sum(blks_hit),0) AS blks_hit, coalesce(sum(blks_read),0) AS blks_read,
    coalesce(sum(tup_returned),0) AS tup_returned, coalesce(sum(tup_fetched),0) AS tup_fetched,
    coalesce(sum(tup_inserted),0) AS tup_inserted, coalesce(sum(tup_updated),0) AS tup_updated,
    coalesce(sum(tup_deleted),0) AS tup_deleted, coalesce(sum(deadlocks),0) AS deadlocks,
    coalesce(sum(temp_files),0) AS temp_files
  FROM pg_stat_database
), activity_stats AS (
  SELECT coalesce(sum(CASE WHEN state IS NOT NULL THEN 1 ELSE 0 END),0) AS connections,
    coalesce(sum(CASE WHEN state = 'active' THEN 1 ELSE 0 END),0) AS active_connections,
    coalesce(sum(CASE WHEN state = 'idle' THEN 1 ELSE 0 END),0) AS idle_connections
  FROM pg_stat_activity
  WHERE pid <> pg_backend_pid()
)
SELECT db_stats.*, activity_stats.*,
  coalesce(CASE WHEN pg_is_in_recovery() THEN pg_wal_lsn_diff(pg_last_wal_replay_lsn(), '0/0')
    ELSE pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0') END, 0) AS wal_bytes,
  floor(extract(epoch FROM (now() - pg_postmaster_start_time())))::bigint AS uptime_seconds,
  current_setting('max_connections')::bigint AS max_connections
FROM db_stats, activity_stats";

const SESSIONS: &str = "SELECT pid, coalesce(usename, '') AS \"user\", datname, \
     coalesce(host(client_addr), client_hostname, 'local'), nullif(application_name, ''), state,
  nullif(coalesce(nullif(wait_event_type, '') || ':' || wait_event, wait_event_type, ''), ''),
  floor(extract(epoch FROM (now() - coalesce(query_start, xact_start, backend_start))))::bigint AS time,
  nullif(query, ''), pid = pg_backend_pid()
FROM pg_stat_activity
ORDER BY time DESC NULLS LAST";

/// openGauss has the names PostgreSQL had before 10, and no detail of what a session waits
/// for. Where it is a standby, the replayed position is a record, or on some builds a text.
const OPENGAUSS_STATUS: &str = "WITH db_stats AS (
  SELECT coalesce(sum(xact_commit),0) AS xact_commit, coalesce(sum(xact_rollback),0) AS xact_rollback,
    coalesce(sum(blks_hit),0) AS blks_hit, coalesce(sum(blks_read),0) AS blks_read,
    coalesce(sum(tup_returned),0) AS tup_returned, coalesce(sum(tup_fetched),0) AS tup_fetched,
    coalesce(sum(tup_inserted),0) AS tup_inserted, coalesce(sum(tup_updated),0) AS tup_updated,
    coalesce(sum(tup_deleted),0) AS tup_deleted, coalesce(sum(deadlocks),0) AS deadlocks,
    coalesce(sum(temp_files),0) AS temp_files
  FROM pg_catalog.pg_stat_database
), activity_stats AS (
  SELECT coalesce(sum(CASE WHEN state IS NOT NULL THEN 1 ELSE 0 END),0) AS connections,
    coalesce(sum(CASE WHEN state = 'active' THEN 1 ELSE 0 END),0) AS active_connections,
    coalesce(sum(CASE WHEN state = 'idle' THEN 1 ELSE 0 END),0) AS idle_connections
  FROM pg_catalog.pg_stat_activity
  WHERE pid <> pg_backend_pid()
)
SELECT db_stats.*, activity_stats.*,
  coalesce(CASE WHEN pg_is_in_recovery()
    THEN pg_xlog_location_diff(CAST((pg_last_xlog_replay_location()).lsn AS text), CAST('0/0' AS text))
    ELSE pg_xlog_location_diff(CAST(pg_current_xlog_location() AS text), CAST('0/0' AS text))
  END, 0) AS wal_bytes,
  CAST(floor(extract(epoch FROM (CURRENT_TIMESTAMP - pg_postmaster_start_time()))) AS BIGINT) AS uptime_seconds,
  CAST(current_setting('max_connections') AS BIGINT) AS max_connections
FROM db_stats CROSS JOIN activity_stats";

const OPENGAUSS_SESSIONS: &str = "SELECT pid, coalesce(usename, '') AS \"user\", datname,
  coalesce(host(client_addr), client_hostname, 'local'), application_name, state,
  CASE WHEN waiting THEN 'Lock' END,
  CAST(floor(extract(epoch FROM (CURRENT_TIMESTAMP - coalesce(query_start, xact_start, backend_start)))) AS BIGINT) AS time,
  query, pid = pg_backend_pid()
FROM pg_catalog.pg_stat_activity
ORDER BY time DESC NULLS LAST";

/// KingbaseES has its views and functions under `sys`, and under `pg` in some modes. Epochs are
/// subtracted as numbers, because MySQL mode types the times differently.
const KINGBASE_STATUS: &str = "WITH db_stats AS (
  SELECT coalesce(sum(xact_commit),0) AS xact_commit, coalesce(sum(xact_rollback),0) AS xact_rollback,
    coalesce(sum(blks_hit),0) AS blks_hit, coalesce(sum(blks_read),0) AS blks_read,
    coalesce(sum(tup_returned),0) AS tup_returned, coalesce(sum(tup_fetched),0) AS tup_fetched,
    coalesce(sum(tup_inserted),0) AS tup_inserted, coalesce(sum(tup_updated),0) AS tup_updated,
    coalesce(sum(tup_deleted),0) AS tup_deleted, coalesce(sum(deadlocks),0) AS deadlocks,
    coalesce(sum(temp_files),0) AS temp_files
  FROM sys_catalog.sys_stat_database
), activity_stats AS (
  SELECT coalesce(sum(CASE WHEN state IS NOT NULL THEN 1 ELSE 0 END),0) AS connections,
    coalesce(sum(CASE WHEN state = 'active' THEN 1 ELSE 0 END),0) AS active_connections,
    coalesce(sum(CASE WHEN state = 'idle' THEN 1 ELSE 0 END),0) AS idle_connections
  FROM sys_catalog.sys_stat_activity
  WHERE pid <> sys_backend_pid()
)
SELECT db_stats.*, activity_stats.*,
  coalesce(CASE WHEN sys_is_in_recovery() THEN sys_wal_lsn_diff(sys_last_wal_replay_lsn(), '0/0')
    ELSE sys_wal_lsn_diff(sys_current_wal_lsn(), '0/0') END, 0) AS wal_bytes,
  CAST(floor(extract(epoch FROM CAST(CURRENT_TIMESTAMP AS TIMESTAMP))
    - extract(epoch FROM CAST(sys_postmaster_start_time() AS TIMESTAMP))) AS BIGINT) AS uptime_seconds,
  CAST(current_setting('max_connections') AS BIGINT) AS max_connections
FROM db_stats CROSS JOIN activity_stats";

const KINGBASE_SESSIONS: &str = "SELECT pid, coalesce(usename, '') AS \"user\", datname,
  coalesce(CAST(client_addr AS VARCHAR), client_hostname, 'local'), application_name, state,
  coalesce(nullif(concat_ws(':', wait_event_type, wait_event), ''), ''),
  CAST(floor(extract(epoch FROM CAST(CURRENT_TIMESTAMP AS TIMESTAMP))
    - extract(epoch FROM CAST(coalesce(query_start, xact_start, backend_start) AS TIMESTAMP))) AS BIGINT) AS time,
  query, pid = sys_backend_pid()
FROM sys_catalog.sys_stat_activity
ORDER BY time DESC NULLS LAST";

/// The names under `pg` of what KingbaseES has under `sys`.
fn kingbase_pg(sql: &str) -> String {
    sql.replace("sys_", "pg_")
}

/// Whether KingbaseES lacks the `sys` name that was asked for.
fn lacks_sys(error: &str) -> bool {
    let error = error.to_lowercase();
    error.contains("sys_")
        && ["does not exist", "not found", "undefined", "42p01", "42883"].iter().any(|sign| error.contains(sign))
}

/// The servers these pages are for.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Postgres,
    OpenGauss,
    Kingbase,
    /// Also MariaDB, TiDB and OceanBase, which have the same commands.
    MySql,
}

impl Kind {
    fn of(config: &ConnectionConfig) -> Result<Self, String> {
        let profile = config.driver_profile.as_deref().unwrap_or_default().to_lowercase();
        match (database_type(config).as_str(), profile.as_str()) {
            ("postgres", _) => Ok(Self::Postgres),
            ("opengauss", _) | ("gaussdb", "opengauss") => Ok(Self::OpenGauss),
            ("kingbase", _) => Ok(Self::Kingbase),
            ("mysql", _) => Ok(Self::MySql),
            _ => Err("This server has no dashboard and no list of sessions.".into()),
        }
    }
}

#[derive(Serialize, Default)]
pub(crate) struct ServerStatus {
    /// The numbers by their names.
    counters: HashMap<String, f64>,
    /// Everything the server told, as it did. PostgreSQL has no such list.
    variables: Vec<(String, String)>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerVersion {
    product: &'static str,
    version: String,
    /// How many connections there can be, where the status does not tell.
    max_connections: f64,
}

/// A session of the server. What the server does not tell is empty.
#[derive(Serialize, Default)]
pub(crate) struct ServerSession {
    pid: i64,
    user: String,
    database: String,
    client: String,
    application: String,
    /// What the session does, such as `Query`, which only MySQL tells.
    command: String,
    state: String,
    wait: String,
    seconds: i64,
    query: String,
    /// The one that lists them.
    own: bool,
    /// It runs a statement now.
    active: bool,
    /// It waits for a lock.
    locked: bool,
}

#[derive(Deserialize)]
pub(crate) struct Stop {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    session: Ending,
}

#[derive(Deserialize, Clone, Copy)]
struct Ending {
    pid: i64,
    /// End the session and not only what it runs.
    terminate: bool,
}

/// The statement that ends what a session runs, or the session.
fn stop_statement(kind: Kind, session: Ending) -> Result<String, String> {
    if session.pid <= 0 {
        return Err(format!("Invalid backend pid: {}", session.pid));
    }
    if kind == Kind::MySql {
        return Ok(format!("KILL {}{}", if session.terminate { "" } else { "QUERY " }, session.pid));
    }
    let prefix = if kind == Kind::Kingbase { "sys" } else { "pg" };
    let function = if session.terminate { "terminate_backend" } else { "cancel_backend" };
    Ok(format!("SELECT {prefix}_{function}({})", session.pid))
}

fn number(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or_default(),
        Some(Value::String(text)) => text.parse().unwrap_or_default(),
        _ => 0.0,
    }
}

fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        None | Some(Value::Null | Value::Bool(_)) => String::new(),
        Some(other) => other.to_string(),
    }
}

/// Whether there is a statement in what PostgreSQL has for one.
fn is_told(query: &str) -> bool {
    !matches!(query.trim(), "" | "<insufficient privilege>")
}

/// Whether what a PostgreSQL session waits for is a lock. `LWLock` is none of the user's.
fn is_lock(wait: &str) -> bool {
    wait == "Lock" || wait.starts_with("Lock:")
}

/// The names and values of `SHOW GLOBAL STATUS` or `SHOW GLOBAL VARIABLES`.
fn variables(result: &QueryResult) -> Vec<(String, String)> {
    let mut all: Vec<_> = result.rows.iter().map(|row| (text(row.first()), text(row.get(1)))).collect();
    all.sort_by_key(|(name, _)| name.to_lowercase());
    all
}

/// Whether what a MySQL session does is waiting for a lock. InnoDB tells of waits for a row
/// elsewhere, so those are not among them.
fn waits_for_lock(state: &str) -> bool {
    let state = state.trim().to_lowercase();
    let lock = state.strip_prefix("waiting for ").and_then(|rest| rest.strip_suffix("lock"));
    lock.is_some_and(|before| !before.ends_with(|c: char| c.is_alphanumeric() || c == '_'))
        || state == "locked"
        || state == "user lock"
}

/// The rows of `SHOW FULL PROCESSLIST`. Servers have them in their own order, with more.
fn processes(result: &QueryResult, own: i64) -> Vec<ServerSession> {
    let column = |name: &str| result.columns.iter().position(|column| column.eq_ignore_ascii_case(name));
    let columns = ["Id", "User", "Host", "db", "Command", "Time", "State", "Info"].map(column);
    let session = |row: &Vec<Value>| {
        let value = |at: usize| columns[at].and_then(|column| row.get(column));
        let (pid, command, state, query) = (number(value(0)) as i64, text(value(4)), text(value(6)), text(value(7)));
        ServerSession {
            pid,
            user: text(value(1)),
            client: text(value(2)),
            database: text(value(3)),
            active: matches!(command.as_str(), "Query" | "Execute") && !query.trim().is_empty(),
            locked: waits_for_lock(&state),
            command,
            seconds: (number(value(5)) as i64).max(0),
            state,
            query,
            own: pid == own,
            ..Default::default()
        }
    };
    result.rows.iter().map(session).collect()
}

/// PostgreSQL 10 gave the functions for the WAL new names.
fn before_10(sql: &str) -> String {
    sql.replace("pg_current_wal_lsn", "pg_current_xlog_location")
        .replace("pg_last_wal_replay_lsn", "pg_last_xlog_replay_location")
        .replace("pg_wal_lsn_diff", "pg_xlog_location_diff")
}

/// PostgreSQL 9.6 tells what a session waits for, and before only that it does.
fn before_9_6(sql: &str) -> String {
    sql.replace(
        "nullif(coalesce(nullif(wait_event_type, '') || ':' || wait_event, wait_event_type, ''), '')",
        "CASE WHEN waiting THEN 'Lock' END",
    )
}

impl Session {
    fn server(&self, target: &Target) -> Result<(Target, Kind), String> {
        let kind = Kind::of(&self.connection(&target.connection_id)?)?;
        Ok((Target { connection_id: target.connection_id.clone(), database: String::new(), schema: None }, kind))
    }

    pub(crate) fn server_status(&self, target: Target) -> Result<ServerStatus, String> {
        let (target, kind) = self.server(&target)?;
        if kind == Kind::MySql {
            let variables = variables(&self.rows(target, "SHOW GLOBAL STATUS".into())?);
            let counter = |(name, value): &(String, String)| Some((name.clone(), value.parse().ok()?));
            return Ok(ServerStatus { counters: variables.iter().filter_map(counter).collect(), variables });
        }
        let result = match kind {
            Kind::OpenGauss => match self.rows(target.clone(), OPENGAUSS_STATUS.into()) {
                Err(error) if error.contains("lsn") || error.contains("42809") => {
                    let text = OPENGAUSS_STATUS
                        .replace("(pg_last_xlog_replay_location()).lsn", "pg_last_xlog_replay_location()");
                    self.rows(target, text)?
                }
                result => result?,
            },
            Kind::Kingbase => match self.rows(target.clone(), KINGBASE_STATUS.into()) {
                Err(error) if lacks_sys(&error) => self.rows(target, kingbase_pg(KINGBASE_STATUS))?,
                result => result?,
            },
            _ => match self.rows(target.clone(), STATUS.into()) {
                Err(error) if error.contains("does not exist") && error.contains("wal") => {
                    self.rows(target, before_10(STATUS))?
                }
                result => result?,
            },
        };
        let row = result.rows.first().ok_or("The server returned no status.")?;
        let counters = result.columns.iter().cloned().zip(row.iter().map(|value| number(Some(value)))).collect();
        Ok(ServerStatus { counters, variables: vec![] })
    }

    pub(crate) fn server_version(&self, target: Target) -> Result<ServerVersion, String> {
        let profile = self.connection(&target.connection_id)?.driver_profile.unwrap_or_default().to_lowercase();
        let (target, kind) = self.server(&target)?;
        if kind != Kind::MySql {
            let (product, sql) = match kind {
                Kind::OpenGauss => ("openGauss", "SELECT version()"),
                Kind::Kingbase => ("KingbaseES", "SELECT version()"),
                _ => ("PostgreSQL", "SELECT current_setting('server_version')"),
            };
            let rows = self.rows(target, sql.into())?;
            let version = text(rows.rows.first().and_then(|row| row.first()));
            return Ok(ServerVersion { product, version, max_connections: 0.0 });
        }
        let rows = self.rows(target, "SELECT @@GLOBAL.version, @@GLOBAL.max_connections".into())?;
        let row = rows.rows.first().ok_or("The server returned no version.")?;
        let version = text(row.first());
        let product = match profile.as_str() {
            "tidb" => "TiDB",
            "oceanbase" => "OceanBase",
            // A server of MariaDB says so, also when it was set up as MySQL.
            _ if profile == "mariadb" || version.contains("MariaDB") => "MariaDB",
            _ => "MySQL",
        };
        Ok(ServerVersion { product, version, max_connections: number(row.get(1)) })
    }

    pub(crate) fn server_sessions(&self, target: Target) -> Result<Vec<ServerSession>, String> {
        let (target, kind) = self.server(&target)?;
        if kind == Kind::MySql {
            return self.processes(target);
        }
        let result = match kind {
            Kind::OpenGauss => self.rows(target, OPENGAUSS_SESSIONS.into())?,
            Kind::Kingbase => match self.rows(target.clone(), KINGBASE_SESSIONS.into()) {
                Err(error) if lacks_sys(&error) => self.rows(target, kingbase_pg(KINGBASE_SESSIONS))?,
                result => result?,
            },
            _ => match self.rows(target.clone(), SESSIONS.into()) {
                Err(error) if error.contains("does not exist") && error.contains("wait_event") => {
                    self.rows(target, before_9_6(SESSIONS))?
                }
                result => result?,
            },
        };
        Ok(result
            .rows
            .iter()
            .map(|row| {
                let (state, wait, query) = (text(row.get(5)), text(row.get(6)), text(row.get(8)));
                ServerSession {
                    pid: number(row.first()) as i64,
                    user: text(row.get(1)),
                    database: text(row.get(2)),
                    client: text(row.get(3)),
                    application: text(row.get(4)),
                    active: state == "active" && is_told(&query),
                    locked: is_lock(&wait),
                    state,
                    wait,
                    seconds: (number(row.get(7)) as i64).max(0),
                    query,
                    own: matches!(row.get(9), Some(Value::Bool(true))) || text(row.get(9)) == "t",
                    ..Default::default()
                }
            })
            .collect())
    }

    fn processes(&self, target: Target) -> Result<Vec<ServerSession>, String> {
        let id = self.rows(target.clone(), "SELECT CONNECTION_ID()".into())?;
        let list = self.rows(target, "SHOW FULL PROCESSLIST".into())?;
        let own = number(id.rows.first().and_then(|row| row.first())) as i64;
        let mut sessions = processes(&list, own);
        // Another connection of the pool can have listed them than was asked for its number.
        let lists = |session: &ServerSession| session.query.trim().eq_ignore_ascii_case("SHOW FULL PROCESSLIST");
        let listing: Vec<usize> = (0..sessions.len()).filter(|i| lists(&sessions[*i])).collect();
        if let [only] = listing[..] {
            sessions.iter_mut().for_each(|session| session.own = false);
            sessions[only].own = true;
        }
        Ok(sessions)
    }

    pub(crate) fn stop_session_statement(&self, stop: Stop) -> Result<String, String> {
        stop_statement(self.server(&stop.target)?.1, stop.session)
    }

    /// End a session or what it runs. PostgreSQL also answers when it did not.
    pub(crate) fn stop_session(&self, stop: Stop) -> Result<(), String> {
        let (target, kind) = self.server(&stop.target)?;
        let statement = stop_statement(kind, stop.session)?;
        let (result, statement) = match self.rows(target.clone(), statement.clone()) {
            Err(error) if kind == Kind::Kingbase && lacks_sys(&error) => {
                let statement = kingbase_pg(&statement);
                (self.rows(target, statement.clone())?, statement)
            }
            result => (result?, statement),
        };
        if kind == Kind::MySql {
            return Ok(());
        }
        match result.rows.first().and_then(|row| row.first()) {
            Some(Value::Bool(true)) => Ok(()),
            Some(Value::String(done)) if done == "t" || done == "true" => Ok(()),
            _ => {
                let function = statement.trim_start_matches("SELECT ").split('(').next().unwrap_or_default();
                Err(match stop.session.terminate {
                    true => format!("{function} did not terminate the session"),
                    false => format!("{function} did not cancel a running query"),
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_backend_is_stopped() {
        let stop = |pid, terminate| stop_statement(Kind::Postgres, Ending { pid, terminate });
        assert_eq!(stop(42, true).unwrap(), "SELECT pg_terminate_backend(42)");
        assert_eq!(stop(42, false).unwrap(), "SELECT pg_cancel_backend(42)");
        assert!(stop(0, true).is_err() && stop(-1, true).is_err());
        let kingbase = stop_statement(Kind::Kingbase, Ending { pid: 42, terminate: true }).unwrap();
        assert_eq!(kingbase, "SELECT sys_terminate_backend(42)");
        assert_eq!(kingbase_pg(&kingbase), "SELECT pg_terminate_backend(42)");
        assert!(lacks_sys("ERROR: relation \"sys_catalog.sys_stat_activity\" does not exist"));
        assert!(!lacks_sys("ERROR: permission denied for sys_stat_activity"));
        let stop = |terminate| stop_statement(Kind::MySql, Ending { pid: 42, terminate }).unwrap();
        assert_eq!((stop(true), stop(false)), ("KILL 42".into(), "KILL QUERY 42".into()));
    }

    #[test]
    fn a_process_list_is_read_by_the_names_of_its_columns() {
        let result = serde_json::from_value(serde_json::json!({
            "columns": ["Id", "User", "Host", "DB", "Command", "Time", "State", "Info", "Progress"],
            "rows": [
                [7, "root", "h:1", "shop", "Query", "12", "Waiting for table metadata lock", "DROP TABLE t", 0],
                [8, "event", "", null, "Daemon", null, "Waiting on empty queue", null, 0],
            ],
            "affected_rows": 0,
            "execution_time_ms": 0,
        }))
        .unwrap();
        let all = processes(&result, 8);
        assert!(all[0].active && all[0].locked && !all[0].own && all[0].seconds == 12 && all[0].database == "shop");
        assert!(!all[1].active && !all[1].locked && all[1].own && all[1].query.is_empty());
    }

    #[test]
    fn only_waits_for_locks_are() {
        assert!(is_lock("Lock") && is_lock("Lock:tuple") && !is_lock("LWLock:a") && !is_lock(""));
        assert!(is_told("SELECT 1") && !is_told(" ") && !is_told("<insufficient privilege>"));
        for state in ["Waiting for table level lock", "waiting for lock", "Locked", "User lock"] {
            assert!(waits_for_lock(state), "{state}");
        }
        for state in ["", "Waiting for an event", "Waiting for block", "System lock", "Opening tables"] {
            assert!(!waits_for_lock(state), "{state}");
        }
    }

    #[test]
    fn old_servers_are_asked_in_their_names() {
        let status = before_10(STATUS);
        assert!(!status.contains("wal_lsn") && status.contains("pg_current_xlog_location()"));
        let sessions = before_9_6(SESSIONS);
        assert!(!sessions.contains("wait_event") && sessions.contains("CASE WHEN waiting"));
    }
}
