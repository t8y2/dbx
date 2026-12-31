//! Overwrite pre-pass for target tables linked by foreign keys inside the transfer.
//!
//! `transfer_table` clears each overwrite target right before copying into it, and the
//! transfer loop visits tables parents first. That order cannot clear a referenced table:
//! SQL Server (4712), MySQL (1701) and PostgreSQL refuse to `TRUNCATE` a table another
//! table's foreign key points at, even when the referencing table is already empty, and a
//! parent cannot lose its rows while a child still references them. This pass empties the
//! linked tables children first before the loop starts, and the loop then skips the
//! per-table clear for them.

use super::*;

/// Empty the overwrite targets that are linked to each other by foreign keys, children first.
///
/// Tables referenced by another selected table are cleared with `DELETE`, the rest with the
/// usual per-database clear statement. Returns the source names of the tables that were
/// cleared; the caller passes `target_cleared = true` to `transfer_table_with_result` for
/// those so they are not cleared a second time. Returns `Err("Cancelled")` when the transfer
/// is cancelled while the metadata is still being read; once clearing starts it runs through.
///
/// Returns an empty set, leaving every table to the per-table clear, when the request is not
/// an overwrite, when no selected target references another, when the foreign key metadata
/// cannot be read, or when a table outside the selection references one of the linked
/// tables: a `DELETE` there could cascade into rows the transfer never selected.
pub async fn clear_foreign_key_linked_overwrite_targets(
    state: &Arc<AppState>,
    request: &TransferRequest,
    tables: &[String],
    target_db_type: DatabaseType,
    target_pool_key: &str,
) -> Result<HashSet<String>, String> {
    super::check_data_charset_transfer(state, request).await?;
    if !overwrite_clear_prepass_enabled(request, tables.len(), &target_db_type)
        || target_foreign_key_checks_disabled_for_pool(target_pool_key)
    {
        return Ok(HashSet::new());
    }

    let mut targets: Vec<(String, String)> = Vec::new();
    for table in tables {
        if is_cancelled(&request.transfer_id).await {
            return Err("Cancelled".to_string());
        }
        let ResolvedTransferTargetTable { name, preexisting } = resolve_transfer_target_table_name(
            state,
            request,
            table,
            target_pool_key,
            &target_db_type,
            request.source_catalog.as_deref(),
            request.target_catalog.as_deref(),
        )
        .await;
        if preexisting {
            targets.push((table.clone(), name));
        }
    }

    let mut edges: Vec<(String, String)> = Vec::new();
    for (_, target_table) in &targets {
        if is_cancelled(&request.transfer_id).await {
            return Err("Cancelled".to_string());
        }
        let foreign_keys = match crate::schema::list_foreign_keys_core(
            state,
            &request.target_connection_id,
            &request.target_database,
            &request.target_schema,
            target_table,
        )
        .await
        {
            Ok(foreign_keys) => foreign_keys,
            Err(error) => {
                log::warn!(
                    "[transfer] overwrite pre-pass skipped: cannot read foreign keys of {target_table}: {error}"
                );
                return Ok(HashSet::new());
            }
        };
        for foreign_key in foreign_keys {
            let referenced_in_target_schema = foreign_key.ref_schema.as_deref().is_none_or(|schema| {
                schema.is_empty()
                    || schema.eq_ignore_ascii_case(&request.target_schema)
                    || schema.eq_ignore_ascii_case(&request.target_database)
            });
            if referenced_in_target_schema
                && foreign_key.ref_table != *target_table
                && targets.iter().any(|(_, name)| *name == foreign_key.ref_table)
            {
                edges.push((target_table.clone(), foreign_key.ref_table));
            }
        }
    }
    edges.sort();
    edges.dedup();
    if edges.is_empty() {
        return Ok(HashSet::new());
    }

    let linked: Vec<String> = targets
        .iter()
        .map(|(_, name)| name.clone())
        .filter(|name| edges.iter().any(|(child, parent)| child == name || parent == name))
        .collect();
    match crate::transfer_rebuild::detect_external_incoming_foreign_keys(
        state,
        target_pool_key,
        &request.target_database,
        &request.target_schema,
        &linked,
        target_db_type,
    )
    .await
    {
        Ok(external) if external.is_empty() => {}
        Ok(external) => {
            log::warn!(
                "[transfer] overwrite pre-pass skipped: {} foreign key(s) from outside the transfer reference the target tables",
                external.len()
            );
            return Ok(HashSet::new());
        }
        Err(error) => {
            log::warn!("[transfer] overwrite pre-pass skipped: cannot check incoming foreign keys: {error}");
            return Ok(HashSet::new());
        }
    }

    let target_quote = opengauss_pool_identifier_quote_for_transfer(
        state,
        &request.target_connection_id,
        target_pool_key,
        &target_db_type,
        Some(&request.transfer_id),
    )
    .await?;
    let source_db_type = get_db_type(state, &request.source_connection_id).await?;
    if is_opengauss_quote_target(state, &request.source_connection_id, &source_db_type).await {
        let source_pool_key =
            state.get_or_create_pool(&request.source_connection_id, Some(&request.source_database)).await?;
        opengauss_pool_identifier_quote_for_transfer(
            state,
            &request.source_connection_id,
            &source_pool_key,
            &source_db_type,
            Some(&request.transfer_id),
        )
        .await?;
    }
    if is_cancelled(&request.transfer_id).await {
        return Err("Cancelled".to_string());
    }
    let mut cleared = HashSet::new();
    for target_table in sort_table_names_by_dependencies(&linked, &edges, false) {
        let referenced = edges.iter().any(|(_, parent)| *parent == target_table);
        let sql = overwrite_pre_pass_clear_sql(
            &target_table,
            &request.target_schema,
            &target_db_type,
            request.target_catalog.as_deref(),
            referenced,
        );
        let sql = opengauss::quote_postgres_ddl(&sql, target_quote.as_deref());
        execute_on_pool(state, target_pool_key, &sql)
            .await
            .map_err(|error| format!("Failed to clear target table '{target_table}' before overwrite: {error}"))?;
        if let Some((source_table, _)) = targets.iter().find(|(_, name)| *name == target_table) {
            cleared.insert(source_table.clone());
        }
    }
    Ok(cleared)
}

fn overwrite_clear_prepass_enabled(
    request: &TransferRequest,
    table_count: usize,
    target_db_type: &DatabaseType,
) -> bool {
    request.mode == TransferMode::Overwrite
        // Structure-only transfers use overwrite for selected schema objects
        // (for example MySQL routines), but must never mutate table rows.
        && should_copy_data(&request.content)
        && !request.drop_target_before_create
        && table_count >= 2
        && !is_mongodb_transfer_type(target_db_type)
}

pub(super) fn overwrite_pre_pass_clear_sql(
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    catalog: Option<&str>,
    referenced: bool,
) -> String {
    if referenced {
        format!("DELETE FROM {}", qualified_table(table, schema, db_type, catalog))
    } else {
        transfer_clear_table_sql(table, schema, db_type, catalog)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transfer::tests::spawn_mock_pg_wire_server_async;
    use serde_json::json;

    fn request(content: TransferContent) -> TransferRequest {
        TransferRequest {
            transfer_id: "transfer-test".into(),
            source_connection_id: "source".into(),
            source_database: "source".into(),
            source_schema: "source".into(),
            source_catalog: None,
            target_connection_id: "target".into(),
            target_database: "target".into(),
            target_schema: "target".into(),
            target_catalog: None,
            tables: vec!["parent".into(), "child".into()],
            create_table: true,
            content,
            objects: None,
            mode: TransferMode::Overwrite,
            target_table_name_case: TransferTableNameCase::Preserve,
            target_column_name_case: TransferColumnNameCase::Preserve,
            quote_target_column_names: true,
            strip_not_null: false,
            transaction_per_table: false,
            ownership_policy: TransferOwnershipPolicy::Preserve,
            batch_size: 1000,
            table_filters: HashMap::new(),
            drop_target_before_create: false,
            drop_target_confirmed: false,
            target_table_names: Default::default(),
            source_views_as_tables: Default::default(),
            oracle_packages: None,
        }
    }

    #[test]
    fn referenced_targets_are_deleted_instead_of_truncated() {
        assert_eq!(
            overwrite_pre_pass_clear_sql("QRTZ_JOB_DETAILS", "dbo", &DatabaseType::SqlServer, None, true),
            "DELETE FROM [dbo].[QRTZ_JOB_DETAILS]"
        );
        assert_eq!(
            overwrite_pre_pass_clear_sql("QRTZ_TRIGGERS", "dbo", &DatabaseType::SqlServer, None, false),
            "TRUNCATE TABLE [dbo].[QRTZ_TRIGGERS]"
        );
        assert_eq!(
            overwrite_pre_pass_clear_sql("EVENTS", "APP", &DatabaseType::Db2, None, false),
            "TRUNCATE TABLE \"APP\".\"EVENTS\" IMMEDIATE"
        );
    }

    #[test]
    fn structure_only_overwrite_does_not_clear_table_rows() {
        let structure_request = request(TransferContent::StructureOnly);
        assert!(!overwrite_clear_prepass_enabled(&structure_request, 2, &DatabaseType::Mysql));
        let data_request = request(TransferContent::StructureAndData);
        assert!(overwrite_clear_prepass_enabled(&data_request, 2, &DatabaseType::Mysql));
    }

    #[tokio::test]
    async fn cancellation_during_opengauss_probe_stops_before_clearing_linked_targets() {
        let probe_started = Arc::new(tokio::sync::Notify::new());
        let allow_probe_finish = Arc::new(tokio::sync::Notify::new());
        let probe_started_server = probe_started.clone();
        let allow_probe_finish_server = allow_probe_finish.clone();

        let (port, server) = spawn_mock_pg_wire_server_async(move |sql| {
            let probe_started = probe_started_server.clone();
            let allow_probe_finish = allow_probe_finish_server.clone();
            async move {
                if sql.contains("datcompatibility") {
                    probe_started.notify_one();
                    allow_probe_finish.notified().await;
                    Ok(vec![vec!["B".into()]])
                } else {
                    Ok(vec![vec!["1".into()]])
                }
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("dbx-overwrite-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));

        let source_config: ConnectionConfig = serde_json::from_value(json!({
            "id": "og-source",
            "name": "openGauss source",
            "db_type": "opengauss",
            "host": "127.0.0.1",
            "port": port,
            "username": "postgres",
            "password": "",
            "database": "b_db"
        }))
        .unwrap();
        let target_db_path = dir.join("target.sqlite");
        crate::db::sqlite::connect_path_create_if_missing(target_db_path.to_str().unwrap()).await.unwrap();
        let target_config: ConnectionConfig = serde_json::from_value(json!({
            "id": "sqlite-target",
            "name": "SQLite target",
            "db_type": "sqlite",
            "host": target_db_path.to_string_lossy(),
            "port": 0,
            "username": "",
            "password": "",
            "database": null
        }))
        .unwrap();
        let source_pool = db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
            std::time::Duration::from_secs(5),
        )
        .await
        .unwrap();
        {
            let mut configs = state.configs.write().await;
            configs.insert(source_config.id.clone(), source_config);
            configs.insert(target_config.id.clone(), target_config);
        }
        state
            .update_connection_pools(|pools| {
                pools.insert("og-source:b_db".into(), PoolKind::Postgres(source_pool));
            })
            .await;

        let target_pool_key = ensure_transfer_pool(&state, "sqlite-target", "main", None).await.unwrap();
        execute_on_pool(&state, &target_pool_key, "CREATE TABLE parent (id INTEGER PRIMARY KEY)").await.unwrap();
        execute_on_pool(
            &state,
            &target_pool_key,
            "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))",
        )
        .await
        .unwrap();
        execute_on_pool(&state, &target_pool_key, "INSERT INTO parent VALUES (1)").await.unwrap();
        execute_on_pool(&state, &target_pool_key, "INSERT INTO child VALUES (10, 1)").await.unwrap();

        let mut req = request(TransferContent::StructureAndData);
        req.transfer_id = format!("cancel-during-probe-{}", uuid::Uuid::new_v4());
        req.source_connection_id = "og-source".into();
        req.source_database = "b_db".into();
        req.source_schema = "public".into();
        req.target_connection_id = "sqlite-target".into();
        req.target_database = "main".into();
        req.target_schema = "main".into();
        let transfer_id = req.transfer_id.clone();

        let state_for_task = state.clone();
        let tables = req.tables.clone();
        let target_pool_for_task = target_pool_key.clone();
        let task = tokio::spawn(async move {
            clear_foreign_key_linked_overwrite_targets(
                &state_for_task,
                &req,
                &tables,
                DatabaseType::Sqlite,
                &target_pool_for_task,
            )
            .await
        });

        probe_started.notified().await;
        set_cancelled(&transfer_id).await;
        allow_probe_finish.notify_one();

        let result = task.await.unwrap();
        clear_cancelled(&transfer_id).await;
        assert_eq!(result, Err("Cancelled".to_string()));

        let parent_rows = execute_read_on_pool(&state, &target_pool_key, "SELECT id FROM parent").await.unwrap();
        let child_rows = execute_read_on_pool(&state, &target_pool_key, "SELECT id FROM child").await.unwrap();
        assert_eq!(parent_rows.rows, vec![vec![json!(1)]]);
        assert_eq!(child_rows.rows, vec![vec![json!(10)]]);

        drop(state);
        let queries = server.await.unwrap();
        assert!(queries.iter().any(|sql| sql.contains("datcompatibility")), "{queries:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn missing_source_config_aborts_before_clearing_linked_targets() {
        let dir = std::env::temp_dir().join(format!("dbx-overwrite-missing-src-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));

        let target_db_path = dir.join("target.sqlite");
        crate::db::sqlite::connect_path_create_if_missing(target_db_path.to_str().unwrap()).await.unwrap();
        let target_config: ConnectionConfig = serde_json::from_value(json!({
            "id": "sqlite-target",
            "name": "SQLite target",
            "db_type": "sqlite",
            "host": target_db_path.to_string_lossy(),
            "port": 0,
            "username": "",
            "password": "",
            "database": null
        }))
        .unwrap();
        state.configs.write().await.insert(target_config.id.clone(), target_config);
        let target_pool_key = ensure_transfer_pool(&state, "sqlite-target", "main", None).await.unwrap();

        execute_on_pool(&state, &target_pool_key, "PRAGMA foreign_keys = ON").await.unwrap();
        execute_on_pool(&state, &target_pool_key, "CREATE TABLE parent (id INTEGER PRIMARY KEY)").await.unwrap();
        execute_on_pool(
            &state,
            &target_pool_key,
            "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))",
        )
        .await
        .unwrap();
        execute_on_pool(&state, &target_pool_key, "INSERT INTO parent VALUES (1)").await.unwrap();
        execute_on_pool(&state, &target_pool_key, "INSERT INTO child VALUES (10, 1)").await.unwrap();

        let mut req = request(TransferContent::StructureAndData);
        req.transfer_id = format!("missing-src-{}", uuid::Uuid::new_v4());
        // Source config is intentionally absent / removed before clearing.
        req.source_connection_id = "removed-source".into();
        req.source_database = "b_db".into();
        req.source_schema = "public".into();
        req.target_connection_id = "sqlite-target".into();
        req.target_database = "main".into();
        req.target_schema = "main".into();

        let err = clear_foreign_key_linked_overwrite_targets(
            &state,
            &req,
            &req.tables,
            DatabaseType::Sqlite,
            &target_pool_key,
        )
        .await
        .expect_err("missing source configuration must abort before clearing linked targets");
        assert!(err.contains("Connection config not found"), "{err}");

        let parent_rows = execute_read_on_pool(&state, &target_pool_key, "SELECT id FROM parent").await.unwrap();
        let child_rows = execute_read_on_pool(&state, &target_pool_key, "SELECT id FROM child").await.unwrap();
        assert_eq!(parent_rows.rows, vec![vec![json!(1)]]);
        assert_eq!(child_rows.rows, vec![vec![json!(10)]]);

        let _ = std::fs::remove_dir_all(dir);
    }
}
