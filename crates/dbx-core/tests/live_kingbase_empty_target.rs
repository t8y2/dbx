use dbx_core::{
    connection::{AppState, PoolKind},
    models::connection::{ConnectionConfig, DatabaseType},
    transfer::{execute_on_pool, execute_read_on_pool, preview_transfer_ownership, TransferContent, TransferRequest},
    transfer_runner::run_transfer,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

fn config(variable: &str, id: &str) -> ConnectionConfig {
    let mut value: Value = serde_json::from_str(&std::env::var(variable).expect(variable)).unwrap();
    value["id"] = json!(id);
    value["name"] = json!(id);
    value["db_type"] = json!("kingbase");
    serde_json::from_value(value).unwrap()
}

#[tokio::test]
#[ignore = "requires disposable KingbaseES connection JSON (DBX_LIVE_KB_SOURCE/TARGET) and DBX_LIVE_KB_AGENTS"]
async fn live_kingbase_cross_schema_empty_target() {
    let source = config("DBX_LIVE_KB_SOURCE", "kingbase-source");
    let target = config("DBX_LIVE_KB_TARGET", "kingbase-target");
    let agent_dir = PathBuf::from(std::env::var("DBX_LIVE_KB_AGENTS").unwrap());
    let dir = tempfile::tempdir().unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.path().join("state.db")).await.unwrap();
    let state = Arc::new(AppState::new_with_plugin_and_agent_dir_and_app_version(
        storage,
        dir.path().join("plugins"),
        agent_dir,
        env!("CARGO_PKG_VERSION"),
    ));
    for cfg in [&source, &target] {
        state.configs.write().await.insert(cfg.id.clone(), cfg.clone());
    }
    let src = state.get_or_create_pool(&source.id, source.database.as_deref()).await.unwrap();
    let dst = state.get_or_create_pool(&target.id, target.database.as_deref()).await.unwrap();
    let version = execute_read_on_pool(&state, &src, "SELECT version()").await.unwrap();
    eprintln!("server version: {:?}", version.rows);

    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let source_schema = format!("dbx_src_{}", &suffix[..8]);
    let target_schema = format!("dbx_dst_{}", &suffix[..8]);
    let source_table = format!("{source_schema}.items");
    let target_table = format!("{target_schema}.items");
    let checks: Result<(), String> = async {
        execute_on_pool(&state, &src, &format!("CREATE SCHEMA {source_schema}")).await?;
        execute_on_pool(&state, &dst, &format!("CREATE SCHEMA {target_schema}")).await?;
        execute_on_pool(
            &state,
            &src,
            &format!("CREATE TABLE {source_table} (id INTEGER PRIMARY KEY, label VARCHAR(60) NOT NULL)"),
        )
        .await?;
        execute_on_pool(&state, &src, &format!("INSERT INTO {source_table} VALUES (1, 'source row')")).await?;
        for (content, target_exists, expected_rows) in
            [("dataOnly", false, 0), ("dataOnly", true, 1), ("structureAndData", false, 1)]
        {
            if target_exists {
                execute_on_pool(
                    &state,
                    &dst,
                    &format!("CREATE TABLE {target_table} (id INTEGER PRIMARY KEY, label VARCHAR(60) NOT NULL)"),
                )
                .await?;
            }
            let request: TransferRequest = serde_json::from_value(json!({
                "transferId": uuid::Uuid::new_v4().to_string(),
                "sourceConnectionId": source.id, "sourceDatabase": source.database, "sourceSchema": source_schema,
                "targetConnectionId": target.id, "targetDatabase": target.database, "targetSchema": target_schema,
                "tables": ["items"], "createTable": content != "dataOnly", "content": content, "objects": [
                    {"objectType": "TABLE", "names": ["items"]}
                ], "mode": "append", "batchSize": 2, "quoteTargetColumnNames": true,
            }))
            .unwrap();
            if request.create_table {
                let mut preview_request = request.clone();
                preview_request.content = TransferContent::StructureOnly;
                let preview = Box::pin(preview_transfer_ownership(
                    &state,
                    &preview_request,
                    &DatabaseType::Kingbase,
                    &DatabaseType::Kingbase,
                    &src,
                    &dst,
                ))
                .await?;
                let structure = preview.structure.ok_or("Missing structure preview")?;
                let Some(PoolKind::Agent(client)) = state.pool_handle(&dst).await else {
                    return Err("Expected a Kingbase Agent pool".into());
                };
                let quote = client.identifier_quote().ok_or("Missing target identifier quote")?;
                let expected = format!("CREATE TABLE {quote}{target_schema}{quote}.{quote}items{quote}");
                if !structure.sql.contains(&expected) {
                    return Err(format!("Expected {expected} in preview: {}", structure.sql));
                }
            }
            let mut errors = Vec::new();
            let result = Box::pin(run_transfer(
                state.clone(),
                request,
                DatabaseType::Kingbase,
                DatabaseType::Kingbase,
                src.clone(),
                dst.clone(),
                None,
                Some(30),
                |progress| errors.extend(progress.error),
            ))
            .await;
            eprintln!(
                "{content}, target_exists={target_exists}: {:?}, rows={}, error={:?}, events={errors:?}",
                result.status, result.rows_transferred, result.error
            );

            if result.rows_transferred != expected_rows {
                return Err(format!("Unexpected row count for {content}: {:?}, {errors:?}", result.error));
            }
            if expected_rows == 0 {
                let target_missing =
                    errors.iter().any(|error| error.contains(&target_table) && error.contains("does not exist"));
                if result.error.is_none() || !target_missing {
                    return Err(format!("Expected missing target table for {content}: {errors:?}"));
                }
                continue;
            }
            if result.error.is_some() || !errors.is_empty() {
                return Err(format!("Unexpected error for {content}: {:?}, {errors:?}", result.error));
            }
            let result = execute_read_on_pool(&state, &dst, &format!("SELECT id, label FROM {target_table}")).await?;
            if result.rows != vec![vec![json!(1), json!("source row")]] {
                return Err(format!("Wrong data after {content}: {:?}", result.rows));
            }
            execute_on_pool(&state, &dst, &format!("DROP TABLE {target_table}")).await?;
        }
        Ok(())
    }
    .await;
    let _ = execute_on_pool(&state, &src, &format!("DROP SCHEMA IF EXISTS {source_schema} CASCADE")).await;
    let _ = execute_on_pool(&state, &dst, &format!("DROP SCHEMA IF EXISTS {target_schema} CASCADE")).await;
    checks.unwrap();
}
