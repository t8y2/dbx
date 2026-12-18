//! Editor metadata is intentionally separate from the aggregated sidebar query.
use super::{
    conn_uses_no_backslash_escapes, get_conn_with_timeout, mysql_column_name, quote_table_ref,
    quote_value_for_sql_mode, BrowserMetadataConnection, MySqlPool,
};
use crate::types::mysql_partition::{
    PartitionCatalog, PartitionColumn, PartitionDependencies, PartitionEntry, PartitionLayout, PartitionLeaf, UniqueKey,
};
use dbx_sql_core::mysql_ddl_normalize::mysql_structure_without_counter;
use mysql_async::{
    prelude::{FromValue, Queryable},
    Conn, Row,
};
use std::{collections::HashSet, time::Duration};

// Do not turn a missing column, invalid UTF-8 or a failed numeric conversion into SQL NULL.
fn field<T: FromValue>(row: &Row, index: usize) -> Result<T, String> {
    row.get_opt(index)
        .ok_or_else(|| format!("Missing MySQL partition metadata column {index}"))?
        .map_err(|_| format!("Invalid MySQL partition metadata column {index}"))
}

fn read_layout(rows: &[Row]) -> Result<Option<PartitionLayout>, String> {
    let first = rows.first().ok_or("No visible MySQL partition metadata; check the table and privileges")?;
    if field::<Option<String>>(first, 0)?.is_none() {
        if rows.len() != 1 || (1..9).any(|i| !matches!(field::<Option<String>>(first, i), Ok(None))) {
            return Err("Inconsistent MySQL unpartitioned table metadata".into());
        }
        return Ok(None);
    }
    let mut layout = PartitionLayout {
        method: field(first, 4)?,
        expression: field(first, 5)?,
        submethod: field(first, 6)?,
        subexpression: field(first, 7)?,
        entries: Vec::new(),
    };
    let mut names = HashSet::new();
    for row in rows {
        let name: String = field(row, 0)?;
        let child: Option<String> = field(row, 1)?;
        let position: u32 = field(row, 2)?;
        let child_position: Option<u32> = field(row, 3)?;
        let description: Option<String> = field(row, 8)?;
        let comment: String = field(row, 9)?;
        let estimate: Option<u64> = field(row, 10)?;
        if name.trim().is_empty()
            || layout.method.trim().is_empty()
            || field::<String>(row, 4)? != layout.method
            || field::<Option<String>>(row, 5)? != layout.expression
            || field::<Option<String>>(row, 6)? != layout.submethod
            || field::<Option<String>>(row, 7)? != layout.subexpression
            || child.is_some() != layout.submethod.is_some()
            || child.is_some() != child_position.is_some()
        {
            return Err("MySQL partition strategy changed while reading metadata".into());
        }
        if position as usize == layout.entries.len() + 1 {
            if !names.insert(name.to_lowercase()) {
                return Err("Duplicate MySQL partition name".into());
            }
            layout.entries.push(PartitionEntry {
                parent: PartitionLeaf {
                    name: name.clone(),
                    position,
                    comment: if child.is_none() { comment.clone() } else { String::new() },
                    estimated_rows: estimate.map(|n| n.to_string()),
                },
                description: description.clone(),
                children: Vec::new(),
            });
        } else if child.is_none() || position as usize != layout.entries.len() {
            return Err("Invalid MySQL partition order".into());
        }
        let entry = layout.entries.last_mut().ok_or("Missing MySQL parent partition")?;
        if entry.parent.name != name || entry.description != description {
            return Err("Inconsistent MySQL parent partition".into());
        }
        if let (Some(name), Some(position)) = (child, child_position) {
            if name.trim().is_empty()
                || !names.insert(name.to_lowercase())
                || position as usize != entry.children.len() + 1
            {
                return Err("Invalid MySQL subpartition name or order".into());
            }
            entry.children.push(PartitionLeaf {
                name,
                position,
                comment,
                estimated_rows: estimate.map(|n| n.to_string()),
            });
        }
    }
    let child_count = layout.entries.first().map_or(0, |e| e.children.len());
    for entry in &mut layout.entries {
        if entry.children.len() != child_count {
            return Err("Incomplete MySQL subpartition metadata".into());
        }
        if child_count > 0 {
            entry.parent.estimated_rows = entry
                .children
                .iter()
                .try_fold(0u64, |sum, c| sum.checked_add(c.estimated_rows.as_deref()?.parse().ok()?))
                .map(|n| n.to_string());
        }
    }
    Ok(Some(layout))
}

async fn rows(conn: &mut Conn, sql: &str) -> Result<Vec<Row>, String> {
    conn.query(sql).await.map_err(|e| e.to_string())
}

async fn dependencies(conn: &mut Conn, filter: &str, referenced: &str) -> Result<PartitionDependencies, String> {
    let mut result = PartitionDependencies::default();
    let sql = format!(
        "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME FROM information_schema.COLUMNS \
        WHERE {filter} ORDER BY ORDINAL_POSITION"
    );
    for row in rows(conn, &sql).await? {
        result.columns.push(PartitionColumn {
            name: mysql_column_name(field(&row, 0)?).ok_or("Missing MySQL partition column name")?,
            data_type: field(&row, 1)?,
            nullable: match field::<String>(&row, 2)?.as_str() {
                "YES" => true,
                "NO" => false,
                _ => return Err("Unknown MySQL partition column nullability".into()),
            },
            collation: field(&row, 3)?,
        });
    }
    if result.columns.is_empty() {
        return Err("Cannot read MySQL partition key columns".into());
    }
    let sql = format!(
        "SELECT INDEX_NAME, NON_UNIQUE, INDEX_TYPE, COLUMN_NAME, SUB_PART FROM information_schema.STATISTICS \
        WHERE {filter} ORDER BY INDEX_NAME, SEQ_IN_INDEX"
    );
    for row in rows(conn, &sql).await? {
        result.has_fulltext |= field::<String>(&row, 2)?.eq_ignore_ascii_case("FULLTEXT");
        if field::<u32>(&row, 1)? != 0 {
            continue;
        }
        let name: String = field(&row, 0)?;
        if result.unique_keys.last().is_none_or(|k| k.name != name) {
            result.unique_keys.push(UniqueKey { name, columns: Vec::new(), partial: false });
        }
        let key = result.unique_keys.last_mut().ok_or("Missing MySQL unique key")?;
        match (field::<Option<String>>(&row, 3)?, field::<Option<u64>>(&row, 4)?) {
            (Some(column), None) => key.columns.push(column),
            _ => key.partial = true,
        }
    }
    let sql = format!(
        "SELECT 1 FROM information_schema.KEY_COLUMN_USAGE WHERE \
        (({filter}) AND REFERENCED_TABLE_NAME IS NOT NULL) OR ({referenced}) LIMIT 1"
    );
    result.has_foreign_keys = !rows(conn, &sql).await?.is_empty();
    Ok(result)
}

fn table_filter(prefix: &str, database: &str, table: &str, no_escapes: bool) -> String {
    let db = quote_value_for_sql_mode(database, no_escapes);
    let name = quote_value_for_sql_mode(table, no_escapes);
    // Avoid combining two case-distinct tables on case-sensitive servers.
    format!(
        "{prefix}TABLE_SCHEMA = {db} AND {prefix}TABLE_NAME = {name} AND \
        (@@lower_case_table_names <> 0 OR (CAST({prefix}TABLE_SCHEMA AS BINARY) = CAST({db} AS BINARY) \
        AND CAST({prefix}TABLE_NAME AS BINARY) = CAST({name} AS BINARY)))"
    )
}

async fn definition(conn: &mut Conn, target: &str, no_escapes: bool) -> Result<String, String> {
    let ddl = rows(conn, &format!("SHOW CREATE TABLE {target}")).await?;
    let text: String = field(ddl.first().ok_or("Missing MySQL table definition")?, 1)?;
    // The option parser handles doubled quotes. With backslash-escaped quotes,
    // conservatively keep the original instead of possibly editing a literal.
    Ok(if !no_escapes && text.contains("\\'") { text } else { mysql_structure_without_counter(&text) })
}

/// Use one checked-out session for the whole snapshot, including SQL mode and character set.
/// Apply callers can use this again on their final connection before executing a confirmed plan.
pub async fn read_on_conn(
    conn: &mut Conn,
    database: &str,
    table: &str,
    creating: bool,
) -> Result<PartitionCatalog, String> {
    if database.trim().is_empty() || table.trim().is_empty() || database.contains('\0') || table.contains('\0') {
        return Err("MySQL partition editing requires an exact database and table".into());
    }
    let settings = rows(
        conn,
        "SELECT VERSION(), @@server_uuid, @@session.sql_mode, @@session.character_set_connection, \
        @@session.collation_connection, @@session.default_storage_engine, @@version_comment, @@session.time_zone, \
        @@session.character_set_client, @@session.character_set_results",
    )
    .await?;
    let session = settings.first().ok_or("Missing MySQL partition session metadata")?;
    let mut snapshot = PartitionCatalog {
        database: database.into(),
        table: table.into(),
        server_version: field(session, 0)?,
        server_uuid: field(session, 1)?,
        sql_mode: field(session, 2)?,
        character_set: field(session, 3)?,
        collation: field(session, 4)?,
        engine: field(session, 5)?,
        server_comment: field(session, 6)?,
        time_zone: field(session, 7)?,
        create_table: None,
        layout: None,
        dependencies: PartitionDependencies::default(),
    };
    if field::<String>(session, 8)? != snapshot.character_set
        || field::<Option<String>>(session, 9)?.as_ref() != Some(&snapshot.character_set)
    {
        return Err("MySQL partition editing requires matching client, connection and result character sets".into());
    }
    let no_escapes = conn_uses_no_backslash_escapes(conn);
    if no_escapes != snapshot.sql_mode.split(',').any(|mode| mode.eq_ignore_ascii_case("NO_BACKSLASH_ESCAPES")) {
        return Err("Inconsistent MySQL partition session escaping mode".into());
    }
    let filter = table_filter("", database, table, no_escapes);
    let objects =
        rows(conn, &format!("SELECT TABLE_TYPE, ENGINE FROM information_schema.TABLES WHERE {filter}")).await?;
    if creating {
        return if objects.is_empty() { Ok(snapshot) } else { Err("MySQL table already exists".into()) };
    }
    let [object] = objects.as_slice() else {
        return Err("No unique visible MySQL table; check the target and privileges".into());
    };
    if field::<String>(object, 0)? != "BASE TABLE" {
        return Err("Partition editing requires a MySQL base table".into());
    }
    snapshot.engine = field(object, 1)?;
    let target = quote_table_ref(database, table);
    let original = definition(conn, &target, no_escapes).await?;
    let sql = format!(
        "SELECT PARTITION_NAME, SUBPARTITION_NAME, PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION, \
        PARTITION_METHOD, PARTITION_EXPRESSION, SUBPARTITION_METHOD, SUBPARTITION_EXPRESSION, PARTITION_DESCRIPTION, \
        PARTITION_COMMENT, TABLE_ROWS FROM information_schema.PARTITIONS WHERE {filter} \
        ORDER BY PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION"
    );
    snapshot.layout = read_layout(&rows(conn, &sql).await?)?;
    let referenced = table_filter("REFERENCED_", database, table, no_escapes);
    snapshot.dependencies = dependencies(conn, &filter, &referenced).await?;
    if original != definition(conn, &target, no_escapes).await? {
        return Err("MySQL table changed while reading partitions; refresh the editor".into());
    }
    snapshot.create_table = Some(original);
    Ok(snapshot)
}

fn rank_query(charset: &str, collation: &str) -> Result<String, String> {
    // Only canonical names returned by information_schema enter the SQL grammar.
    for name in [charset, collation] {
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return Err("Invalid MySQL partition collation metadata".into());
        }
    }
    Ok(format!(
        "SELECT n, DENSE_RANK() OVER (ORDER BY CONVERT(v USING {charset}) COLLATE {collation}), \
        CAST(CONVERT(CONVERT(v USING {charset}) USING utf8mb4) AS BINARY) = CAST(v AS BINARY) \
        FROM JSON_TABLE(CONVERT(? USING utf8mb4), '$[*]' COLUMNS (n FOR ORDINALITY, \
        v LONGTEXT CHARACTER SET utf8mb4 PATH '$' ERROR ON ERROR)) AS boundaries ORDER BY n"
    ))
}

// MySQL 8.0.29 changed the charset spelling in INFORMATION_SCHEMA from
// utf8 to utf8mb3. Collation names can use either prefix independently.
fn is_utf8mb3(name: &str) -> bool {
    name.eq_ignore_ascii_case("utf8") || name.eq_ignore_ascii_case("utf8mb3")
}

fn charset_matches(requested: &str, actual: &str) -> bool {
    requested.eq_ignore_ascii_case(actual) || (is_utf8mb3(requested) && is_utf8mb3(actual))
}

fn collation_filter(database: &str, charset: Option<&str>, collation: Option<&str>) -> (&'static str, Vec<String>) {
    if let Some(name) = collation {
        if let Some((_, suffix)) = name.split_once('_').filter(|(prefix, _)| is_utf8mb3(prefix)) {
            return ("COLLATION_NAME IN (?, ?)", vec![format!("utf8_{suffix}"), format!("utf8mb3_{suffix}")]);
        }
        return ("COLLATION_NAME = ?", vec![name.into()]);
    }
    match charset {
        Some(name) if is_utf8mb3(name) => {
            ("CHARACTER_SET_NAME IN (?, ?) AND IS_DEFAULT = 'Yes'", vec!["utf8".into(), "utf8mb3".into()])
        }
        Some(name) if name.eq_ignore_ascii_case("utf8mb4") => {
            ("CHARACTER_SET_NAME = ? AND COLLATION_NAME = @@session.default_collation_for_utf8mb4", vec![name.into()])
        }
        Some(name) => ("CHARACTER_SET_NAME = ? AND IS_DEFAULT = 'Yes'", vec![name.into()]),
        None => (
            "COLLATION_NAME = (SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?)",
            vec![database.into()],
        ),
    }
}

/// Resolve explicit overrides or the same defaults used by CREATE. Values are
/// bound as one JSON array per column; no table rows or temporary DDL are needed.
pub async fn text_ranks(
    conn: &mut Conn,
    database: &str,
    charset: Option<&str>,
    collation: Option<&str>,
    values: &[String],
) -> Result<(String, Vec<u64>), String> {
    let (predicate, params) = collation_filter(database, charset, collation);
    let sql = format!("SELECT CHARACTER_SET_NAME, COLLATION_NAME FROM information_schema.COLLATIONS WHERE {predicate}");
    let found: Vec<Row> = conn.exec(sql, params).await.map_err(|e| e.to_string())?;
    let [row] = found.as_slice() else {
        return Err("Cannot resolve MySQL partition column collation".into());
    };
    let encoding: String = field(row, 0)?;
    let name: String = field(row, 1)?;
    if charset.is_some_and(|s| !charset_matches(s, &encoding)) || encoding == "binary" {
        return Err("Incompatible MySQL partition character set and collation".into());
    }
    let sql = rank_query(&encoding, &name)?;
    let json = serde_json::to_string(values).map_err(|e| e.to_string())?;
    let rows: Vec<Row> = conn.exec(sql, (json,)).await.map_err(|e| e.to_string())?;
    let mut ranks = Vec::with_capacity(rows.len());
    for (i, row) in rows.iter().enumerate() {
        if field::<u64>(row, 0)? != i as u64 + 1 || field::<u8>(row, 2)? != 1 {
            return Err("Cannot losslessly compare MySQL text partition boundaries".into());
        }
        ranks.push(field::<u64>(row, 1)?);
    }
    if ranks.len() != values.len() {
        return Err("Incomplete MySQL partition comparison".into());
    }
    Ok((name, ranks))
}

pub async fn with_metadata<T>(
    pool: &MySqlPool,
    budget: Duration,
    operation: impl AsyncFnOnce(&mut Conn) -> Result<T, String>,
) -> Result<T, String> {
    let conn = get_conn_with_timeout(pool, pool.checkout_timeout()).await?;
    let mut guard = BrowserMetadataConnection { conn: Some(conn), cancel_timeout: pool.checkout_timeout().min(budget) };
    let conn = guard.conn.as_mut().ok_or("Missing MySQL metadata session")?;
    match tokio::time::timeout(budget, operation(conn)).await {
        Ok(result) => {
            drop(guard.conn.take());
            result
        }
        Err(_) => {
            guard
                .cancel()
                .await
                .map_err(|e| format!("MySQL partition metadata timed out; cancellation failed: {e}"))?;
            Err("MySQL partition metadata timed out".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::mysql_test_row;
    use super::*;
    use mysql_async::Value;

    #[test]
    fn utf8_defaults_match_both_catalog_spellings_without_including_utf8mb4() {
        for requested in ["utf8", "UTF8MB3"] {
            let (predicate, params) = collation_filter("app", Some(requested), None);
            assert_eq!(predicate, "CHARACTER_SET_NAME IN (?, ?) AND IS_DEFAULT = 'Yes'");
            assert_eq!(params, ["utf8", "utf8mb3"]);
            for actual in ["utf8", "utf8mb3"] {
                assert!(charset_matches(requested, actual));
            }
            assert!(!charset_matches(requested, "utf8mb4"));
            assert!(!charset_matches("latin1", requested));
        }
        let (predicate, params) = collation_filter("app", Some("utf8mb4"), None);
        assert!(predicate.contains("@@session.default_collation_for_utf8mb4"));
        assert_eq!(params, ["utf8mb4"]);
    }

    #[test]
    fn explicit_collation_aliases_keep_the_exact_suffix_and_remain_bound() {
        for name in ["UTF8_general_ci", "utf8mb3_general_ci"] {
            let (predicate, params) = collation_filter("app", Some("utf8"), Some(name));
            assert_eq!(predicate, "COLLATION_NAME IN (?, ?)");
            assert_eq!(params, ["utf8_general_ci", "utf8mb3_general_ci"]);
        }
        let (predicate, params) = collation_filter("app", None, Some("utf8mb4_bin"));
        assert_eq!(predicate, "COLLATION_NAME = ?");
        assert_eq!(params, ["utf8mb4_bin"]);
        let (predicate, params) = collation_filter("app", None, Some("utf8_x' OR 1=1"));
        assert!(!predicate.contains("OR"));
        assert_eq!(params, ["utf8_x' OR 1=1", "utf8mb3_x' OR 1=1"]);
    }

    #[test]
    fn rank_query_only_interpolates_valid_catalog_names() {
        let sql = rank_query("utf8mb4", "utf8mb4_0900_ai_ci").unwrap();
        assert_eq!(sql.matches('?').count(), 1);
        for name in ["", "utf8mb4;", "utf8mb4`", "a b", "x/*"] {
            assert!(rank_query(name, "utf8mb4_bin").is_err());
            assert!(rank_query("utf8mb4", name).is_err());
        }
    }

    fn row(cells: &[Option<&str>]) -> Row {
        mysql_test_row(cells.iter().map(|s| s.map_or(Value::NULL, Value::from)).collect())
    }

    fn child(name: &str, position: &str, count: Option<&str>) -> Row {
        row(&[
            Some("p0"),
            Some(name),
            Some("1"),
            Some(position),
            Some("RANGE COLUMNS"),
            Some("`d`"),
            Some("LINEAR KEY"),
            Some("`id`"),
            Some("MAXVALUE"),
            Some("child"),
            count,
        ])
    }

    #[test]
    fn only_the_single_null_record_confirms_an_ordinary_table() {
        assert!(read_layout(&[]).is_err());
        assert_eq!(read_layout(&[row(&[None; 11])]).unwrap(), None);
        assert!(read_layout(&[row(&[None; 11]), child("s0", "1", None)]).is_err());
        assert!(read_layout(&[mysql_test_row(vec![Value::Bytes(vec![0xff])])]).is_err());
    }

    #[test]
    fn preserves_subkeys_unknown_estimates_zero_and_large_integers() {
        let layout = read_layout(&[child("s0", "1", Some("0")), child("s1", "2", None)]).unwrap().unwrap();
        assert_eq!(layout.submethod.as_deref(), Some("LINEAR KEY"));
        assert_eq!(layout.entries[0].description.as_deref(), Some("MAXVALUE"));
        assert_eq!(layout.entries[0].parent.estimated_rows, None);
        assert_eq!(layout.entries[0].children[0].estimated_rows.as_deref(), Some("0"));
        let layout =
            read_layout(&[child("s0", "1", Some("9007199254740992")), child("s1", "2", Some("1"))]).unwrap().unwrap();
        assert_eq!(layout.entries[0].parent.estimated_rows.as_deref(), Some("9007199254740993"));
    }

    #[test]
    fn refuses_gaps_duplicates_and_partial_metadata() {
        assert!(read_layout(&[child("s0", "2", None)]).is_err());
        assert!(read_layout(&[child("s0", "1", None), child("S0", "2", None)]).is_err());
        assert!(read_layout(&[child("s0", "1", Some("invalid"))]).is_err());
        assert!(read_layout(&[child("s0", "1", None), child("s1", "3", None)]).is_err());
    }

    #[test]
    fn exact_filters_escape_both_sql_modes_and_reference_direction() {
        let standard = table_filter("", r"db\test", "it's", false);
        assert!(standard.contains(r"TABLE_SCHEMA = 'db\\test' AND TABLE_NAME = 'it\'s'"));
        let reference = table_filter("REFERENCED_", r"db\test", "it's", true);
        assert!(reference.contains(r"REFERENCED_TABLE_SCHEMA = 'db\test' AND REFERENCED_TABLE_NAME = 'it''s'"));
        assert!(reference.contains("CAST(REFERENCED_TABLE_NAME AS BINARY)"));
    }
}
