//! Read-only access to SQL Server Agent jobs in `msdb`.
//!
//! `db_datareader` in msdb and `sysadmin` can read the job tables directly. Members of the
//! `SQLAgent*Role` roles usually cannot, but may execute the `sp_help_job*` procedures, which also
//! restrict the rows to the jobs that login is allowed to see. The table queries therefore use the
//! same column names as those procedures, so both sources share one set of row converters.

use crate::SqlServerClient;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tiberius::{ColumnData, FromSql, Row};

pub const SQLSERVER_AGENT_DEFAULT_HISTORY_ROWS: usize = 500;
pub const SQLSERVER_AGENT_MAX_HISTORY_ROWS: usize = 5000;

/// Sent before every msdb read: a history purge holds locks on `sysjobhistory` for a long time, and
/// this connection is shared with the rest of the sidebar metadata.
const LOCK_TIMEOUT_SQL: &str = "SET LOCK_TIMEOUT 10000; ";

const SERVER_SQL: &str = "SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition, \
     CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS product_version";

const MSDB_ACCESS_SQL: &str = "SELECT HAS_DBACCESS(N'msdb') AS msdb_access";

/// Runs in the msdb context so that the object names resolve there, whatever the current database is.
const OBJECT_ACCESS_SQL: &str = "EXEC msdb.sys.sp_executesql N'\
     SELECT CASE WHEN HAS_PERMS_BY_NAME(N''dbo.sysjobs'', N''OBJECT'', N''SELECT'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sysjobservers'', N''OBJECT'', N''SELECT'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sysjobactivity'', N''OBJECT'', N''SELECT'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sysjobsteps'', N''OBJECT'', N''SELECT'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sysjobschedules'', N''OBJECT'', N''SELECT'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sysschedules'', N''OBJECT'', N''SELECT'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sysjobhistory'', N''OBJECT'', N''SELECT'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.syscategories'', N''OBJECT'', N''SELECT'') = 1 \
     THEN 1 ELSE 0 END AS table_access, \
     CASE WHEN HAS_PERMS_BY_NAME(N''dbo.sp_help_job'', N''OBJECT'', N''EXECUTE'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sp_help_jobstep'', N''OBJECT'', N''EXECUTE'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sp_help_jobschedule'', N''OBJECT'', N''EXECUTE'') = 1 \
     AND HAS_PERMS_BY_NAME(N''dbo.sp_help_jobhistory'', N''OBJECT'', N''EXECUTE'') = 1 \
     THEN 1 ELSE 0 END AS procedure_access'";

/// `servicename` is localized (for example `SQL Server 代理`), so the executable identifies the service.
const SERVICE_SQL: &str = "SELECT TOP 1 CAST(status AS int) AS status FROM sys.dm_server_services \
     WHERE UPPER(filename) LIKE N'%SQLAGENT%' OR servicename LIKE N'SQL Server Agent%'";

const JOB_SELECT_SQL: &str = "SELECT j.job_id, j.name, j.enabled, j.description, j.start_step_id, \
     c.name AS category, SUSER_SNAME(j.owner_sid) AS owner, j.date_created, j.date_modified, \
     s.last_run_outcome, s.last_run_date, s.last_run_time, s.last_run_duration, \
     a.next_scheduled_run_date, \
     CASE WHEN a.start_execution_date IS NOT NULL AND a.stop_execution_date IS NULL THEN 1 ELSE 0 END AS is_running \
     FROM msdb.dbo.sysjobs j \
     LEFT JOIN msdb.dbo.syscategories c ON c.category_id = j.category_id \
     OUTER APPLY (SELECT TOP 1 js.last_run_outcome, js.last_run_date, js.last_run_time, js.last_run_duration \
     FROM msdb.dbo.sysjobservers js WHERE js.job_id = j.job_id ORDER BY js.server_id) s \
     OUTER APPLY (SELECT TOP 1 ja.start_execution_date, ja.stop_execution_date, ja.next_scheduled_run_date \
     FROM msdb.dbo.sysjobactivity ja WHERE ja.job_id = j.job_id \
     AND ja.session_id = (SELECT MAX(session_id) FROM msdb.dbo.sysjobactivity) \
     ORDER BY ja.start_execution_date DESC) a";

const STEPS_SQL: &str = "SELECT step_id, step_name, subsystem, command, database_name, database_user_name, \
     on_success_action, on_success_step_id, on_fail_action, on_fail_step_id, retry_attempts, retry_interval, \
     last_run_outcome, last_run_duration, last_run_date, last_run_time \
     FROM msdb.dbo.sysjobsteps WHERE job_id = @P1 ORDER BY step_id";

const SCHEDULES_SQL: &str = "SELECT s.schedule_id, s.name AS schedule_name, s.enabled, s.freq_type, s.freq_interval, \
     s.freq_subday_type, s.freq_subday_interval, s.freq_relative_interval, s.freq_recurrence_factor, \
     s.active_start_date, s.active_end_date, s.active_start_time, s.active_end_time, \
     js.next_run_date, js.next_run_time \
     FROM msdb.dbo.sysjobschedules js \
     JOIN msdb.dbo.sysschedules s ON s.schedule_id = js.schedule_id \
     WHERE js.job_id = @P1 ORDER BY s.name, s.schedule_id";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerAgentServiceStatus {
    Running,
    Stopped,
    Starting,
    Stopping,
    Paused,
    /// The login may not read `sys.dm_server_services`, or the server does not list the service.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerAgentAccess {
    Tables,
    /// Only the `sp_help_job*` procedures; the server decides which jobs are returned.
    Procedures,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlServerAgentRunStatus {
    Failed,
    Succeeded,
    Retry,
    Canceled,
    InProgress,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentInfo {
    /// False for editions without SQL Server Agent (Express, Azure SQL Database, Synapse, ...).
    pub supported: bool,
    pub engine_edition: Option<i32>,
    pub service_status: SqlServerAgentServiceStatus,
    pub access: SqlServerAgentAccess,
}

impl SqlServerAgentInfo {
    pub fn unsupported(engine_edition: Option<i32>) -> Self {
        Self {
            supported: false,
            engine_edition,
            service_status: SqlServerAgentServiceStatus::Unknown,
            access: SqlServerAgentAccess::None,
        }
    }
}

/// All timestamps are the server's local time, formatted `YYYY-MM-DD HH:MM:SS`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentJob {
    pub job_id: String,
    pub name: String,
    pub enabled: bool,
    pub description: Option<String>,
    pub category: Option<String>,
    pub owner: Option<String>,
    pub start_step_id: Option<i64>,
    pub created_at: Option<String>,
    pub modified_at: Option<String>,
    pub running: bool,
    /// None when the job has never run.
    pub last_run_status: Option<SqlServerAgentRunStatus>,
    pub last_run_at: Option<String>,
    pub last_run_duration_seconds: Option<i64>,
    pub next_run_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentJobList {
    pub info: SqlServerAgentInfo,
    pub jobs: Vec<SqlServerAgentJob>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentJobStep {
    pub step_id: i64,
    pub name: String,
    pub subsystem: String,
    pub command: Option<String>,
    pub database_name: Option<String>,
    pub database_user_name: Option<String>,
    /// 1 quit with success, 2 quit with failure, 3 go to the next step, 4 go to `*_step_id`.
    pub on_success_action: Option<i64>,
    pub on_success_step_id: Option<i64>,
    pub on_fail_action: Option<i64>,
    pub on_fail_step_id: Option<i64>,
    pub retry_attempts: i64,
    pub retry_interval_minutes: i64,
    pub last_run_status: Option<SqlServerAgentRunStatus>,
    pub last_run_at: Option<String>,
    pub last_run_duration_seconds: Option<i64>,
}

/// The `freq_*` values are passed through so the UI can describe the schedule in its own language.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentJobSchedule {
    pub schedule_id: i64,
    pub name: String,
    pub enabled: bool,
    pub freq_type: i64,
    pub freq_interval: i64,
    pub freq_subday_type: i64,
    pub freq_subday_interval: i64,
    pub freq_relative_interval: i64,
    pub freq_recurrence_factor: i64,
    /// `YYYY-MM-DD`
    pub active_start_date: Option<String>,
    /// None when the schedule has no end date (stored as 99991231).
    pub active_end_date: Option<String>,
    /// `HH:MM:SS`
    pub active_start_time: Option<String>,
    pub active_end_time: Option<String>,
    pub next_run_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentStepRun {
    pub instance_id: i64,
    pub step_id: i64,
    pub step_name: String,
    pub status: SqlServerAgentRunStatus,
    pub started_at: Option<String>,
    pub duration_seconds: Option<i64>,
    pub retries_attempted: i64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentJobRun {
    /// `instance_id` of the job outcome row, or of the newest step while there is no outcome.
    pub instance_id: i64,
    pub status: SqlServerAgentRunStatus,
    pub started_at: Option<String>,
    pub duration_seconds: Option<i64>,
    pub message: Option<String>,
    pub steps: Vec<SqlServerAgentStepRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlServerAgentJobDetail {
    pub info: SqlServerAgentInfo,
    pub job: SqlServerAgentJob,
    pub steps: Vec<SqlServerAgentJobStep>,
    pub schedules: Vec<SqlServerAgentJobSchedule>,
    /// Newest run first.
    pub runs: Vec<SqlServerAgentJobRun>,
    pub history_row_limit: usize,
    /// Older history rows exist; the oldest returned run may miss its first steps.
    pub history_truncated: bool,
}

/// Editions with an Agent service: 1 Desktop, 2 Standard/Web, 3 Enterprise/Developer,
/// 8 Azure SQL Managed Instance and 9 Azure SQL Edge.
pub fn sqlserver_agent_supported(engine_edition: Option<i32>, major_version: Option<u32>) -> bool {
    // The job tables were restructured in SQL Server 2005 (9.x).
    if major_version.is_some_and(|version| version < 9) {
        return false;
    }
    matches!(engine_edition, Some(1 | 2 | 3 | 8 | 9))
}

fn major_version(product_version: &str) -> Option<u32> {
    product_version.trim().split('.').next()?.parse().ok()
}

fn service_status(value: Option<i64>) -> SqlServerAgentServiceStatus {
    match value {
        Some(1) => SqlServerAgentServiceStatus::Stopped,
        Some(2 | 5) => SqlServerAgentServiceStatus::Starting,
        Some(3) => SqlServerAgentServiceStatus::Stopping,
        Some(4) => SqlServerAgentServiceStatus::Running,
        Some(6 | 7) => SqlServerAgentServiceStatus::Paused,
        _ => SqlServerAgentServiceStatus::Unknown,
    }
}

fn run_status(value: Option<i64>) -> SqlServerAgentRunStatus {
    match value {
        Some(0) => SqlServerAgentRunStatus::Failed,
        Some(1) => SqlServerAgentRunStatus::Succeeded,
        Some(2) => SqlServerAgentRunStatus::Retry,
        Some(3) => SqlServerAgentRunStatus::Canceled,
        Some(4) => SqlServerAgentRunStatus::InProgress,
        _ => SqlServerAgentRunStatus::Unknown,
    }
}

/// `20261222` -> `2026-12-22`. Agent stores 0 when there is no date.
fn agent_date(value: i64) -> Option<String> {
    let (year, month, day) = (value / 10_000, value / 100 % 100, value % 100);
    let date = chrono::NaiveDate::from_ymd_opt(
        i32::try_from(year).ok().filter(|year| *year > 0)?,
        u32::try_from(month).ok()?,
        u32::try_from(day).ok()?,
    )?;
    Some(date.format("%Y-%m-%d").to_string())
}

/// `93005` -> `09:30:05`; 0 is midnight.
fn agent_time(value: i64) -> Option<String> {
    let (hours, minutes, seconds) = (value / 10_000, value / 100 % 100, value % 100);
    if value < 0 || hours > 23 || minutes > 59 || seconds > 59 {
        return None;
    }
    Some(format!("{hours:02}:{minutes:02}:{seconds:02}"))
}

fn agent_date_time(date: Option<i64>, time: Option<i64>) -> Option<String> {
    Some(format!("{} {}", agent_date(date?)?, agent_time(time.unwrap_or(0))?))
}

/// HHMMSS where the hours are not limited to two digits: `1234530` is 123 h 45 min 30 s.
fn agent_duration_seconds(value: i64) -> Option<i64> {
    if value < 0 {
        return None;
    }
    Some(value / 10_000 * 3600 + value / 100 % 100 * 60 + value % 100)
}

#[derive(Debug, Clone, PartialEq)]
enum AgentCell {
    Int(i64),
    Text(String),
    DateTime(chrono::NaiveDateTime),
}

/// A row keyed by column name, because the procedures return more columns than the table queries.
#[derive(Debug, Clone, Default)]
struct AgentRow(HashMap<String, AgentCell>);

impl AgentRow {
    fn from_tds(row: &Row) -> Self {
        Self(row.cells().filter_map(|(column, data)| Some((column.name().to_string(), agent_cell(data)?))).collect())
    }

    fn int(&self, name: &str) -> Option<i64> {
        match self.0.get(name)? {
            AgentCell::Int(value) => Some(*value),
            AgentCell::Text(value) => value.trim().parse().ok(),
            AgentCell::DateTime(_) => None,
        }
    }

    fn text(&self, name: &str) -> Option<String> {
        match self.0.get(name)? {
            AgentCell::Text(value) if !value.trim().is_empty() => Some(value.clone()),
            _ => None,
        }
    }

    fn date_time(&self, name: &str) -> Option<String> {
        match self.0.get(name)? {
            AgentCell::DateTime(value) => Some(value.format("%Y-%m-%d %H:%M:%S").to_string()),
            _ => None,
        }
    }

    fn agent_date_time(&self, date: &str, time: &str) -> Option<String> {
        agent_date_time(self.int(date), self.int(time))
    }
}

fn agent_cell(data: &ColumnData<'static>) -> Option<AgentCell> {
    match data {
        ColumnData::U8(value) => value.map(|value| AgentCell::Int(value.into())),
        ColumnData::I16(value) => value.map(|value| AgentCell::Int(value.into())),
        ColumnData::I32(value) => value.map(|value| AgentCell::Int(value.into())),
        ColumnData::I64(value) => value.map(AgentCell::Int),
        ColumnData::Bit(value) => value.map(|value| AgentCell::Int(value.into())),
        ColumnData::String(value) => value.as_ref().map(|value| AgentCell::Text(value.to_string())),
        ColumnData::Guid(value) => value.map(|value| AgentCell::Text(value.to_string().to_uppercase())),
        ColumnData::DateTime(_) | ColumnData::SmallDateTime(_) | ColumnData::DateTime2(_) => {
            chrono::NaiveDateTime::from_sql(data).ok().flatten().map(AgentCell::DateTime)
        }
        _ => None,
    }
}

fn last_run_status(row: &AgentRow) -> Option<SqlServerAgentRunStatus> {
    // Without a run the outcome is 0 for steps and 5 for jobs, so only the date tells them apart.
    row.int("last_run_date").filter(|date| *date > 0)?;
    Some(run_status(row.int("last_run_outcome")))
}

fn job_from_row(row: &AgentRow, service: SqlServerAgentServiceStatus) -> Option<SqlServerAgentJob> {
    let last_run_status = last_run_status(row);
    // `is_running` comes from the table query, `current_execution_status` from sp_help_job,
    // where 4 (idle) and 5 (suspended) mean that nothing is executing and 0 that it is not known.
    let running = match row.int("is_running") {
        Some(value) => value != 0,
        None => matches!(row.int("current_execution_status"), Some(1 | 2 | 3 | 7)),
    };
    Some(SqlServerAgentJob {
        job_id: row.text("job_id")?,
        name: row.text("name")?,
        enabled: row.int("enabled").unwrap_or(0) != 0,
        description: row.text("description"),
        category: row.text("category"),
        owner: row.text("owner"),
        start_step_id: row.int("start_step_id"),
        created_at: row.date_time("date_created"),
        modified_at: row.date_time("date_modified"),
        // An Agent that was killed leaves the activity row without an end time.
        running: running && service != SqlServerAgentServiceStatus::Stopped,
        last_run_at: last_run_status.and_then(|_| row.agent_date_time("last_run_date", "last_run_time")),
        last_run_duration_seconds: last_run_status
            .and_then(|_| row.int("last_run_duration"))
            .and_then(agent_duration_seconds),
        last_run_status,
        next_run_at: row
            .date_time("next_scheduled_run_date")
            .or_else(|| row.agent_date_time("next_run_date", "next_run_time")),
    })
}

fn step_from_row(row: &AgentRow) -> Option<SqlServerAgentJobStep> {
    let last_run_status = last_run_status(row);
    Some(SqlServerAgentJobStep {
        step_id: row.int("step_id")?,
        name: row.text("step_name").unwrap_or_default(),
        subsystem: row.text("subsystem").unwrap_or_default(),
        command: row.text("command"),
        database_name: row.text("database_name"),
        database_user_name: row.text("database_user_name"),
        on_success_action: step_action(row, "on_success_action"),
        on_success_step_id: row.int("on_success_step_id"),
        on_fail_action: step_action(row, "on_fail_action"),
        on_fail_step_id: row.int("on_fail_step_id"),
        retry_attempts: row.int("retry_attempts").unwrap_or(0),
        retry_interval_minutes: row.int("retry_interval").unwrap_or(0),
        last_run_at: last_run_status.and_then(|_| row.agent_date_time("last_run_date", "last_run_time")),
        last_run_duration_seconds: last_run_status
            .and_then(|_| row.int("last_run_duration"))
            .and_then(agent_duration_seconds),
        last_run_status,
    })
}

/// sp_help_jobstep can return the action as `3 (go to next step)` instead of a number.
fn step_action(row: &AgentRow, name: &str) -> Option<i64> {
    row.int(name).or_else(|| row.text(name)?.split_whitespace().next()?.parse().ok())
}

fn schedule_from_row(row: &AgentRow) -> Option<SqlServerAgentJobSchedule> {
    let int = |name: &str| row.int(name).unwrap_or(0);
    Some(SqlServerAgentJobSchedule {
        schedule_id: row.int("schedule_id")?,
        name: row.text("schedule_name").unwrap_or_default(),
        enabled: int("enabled") != 0,
        freq_type: int("freq_type"),
        freq_interval: int("freq_interval"),
        freq_subday_type: int("freq_subday_type"),
        freq_subday_interval: int("freq_subday_interval"),
        freq_relative_interval: int("freq_relative_interval"),
        freq_recurrence_factor: int("freq_recurrence_factor"),
        active_start_date: row.int("active_start_date").and_then(agent_date),
        active_end_date: row.int("active_end_date").filter(|date| *date < 99_991_231).and_then(agent_date),
        active_start_time: row.int("active_start_time").and_then(agent_time),
        active_end_time: row.int("active_end_time").and_then(agent_time),
        next_run_at: row.agent_date_time("next_run_date", "next_run_time"),
    })
}

fn step_run_from_row(row: &AgentRow) -> Option<SqlServerAgentStepRun> {
    Some(SqlServerAgentStepRun {
        instance_id: row.int("instance_id")?,
        step_id: row.int("step_id")?,
        step_name: row.text("step_name").unwrap_or_default(),
        status: run_status(row.int("run_status")),
        started_at: row.agent_date_time("run_date", "run_time"),
        duration_seconds: row.int("run_duration").and_then(agent_duration_seconds),
        retries_attempted: row.int("retries_attempted").unwrap_or(0),
        message: row.text("message"),
    })
}

/// Groups flat history rows into runs. Agent writes the steps first and the job outcome (step 0)
/// last, so going from the newest row back, an outcome is followed by its own steps.
fn group_job_runs(mut rows: Vec<SqlServerAgentStepRun>, job_running: bool) -> Vec<SqlServerAgentJobRun> {
    rows.sort_by_key(|row| std::cmp::Reverse(row.instance_id));
    let mut runs: Vec<SqlServerAgentJobRun> = Vec::new();
    // Start time of the current run's outcome; None while collecting steps without an outcome.
    let mut outcome_start: Option<Option<String>> = None;
    for row in rows {
        if row.step_id == 0 {
            outcome_start = Some(row.started_at.clone());
            runs.push(SqlServerAgentJobRun {
                instance_id: row.instance_id,
                status: row.status,
                started_at: row.started_at,
                duration_seconds: row.duration_seconds,
                message: row.message,
                steps: Vec::new(),
            });
            continue;
        }
        // A step that began before the job did belongs to an older run whose outcome was never
        // written, for example because the service stopped.
        let precedes_run = matches!((&outcome_start, &row.started_at), (Some(Some(start)), Some(step)) if step < start);
        if runs.is_empty() || precedes_run {
            outcome_start = None;
            let in_progress = runs.is_empty() && job_running;
            runs.push(SqlServerAgentJobRun {
                instance_id: row.instance_id,
                status: if in_progress {
                    SqlServerAgentRunStatus::InProgress
                } else {
                    SqlServerAgentRunStatus::Unknown
                },
                started_at: None,
                duration_seconds: None,
                message: None,
                steps: Vec::new(),
            });
        }
        if let Some(run) = runs.last_mut() {
            run.steps.push(row);
        }
    }
    for run in &mut runs {
        run.steps.reverse();
        if run.started_at.is_none() {
            run.started_at = run.steps.first().and_then(|step| step.started_at.clone());
        }
    }
    runs
}

fn history_row_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(SQLSERVER_AGENT_DEFAULT_HISTORY_ROWS).clamp(1, SQLSERVER_AGENT_MAX_HISTORY_ROWS)
}

fn jobs_sql(access: SqlServerAgentAccess, single_job: bool) -> String {
    match (access, single_job) {
        (SqlServerAgentAccess::Procedures, false) => format!("{LOCK_TIMEOUT_SQL}EXEC msdb.dbo.sp_help_job"),
        (SqlServerAgentAccess::Procedures, true) => {
            format!("{LOCK_TIMEOUT_SQL}EXEC msdb.dbo.sp_help_job @job_id = @P1, @job_aspect = N'JOB'")
        }
        (_, false) => format!("{LOCK_TIMEOUT_SQL}{JOB_SELECT_SQL} ORDER BY j.name"),
        (_, true) => format!("{LOCK_TIMEOUT_SQL}{JOB_SELECT_SQL} WHERE j.job_id = @P1"),
    }
}

fn steps_sql(access: SqlServerAgentAccess) -> String {
    match access {
        SqlServerAgentAccess::Procedures => {
            format!("{LOCK_TIMEOUT_SQL}EXEC msdb.dbo.sp_help_jobstep @job_id = @P1")
        }
        _ => format!("{LOCK_TIMEOUT_SQL}{STEPS_SQL}"),
    }
}

fn schedules_sql(access: SqlServerAgentAccess) -> String {
    match access {
        SqlServerAgentAccess::Procedures => {
            format!("{LOCK_TIMEOUT_SQL}EXEC msdb.dbo.sp_help_jobschedule @job_id = @P1")
        }
        _ => format!("{LOCK_TIMEOUT_SQL}{SCHEDULES_SQL}"),
    }
}

fn history_sql(access: SqlServerAgentAccess, rows: usize) -> String {
    match access {
        // The procedure has no row limit of its own and sorts newest first, so ROWCOUNT keeps the
        // newest rows. The setting ends with this parameterized batch.
        SqlServerAgentAccess::Procedures => format!(
            "{LOCK_TIMEOUT_SQL}SET ROWCOUNT {rows}; \
             EXEC msdb.dbo.sp_help_jobhistory @job_id = @P1, @mode = N'FULL', @oldest_first = 0; SET ROWCOUNT 0"
        ),
        _ => format!(
            "{LOCK_TIMEOUT_SQL}SELECT TOP ({rows}) instance_id, step_id, step_name, run_status, run_date, run_time, \
             run_duration, retries_attempted, message \
             FROM msdb.dbo.sysjobhistory WHERE job_id = @P1 ORDER BY instance_id DESC"
        ),
    }
}

async fn agent_rows(
    client: &mut SqlServerClient,
    sql: &str,
    job_id: Option<tiberius::Uuid>,
) -> Result<Vec<AgentRow>, String> {
    let stream = match job_id.as_ref() {
        Some(job_id) => client.query(sql, &[job_id]).await,
        None => client.query(sql, &[]).await,
    }
    .map_err(|e| e.to_string())?;
    let rows = stream.into_first_result().await.map_err(|e| e.to_string())?;
    Ok(rows.iter().map(AgentRow::from_tds).collect())
}

pub async fn get_sqlserver_agent_info(client: &mut SqlServerClient) -> Result<SqlServerAgentInfo, String> {
    let server = agent_rows(client, SERVER_SQL, None).await?.into_iter().next().unwrap_or_default();
    let engine_edition = server.int("engine_edition").and_then(|value| i32::try_from(value).ok());
    let version = server.text("product_version").and_then(|value| major_version(&value));
    if !sqlserver_agent_supported(engine_edition, version) {
        return Ok(SqlServerAgentInfo::unsupported(engine_edition));
    }

    let msdb = agent_rows(client, MSDB_ACCESS_SQL, None).await?.into_iter().next().unwrap_or_default();
    let access = if msdb.int("msdb_access") == Some(1) {
        let objects = agent_rows(client, OBJECT_ACCESS_SQL, None).await?.into_iter().next().unwrap_or_default();
        agent_access(&objects)
    } else {
        SqlServerAgentAccess::None
    };
    // Needs VIEW SERVER STATE, which most logins lack. The jobs are still readable without it.
    let service_status = match agent_rows(client, SERVICE_SQL, None).await {
        Ok(rows) => service_status(rows.first().and_then(|row| row.int("status"))),
        Err(error) => {
            log::debug!("SQL Server Agent service status is not available: {error}");
            SqlServerAgentServiceStatus::Unknown
        }
    };
    Ok(SqlServerAgentInfo { supported: true, engine_edition, service_status, access })
}

fn agent_access(row: &AgentRow) -> SqlServerAgentAccess {
    if row.int("table_access") == Some(1) {
        SqlServerAgentAccess::Tables
    } else if row.int("procedure_access") == Some(1) {
        SqlServerAgentAccess::Procedures
    } else {
        SqlServerAgentAccess::None
    }
}

/// Returns no jobs, not an error, when the edition has no Agent or msdb is not readable:
/// `info` tells the caller which message to show.
pub async fn list_sqlserver_agent_jobs(client: &mut SqlServerClient) -> Result<SqlServerAgentJobList, String> {
    let info = get_sqlserver_agent_info(client).await?;
    if info.access == SqlServerAgentAccess::None {
        return Ok(SqlServerAgentJobList { info, jobs: Vec::new() });
    }
    let rows = agent_rows(client, &jobs_sql(info.access, false), None).await?;
    let mut jobs: Vec<_> = rows.iter().filter_map(|row| job_from_row(row, info.service_status)).collect();
    jobs.sort_by_cached_key(|job| job.name.to_lowercase());
    Ok(SqlServerAgentJobList { info, jobs })
}

pub async fn get_sqlserver_agent_job(
    client: &mut SqlServerClient,
    job_id: &str,
    history_limit: Option<usize>,
) -> Result<SqlServerAgentJobDetail, String> {
    let job_id = tiberius::Uuid::parse_str(job_id.trim()).map_err(|_| "Invalid SQL Server Agent job id".to_string())?;
    let info = get_sqlserver_agent_info(client).await?;
    if info.access == SqlServerAgentAccess::None {
        return Err("SQL Server Agent jobs in msdb are not accessible with this login".to_string());
    }
    let job = agent_rows(client, &jobs_sql(info.access, true), Some(job_id))
        .await?
        .iter()
        .find_map(|row| job_from_row(row, info.service_status))
        .ok_or_else(|| "The SQL Server Agent job no longer exists or is not visible to this login".to_string())?;
    let mut steps: Vec<_> =
        agent_rows(client, &steps_sql(info.access), Some(job_id)).await?.iter().filter_map(step_from_row).collect();
    steps.sort_by_key(|step| step.step_id);
    let schedules = agent_rows(client, &schedules_sql(info.access), Some(job_id))
        .await?
        .iter()
        .filter_map(schedule_from_row)
        .collect();

    let history_row_limit = history_row_limit(history_limit);
    let mut history: Vec<_> = agent_rows(client, &history_sql(info.access, history_row_limit + 1), Some(job_id))
        .await?
        .iter()
        .filter_map(step_run_from_row)
        .collect();
    let history_truncated = history.len() > history_row_limit;
    history.sort_by_key(|row| std::cmp::Reverse(row.instance_id));
    history.truncate(history_row_limit);
    let runs = group_job_runs(history, job.running);
    Ok(SqlServerAgentJobDetail { info, job, steps, schedules, runs, history_row_limit, history_truncated })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn int(value: i64) -> AgentCell {
        AgentCell::Int(value)
    }

    fn text(value: &str) -> AgentCell {
        AgentCell::Text(value.to_string())
    }

    fn row(cells: &[(&str, AgentCell)]) -> AgentRow {
        AgentRow(cells.iter().map(|(name, cell)| (name.to_string(), cell.clone())).collect())
    }

    fn history(
        instance_id: i64,
        step_id: i64,
        started_at: &str,
        status: SqlServerAgentRunStatus,
    ) -> SqlServerAgentStepRun {
        SqlServerAgentStepRun {
            instance_id,
            step_id,
            step_name: format!("step {step_id}"),
            status,
            started_at: Some(started_at.to_string()),
            duration_seconds: Some(1),
            retries_attempted: 0,
            message: None,
        }
    }

    #[test]
    fn converts_agent_dates_and_times() {
        assert_eq!(agent_date_time(Some(20261222), Some(93005)).as_deref(), Some("2026-12-22 09:30:05"));
        assert_eq!(agent_date_time(Some(20260101), Some(0)).as_deref(), Some("2026-01-01 00:00:00"));
        assert_eq!(agent_date_time(Some(20260101), Some(7)).as_deref(), Some("2026-01-01 00:00:07"));
        assert_eq!(agent_date_time(Some(20240229), Some(235959)).as_deref(), Some("2024-02-29 23:59:59"));
    }

    #[test]
    fn rejects_missing_or_invalid_dates_and_times() {
        assert_eq!(agent_date_time(Some(0), Some(0)), None);
        assert_eq!(agent_date_time(None, Some(0)), None);
        assert_eq!(agent_date(20260230), None);
        assert_eq!(agent_date(-1), None);
        assert_eq!(agent_time(240000), None);
        assert_eq!(agent_time(126000), None);
        assert_eq!(agent_time(-1), None);
    }

    #[test]
    fn converts_durations_with_more_than_99_hours() {
        assert_eq!(agent_duration_seconds(0), Some(0));
        assert_eq!(agent_duration_seconds(45), Some(45));
        assert_eq!(agent_duration_seconds(130), Some(90));
        assert_eq!(agent_duration_seconds(10203), Some(3723));
        assert_eq!(agent_duration_seconds(995959), Some(99 * 3600 + 59 * 60 + 59));
        assert_eq!(agent_duration_seconds(1234530), Some(123 * 3600 + 45 * 60 + 30));
        assert_eq!(agent_duration_seconds(-1), None);
    }

    #[test]
    fn agent_is_unavailable_on_express_azure_and_sql_server_2000() {
        for edition in [2, 3, 8, 9] {
            assert!(sqlserver_agent_supported(Some(edition), Some(16)), "edition {edition}");
        }
        for edition in [4, 5, 6, 11, 12] {
            assert!(!sqlserver_agent_supported(Some(edition), Some(16)), "edition {edition}");
        }
        assert!(!sqlserver_agent_supported(Some(3), major_version("8.00.2039")));
        assert!(sqlserver_agent_supported(Some(3), major_version("9.00.5000.00")));
        assert!(!sqlserver_agent_supported(None, None));
    }

    #[test]
    fn prefers_tables_and_falls_back_to_procedures() {
        let access = |table, procedure| {
            agent_access(&row(&[("table_access", int(table)), ("procedure_access", int(procedure))]))
        };
        assert_eq!(access(1, 1), SqlServerAgentAccess::Tables);
        assert_eq!(access(0, 1), SqlServerAgentAccess::Procedures);
        assert_eq!(access(0, 0), SqlServerAgentAccess::None);
        assert_eq!(agent_access(&AgentRow::default()), SqlServerAgentAccess::None);
    }

    #[test]
    fn never_run_job_has_no_status() {
        let job = job_from_row(
            &row(&[
                ("job_id", text("A")),
                ("name", text("nightly")),
                ("enabled", int(1)),
                ("last_run_outcome", int(5)),
                ("last_run_date", int(0)),
                ("last_run_time", int(0)),
                ("last_run_duration", int(0)),
                ("is_running", int(0)),
            ]),
            SqlServerAgentServiceStatus::Running,
        )
        .unwrap();
        assert!(job.enabled);
        assert_eq!((job.last_run_status, job.last_run_at, job.last_run_duration_seconds), (None, None, None));
    }

    #[test]
    fn table_and_procedure_rows_convert_to_the_same_job() {
        let shared = [
            ("job_id", text("A")),
            ("name", text("nightly")),
            ("enabled", int(0)),
            ("last_run_outcome", int(0)),
            ("last_run_date", int(20261221)),
            ("last_run_time", int(230000)),
        ];
        let next = chrono::NaiveDate::from_ymd_opt(2026, 12, 23).unwrap().and_hms_opt(1, 2, 3).unwrap();
        let mut table = row(&shared);
        table.0.insert("is_running".into(), int(1));
        table.0.insert("next_scheduled_run_date".into(), AgentCell::DateTime(next));
        let mut procedure = row(&shared);
        procedure.0.insert("current_execution_status".into(), int(1));
        procedure.0.insert("next_run_date".into(), int(20261223));
        procedure.0.insert("next_run_time".into(), int(10203));

        let job = job_from_row(&table, SqlServerAgentServiceStatus::Unknown).unwrap();
        assert_eq!(job_from_row(&procedure, SqlServerAgentServiceStatus::Unknown).unwrap(), job);
        assert!(job.running && !job.enabled);
        assert_eq!(job.last_run_status, Some(SqlServerAgentRunStatus::Failed));
        assert_eq!(job.last_run_at.as_deref(), Some("2026-12-21 23:00:00"));
        assert_eq!(job.next_run_at.as_deref(), Some("2026-12-23 01:02:03"));

        // A stopped service cannot be running a job, whatever the leftover activity row says.
        assert!(!job_from_row(&table, SqlServerAgentServiceStatus::Stopped).unwrap().running);
    }

    #[test]
    fn schedule_without_end_date_is_open_ended() {
        let schedule = schedule_from_row(&row(&[
            ("schedule_id", int(7)),
            ("schedule_name", text("daily")),
            ("enabled", int(1)),
            ("freq_type", int(4)),
            ("freq_interval", int(1)),
            ("active_start_date", int(20200131)),
            ("active_end_date", int(99991231)),
            ("active_start_time", int(3000)),
            ("active_end_time", int(235959)),
            ("next_run_date", int(0)),
            ("next_run_time", int(0)),
        ]))
        .unwrap();
        assert_eq!(schedule.active_start_date.as_deref(), Some("2020-01-31"));
        assert_eq!(schedule.active_end_date, None);
        assert_eq!(schedule.active_start_time.as_deref(), Some("00:30:00"));
        assert_eq!(schedule.next_run_at, None);
    }

    #[test]
    fn step_actions_accept_the_procedure_text_form() {
        let step = step_from_row(&row(&[
            ("step_id", int(1)),
            ("on_success_action", int(3)),
            ("on_fail_action", text("2 (quit with failure)")),
        ]))
        .unwrap();
        assert_eq!((step.on_success_action, step.on_fail_action), (Some(3), Some(2)));
    }

    #[test]
    fn groups_history_rows_into_runs() {
        use SqlServerAgentRunStatus::{Failed, Succeeded};
        let runs = group_job_runs(
            vec![
                history(1, 1, "2026-12-20 01:00:00", Succeeded),
                history(2, 2, "2026-12-20 01:00:05", Failed),
                history(3, 0, "2026-12-20 01:00:00", Failed),
                history(4, 1, "2026-12-21 01:00:00", Succeeded),
                history(5, 0, "2026-12-21 01:00:00", Succeeded),
            ],
            false,
        );
        assert_eq!(
            runs.iter().map(|run| (run.instance_id, run.status)).collect::<Vec<_>>(),
            [(5, Succeeded), (3, Failed)]
        );
        assert_eq!(runs[1].steps.iter().map(|step| step.step_id).collect::<Vec<_>>(), [1, 2]);
    }

    #[test]
    fn steps_without_an_outcome_form_their_own_run() {
        use SqlServerAgentRunStatus::{InProgress, Succeeded, Unknown};
        let rows = vec![
            history(1, 1, "2026-12-19 01:00:00", Succeeded), // interrupted run
            history(2, 1, "2026-12-20 01:00:00", Succeeded),
            history(3, 0, "2026-12-20 01:00:00", Succeeded),
            history(4, 1, "2026-12-21 01:00:00", Succeeded), // current run
        ];
        let runs = group_job_runs(rows.clone(), true);
        assert_eq!(
            runs.iter().map(|run| (run.status, run.steps.len())).collect::<Vec<_>>(),
            [(InProgress, 1), (Succeeded, 1), (Unknown, 1)]
        );
        assert_eq!(runs[0].started_at.as_deref(), Some("2026-12-21 01:00:00"));
        assert_eq!(group_job_runs(rows, false)[0].status, Unknown);
    }

    #[test]
    fn history_is_always_limited() {
        assert_eq!(history_row_limit(None), 500);
        assert_eq!(history_row_limit(Some(0)), 1);
        assert_eq!(history_row_limit(Some(usize::MAX)), 5000);
        assert!(history_sql(SqlServerAgentAccess::Tables, 501).contains("SELECT TOP (501)"));
        assert!(history_sql(SqlServerAgentAccess::Procedures, 501).contains("SET ROWCOUNT 501; EXEC"));
    }

    #[test]
    fn serializes_states_as_the_frontend_expects() {
        let info = SqlServerAgentInfo {
            supported: true,
            engine_edition: Some(3),
            service_status: SqlServerAgentServiceStatus::Stopped,
            access: SqlServerAgentAccess::Procedures,
        };
        assert_eq!(
            serde_json::to_value(info).unwrap(),
            serde_json::json!({
                "supported": true, "engine_edition": 3, "service_status": "stopped", "access": "procedures"
            })
        );
        assert_eq!(serde_json::to_value(SqlServerAgentRunStatus::InProgress).unwrap(), "in_progress");
    }
}
