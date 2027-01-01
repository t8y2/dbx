//! Moving tables and other objects from one database to another.

use dbx_core::connection::AppState;
use dbx_core::models::connection::DatabaseType;
use dbx_core::mongo_ops::mongo_list_collections_core;
use dbx_core::query::connection_readonly_name;
use dbx_core::schema::{list_objects_core, list_tables_core};
use dbx_core::transfer::{
    TransferObjectFamily, TransferObjectKind, TransferOwnershipPreview, TransferRequest, TransferStatus,
    check_data_charset_transfer, ensure_transfer_pool, ensure_transfer_source_types_supported, get_db_type,
    is_same_transfer_family, preview_transfer_ownership, set_cancelled, supports_primary_key_upsert,
    supports_transfer_strip_not_null, supports_transfer_target_foreign_key_checks, transfer_object_family,
    transfer_object_kinds, transfer_table_filter_supported, validate_transfer_database_pair,
    validate_transfer_operation_timeout, validate_transfer_request, validate_transfer_target_foreign_key_checks,
    with_transfer_operation_timeout, with_transfer_target_foreign_key_checks_disabled,
};
use dbx_core::transfer_rebuild::{ensure_drop_target_allowed, supports_drop_target_before_create};
use dbx_core::transfer_runner::run_transfer;
use serde::{Deserialize, Serialize};

use crate::session::{Session, Target, configured};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferPair {
    source_connection_id: String,
    target_connection_id: String,
}

/// What a transfer between two connections can do.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferAbilities {
    /// The kinds of objects that can move.
    kinds: Vec<TransferObjectKind>,
    /// Tables that belong together are read one after the other, each as it is then.
    no_snapshot: bool,
    filters: bool,
    upsert: bool,
    rebuild: bool,
    skip_duplicates: bool,
    table_transaction: bool,
    foreign_key_checks: bool,
    strip_not_null: bool,
    /// How long an operation on either side may take, in seconds.
    source_timeout: u64,
    target_timeout: u64,
}

#[derive(Serialize)]
pub(crate) struct TransferObjects {
    kind: TransferObjectKind,
    names: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferRun {
    request: TransferRequest,
    operation_timeout_secs: Option<u64>,
    skip_target_foreign_key_checks: bool,
}

impl Session {
    pub(crate) fn transfer_abilities(&self, pair: TransferPair) -> Result<TransferAbilities, String> {
        self.run(move |state| async move {
            let source = configured(&state, &pair.source_connection_id).await?;
            let target = configured(&state, &pair.target_connection_id).await?;
            let (from, to) = (source.db_type, target.db_type);
            let foreign_key_checks = supports_transfer_target_foreign_key_checks(&target);
            let mysql = to == DatabaseType::Mysql && foreign_key_checks;
            let postgres = Some(TransferObjectFamily::Postgres);
            let scripted = target.init_script.as_deref().is_some_and(|script| !script.trim().is_empty());
            Ok(TransferAbilities {
                kinds: movable_kinds(&from, &to),
                no_snapshot: transfer_object_family(&from) == postgres && transfer_object_family(&to) == postgres,
                filters: transfer_table_filter_supported(&from),
                upsert: supports_primary_key_upsert(&to),
                rebuild: supports_drop_target_before_create(to),
                skip_duplicates: mysql,
                table_transaction: mysql && !scripted,
                foreign_key_checks,
                source_timeout: source.query_timeout_secs,
                target_timeout: target.query_timeout_secs,
                strip_not_null: to != DatabaseType::MongoDb
                    && supports_transfer_strip_not_null(
                        &from,
                        &to,
                        source.driver_profile.as_deref(),
                        target.driver_profile.as_deref(),
                    ),
            })
        })
    }

    /// The objects of a schema that could move, the tables first.
    pub(crate) fn transfer_objects(&self, target: Target) -> Result<Vec<TransferObjects>, String> {
        self.run(move |state| async move {
            let (id, database) = (&target.connection_id, &target.database);
            if get_db_type(&state, id).await? == DatabaseType::MongoDb {
                let collections = mongo_list_collections_core(&state, id, database).await?;
                let names =
                    collections.into_iter().filter(|c| c.kind.as_deref() != Some("bucket")).map(|c| c.name).collect();
                return Ok(vec![TransferObjects { kind: TransferObjectKind::Table, names }]);
            }
            let schema = target.schema.unwrap_or_default();
            let tables = list_tables_core(&state, id, database, &schema, None, None, None, None, None).await?;
            let tables = tables.into_iter().filter(|table| matches!(table.table_type.as_str(), "TABLE" | "BASE TABLE"));
            let mut objects = vec![TransferObjects {
                kind: TransferObjectKind::Table,
                names: tables.map(|table| table.name).collect(),
            }];
            for kind in offered_kinds(&get_db_type(&state, id).await?) {
                let kinds = [serde_json::to_value(kind)
                    .map_err(|error| error.to_string())?
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()];
                // One kind the user may not list does not keep the others away.
                let found =
                    list_objects_core(&state, id, database, &schema, None, None, None, Some(&kinds), None).await;
                let names = found.unwrap_or_default().into_iter().map(|object| object.name).collect();
                objects.push(TransferObjects { kind, names });
            }
            Ok(objects)
        })
    }

    /// What a transfer will do that the user has to agree to. It changes nothing.
    pub(crate) fn preview_transfer(&self, request: TransferRequest) -> Result<TransferOwnershipPreview, String> {
        self.run(move |state| async move {
            validate_transfer_request(&request)?;
            let (from, to) = types(&state, &request).await?;
            let (source, target) = pools(&state, &request).await?;
            preview_transfer_ownership(&state, &request, &from, &to, &source, &target).await
        })
    }

    pub(crate) fn transfer(&self, run: TransferRun) -> Result<String, String> {
        self.start(move |state, task| async move {
            let TransferRun { mut request, operation_timeout_secs, skip_target_foreign_key_checks } = run;
            let id = uuid::Uuid::new_v4().to_string();
            request.transfer_id = id.clone();
            check_data_charset_transfer(&state, &request).await?;
            validate_transfer_request(&request)?;
            validate_transfer_operation_timeout(operation_timeout_secs)?;
            validate_transfer_target_foreign_key_checks(&state, &request, skip_target_foreign_key_checks).await?;
            if let Some(name) = connection_readonly_name(&state, &request.target_connection_id).await {
                return Err(format!(
                    "Read-only mode: target connection '{name}' has read-only protection enabled. Transfer blocked."
                ));
            }
            let (from, to) = types(&state, &request).await?;
            ensure_drop_target_allowed(
                &state,
                &request.target_connection_id,
                &request.target_database,
                to,
                request.drop_target_before_create,
                request.drop_target_confirmed,
            )
            .await?;
            let (source, target) = pools(&state, &request).await?;
            with_transfer_operation_timeout(
                operation_timeout_secs,
                ensure_transfer_source_types_supported(&state, &request, &source),
            )
            .await?;
            let unchecked = skip_target_foreign_key_checks.then(|| target.clone());
            let mut table = String::new();
            let hear = {
                let task = task.clone();
                move |progress: dbx_core::transfer::TransferProgress| {
                    // The log has a line for every table and every failure.
                    if matches!(progress.status, TransferStatus::Error) || progress.table != table {
                        task.tell(&progress);
                    } else {
                        task.report(&progress);
                    }
                    table = progress.table;
                }
            };
            let transfer = with_transfer_target_foreign_key_checks_disabled(
                unchecked,
                run_transfer(state, request, from, to, source, target, None, operation_timeout_secs, hear),
            );
            let end = task.until_cancelled(transfer, async || set_cancelled(&id).await).await;
            task.report(&end);
            match end.status {
                TransferStatus::Cancelled => Err("Transfer cancelled".into()),
                TransferStatus::Error => Err(end.error.unwrap_or_else(|| "Transfer failed".into())),
                _ => Ok(()),
            }
        })
    }
}

async fn types(state: &AppState, request: &TransferRequest) -> Result<(DatabaseType, DatabaseType), String> {
    let from = get_db_type(state, &request.source_connection_id).await?;
    let to = get_db_type(state, &request.target_connection_id).await?;
    validate_transfer_database_pair(request, &from, &to)?;
    Ok((from, to))
}

async fn pools(state: &AppState, request: &TransferRequest) -> Result<(String, String), String> {
    let source = ensure_transfer_pool(
        state,
        &request.source_connection_id,
        &request.source_database,
        request.source_catalog.as_deref(),
    );
    let source = source.await?;
    let target = ensure_transfer_pool(
        state,
        &request.target_connection_id,
        &request.target_database,
        request.target_catalog.as_deref(),
    );
    Ok((source, target.await?))
}

/// The kinds besides tables that are listed. The packages of Oracle need a review of their
/// own, which this client does not have.
fn offered_kinds(database_type: &DatabaseType) -> Vec<TransferObjectKind> {
    use TransferObjectKind::{Package, PackageBody, Table};
    let mut kinds = transfer_object_kinds(database_type);
    kinds.retain(|kind| !matches!(kind, Table | Package | PackageBody));
    kinds
}

fn movable_kinds(from: &DatabaseType, to: &DatabaseType) -> Vec<TransferObjectKind> {
    use TransferObjectFamily::Postgres;
    let (mut kinds, there) = (offered_kinds(from), offered_kinds(to));
    kinds.retain(|kind| there.contains(kind));
    if !is_same_transfer_family(from, to) {
        // Sequences are the only objects whose statements are the same everywhere, and the
        // core writes none for PostgreSQL.
        let postgres = [from, to].iter().any(|side| transfer_object_family(side) == Some(Postgres));
        kinds.retain(|kind| *kind == TransferObjectKind::Sequence && !postgres);
    }
    kinds.insert(0, TransferObjectKind::Table);
    kinds
}

#[cfg(test)]
mod tests {
    use super::movable_kinds;
    use dbx_core::models::connection::DatabaseType::{Mysql, Oracle, Postgres, SqlServer, Sqlite};
    use dbx_core::transfer::TransferObjectKind::{Sequence, Table, View};

    #[test]
    fn views_move_between_relatives_only() {
        assert!(movable_kinds(&Postgres, &Postgres).contains(&View));
        assert!(!movable_kinds(&Mysql, &Mysql).contains(&Sequence), "MySQL has none");
        assert_eq!(movable_kinds(&Postgres, &Mysql), [Table]);
        assert_eq!(movable_kinds(&Postgres, &SqlServer), [Table]);
        assert_eq!(movable_kinds(&Oracle, &SqlServer), [Table, Sequence]);
        assert_eq!(movable_kinds(&Postgres, &Sqlite), [Table]);
    }
}
