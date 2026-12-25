//! MySQL secondary indexes for newly created Dameng tables.
use super::{
    db, ddl_plan::PreparedIndex, execute_read_on_pool_with_max_rows, json_value_u64, qualified_table, quote_identifier,
    transfer_column_identifier, AppState, DatabaseType, TransferRequest,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub(super) async fn prepare_indexes(
    state: &AppState,
    request: &TransferRequest,
    source_pool_key: &str,
    table: &str,
    target_table: &str,
    columns: &[db::ColumnInfo],
) -> Result<Vec<PreparedIndex>, String> {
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
// stem and disambiguate even when two long names truncate at the same byte.
fn target_index_name(table: &str, index: &str) -> String {
    const MAX_BYTES: usize = 128;
    let stem = format!("IX_{table}_{index}");
    let digest = format!("{:x}", Sha256::digest(format!("{table}\0{index}")));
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
) -> Result<Vec<PreparedIndex>, String> {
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

    let table = qualified_table(target_table, &request.target_schema, &DatabaseType::Dameng, None);
    indexes
        .into_iter()
        .map(|(source_name, index)| {
            if !index.parts.keys().copied().eq(1..=index.parts.len() as u64) {
                return Err(format!("incomplete column list for index '{source_name}'"));
            }
            let name = target_index_name(target_table, source_name);
            let ident = quote_identifier(&name, &DatabaseType::Dameng);
            let unique = if index.unique { "UNIQUE " } else { "" };
            let parts = index.parts.into_values().collect::<Vec<_>>().join(", ");
            Ok(PreparedIndex { name, ddl: format!("CREATE {unique}INDEX {ident} ON {table} ({parts})") })
        })
        .collect()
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
        let indexes = plan_indexes(&request(), "ORDER_LOG", &columns(), &metadata()).unwrap();
        assert_eq!(indexes.len(), 2);
        assert!(indexes[0].ddl.starts_with("CREATE INDEX "));
        assert!(indexes[0].ddl.ends_with(r#" ON "SALES"."ORDER_LOG" ("STATUS")"#));
        assert!(indexes[1].ddl.starts_with("CREATE UNIQUE INDEX "));
        assert!(indexes[1].ddl.ends_with(r#" ON "SALES"."ORDER_LOG" ("TENANT", "ORDER_NO" DESC)"#));
    }

    #[test]
    fn schema_wide_names_are_stable_even_when_truncated() {
        let long = "订单".repeat(23);
        let name = target_index_name(&long, "idx_status");
        assert!(name.len() <= 128);
        assert_eq!(name, target_index_name(&long, "idx_status"));
        assert_ne!(name, target_index_name(&long, "idx_status2"));
        assert_ne!(target_index_name("orders", "idx_status"), target_index_name("archive", "idx_status"));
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

    #[test]
    fn index_statements_enforce_the_composite_key_and_allow_repeated_non_unique_values() {
        let mut request = request();
        request.target_schema.clear();
        let mut result = metadata();
        result.rows[2][0] = json!("status\"idx");
        let indexes = plan_indexes(&request, "orders", &columns(), &result).unwrap();
        // This subset of the rendered SQL is shared by SQLite and Dameng.
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE orders (id INT PRIMARY KEY, order_no INT, tenant INT, status INT)").unwrap();
        for index in indexes {
            db.execute_batch(&index.ddl).unwrap();
        }
        db.execute_batch("INSERT INTO orders VALUES (1, 10, 1, 0), (2, 10, 2, 0), (3, 11, 1, 0)").unwrap();
        let err = db.execute_batch("INSERT INTO orders VALUES (4, 10, 1, 1)").unwrap_err();
        assert_eq!(err.sqlite_error_code(), Some(rusqlite::ErrorCode::ConstraintViolation));
    }
}
