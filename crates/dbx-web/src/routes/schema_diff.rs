use crate::error::AppError;
use crate::state::WebState;
use axum::extract::State;
use axum::Json;
use serde::Deserialize;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateSchemaSyncSqlRequest {
    pub diffs: Vec<dbx_core::schema_diff::TableDiff>,
    pub function_diffs: Option<Vec<dbx_core::schema_diff::FunctionDiff>>,
    pub sequence_diffs: Option<Vec<dbx_core::schema_diff::SequenceDiff>>,
    pub rule_diffs: Option<Vec<dbx_core::schema_diff::RuleDiff>>,
    pub owner_diffs: Option<Vec<dbx_core::schema_diff::OwnerDiff>>,
    pub database_type: dbx_core::models::connection::DatabaseType,
    pub target_schema: Option<String>,
    pub cascade_delete: Option<bool>,
    pub compare_charset: Option<bool>,
    pub source_dialect: Option<String>,
    pub field_mappings: Option<Vec<dbx_core::schema_diff::FieldMapping>>,
    pub enable_rollback: Option<bool>,
    /// Wrap the generated forward and rollback scripts in MySQL's
    /// FOREIGN_KEY_CHECKS toggle. Ignored for targets that are not MySQL.
    pub ignore_foreign_key_checks: Option<bool>,
    pub oracle_ddl: Option<dbx_core::schema_diff::OracleSchemaSyncDdlOptions>,
    pub include_database_name: Option<bool>,
    pub target_server_version: Option<String>,
}

pub async fn generate_schema_sync_plan(
    State(state): State<Arc<WebState>>,
    Json(req): Json<GenerateSchemaSyncSqlRequest>,
) -> Result<Json<dbx_core::schema_diff::SchemaSyncSqlPlan>, AppError> {
    let oracle_ddl = if let Some(options) = req.oracle_ddl.as_ref().filter(|options| options.separate_indexes) {
        if options.target.as_ref().is_none_or(|target| Some(target.schema.as_str()) != req.target_schema.as_deref())
            || !matches!(
                req.database_type,
                dbx_core::models::connection::DatabaseType::Oracle
                    | dbx_core::models::connection::DatabaseType::OceanbaseOracle
            )
        {
            return Err(AppError::from("Independent indexes require the fixed Oracle target schema".to_string()));
        }
        Some(
            dbx_core::schema::prepare_schema_sync_oracle_ddl_core(
                &state.app,
                &req.diffs,
                req.enable_rollback.unwrap_or(false),
                options,
            )
            .await,
        )
    } else {
        None
    };
    Ok(Json(dbx_core::schema_diff::generate_schema_sync_sql_plan_with_target_options(
        &req.diffs,
        req.function_diffs.as_deref().unwrap_or_default(),
        req.sequence_diffs.as_deref().unwrap_or_default(),
        req.rule_diffs.as_deref().unwrap_or_default(),
        req.owner_diffs.as_deref().unwrap_or_default(),
        req.database_type,
        req.target_schema.as_deref(),
        req.cascade_delete.unwrap_or(false),
        req.source_dialect.as_deref().and_then(dbx_core::sql_dialect::descriptor::DialectKind::from_label),
        req.field_mappings.as_deref().unwrap_or(&[]),
        req.enable_rollback.unwrap_or(false),
        req.ignore_foreign_key_checks.unwrap_or(false),
        oracle_ddl.as_ref(),
        req.compare_charset.unwrap_or(true),
        req.include_database_name,
        req.target_server_version.as_deref(),
    )))
}

pub async fn prepare_schema_diff(
    Json(options): Json<dbx_core::schema_diff::SchemaDiffPreparationOptions>,
) -> Json<dbx_core::schema_diff::SchemaDiffPreparation> {
    Json(dbx_core::schema_diff::prepare_schema_diff(options))
}

pub async fn generate_schema_sync_sql(Json(req): Json<GenerateSchemaSyncSqlRequest>) -> Json<String> {
    Json(
        dbx_core::schema_diff::generate_schema_sync_sql_plan_with_target_options(
            &req.diffs,
            req.function_diffs.as_deref().unwrap_or_default(),
            req.sequence_diffs.as_deref().unwrap_or_default(),
            req.rule_diffs.as_deref().unwrap_or_default(),
            req.owner_diffs.as_deref().unwrap_or_default(),
            req.database_type,
            req.target_schema.as_deref(),
            req.cascade_delete.unwrap_or(false),
            req.source_dialect.as_deref().and_then(dbx_core::sql_dialect::descriptor::DialectKind::from_label),
            req.field_mappings.as_deref().unwrap_or(&[]),
            false,
            false,
            None,
            req.compare_charset.unwrap_or(true),
            req.include_database_name,
            req.target_server_version.as_deref(),
        )
        .sync_sql,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn state(directory: &std::path::Path) -> Arc<WebState> {
        let storage = dbx_core::persistence::test_storage::open(&directory.join("dbx.db")).await.unwrap();
        Arc::new(WebState::for_tests(Arc::new(dbx_core::connection::AppState::new(storage)), directory.into()))
    }

    #[tokio::test]
    async fn default_plan_needs_no_connections_and_preserves_pure_generator_output() {
        let directory = tempfile::tempdir().unwrap();
        let state = state(directory.path()).await;
        let request: GenerateSchemaSyncSqlRequest = serde_json::from_value(json!({
            "diffs":[{"type":"removed", "name":"T"}], "databaseType":"oracle", "targetSchema":"APP"
        }))
        .unwrap();
        let expected = dbx_core::schema_diff::generate_schema_sync_sql_plan(
            &request.diffs,
            &[],
            &[],
            &[],
            &[],
            request.database_type,
            Some("APP"),
            false,
            None,
            &[],
            false,
            false,
        );
        let Json(plan) = generate_schema_sync_plan(State(state), Json(request)).await.unwrap();
        assert_eq!(plan.sync_sql, expected.sync_sql);
        assert_eq!(plan.forward_completeness, dbx_core::schema_diff::RollbackCompleteness::Complete);
        assert!(plan.generation_issues.is_empty());
    }

    #[tokio::test]
    async fn mysql_charset_policy_reaches_both_sql_generation_routes() {
        let directory = tempfile::tempdir().unwrap();
        let state = state(directory.path()).await;
        for enabled in [None, Some(false), Some(true)] {
            let mut value = json!({
                "diffs": [{"type":"added", "objectType":"table", "name":"users",
                    "ddl":"CREATE TABLE users (name varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"}],
                "databaseType":"mysql", "sourceDialect":"mysql"
            });
            if let Some(enabled) = enabled {
                value["compareCharset"] = json!(enabled);
            }
            let request = serde_json::from_value(value.clone()).unwrap();
            let Json(plan) = generate_schema_sync_plan(State(state.clone()), Json(request)).await.unwrap();
            let Json(sql) = generate_schema_sync_sql(Json(serde_json::from_value(value).unwrap())).await;
            assert_eq!(plan.sync_sql, sql);
            assert_eq!(sql.contains("CHARACTER SET"), enabled.unwrap_or(true), "{sql}");
            assert_eq!(sql.contains("COLLATE"), enabled.unwrap_or(true), "{sql}");
        }
    }

    #[tokio::test]
    async fn independent_plan_passes_captured_failures_through_shared_core() {
        let directory = tempfile::tempdir().unwrap();
        let state = state(directory.path()).await;
        let request = serde_json::from_value(json!({
            "diffs":[{"type":"added", "name":"T", "ddl":"CREATE TABLE SRC.T(ID NUMBER);"}],
            "databaseType":"oracle", "targetSchema":"DEST", "sourceDialect":"oracle",
            "oracleDdl": {"separateIndexes":true, "source":{"connectionId":"missing-source", "database":"db", "schema":"SRC"}, "target":{"connectionId":"missing-target", "database":"db", "schema":"DEST"}}
        })).unwrap();
        let Json(plan) = generate_schema_sync_plan(State(state), Json(request)).await.unwrap();
        assert_eq!(plan.forward_completeness, dbx_core::schema_diff::RollbackCompleteness::Incomplete);
        assert!(plan
            .generation_issues
            .iter()
            .any(|issue| issue.direction == "forward" && issue.reason.contains("connection not found")));
        assert!(!plan.sync_sql.is_empty());
    }

    #[tokio::test]
    async fn mysql_target_server_version_reaches_both_sql_generation_routes() {
        let directory = tempfile::tempdir().unwrap();
        let state = state(directory.path()).await;
        let value = json!({
            "diffs": [{
                "type": "added",
                "objectType": "table",
                "name": "orders",
                "ddl": "CREATE TABLE `orders` (`id` char(36) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT (uuid())) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci"
            }],
            "databaseType": "mysql",
            "sourceDialect": "mysql",
            "targetSchema": "dbx_tgt",
            "includeDatabaseName": true,
            "targetServerVersion": "5.7.44-log"
        });
        let request = serde_json::from_value(value.clone()).unwrap();
        let Json(plan) = generate_schema_sync_plan(State(state), Json(request)).await.unwrap();
        let Json(sql) = generate_schema_sync_sql(Json(serde_json::from_value(value).unwrap())).await;
        assert_eq!(plan.sync_sql, sql);
        assert_eq!(plan.forward_completeness, dbx_core::schema_diff::RollbackCompleteness::Complete);
        let executable_sql: String =
            sql.lines().filter(|line| !line.trim_start().starts_with("--")).collect::<Vec<_>>().join("\n");
        assert!(executable_sql.contains("CREATE TABLE `dbx_tgt`.`orders`"), "{executable_sql}");
        assert!(!executable_sql.contains("utf8mb4_0900_ai_ci"), "{executable_sql}");
        assert!(!executable_sql.contains("DEFAULT (uuid())"), "{executable_sql}");
        assert!(executable_sql.contains("utf8mb4_unicode_ci"), "{executable_sql}");
        assert!(sql.contains("-- Compatibility (MySQL 5.7.44):"), "{sql}");
        assert!(!plan.version_compatibility_warnings.is_empty());
    }

    #[tokio::test]
    async fn independent_plan_rejects_mismatched_fixed_target_schema() {
        let directory = tempfile::tempdir().unwrap();
        let state = state(directory.path()).await;
        let request = serde_json::from_value(json!({
            "diffs":[], "databaseType":"oracle", "targetSchema":"OTHER",
            "oracleDdl":{"separateIndexes":true, "target":{"connectionId":"missing-target", "database":"db", "schema":"DEST"}}
        })).unwrap();
        assert!(generate_schema_sync_plan(State(state), Json(request)).await.is_err());
    }
}
