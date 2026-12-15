use super::{is_cancelled, quote_identifier, AppState, DatabaseType, PoolKind, TransferRequest};
use crate::db::mysql;
use mysql_async::{prelude::Queryable, Conn, Transaction, TxOpts};
use std::time::Duration;
use tokio::time::timeout;

pub(super) async fn checkout(
    state: &AppState,
    key: &str,
    request: &TransferRequest,
) -> Result<mysql::MySqlConn, String> {
    let Some(PoolKind::Mysql(pool, crate::connection::MysqlMode::Normal)) = state.pool_handle(key).await else {
        return Err("Per-table transactions require a native MySQL connection".into());
    };
    if pool.is_stateless_http_tunnel() || super::target_foreign_key_checks_disabled_for_pool(key) {
        return Err("Per-table transactions require a persistent MySQL session with foreign key checks".into());
    }
    if state
        .configs
        .read()
        .await
        .get(&request.target_connection_id)
        .is_some_and(|c| c.init_script.as_deref().is_some_and(|s| !s.trim().is_empty()))
    {
        return Err("Per-table transactions do not support session initialization scripts".into());
    }
    let mut conn = mysql::get_conn_with_health_check_with_timeout(&pool, pool.checkout_timeout()).await?;
    // A source page can need another checkout from the same profile while
    // this target is pinned. Report an occupied profile instead of waiting on it.
    conn.pin_for_transaction();
    conn.reset_connection(true);
    Ok(conn)
}

pub(super) struct TableTransaction<'a> {
    tx: Transaction<'a>,
    limit: Option<Duration>,
}

impl<'a> TableTransaction<'a> {
    pub(super) async fn begin(
        conn: &'a mut Conn,
        db: &str,
        table: &str,
        limit: Option<Duration>,
    ) -> Result<Self, String> {
        let mut tx = conn.start_transaction(TxOpts::default()).await.map_err(|e| e.to_string())?;
        // Hold the target's metadata lock until commit so its engine cannot change after validation.
        let quote = |s| quote_identifier(s, &DatabaseType::Mysql);
        tx.query_drop(format!("SELECT 1 FROM {}.{} LIMIT 0", quote(db), quote(table)))
            .await
            .map_err(|e| e.to_string())?;
        let engine: Option<String> = tx.exec_first(
            "SELECT ENGINE FROM information_schema.TABLES WHERE BINARY TABLE_SCHEMA = ? AND BINARY TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'",
            (db, table),
        ).await.map_err(|e| e.to_string())?;
        if !engine.is_some_and(|name| name.eq_ignore_ascii_case("InnoDB")) {
            tx.rollback().await.map_err(|e| e.to_string())?;
            return Err(format!("Per-table transactions require an InnoDB target table: {db}.{table}"));
        }
        Ok(Self { tx, limit })
    }

    pub(super) async fn write(&mut self, state: &AppState, key: &str, id: &str, sql: &str) -> Result<(), String> {
        crate::query::check_read_only_for_connection(state, key, sql).await?;
        if is_cancelled(id).await {
            return Err("Cancelled".into());
        }
        tokio::select! {
            result = self.tx.query_drop(sql) => result.map_err(|e| e.to_string()),
            reason = super::mysql_local_copy::wait_for_interrupt(id, self.limit) => Err(reason),
        }
    }

    pub(super) async fn finish(self, id: &str, result: Result<(), String>) -> Result<(), String> {
        let result = if result.is_ok() && is_cancelled(id).await { Err("Cancelled".to_string()) } else { result };
        if let Err(reason) = result {
            return match timeout(Duration::from_secs(10), self.tx.rollback()).await {
                Ok(Ok(())) => Err(reason),
                Ok(Err(e)) => Err(format!("{reason}. MySQL rollback failed: {e}")),
                Err(_) => Err(format!("{reason}. MySQL rollback timed out")),
            };
        }
        let commit = self.tx.commit();
        let result = match self.limit {
            Some(limit) => {
                timeout(limit, commit).await.map_err(|_| "MySQL COMMIT timed out; outcome unknown".to_string())?
            }
            None => commit.await,
        };
        result.map_err(|e| format!("MySQL COMMIT failed; outcome unknown: {e}"))
    }
}
