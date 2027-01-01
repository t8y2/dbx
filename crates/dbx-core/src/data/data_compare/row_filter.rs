//! Match before applying the row budget. A filtered-out counterpart must
//! suppress the difference, not turn an update into a destructive DELETE.
use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompareRowFilter {
    pub column: String,
    pub value: String,
}

type Rows = Vec<Vec<Value>>;
type Matches = HashMap<String, Vec<Value>>;

fn matches(value: &Value, expected: &str) -> bool {
    match value {
        Value::String(s) => s == expected,
        Value::Bool(b) => b.to_string() == expected,
        Value::Number(n) => {
            // Compare the decimal text without rounding large integers via f64.
            let text = n.to_string();
            if text.contains('.') && !text.contains(['e', 'E']) {
                let value = text.trim_end_matches('0').trim_end_matches('.');
                (if value == "-0" { "0" } else { value }) == expected
            } else {
                text == expected
            }
        }
        _ => false,
    }
}

fn collect_matches(
    selected: &mut Matches,
    rows: Rows,
    keys: &[String],
    indexes: &HashMap<&str, usize>,
    field: usize,
    value: &str,
    budget: usize,
) -> Result<(), String> {
    for row in rows {
        if !matches(&row[field], value) {
            continue;
        }
        if selected.len() >= budget {
            return Err("Filtered comparison exceeds the full comparison row budget".into());
        }
        let key = key_for_row(&row, keys, indexes);
        if selected.insert(key, row).is_some() {
            return Err("Duplicate comparison key in filtered rows".into());
        }
    }
    Ok(())
}

struct Side<'a> {
    id: &'a str,
    database: &'a str,
    schema: &'a str,
    table: &'a str,
    db_type: DatabaseType,
    columns: &'a [String],
    keys: &'a [String],
    count: u64,
    batch: usize,
}

impl Side<'_> {
    async fn page(&self, state: &AppState, columns: &[String], limit: usize, offset: usize) -> Result<Rows, String> {
        let sql =
            build_data_compare_select_sql(self.db_type, self.schema, self.table, columns, self.keys, limit, offset);
        let page = execute_sql_statement_with_options(
            state,
            self.id,
            self.database,
            &sql,
            Some(self.schema),
            None,
            compare_query_options(state, self.id, Some(limit)).await,
        )
        .await?;
        if page.truncated
            || page.has_more
            || !page.deferred_large_value_cells.is_empty()
            || page.rows.len() > limit
            || page.rows.iter().any(|row| row.len() != columns.len())
        {
            return Err("Filtered comparison requires complete rows".into());
        }
        Ok(page.rows)
    }

    async fn scan(
        &self,
        state: &AppState,
        columns: &[String],
        mut visit: impl FnMut(usize, Rows) -> Result<(), String>,
    ) -> Result<(), String> {
        let expected = usize::try_from(self.count).map_err(|_| "Table is too large for paged comparison")?;
        let mut offset = 0;
        let mut page_size = compare_page_size(self.batch, columns.len(), &[]);
        // Read a sentinel past the expected end, including for an empty table.
        // A short result is not proof that a database/driver did not truncate.
        loop {
            let limit = page_size.min((expected - offset).saturating_add(1));
            let rows = self.page(state, columns, limit, offset).await?;
            let fetched = rows.len();
            if fetched > expected - offset || (fetched < limit && offset + fetched != expected) {
                return Err("Table changed or filtered comparison page was incomplete".into());
            }
            if fetched == 0 {
                return Ok(());
            }
            page_size = compare_page_size(self.batch, columns.len(), &rows);
            visit(offset, rows)?;
            offset += fetched;
            if fetched < limit {
                return Ok(());
            }
        }
    }

    async fn select(&self, state: &AppState, field: usize, value: &str, budget: usize) -> Result<Matches, String> {
        let indexes = column_index_map(self.columns);
        if self.keys.is_empty()
            || self.keys.iter().any(|key| !indexes.contains_key(key.as_str()))
            || indexes.len() != self.columns.len()
            || field >= self.columns.len()
        {
            return Err("Missing or ambiguous comparison columns".into());
        }
        let mut selected = Matches::new();
        // Scope wide and large tables without downloading every payload. First
        // project only keys and the filter, then fetch the matched windows.
        let mut projection = self.keys.to_vec();
        let field_name = &self.columns[field];
        if !projection.contains(field_name) {
            projection.push(field_name.clone());
        }
        let projected = column_index_map(&projection);
        if projected.len() != projection.len() {
            return Err("Duplicate key columns".into());
        }
        let projected_field = projected[field_name.as_str()];
        let mut hits = Vec::new();
        self.scan(state, &projection, |offset, rows| {
            for (i, row) in rows.into_iter().enumerate() {
                if !matches(&row[projected_field], value) {
                    continue;
                }
                if hits.len() >= budget {
                    return Err("Filtered comparison exceeds the full comparison row budget".into());
                }
                hits.push((offset + i, key_for_row(&row, self.keys, &projected)));
            }
            Ok(())
        })
        .await?;
        let mut remaining = hits.as_slice();
        let mut size = compare_page_size(self.batch, self.columns.len(), &[]);
        while let Some((offset, _)) = remaining.first() {
            // Avoid one request per matching row without reading entire
            // nonmatching pages between sparse hits.
            let window = remaining.partition_point(|(i, _)| i - offset < size);
            let limit = remaining[window - 1].0 - offset + 1;
            let rows = self.page(state, self.columns, limit, *offset).await?;
            if rows.len() != limit
                || remaining[..window].iter().any(|(i, key)| {
                    let row = &rows[i - offset];
                    !matches(&row[field], value) || &key_for_row(row, self.keys, &indexes) != key
                })
                || rows.iter().filter(|row| matches(&row[field], value)).count() != window
            {
                return Err("Filtered comparison rows changed during read".into());
            }
            size = compare_page_size(self.batch, self.columns.len(), &rows);
            collect_matches(&mut selected, rows, self.keys, &indexes, field, value, budget)?;
            remaining = &remaining[window..];
        }
        Ok(selected)
    }

    // This second pass fetches only keys. It bounds memory by the matched
    // subsets on either side, even if nearly the entire table is out of scope.
    async fn verify(&self, state: &AppState, own: &Matches, other: &Matches) -> Result<HashSet<String>, String> {
        let mut seen = HashSet::new();
        let indexes = column_index_map(self.keys);
        self.scan(state, self.keys, |_, rows| {
            for row in rows {
                let key = key_for_row(&row, self.keys, &indexes);
                if (own.contains_key(&key) || other.contains_key(&key)) && !seen.insert(key) {
                    return Err("Ambiguous comparison key in filtered data".into());
                }
            }
            Ok(())
        })
        .await?;
        if !own.keys().all(|key| seen.contains(key)) {
            return Err("Filtered comparison keys changed during read".into());
        }
        Ok(seen)
    }
}

fn retain_scope(
    source: &mut Matches,
    target: &mut Matches,
    source_seen: &HashSet<String>,
    target_seen: &HashSet<String>,
) {
    source.retain(|key, _| !target_seen.contains(key) || target.contains_key(key));
    target.retain(|key, _| !source_seen.contains(key) || source.contains_key(key));
}

pub(super) async fn read(
    state: &AppState,
    options: &DataCompareFromTablesOptions,
    filter: &CompareRowFilter,
    db_types: (DatabaseType, DatabaseType),
    counts: (u64, u64),
    batch: usize,
    budget: usize,
) -> Result<(Rows, Rows), String> {
    let field = options.columns.iter().position(|c| c == &filter.column).ok_or("Unknown comparison filter column")?;
    let names = aligned_source_column_names(&options.columns, options.source_columns.as_ref());
    let keys = aligned_source_key_columns(&options.columns, &names, &options.key_columns);
    let source = Side {
        id: &options.source_connection_id,
        database: &options.source_database,
        schema: &options.source_schema,
        table: &options.source_table,
        db_type: db_types.0,
        columns: &names,
        keys: &keys,
        count: counts.0,
        batch,
    };
    let target = Side {
        id: &options.target_connection_id,
        database: &options.target_database,
        schema: &options.target_schema,
        table: &options.target_table,
        db_type: db_types.1,
        columns: &options.columns,
        keys: &options.key_columns,
        count: counts.1,
        batch,
    };
    let (mut left, mut right) = tokio::try_join!(
        source.select(state, field, &filter.value, budget),
        target.select(state, field, &filter.value, budget)
    )?;
    if !left.is_empty() || !right.is_empty() {
        let (seen_left, seen_right) =
            tokio::try_join!(source.verify(state, &left, &right), target.verify(state, &right, &left))?;
        retain_scope(&mut left, &mut right, &seen_left, &seen_right);
    }
    let ordered = |m: Matches| {
        let mut pairs: Vec<_> = m.into_iter().collect();
        pairs.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        pairs.into_iter().map(|(_, row)| row).collect()
    };
    Ok((ordered(left), ordered(right)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_matches_consume_budget_and_crossing_keys_never_become_deletes() {
        let columns = vec!["id".into(), "name".into()];
        let indexes = column_index_map(&columns);
        let keys = &columns[..1];
        let mut source = Matches::new();
        let mut target = Matches::new();
        let add = |m: &mut Matches, rows| collect_matches(m, rows, keys, &indexes, 1, "张三", 3);
        for page in 0..101 {
            add(&mut source, (0..1000).map(|i| vec![json!(page * 1000 + i + 100), Value::Null]).collect()).unwrap();
        }
        let row = |i| vec![json!(i), json!("张三")];
        add(&mut source, vec![row(1), row(2), row(3)]).unwrap();
        add(&mut target, vec![row(1), row(4), row(5)]).unwrap();
        assert!(add(&mut source, vec![row(6)]).is_err());
        let seen = |keys: &[&str]| keys.iter().map(|k| k.to_string()).collect::<HashSet<_>>();
        retain_scope(&mut source, &mut target, &seen(&["1", "2", "3", "4"]), &seen(&["1", "2", "4", "5"]));
        assert_eq!(source.keys().cloned().collect::<HashSet<_>>(), seen(&["1", "3"]));
        assert_eq!(target.keys().cloned().collect::<HashSet<_>>(), seen(&["1", "5"]));
    }
    #[test]
    fn matches_only_scalar_values() {
        assert!(matches(&json!("001"), "001"));
        assert!(!matches(&json!(1), "001"));
        assert!(matches(&json!(1.0), "1"));
        assert!(!matches(&json!(1.2), "1.20"));
        assert!(matches(&json!(true), "true"));
        assert!(!matches(&json!(null), "null"));
        assert!(!matches(&json!({}), "{}"));
    }
}
