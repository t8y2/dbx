//! Deleting points of InfluxDB 1.x, as influxDbV1Delete.ts. Nothing else of it can be changed
//! in a result, and a point is only found by its exact time and every one of its tags.

use std::collections::{BTreeSet, HashSet};

use chrono::DateTime;
use dbx_core::connection::AppState;
use dbx_core::data_grid_sql::{DataGridColumnInfo, DataGridSaveStatementOptions};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_statements_with_transaction_option;
use serde_json::Value;

use crate::session::Target;

/// Whether the points of a measurement with these columns can be deleted.
pub(crate) fn deletes_points(config: &ConnectionConfig, columns: &[DataGridColumnInfo]) -> bool {
    let external = config.external_config.as_ref().filter(|external| !external.is_null());
    let version = match external.map(|external| (external.is_object(), &external["version"])) {
        None | Some((true, Value::Null)) => true, // from before there were others
        Some((true, Value::String(version))) => matches!(version.trim().to_lowercase().as_str(), "1" | "v1"),
        Some((true, Value::Number(version))) => version.as_u64() == Some(1),
        _ => false,
    };
    config.db_type == DatabaseType::InfluxDb && version && tags(columns).is_some()
}

/// The tags among the columns. `None` when the driver cannot tell what one of them is.
fn tags(columns: &[DataGridColumnInfo]) -> Option<Vec<&str>> {
    let (mut tags, mut names, mut timed) = (Vec::new(), HashSet::new(), false);
    for column in columns {
        let role = column.extra.as_deref().unwrap_or_default().trim().to_lowercase();
        let sound = match role.as_str() {
            "influxdb:time" => !std::mem::replace(&mut timed, true) && column.name == "time" && column.is_primary_key,
            "influxdb:tag" => {
                tags.push(column.name.as_str());
                column.is_primary_key
            }
            "influxdb:field" => !column.is_primary_key,
            _ => false,
        };
        if !sound || column.name.is_empty() || !names.insert(&column.name) {
            return None;
        }
    }
    timed.then_some(tags)
}

/// A statement for each point: the server takes no two times in one.
pub(crate) fn delete_statements(
    config: &ConnectionConfig,
    changes: &DataGridSaveStatementOptions,
) -> Result<Vec<String>, String> {
    if !changes.dirty_rows.is_empty() || !changes.new_rows.is_empty() {
        return Err(
            "InfluxDB result rows are delete-only; field and tag values cannot be edited or inserted here.".into()
        );
    }
    let unsafe_to = |why: &str| format!("Cannot safely delete this InfluxDB point because {why}.");
    let columns = changes.table_meta.columns.as_deref().unwrap_or_default();
    let tags = tags(columns).filter(|_| deletes_points(config, columns));
    let tags = tags.ok_or_else(|| unsafe_to("its columns cannot be told apart"))?;
    let place = |name: &str| {
        let mut places = changes.columns.iter().enumerate().filter(|(_, column)| *column == name).map(|(at, _)| at);
        places.next().filter(|_| places.next().is_none())
    };
    let counted = url_epoch_is_nanoseconds(config.url_params.as_deref().unwrap_or_default());
    let mut found = HashSet::new();
    let mut statements = Vec::new();
    for row in changes.deleted_rows.iter().collect::<BTreeSet<_>>() {
        let row = changes.rows.get(*row).ok_or_else(|| unsafe_to("it is no longer present in the result"))?;
        let value = |name: &str| place(name).and_then(|at| row.get(at));
        let time = value("time").and_then(|time| time_literal(time, counted));
        let time = time.ok_or_else(|| unsafe_to("its time value is missing or invalid"))?;
        let mut conditions = vec![format!("time = {time}")];
        for tag in &tags {
            let name = quoted(tag, '"');
            let text = value(tag).and_then(Value::as_str).filter(|text| !text.is_empty());
            let text = text.ok_or_else(|| unsafe_to(&format!("tag {name} is missing or invalid")))?;
            conditions.push(format!("{name} = {}", quoted(text, '\'')));
        }
        let statement = format!(
            "DELETE FROM {} WHERE ({});",
            quoted(&changes.table_meta.table_name, '"'),
            conditions.join(" AND ")
        );
        if !found.insert(statement.clone()) {
            return Err(
                "Cannot safely delete InfluxDB points because the selected rows contain a duplicate target.".into()
            );
        }
        statements.push(statement);
    }
    Ok(statements)
}

fn quoted(text: &str, mark: char) -> String {
    let text = text.replace('\\', "\\\\").replace('\r', "\\r").replace('\n', "\\n");
    format!("{mark}{}{mark}", text.replace(mark, &format!("\\{mark}")))
}

fn url_epoch_is_nanoseconds(params: &str) -> bool {
    let list = params.trim_start_matches('?').split('&').filter_map(|pair| pair.split_once('='));
    let epochs: Vec<_> =
        list.filter(|(name, _)| *name == "epoch").map(|(_, value)| value.trim().to_lowercase()).collect();
    epochs == ["ns"]
}

/// A time as the server wrote it. A number is one only when the connection asks for
/// nanoseconds, since a rounded one would be the time of another point.
fn time_literal(value: &Value, counted: bool) -> Option<String> {
    let number = match value {
        Value::String(text) => {
            let plain = text.len() > 10 && text.is_ascii() && text.as_bytes()[10] == b'T' && !text.ends_with('z');
            let digits =
                text.split_once('.').map_or(0, |(_, rest)| rest.bytes().take_while(u8::is_ascii_digit).count());
            if plain && digits <= 9 && DateTime::parse_from_rfc3339(text).ok()?.timestamp_nanos_opt().is_some() {
                return Some(quoted(text, '\''));
            }
            text.parse::<i64>().ok()?
        }
        value => value.as_i64()?,
    };
    counted.then(|| number.to_string())
}

/// Run the statements one after another: there are no transactions.
pub(crate) async fn delete(state: &AppState, target: &Target, statements: &[String]) -> Result<u64, String> {
    let mut affected = 0;
    for statement in statements {
        let statement = std::slice::from_ref(statement);
        let (id, database) = (&target.connection_id, &target.database);
        affected += execute_statements_with_transaction_option(state, id, database, statement, None, false, None)
            .await?
            .affected_rows;
    }
    Ok(affected)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn points(rows: Value, extra: Value) -> Result<Vec<String>, String> {
        let config = serde_json::from_value(json!({
            "id": "i", "name": "i", "db_type": "influxdb", "host": "h", "port": 8086, "username": "", "password": "",
            "external_config": { "version": "1" },
        }))
        .unwrap();
        let column = |name: &str, role: &str, key: bool| json!({ "name": name, "is_primary_key": key, "is_nullable": true, "extra": format!("influxdb:{role}") });
        let mut changes = json!({
            "tableMeta": { "tableName": "wea\"ther", "columns": [column("time", "time", true), column("city", "tag", true), column("temp", "field", false)] },
            "columns": ["time", "city", "temp"], "deletedRows": [1, 0], "rows": rows,
        });
        for (name, value) in extra.as_object().unwrap() {
            changes[name] = value.clone();
        }
        delete_statements(&config, &serde_json::from_value(changes).unwrap())
    }

    #[test]
    fn points_are_deleted_by_time_and_tags() {
        let time = "2027-01-01T04:47:08.208655017Z";
        let statements = points(json!([[time, "Rome", 21.5], [time, "L'Aquila", null]]), json!({})).unwrap();
        assert_eq!(
            statements,
            [
                format!(r#"DELETE FROM "wea\"ther" WHERE (time = '{time}' AND "city" = 'Rome');"#),
                format!(r#"DELETE FROM "wea\"ther" WHERE (time = '{time}' AND "city" = 'L\'Aquila');"#),
            ]
        );
    }

    #[test]
    fn a_point_that_is_not_certain_is_kept() {
        let time = "2027-01-01T04:47:08Z";
        for rows in [
            json!([[time, "Rome", 1], [time, "Rome", 2]]),
            json!([[time, "Rome", 1], [time, null, 2]]),
            json!([[1798778828, "Rome", 1], [time, "Oslo", 2]]),
            json!([["yesterday", "Rome", 1], [time, "Oslo", 2]]),
        ] {
            assert!(points(rows, json!({})).is_err());
        }
        let rows = json!([[time, "Rome", 1], [time, "Oslo", 2]]);
        assert!(points(rows.clone(), json!({ "columns": ["time", "town", "temp"] })).is_err());
        assert!(points(rows, json!({ "dirtyRows": [[0, [[2, 5]]]] })).is_err());
    }
}
