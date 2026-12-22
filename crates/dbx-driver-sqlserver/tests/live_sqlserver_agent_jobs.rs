//! Read-only: lists the Agent jobs and opens each of the first few. Run it once as sysadmin and once
//! as a login that is only in SQLAgentReaderRole to cover the table and the procedure path.
use dbx_driver_sqlserver as native;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD"]
async fn live_sqlserver_reads_agent_jobs() -> Result<(), String> {
    let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(1433);
    let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_string());
    let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
    let mut client = native::connect(&host, port, &user, &password, None, None, Duration::from_secs(15)).await?;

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
    // SET ROWCOUNT must not leak out of the history query.
    let rows = client.simple_query("SELECT TOP 100 1 AS n FROM sys.all_objects").await.map_err(|e| e.to_string())?;
    assert_eq!(rows.into_first_result().await.map_err(|e| e.to_string())?.len(), 100);
    Ok(())
}
