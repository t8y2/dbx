//! A preview is single-use even for TRUNCATE, where the structure revision
//! intentionally remains unchanged. Retain only digests, never DDL or row data.
use super::{
    checked_preview, connection_config, mysql, mysql_browser_explicit_budget, native, AppState, Change, Draft,
    MysqlMode, PoolKind, Prepared, CONTRACT,
};
use mysql_async::prelude::Queryable;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    future::Future,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use uuid::Uuid;

const EXPIRY: Duration = Duration::from_secs(600);
const STALE: &str = "MySQL partition preview expired, changed or already used; preview again";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    #[serde(flatten)]
    prepared: Prepared,
    ticket: Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Confirmation {
    pub draft: Draft,
    pub plan_revision: String,
    pub ticket: Uuid,
    pub confirmed: bool,
    #[serde(default)]
    pub production_confirmed: bool,
    /// Exact name typed in the destructive action dialog, never a wildcard.
    pub destructive_target: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum Outcome {
    Applied,
    /// Only an explicit server error is a known rejection. Transport loss
    /// must not unlock the editor for an unverified second attempt.
    Rejected {
        message: String,
    },
    /// A missing acknowledgement is not proof that the DDL failed.
    Unknown,
}

#[derive(Default)]
pub(crate) struct PreviewTickets(Mutex<HashMap<Uuid, (Instant, String)>>);

impl PreviewTickets {
    pub(super) async fn issue(&self, prepared: Prepared, draft: &Draft) -> Result<Preview, String> {
        let binding = super::digest(&(draft, &prepared.plan_revision))?;
        let mut tickets = self.0.lock().await;
        tickets.retain(|_, (at, _)| at.elapsed() < EXPIRY);
        if tickets.len() >= 4096 {
            return Err("Too many active MySQL partition previews; try again later".into());
        }
        let ticket = Uuid::new_v4();
        tickets.insert(ticket, (Instant::now(), binding));
        Ok(Preview { prepared, ticket })
    }

    async fn consume(&self, request: &Confirmation) -> Result<(), String> {
        let (at, binding) = self.0.lock().await.remove(&request.ticket).ok_or(STALE)?;
        // Reject even a redirected preflight read before opening a pool.
        if at.elapsed() >= EXPIRY
            || request.draft.contract != CONTRACT
            || binding != super::digest(&(&request.draft, &request.plan_revision))?
        {
            return Err(STALE.into());
        }
        if !request.confirmed {
            return Err("MySQL partition change was not confirmed".into());
        }
        Ok(())
    }
}

async fn dispatch<E, A, F, W, G>(
    request: &Confirmation,
    prepared: Prepared,
    authorize: A,
    write: W,
) -> Result<Outcome, E>
where
    E: From<String>,
    A: FnOnce(String) -> F,
    F: Future<Output = Result<(), E>>,
    W: FnOnce(String) -> G,
    G: Future<Output = Result<Outcome, String>>,
{
    if prepared.plan_revision != request.plan_revision {
        return Err(E::from(STALE.to_owned()));
    }
    let destructive = match &request.draft.change {
        Change::Drop { name } | Change::Truncate { name } => Some(name),
        _ => None,
    };
    if destructive != request.destructive_target.as_ref() || (prepared.production && !request.production_confirmed) {
        return Err(E::from("Missing production or destructive MySQL partition confirmation".to_owned()));
    }
    let sql = prepared.plan.sql;
    authorize(sql.clone()).await?;
    write(sql).await.map_err(E::from)
}

/// Check out a non-tab connection, select the database and reload the catalog
/// on that very connection. Never use the query batch/transaction retry path.
pub async fn apply<E, A, F>(state: &AppState, request: &Confirmation, authorize: A) -> Result<Outcome, E>
where
    E: From<String>,
    A: FnOnce(String) -> F,
    F: Future<Output = Result<(), E>>,
{
    state.partition_previews.consume(request).await?;
    let target = &request.draft.target;
    let id = &target.connection_id;
    let lifecycle = state.connection_lifecycle_snapshot(id);
    let config = connection_config(state, id).await.ok_or_else(|| "MySQL connection not found".to_owned())?;
    native(&config)?;
    if config.read_only || target.database.trim().is_empty() || target.database.contains('\0') {
        return Err(E::from("MySQL partition target is not writable".to_owned()));
    }
    let key = state.get_or_create_pool(id, Some(&target.database)).await?;
    let Some(PoolKind::Mysql(pool, MysqlMode::Normal | MysqlMode::Bare)) = state.pool_handle(&key).await else {
        return Err(E::from("Expected a native MySQL pool".to_owned()));
    };
    if pool.is_client_session_pool() || pool.is_stateless_http_tunnel() {
        return Err(E::from("Partition changes require an independent stateful MySQL session".to_owned()));
    }
    let mut conn = mysql::get_conn_with_timeout(&pool, pool.checkout_timeout()).await?;
    let prepared = tokio::time::timeout(mysql_browser_explicit_budget(&config), async {
        let status = mysql::ping_session_status_on_conn(&mut conn)
            .await
            .map_err(|_| "Cannot verify MySQL transaction status")?;
        if status.in_transaction || !status.autocommit {
            return Err("Cannot run implicit-commit DDL in an active MySQL transaction".to_owned());
        }
        mysql::select_session_database(&mut conn, &target.database).await?;
        let catalog =
            mysql::partition_catalog::read_on_conn(&mut conn, &target.database, &target.table, target.creating).await?;
        checked_preview(&mut conn, &config, &catalog, lifecycle.generation(), &request.draft).await
    })
    .await
    .map_err(|_| "MySQL partition preflight timed out before execution".to_owned())??;
    dispatch(request, prepared, authorize, |sql| async move {
        crate::query::check_read_only_for_connection(state, &key, &sql).await?;
        if !state.connection_lifecycle_is_current(id, &lifecycle)
            || connection_config(state, id).await.as_ref() != Some(&config)
        {
            return Err(STALE.to_owned());
        }
        // Match DBX's schema-change timeout policy (no read timeout on DDL).
        // A server rejection is definitive; I/O loss is not. Never retry.
        let outcome = match conn.query_drop(sql).await {
            Ok(()) => Outcome::Applied,
            Err(mysql_async::Error::Server(error)) => return Ok(Outcome::Rejected { message: error.to_string() }),
            Err(_) => Outcome::Unknown,
        };
        drop(conn);
        crate::query::object_cache::invalidate_connection_object_cache(&state.storage, id).await;
        Ok(outcome)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::tests::sample;
    use super::*;
    use std::cell::Cell;

    #[test]
    fn mysql_partition_rejection_is_distinct_from_a_lost_reply() {
        let rejected = Outcome::Rejected { message: "row outside new partitions".into() };
        assert_eq!(
            serde_json::to_value(rejected).unwrap(),
            serde_json::json!({"status":"rejected","message":"row outside new partitions"})
        );
        assert_eq!(serde_json::to_value(Outcome::Unknown).unwrap(), serde_json::json!({"status":"unknown"}));
    }

    async fn fixture(tickets: &PreviewTickets) -> (Confirmation, Prepared) {
        let (mut config, catalog, mut draft) = sample();
        config.is_production = true;
        draft.revision = super::super::revision(&draft.target, &config, &catalog, 1).unwrap();
        draft.change = Change::Truncate { name: "p1".into() };
        let preview =
            tickets.issue(super::super::build_preview(&config, &catalog, 1, &draft).unwrap(), &draft).await.unwrap();
        let request = Confirmation {
            draft,
            ticket: preview.ticket,
            plan_revision: preview.prepared.plan_revision.clone(),
            confirmed: true,
            production_confirmed: true,
            destructive_target: Some("p1".into()),
        };
        (request, preview.prepared)
    }

    #[tokio::test]
    async fn mysql_partition_refusals_execute_nothing_and_unknown_is_not_replayed() {
        let tickets = PreviewTickets::default();
        let writes = Cell::new(0);
        for case in ["cancel", "production", "wrongName", "policy", "stale", "expired", "lostReply", "ok"] {
            let (mut request, mut prepared) = fixture(&tickets).await;
            match case {
                "cancel" => request.confirmed = false,
                "production" => request.production_confirmed = false,
                "wrongName" => request.destructive_target = Some("p0".into()),
                "stale" => prepared.plan_revision.clear(),
                "expired" => tickets.0.lock().await.get_mut(&request.ticket).unwrap().0 -= EXPIRY,
                _ => {}
            }
            let before = writes.get();
            let result: Result<Outcome, String> = async {
                tickets.consume(&request).await?;
                dispatch(
                    &request,
                    prepared,
                    |sql| async move {
                        assert_eq!(sql, "ALTER TABLE `orders` TRUNCATE PARTITION `p1`;");
                        if case == "policy" {
                            Err("denied".to_owned())
                        } else {
                            Ok(())
                        }
                    },
                    |sql| {
                        assert!(sql.contains("TRUNCATE PARTITION"));
                        writes.set(writes.get() + 1);
                        std::future::ready(Ok(if case == "ok" { Outcome::Applied } else { Outcome::Unknown }))
                    },
                )
                .await
            }
            .await;
            assert!(tickets.consume(&request).await.is_err());
            match case {
                "ok" => assert_eq!(result, Ok(Outcome::Applied)),
                "lostReply" => assert_eq!(result, Ok(Outcome::Unknown)),
                _ => assert!(result.is_err(), "{case}"),
            }
            assert_eq!(writes.get() - before, i32::from(result.is_ok()));
        }
    }

    #[tokio::test]
    async fn mysql_partition_ticket_is_atomic_and_transport_is_strict() {
        let tickets = PreviewTickets::default();
        let (mut redirected, _) = fixture(&tickets).await;
        redirected.draft.target.connection_id = "another".into();
        assert!(tickets.consume(&redirected).await.is_err());
        let (mut edited, _) = fixture(&tickets).await;
        edited.draft.change = Change::Remove;
        assert!(tickets.consume(&edited).await.is_err());
        let (request, _) = fixture(&tickets).await;
        let (a, b) = tokio::join!(tickets.consume(&request), tickets.consume(&request));
        assert_ne!(a.is_ok(), b.is_ok());
        let mut value = serde_json::json!({"draft":request.draft,"ticket":request.ticket,"planRevision":request.plan_revision,"confirmed":true});
        assert!(serde_json::from_value::<Confirmation>(value.clone()).is_ok());
        value["sql"] = "not an intent".into();
        assert!(serde_json::from_value::<Confirmation>(value).is_err());
    }
}
