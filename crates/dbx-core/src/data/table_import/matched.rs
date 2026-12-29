//! Import using an explicit set of mapped fields, independent of database indexes.
use super::*;
use crate::transfer::{qualified_table_with_explicit_quote, quote_identifier_with_explicit_quote};

impl TableImportMode {
    pub(super) fn match_columns(&self) -> Option<&[String]> {
        match self {
            Self::UpdateOnly(keys) | Self::AppendOrUpdate(keys) => Some(keys),
            Self::Append | Self::Truncate => None,
        }
    }

    pub(super) fn validate_target(
        &self,
        db_type: &DatabaseType,
        create_table: bool,
        conflict: TableImportConflictPolicy,
        legacy_skip: bool,
    ) -> Result<(), String> {
        if self.match_columns().is_none() {
            return validate_update_existing_target(conflict, db_type, create_table);
        }
        if create_table || !matches!(db_type, DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::Sqlite) {
            return Err("Matching columns require an existing MySQL, PostgreSQL or SQLite table".into());
        }
        if conflict != TableImportConflictPolicy::Error || legacy_skip {
            return Err("Matching columns cannot be combined with a duplicate-key policy".into());
        }
        Ok(())
    }

    pub(super) fn validate_mappings(
        &self,
        mappings: &[TableImportColumnMapping],
        target_types: &[(String, String)],
    ) -> Result<(), String> {
        let Some(keys) = self.match_columns() else { return Ok(()) };
        let mut seen = HashSet::new();
        for key in keys {
            if key.trim().is_empty()
                || !seen.insert(key)
                || !mappings
                    .iter()
                    .any(|m| m.target_column == *key && m.generator.is_none() && !m.source_column.is_empty())
            {
                return Err(format!("Invalid, repeated or unmapped match column: {key}"));
            }
        }
        if keys.is_empty() || !mappings.iter().any(|m| !keys.contains(&m.target_column)) {
            return Err("Select at least one match column and one column to update".into());
        }
        for mapping in mappings {
            if !target_types.iter().any(|(name, _)| *name == mapping.target_column) {
                return Err(format!("Unknown target column: {}", mapping.target_column));
            }
        }
        Ok(())
    }
}

pub(super) struct MatchedRow {
    pub(super) update: String,
    pub(super) insert: Option<String>,
    probe: String,
}

pub(super) struct MatchPlan<'a> {
    plan: &'a CompiledImportPlan,
    table: String,
    columns: Vec<String>,
    keys: Vec<bool>,
    append: bool,
    db_type: &'a DatabaseType,
    date_time_format: Option<&'a str>,
    hard_sql_bytes: Option<usize>,
}

impl<'a> MatchPlan<'a> {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        mode: &TableImportMode,
        plan: &'a CompiledImportPlan,
        table: &str,
        schema: &str,
        db_type: &'a DatabaseType,
        identifier_quote: Option<&str>,
        date_time_format: Option<&'a str>,
        hard_sql_bytes: Option<usize>,
    ) -> Result<Self, String> {
        let names = mode.match_columns().ok_or("Missing match columns")?;
        let keys = plan.target_columns.iter().map(|c| names.contains(c)).collect::<Vec<_>>();
        // Never let a stale or incomplete mapping broaden a WHERE clause.
        if names.is_empty() || keys.iter().filter(|k| **k).count() != names.len() || keys.iter().all(|k| *k) {
            return Err("Invalid match or update columns".into());
        }
        Ok(Self {
            plan,
            table: qualified_table_with_explicit_quote(table, schema, db_type, None, identifier_quote),
            columns: plan
                .target_columns
                .iter()
                .map(|c| quote_identifier_with_explicit_quote(c, db_type, identifier_quote))
                .collect(),
            keys,
            append: matches!(mode, TableImportMode::AppendOrUpdate(_)),
            db_type,
            date_time_format,
            hard_sql_bytes,
        })
    }

    pub(super) fn row(&self, row: &[serde_json::Value], sequence: usize) -> Result<MatchedRow, String> {
        let mut predicates = Vec::new();
        let mut assignments = Vec::new();
        let mut values = Vec::new();
        for (index, column) in self.columns.iter().enumerate() {
            let mut literal = String::new();
            push_import_literal(
                &mut literal,
                row,
                self.plan,
                index,
                self.db_type,
                false,
                self.date_time_format,
                sequence as u64,
            );
            if self.keys[index] {
                if literal == "NULL" || literal == sql_import_current_timestamp_sql(self.db_type) {
                    return Err(format!("Expected a non-NULL literal in match column {column}"));
                }
                // A numeric comparison against a text key can match '001' to 1
                // in MySQL and is a type error in PostgreSQL. Use the same
                // text representation for both the predicate and any insert.
                if let ImportColumnSource::SourceIndex(source) = self.plan.column_sources[index] {
                    if self.plan.column_types[index].as_deref().is_some_and(is_textual_import_target_type)
                        && row.get(source).is_some_and(|v| v.is_number() || v.is_boolean())
                    {
                        let text = serde_json::Value::String(literal.to_ascii_lowercase());
                        literal = escape_value_typed(&text, self.db_type, self.plan.column_types[index].as_deref());
                    }
                }
                predicates.push(format!("{column} = {literal}"));
            } else {
                assignments.push(format!("{column} = {literal}"));
            }
            values.push(literal);
        }
        let table = &self.table;
        let predicate = predicates.join(" AND ");
        let probe = format!("SELECT 1 FROM {table} WHERE {predicate} LIMIT 2");
        // Recheck cardinality in the write itself. LIMIT prevents MySQL from
        // merging the derived table back into the UPDATE target.
        let count = format!("SELECT COUNT(*) AS n FROM ({probe}) AS dbx_matches");
        let update = format!("UPDATE {table} SET {} WHERE {predicate} AND ({count}) = 1", assignments.join(", "));
        let insert = self.append.then(|| {
            format!(
                "INSERT INTO {table} ({}) SELECT {} FROM ({count}) AS dbx_count WHERE dbx_count.n = 0",
                self.columns.join(", "),
                values.join(", ")
            )
        });
        if self
            .hard_sql_bytes
            .is_some_and(|limit| update.len() > limit || insert.as_ref().is_some_and(|s| s.len() > limit))
        {
            return Err("Matched import statement exceeds the target SQL size limit".into());
        }
        Ok(MatchedRow { update, insert, probe })
    }
}

impl MatchedRow {
    pub(super) async fn execute(
        &self,
        state: &AppState,
        pool_key: &str,
        db_write_ms: &mut u128,
        statement_count: &mut usize,
    ) -> Result<usize, String> {
        let updated = execute_import_statement(state, pool_key, &self.update, db_write_ms, statement_count).await?;
        if updated.affected_rows > 0 {
            return Ok(1);
        }
        // MySQL may report zero for an unchanged row. Never infer absence
        // from affected_rows, even when there is no unique index.
        let matches = execute_import_statement(state, pool_key, &self.probe, db_write_ms, statement_count).await?;
        match matches.rows.len() {
            0 => match &self.insert {
                None => Ok(0),
                Some(sql) => {
                    let inserted = execute_import_statement(state, pool_key, sql, db_write_ms, statement_count).await?;
                    Ok(usize::from(inserted.affected_rows > 0))
                }
            },
            1 => Ok(1),
            _ => Err("Match columns identify multiple target rows".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mappings() -> Vec<TableImportColumnMapping> {
        ["tenant", "code", "label"]
            .iter()
            .map(|name| TableImportColumnMapping {
                source_column: name.to_string(),
                target_column: name.to_string(),
                target_data_type: None,
                generator: None,
            })
            .collect()
    }

    #[test]
    fn match_columns_are_explicit_and_cannot_fall_back_to_an_insert() {
        let types =
            vec![("tenant".into(), "TEXT".into()), ("code".into(), "TEXT".into()), ("label".into(), "TEXT".into())];
        let mut mapped = mappings();
        for keys in [vec![], vec!["code", "code"], vec!["missing"], vec!["tenant", "code", "label"]] {
            let mode = TableImportMode::UpdateOnly(keys.into_iter().map(str::to_owned).collect());
            assert!(mode.validate_mappings(&mapped, &types).is_err());
        }
        let mode = TableImportMode::UpdateOnly(vec!["code".into()]);
        assert!(mode.validate_mappings(&mapped, &types).is_ok());
        assert!(mode.validate_mappings(&mapped, &types[..2]).is_err());
        mapped[1].generator = Some("sequence".into());
        assert!(mode.validate_mappings(&mapped, &types).is_err());
        for (db, create, policy, legacy_skip) in [
            (DatabaseType::Oracle, false, TableImportConflictPolicy::Error, false),
            (DatabaseType::Mysql, true, TableImportConflictPolicy::Error, false),
            (DatabaseType::Sqlite, false, TableImportConflictPolicy::Skip, false),
            (DatabaseType::Sqlite, false, TableImportConflictPolicy::Error, true),
            (DatabaseType::Postgres, false, TableImportConflictPolicy::UpdateExisting, false),
        ] {
            assert!(mode.validate_target(&db, create, policy, legacy_skip).is_err());
        }
    }

    #[test]
    fn numeric_source_uses_text_equality_for_text_match_columns() {
        let columns = ["tenant".into(), "code".into(), "label".into()];
        let plan = compile_import_plan(&columns, &mappings(), &[("code".into(), "varchar(32)".into())]).unwrap();
        let mode = TableImportMode::AppendOrUpdate(vec!["code".into()]);
        for db in [DatabaseType::Mysql, DatabaseType::Postgres, DatabaseType::Sqlite] {
            let sql = MatchPlan::new(&mode, &plan, "items", "", &db, None, None, None).unwrap();
            let row = sql.row(&[json!("A"), json!(1), json!("new")], 1).unwrap();
            assert!(row.probe.ends_with(" = '1' LIMIT 2"));
            assert!(row.insert.unwrap().contains("SELECT 'A', '1', 'new'"));
        }
    }

    #[test]
    fn matched_sql_quotes_composite_keys_and_excludes_them_from_assignments() {
        let columns = vec!["tenant".to_owned(), "code".to_owned(), "label".to_owned()];
        let mut mappings = mappings();
        mappings[1].target_column = "select".into();
        let plan = compile_import_plan(&columns, &mappings, &[]).unwrap();
        let mode = TableImportMode::UpdateOnly(vec!["tenant".into(), "select".into()]);
        for (db, quote) in [(DatabaseType::Mysql, '\x60'), (DatabaseType::Postgres, '"'), (DatabaseType::Sqlite, '"')] {
            let sql = MatchPlan::new(&mode, &plan, "order items", "", &db, None, None, None).unwrap();
            let row = sql.row(&[json!("A"), json!("X"), json!("new")], 1).unwrap();
            let prefix = format!(
                "UPDATE {quote}order items{quote} SET {quote}label{quote} = 'new' \
                 WHERE {quote}tenant{quote} = 'A' AND {quote}select{quote} = 'X'"
            );
            assert!(row.update.starts_with(&prefix), "{}", row.update);
            assert!(row.insert.is_none());
            assert!(sql.row(&[json!("A")], 2).is_err());
        }
    }

    #[tokio::test]
    async fn sqlite_matches_composite_business_keys_in_preview_and_execution() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let database = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database.to_str().unwrap()).await.unwrap();
        let key = "test:session:import";
        state
            .update_connection_pools(|connections| {
                connections.insert(key.into(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config = serde_json::from_value(json!({
            "id": "test", "name": "test", "db_type": "sqlite", "host": "", "port": 0,
            "username": "", "password": "", "database": database
        }))
        .unwrap();
        state.configs.write().await.insert("test".into(), config);
        execute_on_pool(
            &state,
            key,
            "CREATE TABLE items(id INTEGER PRIMARY KEY, tenant TEXT, code TEXT, label TEXT, extra TEXT DEFAULT 'kept')",
        )
        .await
        .unwrap();
        execute_on_pool(
            &state,
            key,
            "INSERT INTO items(tenant,code,label) VALUES \
             ('A','01','old'), ('B','01','other'), ('A','02','first'), ('A','02','second')",
        )
        .await
        .unwrap();
        let file = dir.path().join("rows.csv");
        std::fs::write(&file, "tenant,code,label\nA,01,O'Brien\nA,03,missing\n").unwrap();
        let mut raw = json!({
            "importId":"test-import","connectionId":"test","database":"","schema":"","table":"items",
            "filePath": file, "mappings":mappings(), "mode":{"updateOnly":["tenant","code"]},
            "batchSize":1,"conflictPolicy":"error","primaryKeyColumns":["id"],
            "targetColumnTypes":[["tenant","TEXT"],["code","TEXT"],["label","TEXT"]]
        });
        for (append, expected) in [(false, 1), (true, 2)] {
            if append {
                raw["mode"] = json!({"appendOrUpdate":["tenant","code"]});
            }
            let preview =
                preview_table_import_write_sql(&state, &serde_json::from_value(raw.clone()).unwrap()).await.unwrap();
            assert!(preview.sql.contains("UPDATE "));
            assert_eq!(preview.sql.contains("INSERT INTO"), append);
            assert!(!preview.sql.contains("DELETE "));
            let request: TableImportRequest = serde_json::from_value(raw.clone()).unwrap();
            let summary = import_table_file_core(
                &state,
                &request,
                &DatabaseType::Sqlite,
                key,
                |_| Box::pin(async { false }),
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!((summary.rows_imported, summary.total_rows), (expected, 2));
            let result = execute_on_pool(&state, key, "SELECT label, extra FROM items ORDER BY id").await.unwrap();
            assert_eq!(result.rows.len(), 4 + usize::from(append));
            assert_eq!(result.rows[0], vec![json!("O'Brien"), json!("kept")]);
            assert_eq!(result.rows[1][0], json!("other"));
        }
        std::fs::write(&file, "tenant,code,label\nA,02,ambiguous\nA,\\N,invalid\nA,03,last\n").unwrap();
        raw["continueOnError"] = json!(true);
        let request: TableImportRequest = serde_json::from_value(raw).unwrap();
        let summary =
            import_table_file_core(&state, &request, &DatabaseType::Sqlite, key, |_| Box::pin(async { false }), |_| {})
                .await
                .unwrap();
        assert_eq!((summary.rows_imported, summary.rows_failed, summary.total_rows), (1, 2, 3));
        assert_eq!(summary.failures.iter().map(|f| f.row).collect::<Vec<_>>(), vec![1, 2]);
        let result = execute_on_pool(&state, key, "SELECT label FROM items ORDER BY id").await.unwrap();
        assert_eq!(json!(result.rows), json!([["O'Brien"], ["other"], ["first"], ["second"], ["last"]]));
    }
}
