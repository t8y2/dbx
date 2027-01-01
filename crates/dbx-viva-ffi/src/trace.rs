//! Watching what runs in a database of SQL Server, with a session of Extended Events.
//!
//! It follows `sqlServerActivityTrace.ts` and `sqlServerActivityTraceRuntime.ts`. Change
//! both sides together.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dbx_core::models::connection::DatabaseType;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::{Session, Target};

/// In the statements of this client, so that the trace leaves them out.
const INTERNAL: &str = "DBX_INTERNAL_TRACE";
const PREFIX: &str = "DBX_TRACE_";
/// How long a session stays after its time when nothing stopped it, such as a crash.
const GRACE: Duration = Duration::from_secs(5 * 60);
/// What the server keeps and what one reading returns.
const BATCH: u32 = 256;

const ACTIONS: [&str; 7] = [
    "client_app_name",
    "client_hostname",
    "database_id",
    "database_name",
    "server_principal_name",
    "session_id",
    "sql_text",
];

#[derive(Deserialize)]
pub(crate) struct TraceStart {
    #[serde(flatten)]
    target: Target,
    /// Also what runs inside procedures, which costs the server more.
    statements: bool,
    events: u32,
    minutes: u64,
}

/// The session that was started, or why it cannot be.
#[derive(Serialize, Default)]
pub(crate) struct Trace {
    session: String,
    problem: &'static str,
    version: String,
    missing: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct TraceRead {
    #[serde(flatten)]
    target: Target,
    session: String,
    /// The time of the last event there is, as it was returned.
    after: String,
}

#[derive(Deserialize)]
pub(crate) struct TraceStop {
    #[serde(flatten)]
    target: Target,
    session: String,
}

#[derive(Serialize)]
pub(crate) struct TraceEvent {
    event: String,
    /// In UTC.
    time: String,
    database: String,
    sql: String,
    /// In microseconds.
    duration: Option<i64>,
    cpu: Option<i64>,
    reads: Option<i64>,
    writes: Option<i64>,
    rows: Option<i64>,
    session: Option<i64>,
    login: String,
    host: String,
    client: String,
    result: String,
}

fn internal(sql: &str) -> String {
    format!("/* {INTERNAL} */\n{sql}")
}

fn literal(text: &str) -> String {
    format!("N'{}'", text.replace('\'', "''"))
}

fn base36(mut number: u128) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((number % 36) as u32, 36).unwrap_or('0').to_ascii_uppercase());
        number /= 36;
        if number == 0 {
            return digits.into_iter().rev().collect();
        }
    }
}

/// The name of a session tells when nobody needs it any more.
fn session_name(expires: SystemTime) -> String {
    let expires = expires.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    let random = uuid::Uuid::new_v4().simple().to_string().to_uppercase();
    format!("{PREFIX}{}_{}", base36(expires), &random[..8])
}

/// Only the names this client makes get into a statement.
fn is_session(name: &str) -> bool {
    let rest = name.strip_prefix(PREFIX);
    rest.is_some_and(|rest| {
        (3..=100).contains(&rest.len())
            && rest.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
    })
}

fn has_expired(name: &str, now: SystemTime) -> bool {
    let time = name.strip_prefix(PREFIX).and_then(|rest| rest.split('_').next());
    let expires = time.and_then(|time| u128::from_str_radix(time, 36).ok());
    is_session(name) && expires.is_some_and(|at| at <= now.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis())
}

fn create_statement(name: &str, database_id: i64, start: &TraceStart) -> String {
    let actions = ACTIONS.map(|action| format!("sqlserver.{action}")).join(", ");
    let mut events = vec!["rpc_completed", "sql_batch_completed"];
    if start.statements {
        events.push("sp_statement_completed");
    }
    let events = events.into_iter().map(|event| {
        format!(
            "ADD EVENT sqlserver.{event}(\n  ACTION({actions})\n  WHERE ([sqlserver].[database_id]=({database_id})\n    \
             AND NOT [sqlserver].[like_i_sql_unicode_string]([sqlserver].[sql_text],N'%{INTERNAL}%')))"
        )
    });
    internal(&format!(
        "CREATE EVENT SESSION [{name}] ON SERVER\n{}\nADD TARGET package0.ring_buffer(SET max_events_limit=({}), \
         max_memory=(4096))\nWITH (MAX_MEMORY=4096 KB, EVENT_RETENTION_MODE=ALLOW_SINGLE_EVENT_LOSS, \
         MAX_DISPATCH_LATENCY=1 SECONDS, TRACK_CAUSALITY=OFF, STARTUP_STATE=OFF);\n\
         ALTER EVENT SESSION [{name}] ON SERVER STATE = START;",
        events.collect::<Vec<_>>().join(",\n"),
        start.events.min(BATCH)
    ))
}

fn drop_statement(name: &str) -> String {
    let named = literal(name);
    internal(&format!(
        "IF EXISTS (SELECT 1 FROM sys.dm_xe_sessions WHERE name = {named})\n  \
         ALTER EVENT SESSION [{name}] ON SERVER STATE = STOP;\n\
         IF EXISTS (SELECT 1 FROM sys.server_event_sessions WHERE name = {named})\n  \
         DROP EVENT SESSION [{name}] ON SERVER;"
    ))
}

fn read_statement(name: &str, after: &str) -> String {
    let data = |name: &str, kind: &str| format!("node.value('(data[@name=\"{name}\"]/value/text())[1]', '{kind}')");
    let action = |name: &str, kind: &str| format!("node.value('(action[@name=\"{name}\"]/value/text())[1]', '{kind}')");
    let since = match after {
        "" => String::new(),
        after => format!("WHERE time >= CONVERT(datetime2(7), {}, 126)\n  ", literal(&after.replace(' ', "T"))),
    };
    let sql = format!(
        ";WITH target AS (
  SELECT CAST(target.target_data AS xml) AS data
  FROM sys.dm_xe_session_targets target
  JOIN sys.dm_xe_sessions session ON session.address = target.event_session_address
  WHERE session.name = {} AND target.target_name = N'ring_buffer'
), events AS (
  SELECT node.value('(@name)[1]', 'nvarchar(128)') AS event, node.value('(@timestamp)[1]', 'datetime2(7)') AS time,
    {} AS database_name, COALESCE(NULLIF({}, N''), NULLIF({}, N''), {}) AS sql_text,
    {} AS duration, {} AS cpu, {} AS reads, {} AS writes, {} AS row_count, {} AS session_id,
    {} AS login_name, {} AS host_name, {} AS client_name,
    node.value('(data[@name=\"result\"]/text/text())[1]', 'nvarchar(256)') AS result
  FROM target CROSS APPLY data.nodes('/RingBufferTarget/event') AS found(node)
), last_events AS (
  SELECT TOP ({BATCH}) * FROM events
  {since}ORDER BY time DESC
)
SELECT event, CONVERT(nvarchar(40), time, 121), database_name, sql_text, duration, cpu, reads, writes, row_count,
  session_id, login_name, host_name, client_name, result
FROM last_events ORDER BY time;",
        literal(name),
        action("database_name", "nvarchar(128)"),
        data("statement", "nvarchar(max)"),
        data("batch_text", "nvarchar(max)"),
        action("sql_text", "nvarchar(max)"),
        data("duration", "bigint"),
        data("cpu_time", "bigint"),
        data("logical_reads", "bigint"),
        data("writes", "bigint"),
        data("row_count", "bigint"),
        action("session_id", "int"),
        action("server_principal_name", "nvarchar(256)"),
        action("client_hostname", "nvarchar(256)"),
        action("client_app_name", "nvarchar(256)"),
    );
    // The methods of XML need ARITHABORT, which only stays set inside of this.
    internal(&format!("EXEC sys.sp_executesql {};", literal(&format!("SET ARITHABORT ON;\n{sql}"))))
}

/// The events and the other parts a trace is made of, as `kind:name`.
fn needed(statements: bool) -> Vec<String> {
    let mut parts: Vec<String> = ["event:rpc_completed", "event:sql_batch_completed"].map(String::from).into();
    if statements {
        parts.push("event:sp_statement_completed".into());
    }
    parts.extend(
        ["target:ring_buffer", "pred_source:database_id", "pred_compare:like_i_sql_unicode_string"].map(String::from),
    );
    parts.extend(ACTIONS.iter().map(|action| format!("action:{action}")));
    parts
}

fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        None | Some(Value::Null) => String::new(),
        Some(other) => other.to_string(),
    }
}

fn number(value: Option<&Value>) -> Option<i64> {
    text(value).parse().ok()
}

impl Session {
    fn trace_target(&self, target: Target) -> Result<Target, String> {
        if self.connection(&target.connection_id)?.db_type != DatabaseType::SqlServer {
            return Err("Only SQL Server can be traced.".into());
        }
        Ok(Target { schema: None, ..target })
    }

    pub(crate) fn start_trace(&self, start: TraceStart) -> Result<Trace, String> {
        let target = self.trace_target(start.target.clone())?;
        let now = SystemTime::now();
        // Some are left from a run that ended without stopping them.
        let found = self.rows(
            target.clone(),
            internal("SELECT name FROM sys.server_event_sessions WHERE name LIKE N'DBX[_]TRACE[_]%'"),
        );
        for row in found.map(|found| found.rows).unwrap_or_default() {
            let name = text(row.first());
            if has_expired(&name, now) {
                self.rows(target.clone(), drop_statement(&name))?;
            }
        }
        let server = self.rows(
            target.clone(),
            internal(&format!(
                "SELECT CAST(SERVERPROPERTY(N'ProductVersion') AS nvarchar(128)),
  CONVERT(int, SERVERPROPERTY(N'EngineEdition')), CONVERT(int, DB_ID({})),
  CONVERT(int, HAS_PERMS_BY_NAME(NULL, NULL, N'ALTER ANY EVENT SESSION')),
  CONVERT(int, CASE WHEN EXISTS (
    SELECT 1 FROM sys.fn_builtin_permissions(DEFAULT) WHERE permission_name = N'VIEW SERVER PERFORMANCE STATE'
  ) THEN HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER PERFORMANCE STATE')
  ELSE HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER STATE') END)",
                literal(&target.database)
            )),
        )?;
        let row = server.rows.first().ok_or("SQL Server did not return trace capability information")?;
        let version = text(row.first());
        let major: u32 = version.split('.').next().and_then(|major| major.parse().ok()).unwrap_or_default();
        let database_id = number(row.get(2)).ok_or("SQL Server did not return trace capability information")?;
        let problem = |problem| Ok(Trace { problem, version: version.clone(), ..Default::default() });
        if major < 10 {
            return problem("version");
        }
        // Azure SQL Database has sessions for a database only.
        if !matches!(number(row.get(1)), Some(1..=4 | 8 | 9)) {
            return problem("engine");
        }
        if number(row.get(3)) != Some(1) {
            return problem("alter");
        }
        if number(row.get(4)) != Some(1) {
            return problem("view");
        }
        let parts = self.rows(
            target.clone(),
            internal(
                "SELECT object.object_type + N':' + object.name
FROM sys.dm_xe_objects object JOIN sys.dm_xe_packages package ON package.guid = object.package_guid
WHERE package.name IN (N'sqlserver', N'package0')
  AND object.object_type IN (N'event', N'target', N'pred_source', N'pred_compare', N'action')",
            ),
        )?;
        let parts: Vec<String> = parts.rows.iter().map(|row| text(row.first())).collect();
        let missing: Vec<String> = needed(start.statements).into_iter().filter(|part| !parts.contains(part)).collect();
        if !missing.is_empty() {
            return Ok(Trace { problem: "missing", version, missing, ..Default::default() });
        }
        let session = session_name(now + Duration::from_secs(start.minutes * 60) + GRACE);
        if let Err(error) = self.rows(target.clone(), create_statement(&session, database_id, &start)) {
            let _ = self.rows(target, drop_statement(&session)); // it may be there and not run
            return Err(error);
        }
        Ok(Trace { session, ..Default::default() })
    }

    pub(crate) fn read_trace(&self, read: TraceRead) -> Result<Vec<TraceEvent>, String> {
        let target = self.trace_target(read.target)?;
        if !is_session(&read.session) {
            return Err("Invalid SQL Server trace session name".into());
        }
        let found = self.rows(target, read_statement(&read.session, &read.after))?;
        let event = |row: &Vec<Value>| TraceEvent {
            event: text(row.first()),
            time: text(row.get(1)),
            database: text(row.get(2)),
            sql: text(row.get(3)),
            duration: number(row.get(4)),
            cpu: number(row.get(5)),
            reads: number(row.get(6)),
            writes: number(row.get(7)),
            rows: number(row.get(8)),
            session: number(row.get(9)),
            login: text(row.get(10)),
            host: text(row.get(11)),
            client: text(row.get(12)),
            result: text(row.get(13)),
        };
        Ok(found.rows.iter().map(event).filter(|event| !event.sql.contains(INTERNAL)).collect())
    }

    pub(crate) fn stop_trace(&self, stop: TraceStop) -> Result<(), String> {
        let target = self.trace_target(stop.target)?;
        if !is_session(&stop.session) {
            return Err("Invalid SQL Server trace session name".into());
        }
        self.rows(target, drop_statement(&stop.session)).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_tells_when_it_has_expired() {
        let now = SystemTime::now();
        let name = session_name(now + GRACE);
        assert!(is_session(&name), "{name}");
        assert!(!has_expired(&name, now) && has_expired(&name, now + GRACE * 2));
        for other in ["system_health", "DBX_TRACE_", "DBX_TRACE_A]; DROP", "DBX_TRACE_abc"] {
            assert!(!is_session(other) && !has_expired(other, now), "{other}");
        }
    }

    #[test]
    fn a_trace_is_of_one_database_and_not_of_itself() {
        let target = serde_json::from_str(r#"{"connectionId":"c","database":"shop"}"#).unwrap();
        let mut start = TraceStart { target, statements: false, events: 1000, minutes: 10 };
        let sql = create_statement("DBX_TRACE_ABC", 7, &start);
        assert!(sql.starts_with("/* DBX_INTERNAL_TRACE */") && sql.contains("max_events_limit=(256)"));
        assert_eq!(sql.matches("[database_id]=(7)").count(), 2);
        start.statements = true;
        assert!(create_statement("DBX_TRACE_ABC", 7, &start).contains("sp_statement_completed"));
        assert!(
            read_statement("DBX_TRACE_ABC", "2027-01-01 09:00:00.1234567").contains("N''2027-01-01T09:00:00.1234567''")
        );
    }
}
