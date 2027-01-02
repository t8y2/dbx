//! Prepare target CREATE TABLE, secondary indexes and deferred foreign keys without executing DDL.
//!
//! The transfer pass and the structure-only SQL preview share this planning helper.
//! Staging names are unique per attempt. Execution re-reads source and target metadata
//! and repeats the fail-closed checks before applying the plan.

use super::*;

fn xugu_table_ddl_is_unavailable(sql: &str) -> bool {
    sql.trim().is_empty() || sql.contains("XuguDB did not expose enough metadata to reconstruct")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PreparedTableDdl {
    pub ddl: String,
    pub reused_source_ddl: bool,
    #[serde(skip)]
    pub(super) staged_table: Option<mysql_dameng::StagedTable>,
    pub deferred_fk_alters: Vec<String>,
    pub deferred_fk_names: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_evidence: Option<serde_json::Value>,
}

async fn target_takes_expression_defaults(state: &AppState, request: &TransferRequest) -> bool {
    let catalog = request.target_catalog.as_deref();
    let Ok(pool) = ensure_transfer_pool(state, &request.target_connection_id, &request.target_database, catalog).await
    else {
        return false;
    };
    // Cross-dialect CREATE TABLE leaves engine selection to the target session.
    let Ok(result) = execute_read_on_pool(state, &pool, "SELECT VERSION(), @@SESSION.default_storage_engine").await
    else {
        return false;
    };
    result.rows.first().is_some_and(|row| match row.as_slice() {
        [version, engine] => version
            .as_str()
            .zip(engine.as_str())
            .is_some_and(|(version, engine)| mysql_takes_expression_defaults(version, engine)),
        _ => false,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_table_ddl(
    state: &AppState,
    request: &TransferRequest,
    table: &str,
    target_table: &str,
    source_db_type: &DatabaseType,
    target_db_type: &DatabaseType,
    source_pool_key: &str,
    columns: &[db::ColumnInfo],
    table_comment: Option<&str>,
    known_foreign_keys: &HashMap<String, Vec<db::ForeignKeyInfo>>,
    source_quote: Option<&str>,
) -> Result<PreparedTableDdl, String> {
    prepare_table_ddl_for_session(
        state,
        request,
        table,
        target_table,
        source_db_type,
        target_db_type,
        source_pool_key,
        columns,
        table_comment,
        known_foreign_keys,
        source_quote,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_table_ddl_for_session(
    state: &AppState,
    request: &TransferRequest,
    table: &str,
    target_table: &str,
    source_db_type: &DatabaseType,
    target_db_type: &DatabaseType,
    source_pool_key: &str,
    columns: &[db::ColumnInfo],
    table_comment: Option<&str>,
    known_foreign_keys: &HashMap<String, Vec<db::ForeignKeyInfo>>,
    source_quote: Option<&str>,
    metadata_session: Option<&str>,
) -> Result<PreparedTableDdl, String> {
    if mysql_xugu::is_pair(source_db_type, target_db_type) {
        let ddl = crate::schema::get_table_transfer_ddl_core(
            state,
            &request.source_connection_id,
            &request.source_database,
            &request.source_schema,
            table,
        )
        .await
        .map_err(|error| format!("Cannot read complete MySQL DDL for '{table}': {error}"))?;
        return mysql_xugu::prepare(&ddl, columns, &request.target_schema, target_table, request.strip_not_null);
    }
    if oracle_xugu::is_pair(source_db_type, target_db_type) {
        let ddl = oracle_xugu::source_ddl(state, request, source_pool_key, table).await?;
        return oracle_xugu::prepare(
            &ddl,
            columns,
            &request.source_schema,
            table,
            &request.target_schema,
            target_table,
            table_comment,
            request.strip_not_null,
        );
    }
    let source_columns = if request.has_package_selection() {
        Some(serde_json::to_value(columns).map_err(|error| error.to_string())?)
    } else {
        None
    };
    let rebuild = request.drop_target_before_create;
    let staged_table = if matches!((source_db_type, target_db_type), (DatabaseType::Mysql, DatabaseType::Dameng)) {
        mysql_dameng::prepare_indexes(state, request, source_pool_key, table, target_table, columns).await?
    } else {
        None
    };
    // Every column reference below (CREATE TABLE, keys) uses the target-side names.
    let target_columns = request.target_columns(columns);
    let columns = target_columns.as_slice();

    let (source_driver_profile, target_driver_profile) = {
        let configs = state.configs.read().await;
        (
            configs.get(&request.source_connection_id).and_then(|config| config.driver_profile.clone()),
            configs.get(&request.target_connection_id).and_then(|config| config.driver_profile.clone()),
        )
    };
    // Doris uses a table model and distribution clause instead of MySQL inline
    // keys. Use the same converted column names for preview, creation and writes.
    if mysql_doris::is_pair(
        source_db_type,
        target_db_type,
        source_driver_profile.as_deref(),
        target_driver_profile.as_deref(),
    ) {
        mysql_doris::validate_target(request)?;
        let ddl = mysql_doris::create_table(columns, target_table, table_comment)?;
        return Ok(PreparedTableDdl {
            ddl,
            reused_source_ddl: false,
            staged_table: None,
            deferred_fk_alters: vec![],
            deferred_fk_names: vec![],
            source_evidence: None,
        });
    }

    // Materializing a view copies its projection only. In particular, a
    // rebuild must not try to read foreign keys for a nonexistent base table.
    let materialize_view = request.source_views_as_tables.contains(table);
    let foreign_keys = if materialize_view {
        Vec::new()
    } else if let Some(foreign_keys) = known_foreign_keys.get(table) {
        foreign_keys.clone()
    } else if rebuild {
        // Strict for rebuilds: silently dropping foreign keys the inspection failed on
        // would produce a rebuilt table that enforces fewer constraints than the source.
        crate::schema::list_foreign_keys_core(
            state,
            &request.source_connection_id,
            &request.source_database,
            &request.source_schema,
            table,
        )
        .await
        .map_err(|e| format!("Failed to inspect source foreign keys for table '{table}' before rebuilding: {e}"))?
    } else if supports_deferred_mysql_foreign_keys(target_db_type) {
        // Ordinary MySQL-family targets keep the legacy best-effort behavior: fall back
        // to the generated DDL without foreign keys when the inspection fails. Other
        // targets never use the foreign keys, so no query is issued at all.
        match crate::schema::list_foreign_keys_core(
            state,
            &request.source_connection_id,
            &request.source_database,
            &request.source_schema,
            table,
        )
        .await
        {
            Ok(foreign_keys) => foreign_keys,
            Err(e) => {
                log::warn!("[transfer] failed to inspect source foreign keys for {table}: {e}");
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };

    let can_reuse = !materialize_view
        && can_reuse_source_table_ddl(
            source_db_type,
            target_db_type,
            source_driver_profile.as_deref(),
            target_driver_profile.as_deref(),
            target_table == table && request.preserves_column_names(),
        )
        && (request.quote_target_column_names
            || !matches!(target_db_type, DatabaseType::Gaussdb | DatabaseType::OpenGauss));
    let effective_strip_not_null = request.strip_not_null
        && supports_transfer_strip_not_null(
            source_db_type,
            target_db_type,
            source_driver_profile.as_deref(),
            target_driver_profile.as_deref(),
        );

    // A rebuild recreates the source structure exactly. When the structure comes from
    // the source DDL (the `can_reuse` path) the column list is only used for data
    // mapping, so an empty list is fine — the DDL is read directly from the source. Only
    // when the DDL must be *generated* from the column list does incomplete metadata
    // become fatal, because there would be nothing to build the CREATE TABLE from.
    if rebuild && !can_reuse {
        let incomplete = columns.is_empty()
            || columns.iter().any(|column| column.name.trim().is_empty() || column.data_type.trim().is_empty());
        if incomplete {
            return Err(format!(
                "Cannot rebuild table '{target_table}': the source returned incomplete column metadata, and the \
                 target cannot reuse the source DDL."
            ));
        }
    }

    let mut reused_source_ddl = false;
    let mut source_definition = None;
    let mut oceanbase_options = false;
    let ddl = if can_reuse {
        let (source_ddl, source_ddl_was_read) = if let Some(catalog) =
            resolve_external_transfer_catalog(request.source_catalog.as_deref(), source_db_type)
        {
            // Doris/StarRocks external catalog: read DDL directly via
            // SHOW CREATE TABLE catalog.database.table using the existing source
            // pool (bare MySQL — addresses any catalog).
            let pool = {
                let pool =
                    state.pool_handle(source_pool_key).await.ok_or_else(|| "Source pool not found".to_string())?;
                let PoolKind::Mysql(p, _) = &pool else {
                    return Err("Source pool must be MySQL-family for catalog DDL".to_string());
                };
                p.clone()
            };
            match db::doris::get_catalog_table_ddl(&pool, catalog, &request.source_database, table).await {
                Ok(ddl) => (ddl, true),
                Err(err) => {
                    log::warn!(
                        "[transfer] catalog DDL read failed for {table} in catalog '{catalog}': {err}; falling back to generated DDL"
                    );
                    (
                        generate_create_table_ddl_with_column_quoting(
                            columns,
                            target_table,
                            &request.source_schema,
                            &request.target_schema,
                            target_db_type,
                            source_db_type,
                            table_comment,
                            request.target_catalog.as_deref(),
                            request.quote_target_column_names,
                        ),
                        false,
                    )
                }
            }
        } else {
            let partition_ddl = if !rebuild
                && *source_db_type == DatabaseType::Postgres
                && target_db_type.is_native_postgres_profile(target_driver_profile.as_deref())
            {
                crate::schema::get_postgres_selected_partition_ddl(
                    state,
                    &request.source_connection_id,
                    &request.source_database,
                    &request.source_schema,
                    table,
                    &request.tables,
                    crate::schema::SelectedPartitionDdl::Transfer,
                )
                .await?
            } else {
                None
            };
            let source_ddl = match partition_ddl {
                Some(ddl) => Ok(ddl),
                None => {
                    crate::schema::get_table_transfer_ddl_for_session(
                        state,
                        &request.source_connection_id,
                        &request.source_database,
                        &request.source_schema,
                        table,
                        metadata_session,
                    )
                    .await
                }
            };
            match source_ddl {
                Ok(ddl)
                    if matches!((source_db_type, target_db_type), (DatabaseType::Xugu, DatabaseType::Xugu))
                        && xugu_table_ddl_is_unavailable(&ddl) =>
                {
                    return Err(format!(
                        "Cannot transfer Xugu table '{table}': the source Agent could not return complete table DDL. \
                         Check metadata privileges and retry; generating a reduced table definition could lose identity, \
                         constraints, indexes, or partitioning."
                    ));
                }
                Ok(ddl) => (ddl, true),
                Err(e)
                    if rebuild
                        || matches!((source_db_type, target_db_type), (DatabaseType::H2, DatabaseType::H2))
                        || matches!((source_db_type, target_db_type), (DatabaseType::Xugu, DatabaseType::Xugu)) =>
                {
                    // Rebuilds and H2-to-H2 transfers must not silently discard source
                    // constraints or generated columns when native DDL cannot be read.
                    return Err(format!("Failed to read source DDL for table '{table}' before creating target: {e}"));
                }
                Err(_) => (
                    generate_create_table_ddl_with_column_quoting(
                        columns,
                        target_table,
                        &request.source_schema,
                        &request.target_schema,
                        target_db_type,
                        source_db_type,
                        table_comment,
                        request.target_catalog.as_deref(),
                        request.quote_target_column_names,
                    ),
                    false,
                ),
            }
        };
        if source_columns.is_some() && source_ddl_was_read {
            source_definition = Some(source_ddl.clone());
        }
        // Keep the existing PostgreSQL planner and statement splitter on PG identifiers.
        let source_ddl = if source_ddl_was_read && source_quote == Some("`") {
            opengauss::normalize_opengauss_ddl(&source_ddl)
        } else {
            std::borrow::Cow::Borrowed(source_ddl.as_str())
        };
        oceanbase_options = source_ddl_was_read && contains_oceanbase_mysql_table_options(&source_ddl);
        if oceanbase_options && !db::oceanbase_mysql::is_profile(target_db_type, target_driver_profile.as_deref()) {
            generate_create_table_ddl_with_column_quoting(
                columns,
                target_table,
                &request.source_schema,
                &request.target_schema,
                target_db_type,
                source_db_type,
                table_comment,
                request.target_catalog.as_deref(),
                request.quote_target_column_names,
            )
        } else if let Some(rewritten) = rewrite_transfer_source_table_ddl(
            &source_ddl,
            &request.source_schema,
            &request.target_schema,
            source_db_type,
            target_db_type,
            table,
            target_table,
        ) {
            reused_source_ddl = source_ddl_was_read;
            // openGauss's `pg_get_tabledef()` DDL carries storage options the PG-compatible
            // targets reject (`WITH (orientation=row, compression=no)` → #9037). The profiles
            // are passed in because a plain PostgreSQL connection profiled as openGauss reads
            // that same DDL.
            normalize_reused_opengauss_table_ddl(
                &rewritten,
                source_db_type,
                source_driver_profile.as_deref(),
                target_db_type,
                target_driver_profile.as_deref(),
            )
        } else {
            // The reused DDL's CREATE TABLE head could not be renamed safely; fall back
            // to the generated DDL rather than creating the table under the wrong name.
            generate_create_table_ddl_with_column_quoting(
                columns,
                target_table,
                &request.source_schema,
                &request.target_schema,
                target_db_type,
                source_db_type,
                table_comment,
                request.target_catalog.as_deref(),
                request.quote_target_column_names,
            )
        }
    } else {
        let expression_defaults = is_postgres_transfer_dialect(source_db_type)
            && *target_db_type == DatabaseType::Mysql
            && columns.iter().any(|column| column.column_default.is_some())
            && target_takes_expression_defaults(state, request).await;
        generate_create_table_ddl_with_source_profile(
            columns,
            staged_table.as_ref().map_or(target_table, |stage| stage.name.as_str()),
            &request.source_schema,
            &request.target_schema,
            target_db_type,
            source_db_type,
            source_driver_profile.as_deref(),
            table_comment,
            request.target_catalog.as_deref(),
            request.quote_target_column_names,
            effective_strip_not_null,
            expression_defaults,
        )
    };

    // PostgreSQL's IF NOT EXISTS also suppresses a conflict with an index or
    // sequence. Let the executor see the failure and verify the target kind.
    let mut ddl = if *target_db_type == DatabaseType::Postgres {
        match ddl.strip_prefix("CREATE TABLE IF NOT EXISTS ") {
            Some(tail) => format!("CREATE TABLE {tail}"),
            None => ddl,
        }
    } else {
        ddl
    };

    if !reused_source_ddl {
        if let Some(sql) = oceanbase_indexes::index_query(
            request,
            table,
            source_db_type,
            source_driver_profile.as_deref(),
            target_db_type,
            target_driver_profile.as_deref(),
            oceanbase_options,
        ) {
            let result = execute_read_on_pool(state, source_pool_key, &sql)
                .await
                .map_err(|e| format!("Failed to inspect OceanBase indexes for table '{table}': {e}"))?;
            oceanbase_indexes::append_to_ddl(&mut ddl, &result, columns, request.target_column_name_case)
                .map_err(|e| format!("Cannot transfer OceanBase indexes for table '{table}': {e}"))?;
        }
    }

    // MySQL-family targets: defer the foreign keys to ALTER statements so the table
    // creation order never has to satisfy foreign key dependencies (a foreign key cycle
    // has no valid CREATE TABLE order at all). The rebuild path above guarantees the
    // metadata behind `foreign_keys` is trustworthy before anything is stripped.
    let mut deferred_fk_alters = Vec::new();
    let mut deferred_fk_names = Vec::new();
    if supports_deferred_mysql_foreign_keys(target_db_type) && !foreign_keys.is_empty() {
        // Reused SHOW CREATE text follows the source's literal syntax, while
        // a locally generated definition already uses the target's dialect.
        let ddl_dialect = if reused_source_ddl { source_db_type } else { target_db_type };
        ddl = strip_inline_foreign_key_constraint_lines(&ddl, ddl_dialect);
        deferred_fk_names = group_foreign_keys_by_constraint_name(&foreign_keys)
            .into_iter()
            .map(|(name, _)| name.to_string())
            .collect();
        deferred_fk_alters =
            generate_mysql_foreign_key_alter_statements(&foreign_keys, request, target_table, target_db_type);
    }

    let source_evidence = source_columns.map(|columns| {
        serde_json::json!({
            "columns": columns,
            "tableComment": table_comment,
            "foreignKeys": foreign_keys,
            "sourceDdl": source_definition,
            "sourceDriverProfile": source_driver_profile,
            "targetDriverProfile": target_driver_profile,
            "stripNotNull": effective_strip_not_null,
        })
    });
    Ok(PreparedTableDdl {
        ddl,
        reused_source_ddl,
        staged_table,
        deferred_fk_alters,
        deferred_fk_names,
        source_evidence,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn state_fixture() -> (Arc<AppState>, tempfile::TempDir) {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));
        (state, directory)
    }

    fn request(rebuild: bool) -> TransferRequest {
        serde_json::from_value(json!({
            "transferId": "ddl-plan-test",
            "sourceConnectionId": "source", "sourceDatabase": "main", "sourceSchema": "main",
            "targetConnectionId": "target", "targetDatabase": "main", "targetSchema": "main",
            "tables": ["child", "Parent"], "createTable": true, "content": "structureAndData",
            "mode": "append", "batchSize": 10, "dropTargetBeforeCreate": rebuild,
            "dropTargetConfirmed": true
        }))
        .unwrap()
    }

    fn columns() -> Vec<db::ColumnInfo> {
        vec![
            db::ColumnInfo {
                name: "id".into(),
                data_type: "INTEGER".into(),
                is_primary_key: true,
                ..Default::default()
            },
            db::ColumnInfo { name: "parent_id".into(), data_type: "INTEGER".into(), ..Default::default() },
        ]
    }

    async fn register_mysql_doris_pair(state: &AppState) {
        for (id, profile) in [("source", "mysql"), ("target", "doris")] {
            let config: ConnectionConfig = serde_json::from_value(json!({
                "id": id, "name": id, "db_type": "mysql", "driver_profile": profile, "host": "localhost",
                "port": 3306, "username": "", "password": "", "database": null,
                "one_time": false, "save_password": false, "read_only": false
            }))
            .unwrap();
            state.configs.write().await.insert(id.into(), config);
        }
    }

    #[tokio::test]
    async fn mysql_doris_profile_plans_native_keys_for_renamed_tables_without_source_ddl() {
        let (state, _directory) = state_fixture().await;
        register_mysql_doris_pair(&state).await;
        let mut request = request(false);
        request.target_column_name_case = TransferColumnNameCase::Upper;
        validate_transfer_database_pair(&request, &DatabaseType::Mysql, &DatabaseType::Mysql).unwrap();
        let prepared = prepare_table_ddl(
            &state,
            &request,
            "child",
            "renamed",
            &DatabaseType::Mysql,
            &DatabaseType::Mysql,
            "unused-source-pool",
            &columns(),
            Some("notes"),
            &HashMap::new(),
            None,
        )
        .await
        .unwrap();
        assert!(!prepared.reused_source_ddl);
        assert!(prepared.staged_table.is_none());
        assert!(prepared.deferred_fk_alters.is_empty());
        assert!(prepared.ddl.starts_with("CREATE TABLE `renamed` ("));
        assert!(prepared.ddl.contains("`PARENT_ID` INT NOT NULL"));
        assert!(prepared.ddl.contains("ENGINE=OLAP\nUNIQUE KEY (`ID`)\nCOMMENT 'notes'"));
        assert!(prepared.ddl.ends_with("DISTRIBUTED BY HASH (`ID`) BUCKETS AUTO"));
    }

    #[test]
    fn mysql_doris_planner_only_accepts_the_supported_driver_profile() {
        use DatabaseType::{Doris, Mysql};
        assert!(validate_transfer_database_pair(&request(false), &Mysql, &Doris).is_err());
        assert!(!mysql_doris::is_pair(&Mysql, &Doris, None, None));
        assert!(mysql_doris::is_pair(&Mysql, &Mysql, None, Some("DORIS")));
        for profile in [None, Some("mysql"), Some("selectdb"), Some("dolt"), Some("starrocks")] {
            assert!(!mysql_doris::is_pair(&Mysql, &Mysql, None, profile));
        }
        assert!(!mysql_doris::is_pair(&Mysql, &Mysql, Some("oceanbase"), Some("doris")));
    }

    #[test]
    fn mysql_profile_doris_uses_the_write_database_and_rejects_rebuilds() {
        let mut req = request(false);
        mysql_doris::validate_target(&req).unwrap();
        req.target_schema = "other".into();
        assert!(mysql_doris::validate_target(&req).is_err());
        req.target_schema.clear();
        req.target_catalog = Some("external".into());
        assert!(mysql_doris::validate_target(&req).is_err());
        req.target_catalog = Some("internal".into());
        mysql_doris::validate_target(&req).unwrap();
        req.drop_target_before_create = true;
        assert_eq!(mysql_doris::validate_target(&req).unwrap_err(), mysql_doris::rebuild_error());
    }

    #[tokio::test]
    async fn checks_doris_database_before_looking_up_an_existing_table() {
        let (state, _directory) = state_fixture().await;
        register_mysql_doris_pair(&state).await;
        let mut req = request(false);
        req.mode = TransferMode::Overwrite;
        req.target_schema = "other".into();
        let mysql = DatabaseType::Mysql;
        let expected = mysql_doris::validate_target(&req).unwrap_err();
        let preview = Box::pin(preview_transfer_ownership(&state, &req, &mysql, &mysql, "src", "dst")).await;
        assert_eq!(preview.unwrap_err(), expected);
        // Data-only writes never call the DDL planner.
        req.create_table = false;
        req.content = TransferContent::DataOnly;
        let result = Box::pin(transfer_table(
            &state,
            &req,
            "child",
            0,
            &mysql,
            &mysql,
            "src",
            "dst",
            &HashMap::new(),
            &mut Vec::new(),
            None,
            |_| {},
        ))
        .await;
        assert_eq!(result.unwrap_err(), expected);
    }

    #[tokio::test]
    async fn rejects_profiled_doris_rebuild_before_preview_or_renaming_a_table() {
        let (state, _directory) = state_fixture().await;
        register_mysql_doris_pair(&state).await;
        let request = request(true);
        let target = DatabaseType::Mysql;
        let preview = Box::pin(build_rebuild_preview(&state, &request, &target, "unused-target-pool")).await;
        assert_eq!(preview.unwrap_err(), mysql_doris::rebuild_error());
        let rename =
            Box::pin(rename_tables_to_backup(&state, &request, &request.tables, target, "unused-target-pool", |_| {}))
                .await;
        assert_eq!(rename.unwrap_err(), mysql_doris::rebuild_error());
    }

    #[tokio::test]
    async fn package_table_plans_keep_generation_inputs_without_changing_legacy_payloads() {
        let (state, _directory) = state_fixture().await;
        let mut request = request(false);
        let source_columns = columns();
        let known = HashMap::from([("child".into(), Vec::new())]);
        let ordinary = prepare_table_ddl(
            &state,
            &request,
            "child",
            "renamed",
            &DatabaseType::Oracle,
            &DatabaseType::OceanbaseOracle,
            "unused-source-pool",
            &source_columns,
            Some("source comment"),
            &known,
            None,
        )
        .await
        .unwrap();
        assert!(ordinary.source_evidence.is_none());
        assert!(serde_json::to_value(&ordinary).unwrap().get("source_evidence").is_none());
        request.objects =
            Some(vec![TransferObjectSelection { object_type: TransferObjectKind::Package, names: vec!["P".into()] }]);
        let reviewed = prepare_table_ddl(
            &state,
            &request,
            "child",
            "renamed",
            &DatabaseType::Oracle,
            &DatabaseType::OceanbaseOracle,
            "unused-source-pool",
            &source_columns,
            Some("source comment"),
            &known,
            None,
        )
        .await
        .unwrap();
        assert_eq!(reviewed.ddl, ordinary.ddl);
        assert!(!reviewed.reused_source_ddl);
        let evidence = reviewed.source_evidence.unwrap();
        assert_eq!(evidence["columns"], serde_json::to_value(&source_columns).unwrap());
        assert_eq!(evidence["tableComment"], "source comment");
        assert!(evidence["sourceDdl"].is_null());
        let changed = prepare_table_ddl(
            &state,
            &request,
            "child",
            "renamed",
            &DatabaseType::Oracle,
            &DatabaseType::OceanbaseOracle,
            "unused-source-pool",
            &source_columns,
            Some("changed comment"),
            &known,
            None,
        )
        .await
        .unwrap();
        assert_ne!(changed.source_evidence.unwrap(), evidence);
    }

    #[test]
    fn generic_mysql_renames_still_inspect_the_source_ddl_for_oceanbase_indexes() {
        let mut req = request(false);
        req.source_schema = "tenant".into();
        req.target_column_name_case = TransferColumnNameCase::Upper;
        let mysql = DatabaseType::Mysql;
        // MySQL rewrites the table header, so neither a new name nor case
        // conversion stops the planner from inspecting the source definition.
        for target in ["child", "renamed"] {
            let preserve = target == "child" && req.preserves_column_names();
            assert!(can_reuse_source_table_ddl(&mysql, &mysql, None, Some("mariadb"), preserve));
        }
        let ddl = "CREATE TABLE `child` (`id` INT PRIMARY KEY, `parent_id` INT) REPLICA_NUM = 3";
        let detected = contains_oceanbase_mysql_table_options(ddl);
        let query = oceanbase_indexes::index_query(&req, "child", &mysql, None, &mysql, Some("mariadb"), detected);
        assert_eq!(query.as_deref(), Some("SHOW INDEX FROM `tenant`.`child`"));
        assert!(oceanbase_indexes::index_query(&req, "child", &mysql, None, &mysql, None, false).is_none());
    }

    #[test]
    fn index_identifiers_cannot_hide_or_fake_oceanbase_options() {
        let mysql = "CREATE TABLE `child` (`id` int, KEY `REPLICA_NUM=2` (`id`)) ENGINE=InnoDB";
        let oceanbase = "CREATE TABLE `child` (`id` int, KEY `by#id` (`id`)) REPLICA_NUM = 3";
        assert!(!contains_oceanbase_mysql_table_options(mysql));
        assert!(!contains_oceanbase_mysql_table_options(
            "CREATE TABLE `t` (`id` int) PARTITION BY LIST(`id`) (PARTITION `PCTFREE=1` VALUES IN (1))"
        ));
        assert!(contains_oceanbase_mysql_table_options(oceanbase));
    }

    #[tokio::test]
    async fn explicit_oceanbase_cannot_silently_drop_indexes_if_the_source_query_fails() {
        let (state, _directory) = state_fixture().await;
        for (id, profile) in [("source", "oceanbase"), ("target", "tidb")] {
            let config: ConnectionConfig = serde_json::from_value(json!({
                "id": id, "name": id, "db_type": "mysql", "driver_profile": profile, "host": "localhost",
                "port": 3306, "username": "", "password": "", "database": null,
                "one_time": false, "save_password": false, "read_only": false
            }))
            .unwrap();
            state.configs.write().await.insert(id.into(), config);
        }
        let error = prepare_table_ddl(
            &state,
            &request(false),
            "child",
            "renamed",
            &DatabaseType::Mysql,
            &DatabaseType::Mysql,
            "missing-source-pool",
            &columns(),
            None,
            &HashMap::from([("child".into(), Vec::new())]),
            None,
        )
        .await
        .unwrap_err();
        assert!(error.contains("Failed to inspect OceanBase indexes for table 'child'"), "{error}");
    }

    #[tokio::test]
    async fn prepared_sqlite_ddl_preserves_source_foreign_keys_without_mutating_source() {
        let (state, directory) = state_fixture().await;
        let path = directory.path().join("source.db");
        let pool = crate::db::sqlite::connect_path_create_if_missing(path.to_str().unwrap()).await.unwrap();
        pool.with_connection(|connection| {
            connection
                .execute_batch(
                    "PRAGMA foreign_keys = ON;
                     CREATE TABLE Parent (id INTEGER PRIMARY KEY);
                     CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES Parent(id) ON DELETE CASCADE);
                     INSERT INTO Parent VALUES (7);
                     INSERT INTO child VALUES (11, 7);",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "source", "name": "source", "db_type": "sqlite", "host": path.to_str().unwrap(),
            "port": 0, "username": "", "password": "", "database": null,
            "one_time": false, "save_password": false, "read_only": false
        }))
        .unwrap();
        state.configs.write().await.insert("source".into(), config);
        let source_pool_key = ensure_transfer_pool(&state, "source", "main", None).await.unwrap();
        let columns = crate::db::sqlite::get_columns(&pool, "main", "child").await.unwrap();
        let prepared = prepare_table_ddl(
            &state,
            &request(true),
            "child",
            "child",
            &DatabaseType::Sqlite,
            &DatabaseType::Sqlite,
            &source_pool_key,
            &columns,
            None,
            &HashMap::new(),
            None,
        )
        .await
        .unwrap();
        let source_rows = crate::db::sqlite::execute_query(&pool, "SELECT id, parent_id FROM child").await.unwrap();
        assert_eq!(source_rows.rows, vec![vec![json!(11), json!(7)]]);

        let target =
            crate::db::sqlite::connect_path_create_if_missing(directory.path().join("target.db").to_str().unwrap())
                .await
                .unwrap();
        target
            .with_connection(|connection| {
                connection
                    .execute_batch("PRAGMA foreign_keys = ON; CREATE TABLE Parent (id INTEGER PRIMARY KEY);")
                    .map_err(|error| error.to_string())?;
                connection.execute_batch(&prepared.ddl).map_err(|error| error.to_string())
            })
            .unwrap();
        let foreign_keys = crate::db::sqlite::list_foreign_keys(&target, "main", "child").await.unwrap();
        assert_eq!(foreign_keys.len(), 1, "source FK must survive the prepared CREATE TABLE: {}", prepared.ddl);
        assert_eq!(foreign_keys[0].ref_table, "Parent");
        assert!(crate::db::sqlite::execute_query(&target, "INSERT INTO child VALUES (1, 999)").await.is_err());
        assert!(prepared.reused_source_ddl);
    }

    #[test]
    fn oracle_view_rows_require_the_explicit_pair_and_an_unambiguous_table_plan() {
        let mut req = request(false);
        assert!(req.source_views_as_tables.is_empty());
        assert!(serde_json::to_value(&req).unwrap().get("sourceViewsAsTables").is_none());
        req.source_views_as_tables.insert("child".into());
        let data = serde_json::to_value(&req).unwrap();
        assert_eq!(data["sourceViewsAsTables"], json!(["child"]));
        let mut req: TransferRequest = serde_json::from_value(data).unwrap();
        let valid = |req: &TransferRequest| {
            validate_transfer_database_pair(req, &DatabaseType::Oracle, &DatabaseType::Kingbase).is_ok()
        };
        assert!(valid(&req));
        assert!(validate_transfer_database_pair(&req, &DatabaseType::Oracle, &DatabaseType::Postgres).is_err());
        assert!(validate_transfer_database_pair(&req, &DatabaseType::OceanbaseOracle, &DatabaseType::Kingbase).is_err());
        assert!(!valid(&TransferRequest { create_table: false, ..req.clone() }));
        assert!(!valid(&TransferRequest { content: TransferContent::StructureOnly, ..req.clone() }));
        assert!(!valid(&TransferRequest { content: TransferContent::DataOnly, ..req.clone() }));
        assert!(!valid(&TransferRequest { tables: vec!["other".into()], ..req.clone() }));
        req.objects =
            Some(vec![TransferObjectSelection { object_type: TransferObjectKind::View, names: vec!["child".into()] }]);
        assert!(!valid(&req));
    }

    #[tokio::test]
    async fn oracle_view_rows_plan_regular_kingbase_tables_and_inserts_even_on_rebuild() {
        let (state, _directory) = state_fixture().await;
        for rebuild in [false, true] {
            let mut req = request(rebuild);
            req.tables = vec!["ACTIVE_ORDERS".into()];
            req.objects = Some(Vec::new());
            req.source_views_as_tables.insert("ACTIVE_ORDERS".into());
            req.target_table_names.insert("ACTIVE_ORDERS".into(), "snapshot".into());
            let source = DatabaseType::Oracle;
            let target = DatabaseType::Kingbase;
            validate_transfer_request(&req).unwrap();
            validate_transfer_database_pair(&req, &source, &target).unwrap();
            assert!(!should_transfer_schema_objects(&source, &target, &req));
            let table = req.target_table_name("ACTIVE_ORDERS");
            let columns = [db::ColumnInfo { name: "id".into(), data_type: "INTEGER".into(), ..Default::default() }];
            let plan = prepare_table_ddl(
                &state,
                &req,
                "ACTIVE_ORDERS",
                &table,
                &source,
                &target,
                "no-base-table",
                &columns,
                None,
                &HashMap::new(),
                None,
            )
            .await
            .unwrap();
            assert!(!plan.reused_source_ddl);
            assert!(plan.ddl.contains("CREATE TABLE"), "{}", plan.ddl);
            assert!(!plan.ddl.contains("CREATE VIEW"));
            let names = vec!["id".to_string()];
            let read = transfer_offset_page_sql(&names, "ACTIVE_ORDERS", "APP", &source, 0, 50, &[], None, None);
            assert!(read.contains(r#""APP"."ACTIVE_ORDERS""#), "{read}");
            // Exercise the generated table and write SQL on their portable
            // subset. This also proves duplicate projected rows are retained.
            let target_db = rusqlite::Connection::open_in_memory().unwrap();
            target_db.execute_batch(&plan.ddl).unwrap();
            let insert = generate_insert(&names, &[vec![json!(12)], vec![json!(12)]], &table, "main", &target);
            target_db.execute_batch(&insert).unwrap();
            let count: i64 =
                target_db.query_row("SELECT COUNT(*) FROM snapshot WHERE id=12", [], |row| row.get(0)).unwrap();
            assert_eq!(count, 2);
        }
    }

    #[tokio::test]
    async fn rebuild_rejects_failed_foreign_key_inspection() {
        let (state, _directory) = state_fixture().await;
        let error = prepare_table_ddl(
            &state,
            &request(true),
            "child",
            "child",
            &DatabaseType::Sqlite,
            &DatabaseType::Mysql,
            "missing-source-pool",
            &columns(),
            None,
            &HashMap::new(),
            None,
        )
        .await
        .expect_err("a rebuild cannot discard foreign keys when source metadata is unavailable");
        assert!(error.contains("child"), "{error}");
        assert!(error.to_ascii_lowercase().contains("foreign key"), "{error}");
    }

    #[tokio::test]
    async fn ordinary_foreign_key_metadata_failure_preserves_generated_fallback() {
        let (state, _directory) = state_fixture().await;
        let prepared = prepare_table_ddl(
            &state,
            &request(false),
            "child",
            "child",
            &DatabaseType::Sqlite,
            &DatabaseType::Mysql,
            "missing-source-pool",
            &columns(),
            None,
            &HashMap::new(),
            None,
        )
        .await
        .unwrap();
        assert!(!prepared.reused_source_ddl);
        assert!(prepared.ddl.contains("CREATE TABLE"));
    }

    #[tokio::test]
    async fn h2_native_ddl_read_failure_does_not_fall_back_to_lossy_metadata() {
        let (state, _directory) = state_fixture().await;
        let error = prepare_table_ddl(
            &state,
            &request(false),
            "child",
            "child",
            &DatabaseType::H2,
            &DatabaseType::H2,
            "missing-source-pool",
            &columns(),
            None,
            &HashMap::new(),
            None,
        )
        .await
        .unwrap_err();
        assert!(error.contains("Failed to read source DDL"), "{error}");
    }

    #[tokio::test]
    async fn deferred_foreign_key_uses_actual_target_and_case_converted_parent() {
        let (state, _directory) = state_fixture().await;
        let mut request = request(true);
        request.target_table_name_case = TransferTableNameCase::Lower;
        let known = HashMap::from([(
            "child".into(),
            vec![db::ForeignKeyInfo {
                name: "fk_child_parent".into(),
                column: "parent_id".into(),
                ref_schema: Some("main".into()),
                ref_table: "Parent".into(),
                ref_column: "id".into(),
                on_delete: Some("CASCADE".into()),
                on_update: Some("RESTRICT".into()),
            }],
        )]);
        let prepared = prepare_table_ddl(
            &state,
            &request,
            "child",
            "resolved_child",
            &DatabaseType::Sqlite,
            &DatabaseType::Mysql,
            "missing-source-pool",
            &columns(),
            None,
            &known,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            prepared.deferred_fk_alters,
            vec![
                "ALTER TABLE `resolved_child` ADD CONSTRAINT `fk_child_parent` FOREIGN KEY (`parent_id`) REFERENCES `parent` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT"
            ]
        );
        assert!(prepared.ddl.contains("`resolved_child`"), "{}", prepared.ddl);
    }

    #[tokio::test]
    async fn rebuild_requires_complete_column_metadata() {
        let (state, _directory) = state_fixture().await;
        let incomplete = vec![db::ColumnInfo { name: "id".into(), ..Default::default() }];
        for columns in [&[][..], incomplete.as_slice()] {
            let result = prepare_table_ddl(
                &state,
                &request(true),
                "child",
                "child",
                &DatabaseType::Sqlite,
                &DatabaseType::Mysql,
                "missing-source-pool",
                columns,
                None,
                &HashMap::from([("child".into(), Vec::new())]),
                None,
            )
            .await;
            assert!(result.is_err(), "incomplete source metadata must fail before any target DDL: {result:?}");
        }
    }

    #[test]
    fn xugu_native_ddl_placeholder_or_empty_text_is_not_treated_as_a_valid_table_definition() {
        assert!(xugu_table_ddl_is_unavailable("  "));
        assert!(xugu_table_ddl_is_unavailable(
            "-- XuguDB did not expose enough metadata to reconstruct APP.T.\n-- grant access"
        ));
        assert!(!xugu_table_ddl_is_unavailable("CREATE TABLE \"APP\".\"T\" (\"ID\" INTEGER)"));
    }

    #[tokio::test]
    async fn prepare_table_ddl_strip_not_null_for_sqlserver_to_oracle_preserves_pk_and_strips_non_pk() {
        let (state, _directory) = state_fixture().await;
        let source_columns = vec![
            db::ColumnInfo { name: "ID".into(), data_type: "int".into(), is_primary_key: true, ..Default::default() },
            db::ColumnInfo { name: "TITLE".into(), data_type: "nvarchar(100)".into(), ..Default::default() },
            db::ColumnInfo {
                name: "OPTIONAL_NOTE".into(),
                data_type: "varchar(50)".into(),
                is_nullable: true,
                ..Default::default()
            },
        ];
        let known = HashMap::from([("items".into(), Vec::new())]);

        let mut default_req = request(false);
        default_req.strip_not_null = false;
        let kept = prepare_table_ddl(
            &state,
            &default_req,
            "items",
            "ITEMS",
            &DatabaseType::SqlServer,
            &DatabaseType::Oracle,
            "unused-source-pool",
            &source_columns,
            None,
            &known,
            None,
        )
        .await
        .unwrap();
        assert!(kept.ddl.contains("\"ID\" INTEGER NOT NULL"), "{}", kept.ddl);
        assert!(kept.ddl.contains("\"TITLE\" VARCHAR(100 CHAR) NOT NULL"), "{}", kept.ddl);

        let mut stripped_req = request(false);
        stripped_req.strip_not_null = true;
        let stripped = prepare_table_ddl(
            &state,
            &stripped_req,
            "items",
            "ITEMS",
            &DatabaseType::SqlServer,
            &DatabaseType::Oracle,
            "unused-source-pool",
            &source_columns,
            None,
            &known,
            None,
        )
        .await
        .unwrap();
        assert!(!stripped.reused_source_ddl);
        assert!(stripped.ddl.contains("\"ID\" INTEGER NOT NULL"), "{}", stripped.ddl);
        assert!(stripped.ddl.contains("\"TITLE\" VARCHAR(100 CHAR),"), "{}", stripped.ddl);
        assert!(!stripped.ddl.contains("\"TITLE\" VARCHAR(100 CHAR) NOT NULL"), "{}", stripped.ddl);
        assert!(stripped.ddl.contains("PRIMARY KEY (\"ID\")"), "{}", stripped.ddl);
    }

    #[test]
    fn same_dialect_preview_and_target_table_preserve_generated_check_and_table_options_even_with_strip_not_null() {
        // `preview_transfer_ownership` + `transfer_table` debug futures exceed
        // Linux's 2 MiB default test-thread stack; run on a 16 MiB stack thread.
        let handle = std::thread::Builder::new()
            .name("same-dialect-strip-not-null".to_string())
            .stack_size(16 * 1024 * 1024)
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("build same-dialect strip_not_null test runtime")
                    .block_on(
                        run_same_dialect_preview_and_target_table_preserve_generated_check_and_table_options_even_with_strip_not_null(),
                    );
            })
            .expect("spawn same-dialect strip_not_null test thread");
        if let Err(panic) = handle.join() {
            std::panic::resume_unwind(panic);
        }
    }

    async fn run_same_dialect_preview_and_target_table_preserve_generated_check_and_table_options_even_with_strip_not_null(
    ) {
        let (state, directory) = state_fixture().await;
        let source_path = directory.path().join("source_rich.db");
        let target_path = directory.path().join("target_rich.db");
        let source_pool =
            crate::db::sqlite::connect_path_create_if_missing(source_path.to_str().unwrap()).await.unwrap();
        let target_pool =
            crate::db::sqlite::connect_path_create_if_missing(target_path.to_str().unwrap()).await.unwrap();
        source_pool
            .with_connection(|connection| {
                connection
                    .execute_batch(
                        "CREATE TABLE rich_items (
                            id TEXT PRIMARY KEY NOT NULL,
                            code TEXT NOT NULL,
                            amount INTEGER NOT NULL CHECK (amount >= 0),
                            tag TEXT GENERATED ALWAYS AS (code || '_gen') STORED
                        ) STRICT, WITHOUT ROWID;",
                    )
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        for (id, path) in [("source", &source_path), ("target", &target_path)] {
            let config: ConnectionConfig = serde_json::from_value(json!({
                "id": id, "name": id, "db_type": "sqlite", "host": path.to_str().unwrap(),
                "port": 0, "username": "", "password": "", "database": null,
                "one_time": false, "save_password": false, "read_only": false
            }))
            .unwrap();
            state.configs.write().await.insert(id.into(), config);
        }
        let source_pool_key = ensure_transfer_pool(&state, "source", "main", None).await.unwrap();
        let target_pool_key = ensure_transfer_pool(&state, "target", "main", None).await.unwrap();
        let source_columns = crate::db::sqlite::get_columns(&source_pool, "main", "rich_items").await.unwrap();

        let mut req = request(false);
        req.tables = vec!["rich_items".into()];
        req.content = TransferContent::StructureOnly;
        req.strip_not_null = true;

        // 1. Structure preview must reuse native DDL intact (generated column, CHECK, STRICT, WITHOUT ROWID, NOT NULL).
        let ownership_preview = Box::pin(preview_transfer_ownership(
            &state,
            &req,
            &DatabaseType::Sqlite,
            &DatabaseType::Sqlite,
            &source_pool_key,
            &target_pool_key,
        ))
        .await
        .unwrap();
        let structure = ownership_preview.structure.expect("structure-only preview must be present");
        assert_eq!(structure.tables.len(), 1);
        let preview_sql = &structure.tables[0].sql;
        assert!(preview_sql.contains("GENERATED ALWAYS AS"), "preview lost generated column: {preview_sql}");
        assert!(preview_sql.contains("CHECK (amount >= 0)"), "preview lost CHECK constraint: {preview_sql}");
        assert!(preview_sql.contains("STRICT"), "preview lost STRICT table option: {preview_sql}");
        assert!(preview_sql.contains("WITHOUT ROWID"), "preview lost WITHOUT ROWID table option: {preview_sql}");
        assert!(
            preview_sql.contains("code TEXT NOT NULL"),
            "preview unexpectedly mutated same-dialect NOT NULL: {preview_sql}"
        );

        // 2. prepare_table_ddl directly must confirm native DDL reuse was not bypassed.
        let prepared = Box::pin(prepare_table_ddl(
            &state,
            &req,
            "rich_items",
            "rich_items",
            &DatabaseType::Sqlite,
            &DatabaseType::Sqlite,
            &source_pool_key,
            &source_columns,
            None,
            &HashMap::new(),
            None,
        ))
        .await
        .unwrap();
        assert!(prepared.reused_source_ddl, "same-dialect copy must keep reusing native source DDL: {}", prepared.ddl);

        // 3. Actual transfer execution must create a target table matching preview & enforcing every source attribute.
        Box::pin(transfer_table(
            &state,
            &req,
            "rich_items",
            0,
            &DatabaseType::Sqlite,
            &DatabaseType::Sqlite,
            &source_pool_key,
            &target_pool_key,
            &HashMap::new(),
            &mut Vec::new(),
            None,
            |_| {},
        ))
        .await
        .unwrap();

        let target_ddl_rows = crate::db::sqlite::execute_query(
            &target_pool,
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rich_items'",
        )
        .await
        .unwrap();
        let target_ddl = target_ddl_rows.rows[0][0].as_str().expect("target table DDL");
        assert_eq!(target_ddl.trim(), prepared.ddl.trim(), "actual target table DDL must match planned preview DDL");
        assert!(target_ddl.contains("GENERATED ALWAYS AS"), "{target_ddl}");
        assert!(target_ddl.contains("CHECK (amount >= 0)"), "{target_ddl}");
        assert!(target_ddl.contains("STRICT"), "{target_ddl}");
        assert!(target_ddl.contains("WITHOUT ROWID"), "{target_ddl}");

        // Verify runtime behavior on the created target table: generated column, CHECK, STRICT, and NOT NULL all intact.
        crate::db::sqlite::execute_query(
            &target_pool,
            "INSERT INTO rich_items (id, code, amount) VALUES ('k1', 'abc', 10)",
        )
        .await
        .unwrap();
        let tag_row =
            crate::db::sqlite::execute_query(&target_pool, "SELECT tag FROM rich_items WHERE id = 'k1'").await.unwrap();
        assert_eq!(tag_row.rows[0][0], json!("abc_gen"));
        assert!(
            crate::db::sqlite::execute_query(
                &target_pool,
                "INSERT INTO rich_items (id, code, amount) VALUES ('k2', 'abc', -1)",
            )
            .await
            .is_err(),
            "CHECK (amount >= 0) must still reject negative amounts on target table"
        );
        assert!(
            crate::db::sqlite::execute_query(
                &target_pool,
                "INSERT INTO rich_items (id, code, amount) VALUES ('k3', 'abc', 'not_int')",
            )
            .await
            .is_err(),
            "STRICT table option must still reject wrong storage types on target table"
        );
        assert!(
            crate::db::sqlite::execute_query(
                &target_pool,
                "INSERT INTO rich_items (id, code, amount) VALUES ('k4', NULL, 5)",
            )
            .await
            .is_err(),
            "same-dialect copy must keep original column NOT NULL constraint intact"
        );
    }
}
