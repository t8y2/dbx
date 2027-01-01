//! Tables of HBase: a page of rows, as HBaseBrowser.vue has it, and what changes them. A row
//! has the columns it has, so those of a page are all of its rows together.

use std::collections::BTreeSet;
use std::time::Instant;

use dbx_core::connection::AppState;
use dbx_core::db::hbase_driver::{HBaseCellInput, HBasePutRowInput, HBaseRow, HBaseScanResult, HBaseTableSchema};
use dbx_core::hbase_ops as ops;
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::production_safety::is_production_database;
use dbx_core::query::connection_readonly_name;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::mongo_documents::SaveReply;
use crate::session::{Session, Target, configured};

#[derive(Deserialize)]
pub(crate) struct TableRequest {
    /// Whose database is the namespace.
    #[serde(flatten)]
    target: Target,
    name: String,
}

#[derive(Deserialize)]
pub(crate) struct RowsRequest {
    #[serde(flatten)]
    table: TableRequest,
    /// What the keys of the rows begin with, or the key of the only one.
    key: String,
    exact: bool,
    limit: usize,
}

#[derive(Serialize)]
pub(crate) struct Rows {
    columns: Vec<String>,
    types: Vec<&'static str>,
    rows: Vec<Vec<Option<String>>>,
    /// The keys of the rows as Base64, which every key has.
    keys: Vec<String>,
    truncated: bool,
    milliseconds: u128,
}

const KEY: &str = "_row_key";

/// The marks that what follows is Base64 and no text.
const ENCODED: &str = "base64:";

/// A text that was typed, and how it is written.
fn typed(text: &str) -> (String, Option<String>) {
    match text.strip_prefix(ENCODED) {
        Some(encoded) => (encoded.into(), Some("base64".into())),
        None => (text.into(), Some("utf8".into())),
    }
}

fn page(found: HBaseScanResult, milliseconds: u128) -> Rows {
    let names: BTreeSet<&str> =
        found.rows.iter().flat_map(|row| row.cells.iter().map(|cell| cell.column.as_str())).collect();
    let columns: Vec<String> = std::iter::once(KEY).chain(names).map(str::to_string).collect();
    let values = |row: &HBaseRow| {
        let cell = |name: &String| row.cells.iter().find(|cell| cell.column == *name).map(|cell| cell.value.clone());
        std::iter::once(Some(row.row_key.clone())).chain(columns[1..].iter().map(cell)).collect()
    };
    Rows {
        rows: found.rows.iter().map(values).collect(),
        keys: found.rows.iter().map(|row| row.row_key_base64.clone()).collect(),
        types: columns.iter().enumerate().map(|(i, _)| if i == 0 { "ROW_KEY" } else { "HBASE_CELL" }).collect(),
        columns,
        truncated: found.truncated,
        milliseconds,
    }
}

#[derive(Deserialize)]
pub(crate) struct SaveRequest {
    #[serde(flatten)]
    table: TableRequest,
    changes: Changes,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
struct Changes {
    #[serde(default)]
    puts: Vec<Put>,
    #[serde(default)]
    deletes: Vec<Key>,
}

/// A row as Base64 and as it is shown.
#[derive(Deserialize)]
struct Key {
    key: String,
    label: String,
}

#[derive(Deserialize)]
struct Put {
    #[serde(flatten)]
    row: Key,
    cells: Vec<(String, Option<String>)>,
}

impl TableRequest {
    fn label(&self) -> String {
        match self.target.database.as_str() {
            "" | "default" => self.name.clone(),
            namespace => format!("{namespace}:{}", self.name),
        }
    }
}

impl SaveRequest {
    fn statements(&self) -> Vec<String> {
        let table = self.table.label();
        let put = |put: &Put| {
            let columns: Vec<_> = put.cells.iter().map(|(column, _)| column.as_str()).collect();
            format!("PUT {table}/{} ({})", put.row.label, columns.join(", "))
        };
        let delete = |row: &Key| format!("DELETE {table}/{}", row.label);
        self.changes.puts.iter().map(put).chain(self.changes.deletes.iter().map(delete)).collect()
    }
}

/// Why a change cannot be made now, unless the user has agreed to it already.
async fn allowed(state: &AppState, target: &Target, confirmed: bool) -> Result<bool, String> {
    let connection: ConnectionConfig = configured(state, &target.connection_id).await?;
    if connection_readonly_name(state, &target.connection_id).await.is_some() {
        return Err("This connection is read-only.".into());
    }
    Ok(confirmed || !is_production_database(&connection, &target.database))
}

/// The row with a key that is a text. Older servers do not know the encoding the driver asks
/// for a single row with, and say that there is none, but all of them find it in a scan, which
/// begins with it.
async fn stored(state: &AppState, target: &Target, name: &str, key: &str) -> Result<Option<HBaseRow>, String> {
    let found = ops::scan_rows_core(state, &target.connection_id, &target.database, name, Some(key), 1).await?;
    Ok(found.rows.into_iter().next().filter(|row| row.row_key == key))
}

#[derive(Deserialize)]
pub(crate) struct CreateRequest {
    #[serde(flatten)]
    table: TableRequest,
    families: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct RowRequest {
    #[serde(flatten)]
    table: TableRequest,
    /// A row as the user has written it: {"rowKey": …, "cells": {"family:name": …}}.
    text: String,
}

/// A value of such a row: a text, a number, or {"base64": …}.
fn written(value: &Value, name: &str) -> Result<(String, Option<String>), String> {
    let encoded = |text: &str| Ok((text.to_string(), Some("base64".to_string())));
    match value {
        Value::String(text) => Ok(typed(text)),
        Value::Object(object) if object.get("base64").is_some_and(Value::is_string) => {
            encoded(object["base64"].as_str().unwrap_or_default())
        }
        Value::Null => Ok(typed("")),
        Value::Number(_) | Value::Bool(_) => Ok((value.to_string(), Some("utf8".into()))),
        _ => Err(format!("Invalid value for {name}; use text, a primitive, or base64:...")),
    }
}

fn row(text: &str) -> Result<HBasePutRowInput, String> {
    let row: Map<String, Value> = serde_json::from_str(text).map_err(|error| error.to_string())?;
    let (row_key, row_key_encoding) = written(row.get("rowKey").unwrap_or(&Value::Null), "rowKey")?;
    let cells = row.get("cells").and_then(Value::as_object).ok_or("cells must be a JSON object")?;
    if cells.is_empty() {
        return Err("At least one cell is required".into());
    }
    let cells = cells.iter().map(|(column, value)| {
        let (value, value_encoding) = written(value, column)?;
        Ok(HBaseCellInput { column: column.clone(), value, value_encoding })
    });
    Ok(HBasePutRowInput { row_key, row_key_encoding, cells: cells.collect::<Result<_, String>>()? })
}

impl Session {
    pub(crate) fn hbase_rows(&self, request: RowsRequest) -> Result<Rows, String> {
        let started = Instant::now();
        let RowsRequest { table: TableRequest { target, name }, key, exact, limit } = request;
        let found = self.run(move |state| async move {
            let (id, namespace) = (&target.connection_id, &target.database);
            if exact && !key.is_empty() {
                let row = match typed(&key) {
                    (encoded, encoding) if encoding.as_deref() == Some("base64") => {
                        ops::get_row_core(&state, id, namespace, &name, &encoded, encoding.as_deref()).await?
                    }
                    (key, _) => stored(&state, &target, &name, &key).await?,
                };
                return Ok(HBaseScanResult { rows: row.into_iter().collect(), truncated: false });
            }
            let prefix = Some(key.as_str()).filter(|key| !key.is_empty());
            ops::scan_rows_core(&state, id, namespace, &name, prefix, limit).await
        })?;
        Ok(page(found, started.elapsed().as_millis()))
    }

    pub(crate) fn hbase_schema(&self, request: TableRequest) -> Result<HBaseTableSchema, String> {
        let TableRequest { target, name } = request;
        self.run(move |state| async move {
            ops::get_table_schema_core(&state, &target.connection_id, &target.database, &name).await
        })
    }

    pub(crate) fn plan_hbase(&self, request: SaveRequest) -> Result<SaveReply, String> {
        Ok(SaveReply::planned(request.statements(), false))
    }

    pub(crate) fn save_hbase(&self, request: SaveRequest) -> Result<SaveReply, String> {
        self.run(move |state| async move {
            let statements = request.statements();
            let SaveRequest { table: TableRequest { target, name }, changes, confirmed } = request;
            if !allowed(&state, &target, confirmed).await? {
                return Ok(SaveReply::planned(statements, true));
            }
            let (id, namespace, encoding) = (&target.connection_id, &target.database, Some("base64"));
            for put in changes.puts {
                let cell = |(column, value): (String, Option<String>)| {
                    let (value, value_encoding) = typed(&value.unwrap_or_default());
                    HBaseCellInput { column, value, value_encoding }
                };
                let row = HBasePutRowInput {
                    row_key: put.row.key,
                    row_key_encoding: encoding.map(str::to_string),
                    cells: put.cells.into_iter().map(cell).collect(),
                };
                ops::put_row_core(&state, id, namespace, &name, &row).await?;
            }
            for row in changes.deletes {
                ops::delete_row_core(&state, id, namespace, &name, &row.key, encoding).await?;
                let kept =
                    !row.label.starts_with(ENCODED) && stored(&state, &target, &name, &row.label).await?.is_some();
                if kept {
                    return Err(format!(
                        "The row {} is still there: this HBase REST server takes no encoded row keys.",
                        row.label
                    ));
                }
            }
            Ok(SaveReply::planned(statements, false))
        })
    }

    pub(crate) fn hbase_write(&self, request: RowRequest) -> Result<(), String> {
        let row = row(&request.text)?;
        let TableRequest { target, name } = request.table;
        self.run(move |state| async move {
            allowed(&state, &target, true).await?;
            ops::put_row_core(&state, &target.connection_id, &target.database, &name, &row).await
        })
    }

    pub(crate) fn hbase_create(&self, request: CreateRequest) -> Result<(), String> {
        let CreateRequest { table: TableRequest { target, name }, families } = request;
        self.run(move |state| async move {
            allowed(&state, &target, true).await?;
            ops::create_table_core(&state, &target.connection_id, &target.database, &name, &families).await
        })
    }

    pub(crate) fn hbase_drop(&self, request: TableRequest) -> Result<(), String> {
        let TableRequest { target, name } = request;
        self.run(move |state| async move {
            allowed(&state, &target, true).await?;
            ops::delete_table_core(&state, &target.connection_id, &target.database, &name).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_page_has_the_columns_of_all_rows() {
        let cell = |column: &str, value: &str| json!({"column": column, "value": value, "valueEncoding": "utf8", "valueBase64": "", "timestamp": 1});
        let row = |key: &str, cells: Vec<Value>| json!({"rowKey": key, "rowKeyEncoding": "utf8", "rowKeyBase64": format!("{key}="), "cells": cells});
        let found = json!({"truncated": true, "rows": [row("a", vec![cell("f:y", "1")]), row("b", vec![cell("f:x", "2"), cell("f:y", "")])]});
        let page = page(serde_json::from_value(found).unwrap(), 7);
        assert_eq!(page.columns, ["_row_key", "f:x", "f:y"]);
        assert_eq!(json!(page.rows), json!([["a", null, "1"], ["b", "2", ""]]));
        assert_eq!(page.keys, ["a=", "b="]);
    }

    #[test]
    fn a_row_is_written_as_json() {
        let made = row(r#"{"rowKey":"r1","cells":{"f:a":"base64:AAE=","f:b":12345678901234567890,"f:c":null,"f:d":{"base64":"AA=="}}}"#).unwrap();
        let cells: Vec<_> =
            made.cells.iter().map(|cell| (cell.value.as_str(), cell.value_encoding.as_deref())).collect();
        let (text, encoded) = (Some("utf8"), Some("base64"));
        assert_eq!(cells, [("AAE=", encoded), ("12345678901234567890", text), ("", text), ("AA==", encoded)]);
        for (text, problem) in [
            (r#"{"rowKey":"r"}"#, "JSON object"),
            (r#"{"rowKey":"r","cells":{}}"#, "At least one"),
            (r#"{"rowKey":"r","cells":{"f:a":[1]}}"#, "f:a"),
        ] {
            assert!(row(text).unwrap_err().contains(problem));
        }
    }

    #[test]
    fn a_change_is_told_in_a_line() {
        let request: SaveRequest = serde_json::from_value(json!({
            "connectionId": "h", "database": "lab", "name": "t", "changes": {
                "puts": [{"key": "YQ==", "label": "a", "cells": [["f:x", "1"], ["f:y", null]]}], "deletes": [{"key": "Yg==", "label": "b"}],
            },
        }))
        .unwrap();
        assert_eq!(request.statements(), ["PUT lab:t/a (f:x, f:y)", "DELETE lab:t/b"]);
    }
}
