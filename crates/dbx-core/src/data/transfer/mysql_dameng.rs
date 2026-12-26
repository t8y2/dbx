//! MySQL secondary indexes for newly created Dameng tables.
use super::{
    db, execute_on_pool, execute_read_on_pool_with_max_rows, is_cancelled, json_value_u64, qualified_table,
    quote_identifier, rebuild_drop_table_sql, rebuild_rename_table_sql, transfer_column_identifier, AppState,
    DatabaseType, TransferRequest,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub(super) struct PreparedIndex {
    pub name: String,
    pub ddl: String,
}

#[derive(Debug, Clone)]
pub(super) struct StagedTable {
    pub name: String,
    pub indexes: Vec<PreparedIndex>,
    pub publish_sql: String,
}

impl StagedTable {
    // Dameng DDL can commit implicitly. Only the final RENAME makes the fully
    // indexed table visible under the name other transfers resolve.
    pub(super) async fn create(
        &self,
        state: &AppState,
        request: &TransferRequest,
        pool: &str,
        ddl: &str,
    ) -> Result<(), String> {
        if is_cancelled(&request.transfer_id).await {
            return Err("Cancelled".to_string());
        }
        // A failed CREATE never grants ownership, even for a name collision.
        execute_on_pool(state, pool, ddl)
            .await
            .map_err(|e| format!("Failed to create staging table '{}': {e}", self.name))?;
        self.publish(state, request, pool).await
    }

    async fn publish(&self, state: &AppState, request: &TransferRequest, pool: &str) -> Result<(), String> {
        let result = async {
            for index in &self.indexes {
                if is_cancelled(&request.transfer_id).await {
                    return Err("Cancelled".to_string());
                }
                execute_on_pool(state, pool, &index.ddl)
                    .await
                    .map_err(|e| format!("Failed to create index '{}': {e}", index.name))?;
            }
            if is_cancelled(&request.transfer_id).await {
                return Err("Cancelled".to_string());
            }
            execute_on_pool(state, pool, &self.publish_sql)
                .await
                .map_err(|e| format!("Failed to publish table from '{}': {e}", self.name))?;
            Ok(())
        }
        .await;
        if let Err(error) = &result {
            // Even if the RENAME outcome is unknown, never drop the final name.
            let drop_sql = rebuild_drop_table_sql(DatabaseType::Dameng, &request.target_schema, &self.name, None);
            if let Err(cleanup) = execute_on_pool(state, pool, &drop_sql).await {
                log::warn!("[transfer] failed to drop staging table '{}': {cleanup}", self.name);
                if error != "Cancelled" {
                    return Err(format!("{error}; failed to drop staging table '{}': {cleanup}", self.name));
                }
            }
        }
        result
    }
}

pub(super) async fn prepare_indexes(
    state: &AppState,
    request: &TransferRequest,
    source_pool_key: &str,
    table: &str,
    target_table: &str,
    columns: &[db::ColumnInfo],
) -> Result<Option<StagedTable>, String> {
    // SHOW INDEX includes the per-part prefix length and direction, which the
    // general IndexInfo projection does not retain for MySQL.
    let mut sql = format!("SHOW INDEX FROM {}", quote_identifier(table, &DatabaseType::Mysql));
    if !request.source_database.is_empty() {
        sql.push_str(&format!(" FROM {}", quote_identifier(&request.source_database, &DatabaseType::Mysql)));
    }
    let result = execute_read_on_pool_with_max_rows(state, source_pool_key, &sql, Some(10_000))
        .await
        .map_err(|e| format!("Cannot read MySQL indexes for '{table}': {e}"))?;
    plan_indexes(request, target_table, columns, &result)
        .map_err(|e| format!("Cannot transfer MySQL indexes for '{table}' to Dameng: {e}"))
}

// Names are table-local in MySQL and schema-wide in Dameng. Keep the readable
// stem, but isolate concurrent attempts and retries after interrupted cleanup.
fn target_index_name(table: &str, index: &str, stage: &str) -> String {
    const MAX_BYTES: usize = 128;
    let stem = format!("IX_{table}_{index}");
    let digest = format!("{:x}", Sha256::digest(format!("{table}\0{index}\0{stage}")));
    let end = stem.floor_char_boundary(MAX_BYTES - 13);
    format!("{}_{}", &stem[..end], &digest[..12])
}

struct Index {
    unique: bool,
    parts: BTreeMap<u64, String>,
}

fn plan_indexes(
    request: &TransferRequest,
    target_table: &str,
    columns: &[db::ColumnInfo],
    result: &db::QueryResult,
) -> Result<Option<StagedTable>, String> {
    if result.truncated || result.has_more {
        return Err("incomplete SHOW INDEX result".into());
    }
    let field = |name: &str| {
        result
            .columns
            .iter()
            .position(|c| c.eq_ignore_ascii_case(name))
            .ok_or_else(|| format!("missing SHOW INDEX field '{name}'"))
    };
    let key = field("Key_name")?;
    let non_unique = field("Non_unique")?;
    let sequence = field("Seq_in_index")?;
    let column = field("Column_name")?;
    let direction = field("Collation")?;
    let prefix = field("Sub_part")?;
    let kind = field("Index_type")?;
    let visible = field("Visible").ok();

    let mut indexes = BTreeMap::<&str, Index>::new();
    for row in &result.rows {
        let text = |i: usize| row.get(i).and_then(|v| v.as_str());
        let name = text(key).filter(|n| !n.is_empty()).ok_or("missing MySQL index name")?;
        if name.eq_ignore_ascii_case("PRIMARY") {
            continue; // Already part of CREATE TABLE.
        }
        if !text(kind).is_some_and(|v| v.eq_ignore_ascii_case("BTREE")) {
            return Err(format!("index '{name}' has unsupported type '{}'", text(kind).unwrap_or("unknown")));
        }
        if visible.is_some_and(|i| !text(i).is_some_and(|s| s.eq_ignore_ascii_case("YES"))) {
            return Err(format!("invisible index '{name}' is not supported"));
        }
        // Widening a prefix to the whole column changes which values conflict.
        if !row.get(prefix).is_some_and(|v| v.is_null()) {
            return Err(format!("prefix index '{name}' is not supported"));
        }
        let source = text(column).ok_or_else(|| format!("expression index '{name}' is not supported"))?;
        if !columns.iter().any(|c| c.name == source) {
            return Err(format!("index '{name}' refers to unknown source column '{source}'"));
        }
        let unique = match row.get(non_unique).and_then(json_value_u64) {
            Some(0) => true,
            Some(1) => false,
            _ => return Err(format!("invalid uniqueness for index '{name}'")),
        };
        let position = row
            .get(sequence)
            .and_then(json_value_u64)
            .ok_or_else(|| format!("invalid column position for index '{name}'"))?;
        let mut part = transfer_column_identifier(
            &request.target_column_name(source),
            &DatabaseType::Dameng,
            request.quote_target_column_names,
        );
        match text(direction) {
            Some("A") => {}
            Some("D") => part.push_str(" DESC"),
            _ => return Err(format!("unsupported column direction for index '{name}'")),
        }
        let index = indexes.entry(name).or_insert_with(|| Index { unique, parts: BTreeMap::new() });
        if index.unique != unique || index.parts.insert(position, part).is_some() {
            return Err(format!("inconsistent metadata for index '{name}'"));
        }
    }

    if indexes.is_empty() {
        return Ok(None);
    }
    let stage = format!("DBX_STAGE_{}", uuid::Uuid::new_v4().simple());
    let table = qualified_table(&stage, &request.target_schema, &DatabaseType::Dameng, None);
    let indexes = indexes
        .into_iter()
        .map(|(source_name, index)| {
            if !index.parts.keys().copied().eq(1..=index.parts.len() as u64) {
                return Err(format!("incomplete column list for index '{source_name}'"));
            }
            let name = target_index_name(target_table, source_name, &stage);
            let ident = qualified_table(&name, &request.target_schema, &DatabaseType::Dameng, None);
            let unique = if index.unique { "UNIQUE " } else { "" };
            let parts = index.parts.into_values().collect::<Vec<_>>().join(", ");
            Ok(PreparedIndex { name, ddl: format!("CREATE {unique}INDEX {ident} ON {table} ({parts})") })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let publish_sql =
        rebuild_rename_table_sql(DatabaseType::Dameng, &request.target_schema, &stage, target_table, None)?;
    Ok(Some(StagedTable { name: stage, indexes, publish_sql }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request() -> TransferRequest {
        serde_json::from_value(json!({
            "transferId": "mysql-dameng", "sourceConnectionId": "src", "sourceDatabase": "shop",
            "sourceSchema": "", "targetConnectionId": "dst", "targetDatabase": "dm",
            "targetSchema": "SALES", "tables": ["orders"], "targetColumnNameCase": "upper",
            "createTable": true, "batchSize": 10
        }))
        .unwrap()
    }

    fn columns() -> Vec<db::ColumnInfo> {
        ["id", "order_no", "tenant", "status"]
            .into_iter()
            .map(|name| db::ColumnInfo { name: name.into(), ..Default::default() })
            .collect()
    }

    // MySQL 5.7 has no Visible or Expression fields. Deliberately interleave
    // the parts and use both string and numeric metadata as returned by drivers.
    fn metadata() -> db::QueryResult {
        serde_json::from_value(json!({
            "columns": ["Key_name", "Non_unique", "Seq_in_index", "Column_name", "Collation", "Sub_part", "Index_type"],
            "rows": [
                ["PRIMARY",0,1,"id","A",null,"BTREE"],
                ["uk_order","0","2","order_no","D",null,"BTREE"],
                ["idx_status",1,1,"status","A",null,"BTREE"],
                ["uk_order",0,1,"tenant","A",null,"BTREE"]
            ],
            "affected_rows": 0, "execution_time_ms": 0
        }))
        .unwrap()
    }

    #[test]
    fn preserves_uniqueness_order_and_mapped_target_identifiers() {
        let stage = plan_indexes(&request(), "ORDER_LOG", &columns(), &metadata()).unwrap().unwrap();
        let table = format!(r#""SALES"."{}""#, stage.name);
        let indexes = stage.indexes;
        assert_eq!(indexes.len(), 2);
        assert!(indexes[0].ddl.starts_with(r#"CREATE INDEX "SALES"."IX_ORDER_LOG_idx_status_"#));
        assert!(indexes[0].ddl.ends_with(&format!(r#" ON {table} ("STATUS")"#)));
        assert!(indexes[1].ddl.starts_with(r#"CREATE UNIQUE INDEX "SALES"."IX_ORDER_LOG_uk_order_"#));
        assert!(indexes[1].ddl.ends_with(&format!(r#" ON {table} ("TENANT", "ORDER_NO" DESC)"#)));
        assert_eq!(stage.publish_sql, format!(r#"ALTER TABLE {table} RENAME TO "ORDER_LOG";"#));

        let mut primary_only = metadata();
        primary_only.rows.truncate(1);
        assert!(plan_indexes(&request(), "ORDER_LOG", &columns(), &primary_only).unwrap().is_none());
    }

    #[test]
    fn schema_wide_names_are_stable_even_when_truncated() {
        let long = "订单".repeat(23);
        let name = target_index_name(&long, "idx_status", "a");
        assert!(name.len() <= 128);
        assert_eq!(name, target_index_name(&long, "idx_status", "a"));
        assert_ne!(name, target_index_name(&long, "idx_status2", "a"));
        assert_ne!(name, target_index_name(&long, "idx_status", "b"));
    }

    #[test]
    fn rejects_lossy_or_incomplete_index_definitions_before_creation() {
        for (field, value) in [
            (5, json!(8)),
            (6, json!("FULLTEXT")),
            (3, json!(null)),
            (3, json!("missing")),
            (2, json!(1)),
            (2, json!(3)),
            (1, json!(1)),
        ] {
            let mut result = metadata();
            result.rows[1][field] = value;
            let err = plan_indexes(&request(), "orders", &columns(), &result).unwrap_err();
            assert!(err.contains("uk_order"), "{err}");
        }
        let mut result = metadata();
        result.truncated = true;
        assert!(plan_indexes(&request(), "orders", &columns(), &result).is_err());
    }

    fn create_sql(stage: &StagedTable) -> String {
        format!(r#"CREATE TABLE "{}" (id INT PRIMARY KEY, order_no INT, tenant INT, status INT)"#, stage.name)
    }

    // SQLite accepts this subset of Dameng DDL. Use the real transfer executor
    // so that a statement failure exercises the same cleanup as a live driver.
    async fn target() -> (tempfile::TempDir, AppState, String, TransferRequest) {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let mut request = request();
        request.target_schema.clear();
        let config = serde_json::from_value(json!({
            "id": "dst", "name": "dst", "db_type": DatabaseType::Sqlite,
            "host": ":memory:", "port": 0, "username": "", "password": ""
        }))
        .unwrap();
        state.configs.write().await.insert(request.target_connection_id.clone(), config);
        let pool = state.get_or_create_pool(&request.target_connection_id, None).await.unwrap();
        (dir, state, pool, request)
    }

    #[tokio::test]
    async fn second_index_failure_leaves_no_target_and_retry_enforces_uniqueness() {
        let (_dir, state, pool, request) = target().await;
        let mut result = metadata();
        result.rows[2][0] = json!("status\"idx");
        let mut first = plan_indexes(&request, "orders", &columns(), &result).unwrap().unwrap();
        first.indexes[1].ddl = first.indexes[0].ddl.clone();
        let err = first.create(&state, &request, &pool, &create_sql(&first)).await.unwrap_err();
        assert!(err.contains(&first.indexes[1].name), "{err}");
        let tables = execute_on_pool(&state, &pool, "SELECT name FROM sqlite_master WHERE type='table'").await.unwrap();
        assert!(tables.rows.is_empty(), "{:?}", tables.rows);

        let retry = plan_indexes(&request, "orders", &columns(), &result).unwrap().unwrap();
        retry.create(&state, &request, &pool, &create_sql(&retry)).await.unwrap();
        execute_on_pool(&state, &pool, "INSERT INTO orders VALUES (1, 10, 1, 0), (2, 10, 2, 0), (3, 11, 1, 0)")
            .await
            .unwrap();
        let err = execute_on_pool(&state, &pool, "INSERT INTO orders VALUES (4, 10, 1, 1)").await.unwrap_err();
        assert!(err.contains("UNIQUE"), "{err}");
    }

    #[tokio::test]
    async fn competing_publication_never_drops_the_winners_rows() {
        let (_dir, state, pool, request) = target().await;
        let mut first = plan_indexes(&request, "orders", &columns(), &metadata()).unwrap().unwrap();
        let other = plan_indexes(&request, "orders", &columns(), &metadata()).unwrap().unwrap();
        execute_on_pool(&state, &pool, &create_sql(&first)).await.unwrap();
        execute_on_pool(&state, &pool, &first.indexes.remove(0).ddl).await.unwrap();
        // Pause the first transfer between its ordinary and unique indexes.
        assert!(execute_on_pool(&state, &pool, "SELECT id FROM orders").await.is_err());
        other.create(&state, &request, &pool, &create_sql(&other)).await.unwrap();
        execute_on_pool(&state, &pool, "INSERT INTO orders VALUES (1, 10, 1, 0)").await.unwrap();
        let err = first.publish(&state, &request, &pool).await.unwrap_err();
        assert!(err.contains("Failed to publish"), "{err}");
        assert!(execute_on_pool(&state, &pool, &format!("SELECT id FROM {}", first.name)).await.is_err());
        assert_eq!(execute_on_pool(&state, &pool, "SELECT id FROM orders").await.unwrap().rows, vec![vec![json!(1)]]);
    }

    #[tokio::test]
    async fn cancellation_before_publish_only_removes_the_stage() {
        let (_dir, state, pool, mut request) = target().await;
        request.transfer_id = uuid::Uuid::new_v4().to_string();
        let stage = plan_indexes(&request, "orders", &columns(), &metadata()).unwrap().unwrap();
        execute_on_pool(&state, &pool, &create_sql(&stage)).await.unwrap();
        super::super::set_cancelled(&request.transfer_id).await;
        let result = stage.publish(&state, &request, &pool).await;
        super::super::clear_cancelled(&request.transfer_id).await;
        assert_eq!(result.unwrap_err(), "Cancelled");
        let tables = execute_on_pool(&state, &pool, "SELECT name FROM sqlite_master WHERE type='table'").await.unwrap();
        assert!(tables.rows.is_empty(), "{:?}", tables.rows);
    }

    #[tokio::test]
    async fn failed_create_does_not_clean_up_an_unowned_table() {
        let (_dir, state, pool, request) = target().await;
        let stage = plan_indexes(&request, "orders", &columns(), &metadata()).unwrap().unwrap();
        let ddl = create_sql(&stage);
        execute_on_pool(&state, &pool, &ddl).await.unwrap();
        let err = stage.create(&state, &request, &pool, &ddl).await.unwrap_err();
        assert!(err.contains("Failed to create staging table"), "{err}");
        execute_on_pool(&state, &pool, &format!("SELECT id FROM {}", stage.name)).await.unwrap();
    }
}
