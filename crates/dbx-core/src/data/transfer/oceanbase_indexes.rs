//! Rebuild secondary keys without copying OceanBase storage and partition options.
//! The generic IndexInfo does not retain MySQL prefix lengths. Dropping a prefix
//! can change uniqueness or make an otherwise valid TEXT index impossible to create.

use super::*;
use std::collections::BTreeMap;

fn supports_target(db_type: &DatabaseType, profile: Option<&str>) -> bool {
    *db_type == DatabaseType::Mysql
        && is_mysql_compatible_transfer_profile(profile)
        && !db::oceanbase_mysql::is_profile(db_type, profile.map(str::trim))
}

pub(super) fn index_query(
    request: &TransferRequest,
    table: &str,
    source: &DatabaseType,
    source_profile: Option<&str>,
    target: &DatabaseType,
    target_profile: Option<&str>,
    oceanbase_options: bool,
) -> Option<String> {
    // The explicit profile does not need SHOW CREATE. The generic MySQL
    // profile can identify OceanBase only when the source DDL was available.
    let oceanbase = db::oceanbase_mysql::is_profile(source, source_profile)
        || (*source == DatabaseType::Mysql && oceanbase_options);
    (oceanbase && supports_target(target, target_profile))
        .then(|| show_indexes_sql(&request.source_database, &request.source_schema, table))
}

fn show_indexes_sql(database: &str, schema: &str, table: &str) -> String {
    // Match mysql_table_metadata_catalog: the selected schema can differ
    // from the pool's default database and contain a table of the same name.
    let database = if schema.trim().is_empty() { database } else { schema };
    let quote = |name| quote_identifier(name, &DatabaseType::Mysql);
    if database.trim().is_empty() {
        format!("SHOW INDEX FROM {}", quote(table))
    } else {
        format!("SHOW INDEX FROM {}.{}", quote(database), quote(table))
    }
}

struct Index {
    unique: bool,
    parts: Vec<(u64, String)>,
}

pub(super) fn append_to_ddl(
    ddl: &mut String,
    result: &db::QueryResult,
    target_columns: &[db::ColumnInfo],
    column_case: TransferColumnNameCase,
) -> Result<(), String> {
    if result.truncated || result.has_more {
        return Err("Incomplete SHOW INDEX result".into());
    }
    let field = |name: &str| {
        result
            .columns
            .iter()
            .position(|column| column.eq_ignore_ascii_case(name))
            .ok_or_else(|| format!("SHOW INDEX did not return {name}"))
    };
    let name = field("Key_name")?;
    let kind = field("Index_type")?;
    let column = field("Column_name")?;
    let sequence = field("Seq_in_index")?;
    let non_unique = field("Non_unique")?;
    let prefix = field("Sub_part")?;
    let direction = field("Collation")?;
    let expression = result.columns.iter().position(|name| name.eq_ignore_ascii_case("Expression"));
    let visible = result.columns.iter().position(|name| name.eq_ignore_ascii_case("Visible"));
    let columns: HashMap<_, _> = target_columns.iter().map(|column| (column.name.as_str(), column)).collect();
    let mut indexes = BTreeMap::new();
    for row in &result.rows {
        let key = row.get(name).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).ok_or("Missing index name")?;
        if key.eq_ignore_ascii_case("PRIMARY") {
            continue; // Already emitted from the column metadata.
        }
        let invalid = || format!("Invalid or incomplete metadata for index '{key}'");
        let unique = match row.get(non_unique).and_then(json_value_u64) {
            Some(0) => true,
            Some(1) => false,
            _ => return Err(invalid()),
        };
        let index_type = row.get(kind).and_then(|v| v.as_str()).ok_or_else(invalid)?;
        if !index_type.eq_ignore_ascii_case("BTREE") {
            return Err(format!("Unsupported {index_type} index '{key}'"));
        }
        if expression.is_some_and(|i| !row.get(i).is_some_and(serde_json::Value::is_null)) {
            return Err(format!("Cannot map expression in index '{key}' to a target column"));
        }
        // MariaDB and MySQL use different syntax and version gates for
        // hidden indexes. Never silently make one visible to the optimizer.
        if let Some(i) = visible {
            let visibility = row.get(i).and_then(|v| v.as_str()).ok_or_else(invalid)?;
            if !visibility.eq_ignore_ascii_case("YES") {
                return Err(format!("Cannot preserve visibility '{visibility}' of index '{key}'"));
            }
        }
        let source = row.get(column).and_then(|v| v.as_str()).ok_or_else(invalid)?;
        let target = column_case.apply(source);
        let target_column =
            columns.get(target.as_str()).ok_or_else(|| format!("Unknown column '{source}' in index '{key}'"))?;
        // A named generated column can have a NULL Expression in SHOW INDEX.
        // The generic table generator cannot reproduce its computation, and
        // data transfer skips it, so indexing it would index the wrong values.
        if is_mysql_generated_column_extra(target_column.extra.as_deref()) {
            return Err(format!("Cannot recreate index '{key}' on generated column '{source}'"));
        }
        let mut part = quote_identifier(&target, &DatabaseType::Mysql);
        let sub_part = row.get(prefix).ok_or_else(invalid)?;
        if !sub_part.is_null() {
            let length = json_value_u64(sub_part).filter(|n| *n > 0).ok_or_else(invalid)?;
            part.push_str(&format!("({length})"));
        }
        match row.get(direction).and_then(|v| v.as_str()) {
            Some("D") => part.push_str(" DESC"),
            Some("A") => {}
            _ => return Err(invalid()),
        }
        let seq = row.get(sequence).and_then(json_value_u64).ok_or_else(invalid)?;
        let index = indexes.entry(key).or_insert_with(|| Index { unique, parts: Vec::new() });
        if index.unique != unique {
            return Err(invalid());
        }
        index.parts.push((seq, part));
    }

    let mut keys = Vec::with_capacity(indexes.len());
    for (name, mut index) in indexes {
        index.parts.sort_unstable_by_key(|(seq, _)| *seq);
        let mut parts = Vec::with_capacity(index.parts.len());
        for (seq, part) in index.parts {
            if seq != parts.len() as u64 + 1 {
                return Err(format!("Missing or duplicate column position for index '{name}'"));
            }
            parts.push(part);
        }
        let unique = if index.unique { "UNIQUE " } else { "" };
        let quoted = quote_identifier(name, &DatabaseType::Mysql);
        keys.push(format!("{unique}KEY {quoted} ({})", parts.join(", ")));
    }
    if !keys.is_empty() {
        // A table comment, quoted identifier or column default may contain a closing parenthesis.
        let body = split_create_table_definition_items(ddl, &DatabaseType::Mysql)
            .ok_or("Cannot locate the generated table definition")?;
        let end = ddl[..body.close_paren].trim_end().len();
        ddl.insert_str(end, &format!(",\n  {}", keys.join(",\n  ")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn metadata(rows: serde_json::Value) -> db::QueryResult {
        serde_json::from_value(json!({
            "columns": ["KEY_NAME", "Column_name", "Seq_in_index", "Non_unique", "Index_type", "Sub_part", "Collation"],
            "rows": rows, "affected_rows": 0, "execution_time_ms": 0,
        }))
        .unwrap()
    }

    #[test]
    fn limits_reconstruction_to_mysql_compatible_transfer_targets() {
        assert!(supports_target(&DatabaseType::Mysql, None));
        for profile in ["", "mysql", "MariaDB", " TiDB ", "tdsql", "polardb", "greatsql", "custom_mysql"] {
            assert!(supports_target(&DatabaseType::Mysql, Some(profile)), "{profile}");
        }
        for profile in ["OceanBase", "doris", "selectdb", "starrocks", "sphinx", "unknown"] {
            assert!(!supports_target(&DatabaseType::Mysql, Some(profile)), "{profile}");
        }
        assert!(!supports_target(&DatabaseType::Postgres, None));
        assert!(!supports_target(&DatabaseType::Doris, Some("mysql")));
    }

    #[test]
    fn reads_indexes_from_the_same_schema_as_the_source_columns() {
        assert_eq!(
            show_indexes_sql("default_db", "regional`east", "old.name"),
            "SHOW INDEX FROM `regional``east`.`old.name`"
        );
        assert_eq!(show_indexes_sql("db`a", "  ", "old.name"), "SHOW INDEX FROM `db``a`.`old.name`");
        assert_eq!(show_indexes_sql("db", "", "t"), "SHOW INDEX FROM `db`.`t`");
        assert_eq!(show_indexes_sql("", "", "t"), "SHOW INDEX FROM `t`");
    }

    #[test]
    fn transfers_ordered_keys_with_prefixes_and_case_converted_columns() {
        let columns = [
            db::ColumnInfo { name: "ID".into(), data_type: "int".into(), is_primary_key: true, ..Default::default() },
            db::ColumnInfo { name: "A`B".into(), data_type: "varchar(100)".into(), ..Default::default() },
        ];
        let mut ddl = generate_create_table_ddl_with_source_profile(
            &columns,
            "renamed",
            "",
            "",
            &DatabaseType::Mysql,
            &DatabaseType::Mysql,
            Some("oceanbase"),
            Some("a ) comment"),
            None,
            true,
            false,
        );
        let result = metadata(json!([
            ["PRIMARY", "id", 1, 0, "BTREE", null, "A"],
            ["uk", "id", "2", "0", "BTREE", null, "D"],
            ["i`x", "a`b", 1, 1, "BTREE", null, "A"],
            ["uk", "a`b", 1, 0, "btree", "12", "A"]
        ]));
        append_to_ddl(&mut ddl, &result, &columns, TransferColumnNameCase::Upper).unwrap();
        assert_eq!(ddl.matches("PRIMARY KEY").count(), 1);
        assert!(ddl.contains("KEY `i``x` (`A``B`)"), "{ddl}");
        assert!(ddl.ends_with("UNIQUE KEY `uk` (`A``B`(12), `ID` DESC)\n) COMMENT='a ) comment'"), "{ddl}");
    }

    #[test]
    fn rejects_a_generated_key_column_even_without_an_index_expression() {
        let result = metadata(json!([["uq_city", "city_key", 1, 0, "BTREE", null, "A"]]));
        for extra in ["STORED GENERATED", "VIRTUAL GENERATED", "GENERATED ALWAYS AS (lower(city)) STORED"] {
            let columns = [db::ColumnInfo { name: "CITY_KEY".into(), extra: Some(extra.into()), ..Default::default() }];
            let mut ddl = "CREATE TABLE `t` (`CITY_KEY` VARCHAR(40))".to_owned();
            let error = append_to_ddl(&mut ddl, &result, &columns, TransferColumnNameCase::Upper).unwrap_err();
            assert!(error.contains("generated column 'city_key'"));
            assert!(!ddl.contains("UNIQUE KEY"));
        }
    }

    #[test]
    fn refuses_to_publish_an_invisible_key_as_visible() {
        let columns = [db::ColumnInfo { name: "sku".into(), ..Default::default() }];
        let mut result = metadata(json!([["ix", "sku", 1, 1, "BTREE", null, "A", "NO"]]));
        result.columns.push("Visible".into());
        let mut ddl = "CREATE TABLE `product` (`sku` INT)".to_owned();
        let case = TransferColumnNameCase::Preserve;
        assert!(append_to_ddl(&mut ddl, &result, &columns, case).is_err());
        assert!(!ddl.contains("KEY"));
        result.rows[0][7] = json!("YES");
        append_to_ddl(&mut ddl, &result, &columns, case).unwrap();
        assert!(ddl.contains("KEY `ix` (`sku`)"));
    }

    #[test]
    fn rejects_partial_keys_before_changing_the_definition() {
        let columns = [db::ColumnInfo { name: "a".into(), ..Default::default() }];
        let original = "CREATE TABLE `t` (\n  `a` int\n)";
        let mut ddl = original.to_owned();
        let apply = |ddl: &mut String, result: &db::QueryResult| {
            append_to_ddl(ddl, result, &columns, TransferColumnNameCase::Preserve)
        };
        let mut result = metadata(json!([["PRIMARY", "a", 1, 0, "BTREE", null, "A"]]));
        apply(&mut ddl, &result).unwrap();
        assert_eq!(ddl, original);
        result.truncated = true;
        assert!(apply(&mut ddl, &result).is_err());
        for invalid in [
            json!(["u", "a", 3, 0, "BTREE", null, "A"]),
            json!(["u", "unknown", 2, 0, "BTREE", null, "A"]),
            json!(["u", "a", 2, 1, "BTREE", null, "A"]),
            json!(["u", "a", 2, 0, "BTREE", "2)", "A"]),
            json!(["u", "a", 2, 0, "FULLTEXT", null, "A"]),
        ] {
            let result = metadata(json!([["u", "a", 1, 0, "BTREE", null, "A"], invalid]));
            assert!(apply(&mut ddl, &result).is_err());
            assert_eq!(ddl, original);
        }
    }
}
