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
    let mut key_columns = std::collections::HashSet::new();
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
        key_columns.insert(target_column.name.as_str());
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
    let has_text_primary_key = target_columns
        .iter()
        .any(|column| column.is_primary_key && (column.character_set.is_some() || column.collation.is_some()));
    if !keys.is_empty() || has_text_primary_key {
        // A table comment, quoted identifier or column default may contain a closing parenthesis.
        let body = split_create_table_definition_items(ddl, &DatabaseType::Mysql)
            .ok_or("Cannot locate the generated table definition")?;
        // A different target default can merge distinct values (e.g. 'A' and
        // 'a' under a case-insensitive UNIQUE key) during an upsert. Only
        // touch the generated column definitions, never comments or defaults.
        let mut insertions = Vec::new();
        for (ordinal, column) in target_columns.iter().enumerate() {
            if !column.is_primary_key && !key_columns.contains(column.name.as_str()) {
                continue;
            }
            let options = key_text_options(column)?;
            if options.is_empty() {
                continue;
            }
            let prefix = format!("{} {}", quote_identifier(&column.name, &DatabaseType::Mysql), column.data_type);
            let offset = body.items.get(ordinal).and_then(|&(start, end)| {
                let tail = ddl[start..end].trim_start().strip_prefix(&prefix)?;
                (tail.is_empty() || tail.starts_with(char::is_whitespace)).then_some(end - tail.len())
            });
            insertions.push((offset.ok_or_else(|| format!("Cannot locate key column '{}'", column.name))?, options));
        }
        if !keys.is_empty() {
            let end = ddl[..body.close_paren].trim_end().len();
            ddl.insert_str(end, &format!(",\n  {}", keys.join(",\n  ")));
        }
        for (offset, options) in insertions.into_iter().rev() {
            ddl.insert_str(offset, &options);
        }
    }
    // Even when no secondary keys need adding, let the executor detect a
    // racing CREATE and validate the existing table before an overwrite.
    if ddl.starts_with("CREATE TABLE IF NOT EXISTS ") {
        ddl.replace_range(.."CREATE TABLE IF NOT EXISTS ".len(), "CREATE TABLE ");
    }
    Ok(())
}

fn key_text_options(column: &db::ColumnInfo) -> Result<String, String> {
    let base = column.data_type.trim().split(['(', ' ']).next().unwrap_or_default().to_ascii_lowercase();
    let mut options = String::new();
    if matches!(base.as_str(), "char" | "varchar" | "tinytext" | "text" | "mediumtext" | "longtext" | "enum" | "set") {
        for (clause, value) in [("CHARACTER SET", &column.character_set), ("COLLATE", &column.collation)] {
            let Some(name) = value else { continue };
            if name.is_empty() || name.len() > 64 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                return Err(format!("Invalid {clause} for key column '{}'", column.name));
            }
            options.push_str(&format!(" {clause} {name}"));
        }
    }
    Ok(options)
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
    fn preserves_text_key_comparisons_across_target_defaults() {
        // "A" and "a" are distinct with utf8mb4_bin. A case-insensitive
        // target default would turn the second INSERT into an upsert.
        let columns = [
            db::ColumnInfo {
                name: "ID".into(),
                data_type: "char(8)".into(),
                is_primary_key: true,
                character_set: Some("utf8mb4".into()),
                collation: Some("utf8mb4_bin".into()),
                comment: Some("`CO``DE` varchar(64), )".into()),
                ..Default::default()
            },
            db::ColumnInfo {
                name: "CO`DE".into(),
                data_type: "varchar(64)".into(),
                character_set: Some("utf8mb4".into()),
                collation: Some("utf8mb4_bin".into()),
                ..Default::default()
            },
        ];
        let mysql = DatabaseType::Mysql;
        let mut ddl = generate_create_table_ddl_with_source_profile(
            &columns,
            "renamed",
            "",
            "",
            &mysql,
            &mysql,
            Some("oceanbase"),
            None,
            None,
            true,
            false,
            false,
        );
        let result =
            metadata(json!([["uk", "co`de", 1, 0, "BTREE", 12, "A"], ["ix", "co`de", 1, 1, "BTREE", null, "A"]]));
        append_to_ddl(&mut ddl, &result, &columns, TransferColumnNameCase::Upper).unwrap();
        // Silently accepting a concurrent CREATE would skip validation of
        // the other table's columns before an overwrite.
        assert!(ddl.starts_with("CREATE TABLE `renamed` ("), "{ddl}");
        assert!(ddl.contains("`CO``DE` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"), "{ddl}");
        assert!(ddl.contains("`ID` char(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"), "{ddl}");
        assert!(ddl.contains("COMMENT '`CO``DE` varchar(64), )'"), "{ddl}");
        assert_eq!(ddl.matches(" COLLATE ").count(), 2);
        assert!(ddl.contains("UNIQUE KEY `uk` (`CO``DE`(12))"), "{ddl}");
    }

    #[test]
    fn preserves_text_primary_key_comparisons_without_secondary_keys() {
        let columns = [db::ColumnInfo {
            name: "id".into(),
            data_type: "char(8)".into(),
            is_primary_key: true,
            character_set: Some("utf8mb4".into()),
            collation: Some("utf8mb4_bin".into()),
            ..Default::default()
        }];
        let mut ddl = "CREATE TABLE `t` (`id` char(8), PRIMARY KEY (`id`))".to_owned();
        let result = metadata(json!([["PRIMARY", "id", 1, 0, "BTREE", null, "A"]]));
        append_to_ddl(&mut ddl, &result, &columns, TransferColumnNameCase::Preserve).unwrap();
        assert_eq!(
            ddl,
            "CREATE TABLE `t` (`id` char(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, PRIMARY KEY (`id`))"
        );
    }

    #[test]
    fn detects_concurrent_create_without_indexes() {
        let columns = [db::ColumnInfo { name: "id".into(), data_type: "int".into(), ..Default::default() }];
        let mut ddl = "CREATE TABLE IF NOT EXISTS `t` (`id` int) COMMENT='IF NOT EXISTS'".to_owned();
        append_to_ddl(&mut ddl, &metadata(json!([])), &columns, TransferColumnNameCase::Preserve).unwrap();
        assert_eq!(ddl, "CREATE TABLE `t` (`id` int) COMMENT='IF NOT EXISTS'");
    }

    #[test]
    fn detects_concurrent_create_with_only_an_integer_primary_key() {
        let columns =
            [db::ColumnInfo { name: "id".into(), data_type: "int".into(), is_primary_key: true, ..Default::default() }];
        let mut ddl = "CREATE TABLE IF NOT EXISTS `t` (`id` int, PRIMARY KEY (`id`))".to_owned();
        let result = metadata(json!([["PRIMARY", "id", 1, 0, "BTREE", null, "A"]]));
        append_to_ddl(&mut ddl, &result, &columns, TransferColumnNameCase::Preserve).unwrap();
        assert_eq!(ddl, "CREATE TABLE `t` (`id` int, PRIMARY KEY (`id`))");
    }

    #[test]
    fn rejects_invalid_key_collations_without_partial_changes() {
        let columns = [
            db::ColumnInfo {
                name: "id".into(),
                data_type: "char(8)".into(),
                is_primary_key: true,
                character_set: Some("utf8mb4".into()),
                collation: Some("utf8mb4_bin".into()),
                ..Default::default()
            },
            db::ColumnInfo {
                name: "code".into(),
                data_type: "char(8)".into(),
                character_set: Some("utf8mb4".into()),
                collation: Some("utf8mb4_bin, extra int".into()),
                ..Default::default()
            },
        ];
        let initial = "CREATE TABLE `t` (`id` char(8), `code` char(8), PRIMARY KEY (`id`))";
        let mut ddl = initial.to_owned();
        let result = metadata(json!([["uk", "code", 1, 0, "BTREE", null, "A"]]));
        assert!(append_to_ddl(&mut ddl, &result, &columns, TransferColumnNameCase::Preserve).is_err());
        assert_eq!(ddl, initial);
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
