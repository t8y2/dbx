//! IoTDB tree queries return an implicit Time column, although SHOW TIMESERIES
//! only describes measurements. Keep the query projection separate from the
//! exported row layout. The table dialect has explicit columns instead.
use crate::models::connection::{ConnectionConfig, DatabaseType};
use serde_json::Value;
use std::collections::HashMap;

pub(super) fn tree_mode(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Iotdb
        && tree_dialect(config.connection_string.as_deref(), config.url_params.as_deref())
}

fn tree_dialect(connection: Option<&str>, params: Option<&str>) -> bool {
    // Match the Go agent's precedence: URL parameters override matching
    // connection-string keys, then sql_dialect takes precedence over dialect.
    let query = connection.and_then(|s| s.split_once('?')).map(|(_, s)| s.split('#').next().unwrap_or_default());
    for key in ["sql_dialect", "dialect"] {
        let value = [params, query].into_iter().flatten().find_map(|s| {
            url::form_urlencoded::parse(s.trim().trim_start_matches('?').as_bytes())
                .find(|(name, _)| name == key)
                .map(|(_, value)| value)
        });
        if let Some(value) = value.filter(|value| !value.trim().is_empty()) {
            return value.trim().eq_ignore_ascii_case("tree");
        }
    }
    true
}

pub(super) fn add_implicit_time(
    columns: &mut Vec<String>,
    types: &mut Vec<Option<String>>,
    extras: &mut Vec<Option<String>>,
) {
    if !columns.is_empty() && !columns.iter().any(|column| column.eq_ignore_ascii_case("time")) {
        // A grid may supply names without optional per-column metadata.
        types.resize(columns.len(), None);
        extras.resize(columns.len(), None);
        columns.insert(0, "Time".to_owned());
        types.insert(0, Some("TIMESTAMP".to_owned()));
        extras.insert(0, None);
    }
}

// The agent includes a DROP TABLE or DELETE TIMESERIES preamble for recreate operations.
// Respect the dump's drop option instead of emitting it unconditionally.
pub(super) fn structure_ddl(ddl: &str, drop_existing: bool) -> &str {
    if drop_existing {
        return ddl;
    }
    let mut remaining = ddl.trim_start();
    if remaining.starts_with("DROP TABLE IF EXISTS ") {
        // Both identifiers are double-quoted by the table agent and can contain semicolons and newlines.
        static DROP_TABLE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r#"^DROP TABLE IF EXISTS "(?:""|[^"])*"\."(?:""|[^"])*";\s*"#).unwrap()
        });
        return DROP_TABLE.find(remaining).map_or(remaining, |prefix| &remaining[prefix.end()..]);
    }
    while remaining.starts_with("DELETE TIMESERIES ") {
        let Some((_, rest)) = remaining.split_once('\n') else { return "" };
        remaining = rest.trim_start();
    }
    remaining
}

pub(super) fn device(schema: Option<&str>, table: &str) -> String {
    crate::sql_dialect::qualified_table_name(Some(DatabaseType::Iotdb), schema, table)
}

// SHOW DEVICES and SHOW TIMESERIES already return path syntax, including
// backtick-quoted nodes. Only interpolate complete identifier paths, never
// wildcard projections or expressions from column labels.
pub(super) fn validate_measurements(device: &str, measurements: &[String]) -> Result<(), String> {
    use std::sync::LazyLock;
    static NODE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^(?:[\p{L}\p{N}_]+|`(?:``|[^`\r\n])+`)$").unwrap());
    static PATH: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^root(?:\.(?:[\p{L}\p{N}_]+|`(?:``|[^`\r\n])+`))+$").unwrap());
    if !PATH.is_match(device) || measurements.iter().any(|name| !NODE.is_match(name)) {
        return Err("Expected an IoTDB device path and relative measurements".to_owned());
    }
    Ok(())
}

pub(super) fn page_sql(
    device: &str,
    columns: &[String],
    sort: Option<&str>,
    descending: bool,
    limit: usize,
    offset: u64,
) -> Result<String, String> {
    let measurements = columns.iter().filter(|name| !name.eq_ignore_ascii_case("time")).cloned().collect::<Vec<_>>();
    if measurements.is_empty() {
        return Err("No measurements found for IoTDB device".to_owned());
    }
    validate_measurements(device, &measurements)?;
    if sort.is_some_and(|name| !columns.iter().any(|column| column == name)) {
        return Err("Unknown IoTDB sort column".to_owned());
    }
    let order =
        sort.map_or_else(String::new, |name| format!(" ORDER BY {name} {}", if descending { "DESC" } else { "ASC" }));
    Ok(format!("SELECT {} FROM {device}{order} LIMIT {limit} OFFSET {offset}", measurements.join(", ")))
}

// A server may return a different column order than the catalog. Never use
// position 0 as the first measurement or silently pad an unmatched column.
pub(super) fn align_sql_rows(
    device: &str,
    columns: &[String],
    labels: &[String],
    rows: &mut [Vec<Value>],
) -> Result<(), String> {
    align_rows(device, columns, labels, rows, true)
}

// For delimited files and spreadsheets, preserve exactly the requested
// headers and the original timestamp representation, even if Time is omitted.
pub(super) fn align_rows(
    device: &str,
    columns: &[String],
    labels: &[String],
    rows: &mut [Vec<Value>],
    sql: bool,
) -> Result<(), String> {
    let prefix = format!("{device}.");
    let mut indices = HashMap::with_capacity(labels.len());
    for (index, label) in labels.iter().enumerate() {
        let name = relative_name(label, &prefix);
        if indices.insert(name, index).is_some() {
            return Err(format!("Duplicate IoTDB result column {label}"));
        }
    }
    let order = columns
        .iter()
        .map(|name| {
            indices.get(relative_name(name, &prefix)).copied().ok_or_else(|| format!("Missing IoTDB column {name}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let time = indices.get("Time").copied().ok_or("Missing IoTDB timestamp")?;
    let ordered = order.iter().copied().eq(0..labels.len());
    for row in rows {
        if row.len() != labels.len() {
            return Err("IoTDB result width does not match its columns".to_owned());
        }
        // The agent transports i64 epochs as strings to preserve precision.
        if sql {
            let epoch = row[time].as_i64().or_else(|| row[time].as_str()?.parse::<i64>().ok());
            row[time] = Value::from(epoch.ok_or("Invalid IoTDB timestamp")?);
        }
        if !ordered {
            *row = order.iter().map(|&index| row[index].clone()).collect();
        }
    }
    Ok(())
}

fn relative_name<'a>(name: &'a str, prefix: &str) -> &'a str {
    if name.eq_ignore_ascii_case("time") {
        "Time"
    } else {
        name.strip_prefix(prefix).unwrap_or(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn create_only_dump_omits_the_agents_delete_preamble() {
        let ddl = "DELETE TIMESERIES root.db.d.s;\nDELETE TIMESERIES root.db.d.t;\n\nCREATE ALIGNED TIMESERIES root.db.d(s INT32, t FLOAT);";
        assert_eq!(structure_ddl(ddl, false), "CREATE ALIGNED TIMESERIES root.db.d(s INT32, t FLOAT);");
        assert_eq!(structure_ddl(ddl, true), ddl);
    }

    #[test]
    fn table_dump_respects_drop_option_and_preserves_the_create_statement() {
        let name = r#""selected"."meter"";1""#;
        let create = format!("CREATE TABLE {name} (t TIMESTAMP TIME, v INT32 FIELD) COMMENT 'DROP TABLE IF EXISTS';");
        let ddl = format!("DROP TABLE IF EXISTS {name};\n\n{create}");
        assert_eq!(structure_ddl(&ddl, false), create);
        assert_eq!(structure_ddl(&ddl, true), ddl);
        assert_eq!(structure_ddl(&create, false), create);
    }

    #[test]
    fn supplied_measurement_columns_keep_implicit_time() {
        let mut columns = vec!["root.db.d.a".to_owned()];
        let mut types = Vec::new();
        let mut extras = Vec::new();
        add_implicit_time(&mut columns, &mut types, &mut extras);
        assert_eq!(types, [Some("TIMESTAMP".into()), None]);
        let mut rows = vec![vec![json!("42"), json!(17)]];
        align_sql_rows("root.db.d", &columns, &["Time".into(), "a".into()], &mut rows).unwrap();
        assert_eq!(rows[0], [json!(42), json!(17)]);
    }

    #[test]
    fn table_dialect_keeps_explicit_time() {
        assert!(!tree_dialect(Some("iotdb://host/db?sql_dialect=table"), None));
        assert!(!tree_dialect(None, Some("?dialect=TABLE")));
        assert!(!tree_dialect(Some("iotdb://host/?sql_dialect=table"), Some("dialect=tree")));
        assert!(tree_dialect(Some("iotdb://host/?dialect=table"), Some("dialect=tree")));
        assert!(tree_dialect(None, None));
    }

    #[test]
    fn tree_dump_preserves_epoch_and_measurement_order() {
        let device = device(Some("root.selected"), "`line.1`");
        let mut columns = vec!["temp".to_owned(), "`v.1`".to_owned()];
        let mut types = vec![Some("FLOAT".to_owned()), Some("BOOLEAN".to_owned())];
        let mut extras = vec![None, Some("encoding=PLAIN".to_owned())];
        add_implicit_time(&mut columns, &mut types, &mut extras);
        assert_eq!(columns, ["Time", "temp", "`v.1`"]);
        assert_eq!(types[0].as_deref(), Some("TIMESTAMP"));
        assert_eq!(extras[2].as_deref(), Some("encoding=PLAIN"));
        assert_eq!(
            page_sql(&device, &columns, Some("Time"), true, 2, 4).unwrap(),
            "SELECT temp, `v.1` FROM root.selected.`line.1` ORDER BY Time DESC LIMIT 2 OFFSET 4"
        );
        let labels = vec!["Time".into(), format!("{device}.`v.1`"), format!("{device}.temp")];
        let mut rows = vec![vec![json!("1747308643123456789"), json!(false), json!(23.5)]];
        align_sql_rows(&device, &columns, &labels, &mut rows).unwrap();
        assert_eq!(rows[0], [json!(1747308643123456789_i64), json!(23.5), json!(false)]);
    }

    #[test]
    fn accepts_only_complete_paths_and_relative_measurements() {
        let path = "root.selected.`dev``.1`";
        assert_eq!(device(Some("root.selected"), path), path);
        assert!(validate_measurements(path, &["`a.b`".into()]).is_ok());
        for name in ["a.b", "*", "temp, humidity", "`a`.`b`", "`a`tail`"] {
            assert!(validate_measurements(path, &[name.into()]).is_err());
        }
        assert!(validate_measurements("root.db.*", &["temp".into()]).is_err());
    }

    #[test]
    fn missing_or_ambiguous_measurements_cannot_shift_data() {
        let columns = vec!["Time".into(), "a".into()];
        for labels in [
            vec!["Time".into(), "root.other.d.a".into()],
            vec!["a".into()],
            vec!["Time".into(), "a".into(), "root.db.d.a".into()],
        ] {
            assert!(align_sql_rows("root.db.d", &columns, &labels, &mut []).is_err());
        }
        for row in [vec![json!(1)], vec![json!("bad"), json!(42)]] {
            assert!(align_sql_rows("root.db.d", &columns, &columns, &mut [row]).is_err());
        }
    }
}
