//! What the PostgreSQL dashboard and the list of sessions show, and ending a session.
//!
//! It follows `postgresServerStatus.ts` and `postgresProcessList.ts` for PostgreSQL.
//! Change both sides together.

use std::collections::HashMap;

use dbx_core::models::connection::DatabaseType;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::{Session, Target};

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

/// A session of the server. What the server does not tell is empty.
#[derive(Serialize)]
pub(crate) struct ServerSession {
    pid: i64,
    user: String,
    database: String,
    client: String,
    application: String,
    state: String,
    wait: String,
    seconds: i64,
    query: String,
    /// The one that lists them.
    own: bool,
}

#[derive(Deserialize)]
pub(crate) struct Stop {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    session: Ending,
}

#[derive(Deserialize)]
pub(crate) struct Ending {
    pid: i32,
    /// End the session and not only what it runs.
    terminate: bool,
}

/// The statement that ends what a session runs, or the session.
pub(crate) fn stop_statement(session: Ending) -> Result<String, String> {
    if session.pid <= 0 {
        return Err(format!("Invalid backend pid: {}", session.pid));
    }
    let function = if session.terminate { "pg_terminate_backend" } else { "pg_cancel_backend" };
    Ok(format!("SELECT {function}({})", session.pid))
}

fn number(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or_default(),
        Some(Value::String(text)) => text.parse().unwrap_or_default(),
        _ => 0.0,
    }
}

fn text(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or_default().into()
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
    fn server(&self, target: &Target) -> Result<Target, String> {
        if self.connection(&target.connection_id)?.db_type != DatabaseType::Postgres {
            return Err("This page supports PostgreSQL connections only.".into());
        }
        Ok(Target { connection_id: target.connection_id.clone(), database: String::new(), schema: None })
    }

    /// The counters of the server by their names.
    pub(crate) fn server_status(&self, target: Target) -> Result<HashMap<String, f64>, String> {
        let target = self.server(&target)?;
        let result = match self.rows(target.clone(), STATUS.into()) {
            Err(error) if error.contains("does not exist") && error.contains("wal") => {
                self.rows(target, before_10(STATUS))?
            }
            result => result?,
        };
        let row = result.rows.first().ok_or("The server returned no status.")?;
        Ok(result.columns.iter().cloned().zip(row.iter().map(|value| number(Some(value)))).collect())
    }

    pub(crate) fn server_version(&self, target: Target) -> Result<String, String> {
        let rows = self.rows(self.server(&target)?, "SELECT current_setting('server_version')".into())?;
        Ok(text(rows.rows.first().and_then(|row| row.first())))
    }

    pub(crate) fn server_sessions(&self, target: Target) -> Result<Vec<ServerSession>, String> {
        let target = self.server(&target)?;
        let result = match self.rows(target.clone(), SESSIONS.into()) {
            Err(error) if error.contains("does not exist") && error.contains("wait_event") => {
                self.rows(target, before_9_6(SESSIONS))?
            }
            result => result?,
        };
        Ok(result
            .rows
            .iter()
            .map(|row| ServerSession {
                pid: number(row.first()) as i64,
                user: text(row.get(1)),
                database: text(row.get(2)),
                client: text(row.get(3)),
                application: text(row.get(4)),
                state: text(row.get(5)),
                wait: text(row.get(6)),
                seconds: (number(row.get(7)) as i64).max(0),
                query: text(row.get(8)),
                own: matches!(row.get(9), Some(Value::Bool(true))) || text(row.get(9)) == "t",
            })
            .collect())
    }

    /// End a session or what it runs. The server also says so when it did not.
    pub(crate) fn stop_session(&self, stop: Stop) -> Result<(), String> {
        let failure = if stop.session.terminate {
            "pg_terminate_backend did not terminate the session"
        } else {
            "pg_cancel_backend did not cancel a running query"
        };
        let result = self.rows(self.server(&stop.target)?, stop_statement(stop.session)?)?;
        match result.rows.first().and_then(|row| row.first()) {
            Some(Value::Bool(true)) => Ok(()),
            Some(Value::String(done)) if done == "t" || done == "true" => Ok(()),
            _ => Err(failure.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_backend_is_stopped() {
        let stop = |pid, terminate| stop_statement(Ending { pid, terminate });
        assert_eq!(stop(42, true).unwrap(), "SELECT pg_terminate_backend(42)");
        assert_eq!(stop(42, false).unwrap(), "SELECT pg_cancel_backend(42)");
        assert!(stop(0, true).is_err() && stop(-1, true).is_err());
    }

    #[test]
    fn old_servers_are_asked_in_their_names() {
        let status = before_10(STATUS);
        assert!(!status.contains("wal_lsn") && status.contains("pg_current_xlog_location()"));
        let sessions = before_9_6(SESSIONS);
        assert!(!sessions.contains("wait_event") && sessions.contains("CASE WHEN waiting"));
    }
}
