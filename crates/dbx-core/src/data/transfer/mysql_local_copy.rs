//! MySQL can copy between databases on one instance without sending rows to DBX.
use std::time::Duration;

use mysql_async::{prelude::Queryable, Conn, IsolationLevel, TxOpts};

use super::{is_cancelled, quote_identifier, AppState, DatabaseType, PoolKind, TransferMode, TransferRequest};
use crate::db::mysql;

pub(super) fn is_candidate(
    request: &TransferRequest,
    source: DatabaseType,
    target: DatabaseType,
    target_preexisting: bool,
    has_filter: bool,
    columns: &[String],
) -> bool {
    // A new table uses the source's native definitions. Existing targets can
    // have different types or triggers and keep the regular transfer path.
    !request.transaction_per_table
        && source == DatabaseType::Mysql
        && target == DatabaseType::Mysql
        && request.source_connection_id == request.target_connection_id
        && request.source_schema == request.source_database
        && request.target_schema == request.target_database
        && !request.source_schema.eq_ignore_ascii_case(&request.target_schema)
        && request.source_catalog.is_none()
        && request.target_catalog.is_none()
        && matches!(request.mode, TransferMode::Append | TransferMode::Overwrite)
        && request.create_table
        && !target_preexisting
        && !has_filter
        && !columns.is_empty()
        && request.preserves_column_names()
        && request.quote_target_column_names
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn try_copy(
    state: &AppState,
    request: &TransferRequest,
    source_pool_key: &str,
    target_pool_key: &str,
    source_table: &str,
    target_table: &str,
    columns: &[String],
    order_columns: &[String],
    skip_foreign_key_checks: bool,
) -> Result<Option<u64>, String> {
    let (budget, query_timeout) = {
        let configs = state.configs.read().await;
        let Some(config) = configs.get(&request.source_connection_id) else { return Ok(None) };
        // Session init SQL can create temporary tables that shadow persisted tables.
        if config.init_script.as_deref().is_some_and(|script| !script.trim().is_empty())
            || config.driver_profile.as_deref().is_some_and(|profile| {
                let profile = profile.trim();
                !profile.is_empty() && !profile.eq_ignore_ascii_case("mysql")
            })
        {
            return Ok(None);
        }
        let budget = crate::query::DbOperationBudget::from_connection_config(config);
        let operation_secs = super::effective_transfer_operation_timeout_secs(config.effective_query_timeout_secs());
        (budget, crate::query::query_timeout_duration(Some(operation_secs)))
    };
    let checkout_timeout = budget.checkout_timeout;
    let normal_pool = |handle| match handle {
        Some(PoolKind::Mysql(pool, crate::connection::MysqlMode::Normal)) if !pool.is_stateless_http_tunnel() => {
            Some(pool)
        }
        _ => None,
    };
    let Some(source_pool) = normal_pool(state.pool_handle(source_pool_key).await) else { return Ok(None) };
    let Some(target_pool) = normal_pool(state.pool_handle(target_pool_key).await) else { return Ok(None) };
    let source_identity = match mysql::get_conn_with_health_check_with_timeout(&source_pool, checkout_timeout).await {
        Ok(mut conn) => server_identity(&mut conn, checkout_timeout).await,
        Err(_) => None,
    };
    let Some(identity) = source_identity else { return Ok(None) };
    let Ok(mut conn) = mysql::get_conn_with_health_check_with_timeout(&target_pool, checkout_timeout).await else {
        return Ok(None);
    };
    if server_identity(&mut conn, checkout_timeout).await.as_ref() != Some(&identity) {
        return Ok(None);
    }

    // READ COMMITTED gives the InnoDB source a nonlocking consistent read.
    // Require row-based logging when enabled, as this isolation may need it.
    let metadata = tokio::time::timeout(checkout_timeout, async {
        let tables: u64 = conn.exec_first(
            "SELECT COUNT(*) FROM information_schema.TABLES WHERE ENGINE = 'InnoDB' AND TABLE_TYPE = 'BASE TABLE' AND ((BINARY TABLE_SCHEMA = ? AND BINARY TABLE_NAME = ?) OR (BINARY TABLE_SCHEMA = ? AND BINARY TABLE_NAME = ?))",
            (&request.source_schema, source_table, &request.target_schema, target_table),
        ).await?.unwrap_or_default();
        let options: Option<(u8, String, String)> = conn.query_first("SELECT @@log_bin, @@session.binlog_format, @@session.sql_mode").await?;
        Ok::<_, mysql_async::Error>((tables, options))
    }).await;
    let Ok(Ok((2, Some((log_bin, binlog_format, sql_mode))))) = metadata else { return Ok(None) };
    if log_bin != 0 && !matches!(binlog_format.as_str(), "ROW" | "MIXED") {
        return Ok(None);
    }

    let sql = statement(request, source_table, target_table, columns, order_columns);
    crate::query::check_read_only_for_connection(state, target_pool_key, &sql).await?;
    if is_cancelled(&request.transfer_id).await {
        return Err("Cancelled".into());
    }

    // Match the regular transfer's tolerance of zero dates. Reset session settings
    // before returning the connection, including if the future is dropped.
    conn.reset_connection(true);
    let tolerant_mode = sql_mode
        .split(',')
        .filter(|mode| !matches!(*mode, "NO_ZERO_DATE" | "NO_ZERO_IN_DATE"))
        .collect::<Vec<_>>()
        .join(",");
    let settings = tokio::time::timeout(checkout_timeout, async {
        if tolerant_mode != sql_mode {
            conn.exec_drop("SET SESSION sql_mode = ?", (tolerant_mode,)).await?;
        }
        if skip_foreign_key_checks {
            conn.query_drop("SET SESSION FOREIGN_KEY_CHECKS = 0").await?;
        }
        Ok::<_, mysql_async::Error>(())
    })
    .await;
    if !matches!(settings, Ok(Ok(()))) {
        return Ok(None);
    }

    let control = conn.control();
    let kill_opts = conn.opts().clone();
    let thread_id = conn.id();
    let mut tx_options = TxOpts::default();
    tx_options.with_isolation_level(IsolationLevel::ReadCommitted);
    let mut tx = match tokio::time::timeout(checkout_timeout, conn.start_transaction(tx_options)).await {
        Ok(Ok(tx)) => tx,
        _ => return Ok(None),
    };
    if is_cancelled(&request.transfer_id).await {
        return rollback_with_error(tx, budget.cleanup_timeout, "Cancelled".into()).await;
    }
    let (result, interrupted) = {
        let mut write = std::pin::pin!(tx.query_drop(&sql));
        tokio::select! {
            biased;
            result = &mut write => (result, None),
            reason = wait_for_interrupt(&request.transfer_id, query_timeout) => {
                // A separate physical connection must match the original server
                // before sending KILL QUERY, even through a load balancer.
                let _ = tokio::time::timeout(budget.cancel_timeout, async {
                    let _permit = control.reserve().ok()?.ready().await.ok()?;
                    let mut killer = Conn::new(kill_opts).await.ok()?;
                    if server_identity(&mut killer, budget.cancel_timeout).await.as_ref() == Some(&identity) {
                        let _ = killer.query_drop(format!("KILL QUERY {thread_id}")).await;
                    }
                    let _ = killer.disconnect().await;
                    Some(())
                }).await;
                // Dropping an unfinished mysql_async query discards its socket
                // instead of returning it to the pool. No COMMIT was sent.
                let result = tokio::time::timeout(budget.cleanup_timeout, &mut write).await
                    .map_err(|_| format!("{reason}. MySQL did not acknowledge interruption; the connection was closed"))?;
                (result, Some(reason))
            }
        }
    };
    let interruption =
        if is_cancelled(&request.transfer_id).await { Some("Cancelled".to_string()) } else { interrupted };
    if let Some(reason) = interruption {
        return rollback_with_error(tx, budget.cleanup_timeout, reason).await;
    }
    if let Err(error) = result {
        let reason = format!("MySQL server-side transfer failed for '{source_table}': {error}");
        return rollback_with_error(tx, budget.cleanup_timeout, reason).await;
    }
    let copied = tx.affected_rows();
    tokio::time::timeout(budget.cleanup_timeout, tx.commit())
        .await
        .map_err(|_| "MySQL transfer commit timed out; the commit outcome is unknown".to_owned())?
        .map_err(|error| format!("MySQL could not confirm the transfer commit: {error}"))?;
    if skip_foreign_key_checks {
        let _ =
            tokio::time::timeout(budget.cleanup_timeout, conn.query_drop("SET SESSION FOREIGN_KEY_CHECKS = 1")).await;
    }
    Ok(Some(copied))
}

async fn rollback_with_error(
    tx: mysql_async::Transaction<'_>,
    timeout: Duration,
    reason: String,
) -> Result<Option<u64>, String> {
    match tokio::time::timeout(timeout, tx.rollback()).await {
        Ok(Ok(())) => Err(reason),
        Ok(Err(error)) => Err(format!("{reason}. MySQL transfer rollback failed: {error}")),
        Err(_) => Err(format!("{reason}. MySQL transfer rollback timed out")),
    }
}

async fn server_identity(conn: &mut Conn, timeout: Duration) -> Option<(String, String)> {
    tokio::time::timeout(timeout, conn.query_first("SELECT @@server_uuid, CURRENT_USER()")).await.ok()?.ok().flatten()
}

pub(super) async fn wait_for_interrupt(transfer_id: &str, timeout: Option<Duration>) -> String {
    let wait_for_cancel = async {
        while !is_cancelled(transfer_id).await {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        "Cancelled".to_owned()
    };
    match timeout {
        Some(timeout) => tokio::time::timeout(timeout, wait_for_cancel)
            .await
            .unwrap_or_else(|_| format!("MySQL server-side transfer timed out after {} seconds", timeout.as_secs())),
        None => wait_for_cancel.await,
    }
}

fn statement(
    request: &TransferRequest,
    source_table: &str,
    target_table: &str,
    columns: &[String],
    order: &[String],
) -> String {
    let dialect = DatabaseType::Mysql;
    // The regular MySQL path uses the default database of each pool, but
    // this statement references both databases on the target connection.
    let qualify =
        |schema, table| format!("{}.{}", quote_identifier(schema, &dialect), quote_identifier(table, &dialect));
    let source = qualify(&request.source_schema, source_table);
    let target = qualify(&request.target_schema, target_table);
    let identifiers = |columns: &[String]| {
        columns.iter().map(|column| quote_identifier(column, &dialect)).collect::<Vec<_>>().join(", ")
    };
    let columns = identifiers(columns);
    let mut sql = format!("INSERT INTO {target} ({columns}) SELECT {columns} FROM {source}");
    if !order.is_empty() {
        sql.push_str(" ORDER BY ");
        sql.push_str(&identifiers(order));
    }
    sql
}
