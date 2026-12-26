//! `live_sqlserver_reads_agent_jobs` only reads. `live_sqlserver_agent_temporary_job` creates a
//! disabled job, history rows and a login, and removes them again; it does nothing unless
//! DBX_LIVE_SQLSERVER_ALLOW_TEMP_DATA=1 is set. Use a sysadmin login on a test server for it.
use dbx_driver_sqlserver as native;
use native::{
    SqlServerAgentAccess, SqlServerAgentHistoryQuery, SqlServerAgentHistoryRun, SqlServerAgentJobDetail,
    SqlServerAgentRunQuery, SqlServerAgentRunStatus, SqlServerClient,
};
use std::time::Duration;

struct Server {
    host: String,
    port: u16,
}

impl Server {
    fn from_env() -> Self {
        Self {
            host: std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string()),
            port: std::env::var("DBX_LIVE_SQLSERVER_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(1433),
        }
    }

    async fn connect(&self, user: &str, password: &str) -> Result<SqlServerClient, String> {
        native::connect(&self.host, self.port, user, password, None, None, Duration::from_secs(15)).await
    }

    async fn connect_from_env(&self) -> Result<SqlServerClient, String> {
        let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_string());
        let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
        self.connect(&user, &password).await
    }
}

/// SET ROWCOUNT must not leak out of the history query.
async fn assert_rowcount_is_reset(client: &mut SqlServerClient) -> Result<(), String> {
    let rows = client.simple_query("SELECT TOP 100 1 AS n FROM sys.all_objects").await.map_err(|e| e.to_string())?;
    assert_eq!(rows.into_first_result().await.map_err(|e| e.to_string())?.len(), 100);
    Ok(())
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
async fn live_sqlserver_reads_agent_jobs() -> Result<(), String> {
    let mut client = Server::from_env().connect_from_env().await?;

    let list = native::list_sqlserver_agent_jobs(&mut client).await?;
    println!("{:?}, {} jobs", list.info, list.jobs.len());
    for job in list.jobs.iter().take(5) {
        let detail = native::get_sqlserver_agent_job(&mut client, &job.job_id, Some(20)).await?;
        assert_eq!(detail.job.job_id, job.job_id);
        assert!(detail.runs.iter().map(|run| run.steps.len()).sum::<usize>() <= 20);
        println!(
            "{:?}, {} steps, {} schedules, {} runs, truncated: {}",
            detail.job.last_run_status,
            detail.steps.len(),
            detail.schedules.len(),
            detail.runs.len(),
            detail.history_truncated
        );
    }
    let mut query = SqlServerAgentHistoryQuery { page_size: Some(20), ..Default::default() };
    for _ in 0..3 {
        let page = native::list_sqlserver_agent_history(&mut client, &query).await?;
        println!(
            "history page: {} runs, next: {:?}, limited: {}",
            page.runs.len(),
            page.next_before,
            page.depth_limited
        );
        if let Some(run) = page.runs.first() {
            println!("newest run: {} steps", run_steps(&mut client, run).await?.steps.len());
        }
        query.before = page.next_before.and_then(|next| i32::try_from(next).ok());
        if query.before.is_none() {
            break;
        }
    }
    assert_rowcount_is_reset(&mut client).await
}

async fn history_ids(
    client: &mut SqlServerClient,
    query: SqlServerAgentHistoryQuery,
) -> Result<(Vec<i64>, Option<i64>), String> {
    let page = native::list_sqlserver_agent_history(client, &query).await?;
    assert!(!page.depth_limited);
    Ok((page.runs.iter().map(|run| run.instance_id).collect(), page.next_before))
}

async fn run_steps(
    client: &mut SqlServerClient,
    run: &SqlServerAgentHistoryRun,
) -> Result<native::SqlServerAgentRunSteps, String> {
    let query = SqlServerAgentRunQuery {
        job_id: run.job_id.clone(),
        instance_id: i32::try_from(run.instance_id).map_err(|e| e.to_string())?,
        started_at: run.started_at.clone(),
        duration_seconds: run.duration_seconds,
    };
    native::get_sqlserver_agent_run_steps(client, &query).await
}

/// Pages, filters and steps must be the same for a login with table access and one with a role.
async fn check_history(client: &mut SqlServerClient, detail: &SqlServerAgentJobDetail) -> Result<(), String> {
    let (newest, oldest) = (&detail.runs[0], &detail.runs[1]);
    let job = SqlServerAgentHistoryQuery { job_id: Some(detail.job.job_id.clone()), ..Default::default() };
    let first = SqlServerAgentHistoryQuery { page_size: Some(1), ..job.clone() };
    assert_eq!(history_ids(client, first.clone()).await?, (vec![newest.instance_id], Some(newest.instance_id)));
    let before = i32::try_from(newest.instance_id).ok();
    let second = SqlServerAgentHistoryQuery { before, ..first };
    assert_eq!(history_ids(client, second).await?, (vec![oldest.instance_id], None));
    let failed = SqlServerAgentHistoryQuery { status: Some(SqlServerAgentRunStatus::Failed), ..job.clone() };
    assert_eq!(history_ids(client, failed).await?.0, [newest.instance_id]);
    let day = |date: &str| Some(date.to_string());
    let until = SqlServerAgentHistoryQuery { to_date: day("2026-12-01"), ..job.clone() };
    assert_eq!(history_ids(client, until).await?.0, [oldest.instance_id]);
    let since = SqlServerAgentHistoryQuery { from_date: day("2026-12-02"), ..job.clone() };
    assert_eq!(history_ids(client, since).await?.0, [newest.instance_id]);

    let page = native::list_sqlserver_agent_history(client, &job).await?;
    for (listed, run) in page.runs.iter().zip(&detail.runs) {
        assert_eq!((&listed.job_name, listed.status, &listed.message), (&detail.job.name, run.status, &run.message));
        let result = run_steps(client, listed).await?;
        assert!(!result.truncated);
        assert_eq!(result.steps, run.steps);
    }
    // All jobs, without any filter.
    let all = native::list_sqlserver_agent_history(client, &SqlServerAgentHistoryQuery::default()).await?;
    assert!(all.runs.iter().any(|run| run.instance_id == newest.instance_id));
    assert!(all.runs.windows(2).all(|pair| pair[0].instance_id > pair[1].instance_id));
    Ok(())
}

async fn run_sql(client: &mut SqlServerClient, sql: &str) -> Result<(), String> {
    let stream = client.simple_query(sql).await.map_err(|e| e.to_string())?;
    stream.into_results().await.map(|_| ()).map_err(|e| e.to_string())
}

/// Two runs, oldest first: one that took more than 99 hours and one whose second step failed.
fn create_job_sql(name: &str) -> String {
    format!(
        "SET XACT_ABORT ON; DECLARE @job uniqueidentifier; \
         EXEC msdb.dbo.sp_add_job @job_name = N'{name}', @enabled = 0, @description = N'DBX 测试', @job_id = @job OUTPUT; \
         EXEC msdb.dbo.sp_add_jobstep @job_id = @job, @step_name = N'first', @subsystem = N'TSQL', \
         @command = N'SELECT 1', @database_name = N'master', @on_success_action = 3; \
         EXEC msdb.dbo.sp_add_jobstep @job_id = @job, @step_name = N'second', @subsystem = N'TSQL', \
         @command = N'SELECT 2', @database_name = N'tempdb', @retry_attempts = 2, @retry_interval = 5; \
         EXEC msdb.dbo.sp_add_jobschedule @job_id = @job, @name = N'{name}', @freq_type = 8, @freq_interval = 62, \
         @freq_recurrence_factor = 1, @active_start_time = 23000; \
         EXEC msdb.dbo.sp_add_jobserver @job_id = @job, @server_name = N'(local)'; \
         INSERT INTO msdb.dbo.sysjobhistory (job_id, step_id, step_name, sql_message_id, sql_severity, message, \
         run_status, run_date, run_time, run_duration, operator_id_emailed, operator_id_netsent, operator_id_paged, \
         retries_attempted, server) \
         SELECT @job, step_id, step_name, 0, 0, message, run_status, run_date, run_time, run_duration, 0, 0, 0, \
         retries, @@SERVERNAME FROM (VALUES \
         (1, 1, N'first', N'ok', 1, 20261201, 23000, 5, 0), \
         (2, 2, N'second', N'ok', 1, 20261201, 23005, 1234530, 0), \
         (3, 0, N'(Job outcome)', N'succeeded', 1, 20261201, 23000, 1234535, 0), \
         (4, 1, N'first', N'ok', 1, 20261220, 23000, 5, 0), \
         (5, 2, N'second', N'步骤失败', 0, 20261220, 23005, 100, 2), \
         (6, 0, N'(Job outcome)', N'failed', 0, 20261220, 23000, 105, 0)) \
         AS h (seq, step_id, step_name, message, run_status, run_date, run_time, run_duration, retries) ORDER BY seq; \
         UPDATE msdb.dbo.sysjobservers SET last_run_outcome = 0, last_run_date = 20261220, last_run_time = 23000, \
         last_run_duration = 105 WHERE job_id = @job"
    )
}

async fn check_temporary_job(name: String, password: String) -> Result<(), String> {
    let server = Server::from_env();
    let mut admin = server.connect_from_env().await?;
    run_sql(&mut admin, &create_job_sql(&name)).await?;

    let list = native::list_sqlserver_agent_jobs(&mut admin).await?;
    assert_eq!(list.info.access, SqlServerAgentAccess::Tables);
    let listed = list.jobs.iter().find(|job| job.name == name).ok_or("the new job is not listed")?;
    let detail = native::get_sqlserver_agent_job(&mut admin, &listed.job_id, None).await?;
    println!("tables: {detail:#?}");
    assert!(!detail.job.enabled);
    assert_eq!(detail.job.description.as_deref(), Some("DBX 测试"));
    assert_eq!(detail.job.last_run_status, Some(SqlServerAgentRunStatus::Failed));
    assert_eq!(detail.job.last_run_at.as_deref(), Some("2026-12-20 02:30:00"));
    assert_eq!(detail.job.last_run_duration_seconds, Some(65));
    assert_eq!(detail.steps.iter().map(|step| step.name.as_str()).collect::<Vec<_>>(), ["first", "second"]);
    assert_eq!(detail.steps[0].on_success_action, Some(3));
    assert_eq!(detail.steps[1].database_name.as_deref(), Some("tempdb"));
    assert_eq!(detail.schedules.len(), 1);
    assert_eq!((detail.schedules[0].freq_type, detail.schedules[0].freq_interval), (8, 62));
    assert_eq!(detail.schedules[0].active_start_time.as_deref(), Some("02:30:00"));
    assert_eq!(detail.runs.len(), 2);
    assert_eq!(detail.runs[0].status, SqlServerAgentRunStatus::Failed);
    assert_eq!(detail.runs[0].steps[1].status, SqlServerAgentRunStatus::Failed);
    assert_eq!(detail.runs[0].steps[1].message.as_deref(), Some("步骤失败"));
    assert_eq!(detail.runs[1].duration_seconds, Some(123 * 3600 + 45 * 60 + 35));
    assert!(detail.runs.iter().all(|run| run.steps.len() == 2));
    assert!(!detail.history_truncated);

    run_sql(
        &mut admin,
        &format!(
            "CREATE LOGIN [{name}] WITH PASSWORD = N'{password}', CHECK_POLICY = OFF; \
             EXEC msdb.sys.sp_executesql N'CREATE USER [{name}] FOR LOGIN [{name}]'"
        ),
    )
    .await?;
    let mut reader = server.connect(&name, &password).await?;
    let list = native::list_sqlserver_agent_jobs(&mut reader).await?;
    println!("no role: {:?}", list.info);
    assert_eq!((list.info.access, list.jobs.len()), (SqlServerAgentAccess::None, 0));

    run_sql(&mut admin, &format!("EXEC msdb.sys.sp_executesql N'ALTER ROLE SQLAgentReaderRole ADD MEMBER [{name}]'"))
        .await?;
    let mut reader = server.connect(&name, &password).await?;
    let list = native::list_sqlserver_agent_jobs(&mut reader).await?;
    println!("SQLAgentReaderRole: {:?}", list.info);
    assert_eq!(list.info.access, SqlServerAgentAccess::Procedures);
    assert!(list.jobs.iter().any(|job| job.job_id == detail.job.job_id));
    let mut by_procedure = native::get_sqlserver_agent_job(&mut reader, &detail.job.job_id, None).await?;
    println!("procedures: {:#?}", by_procedure.job);
    // sp_help_job does not return the duration of the last run.
    by_procedure.job.last_run_duration_seconds = detail.job.last_run_duration_seconds;
    // The job belongs to the sysadmin, and the reader role may only change its own.
    assert!(detail.job.can_edit && detail.job.can_operate && !detail.job.from_master_server);
    assert!(!by_procedure.job.can_edit && !by_procedure.job.can_operate);
    (by_procedure.job.can_edit, by_procedure.job.can_operate) = (true, true);
    assert_eq!(by_procedure.job, detail.job);
    assert_eq!(by_procedure.steps, detail.steps);
    assert_eq!(by_procedure.schedules, detail.schedules);
    assert_eq!(by_procedure.runs, detail.runs);

    for client in [&mut admin, &mut reader] {
        let limited = native::get_sqlserver_agent_job(client, &detail.job.job_id, Some(3)).await?;
        assert!(limited.history_truncated);
        assert_eq!(limited.runs, detail.runs[..1]);
        check_history(client, &detail).await?;
        assert_rowcount_is_reset(client).await?;
    }
    Ok(())
}

async fn remove_temporary_job(name: &str) -> Result<(), String> {
    let mut admin = Server::from_env().connect_from_env().await?;
    let mut errors = Vec::new();
    for sql in [
        format!(
            "IF EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name = N'{name}') \
             EXEC msdb.dbo.sp_delete_job @job_name = N'{name}'"
        ),
        format!("EXEC msdb.sys.sp_executesql N'IF USER_ID(N''{name}'') IS NOT NULL DROP USER [{name}]'"),
    ] {
        errors.extend(run_sql(&mut admin, &sql).await.err());
    }
    // The server may take a moment to notice that the sessions of the login are closed.
    let drop_login = format!("IF SUSER_ID(N'{name}') IS NOT NULL DROP LOGIN [{name}]");
    for attempt in 1..=10 {
        match run_sql(&mut admin, &drop_login).await {
            Ok(()) => break,
            Err(error) if attempt == 10 => errors.push(error),
            Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
        }
    }
    let left = admin
        .simple_query(format!(
            "SELECT (SELECT COUNT(*) FROM msdb.dbo.sysjobs WHERE name = N'{name}') \
             + (SELECT COUNT(*) FROM msdb.dbo.sysschedules WHERE name = N'{name}') \
             + (SELECT COUNT(*) FROM msdb.sys.database_principals WHERE name = N'{name}') \
             + (SELECT COUNT(*) FROM sys.server_principals WHERE name = N'{name}')"
        ))
        .await
        .map_err(|e| e.to_string())?
        .into_row()
        .await
        .map_err(|e| e.to_string())?
        .and_then(|row| row.get::<i32, _>(0));
    if errors.is_empty() && left == Some(0) {
        println!("cleanup: nothing left of {name}");
        return Ok(());
    }
    Err(format!("cleanup of {name} left {left:?} objects: {errors:?}"))
}

#[tokio::test]
#[ignore = "writes temporary data; requires DBX_LIVE_SQLSERVER_ALLOW_TEMP_DATA=1 and a sysadmin login"]
async fn live_sqlserver_agent_temporary_job() -> Result<(), String> {
    if std::env::var("DBX_LIVE_SQLSERVER_ALLOW_TEMP_DATA").as_deref() != Ok("1") {
        println!("skipped: DBX_LIVE_SQLSERVER_ALLOW_TEMP_DATA is not 1");
        return Ok(());
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let name = format!("dbx_agent_test_{id}");
    let password = format!("Aa1!{}", uuid::Uuid::new_v4().simple());
    println!("temporary job and login: {name}");
    // A separate task, so that a failed assertion does not skip the cleanup.
    let checked = tokio::spawn(check_temporary_job(name.clone(), password)).await;
    let removed = remove_temporary_job(&name).await;
    if let Err(error) = &removed {
        println!("{error}");
    }
    checked.map_err(|e| e.to_string())??;
    removed
}
