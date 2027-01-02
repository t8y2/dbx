//! SQLite keeps a value's type with the value, not with the column: any column can hold a BLOB, and it is read
//! back as the same text a TEXT cell can hold. The driver lists the BLOB cells; these carry that into SQL.

use base64::Engine;
use serde_json::{json, Value};

use crate::db::sqlite_worker::MAX_SQLITE_BLOB_LOCATOR_BYTES;
use crate::models::connection::DatabaseType;
use crate::types::{QueryResult, RawBlobCell, SqliteBlobDisplay, SQLITE_BLOB_CELL_KEY, SQLITE_TEXT_CELL_KEY};

fn is_sqlite_family(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1
    )
}

fn located_blobs(result: &QueryResult) -> Result<&[RawBlobCell], String> {
    result.raw_blob_cells.as_deref().ok_or_else(|| {
        "SQLite could not tell which values of this page are BLOBs. Export with a smaller batch size.".to_string()
    })
}

/// Tags the cells of a page that an INSERT writer could not read back: BLOBs, and text that looks like one.
pub(crate) fn tag_sqlite_cells(database_type: DatabaseType, result: &mut QueryResult) -> Result<(), String> {
    if !is_sqlite_family(database_type) || result.rows.is_empty() {
        return Ok(());
    }
    let blobs = located_blobs(result)?
        .iter()
        .filter_map(|cell| {
            let value = result.rows.get(cell.row_index)?.get(cell.column_index)?;
            let column_type = result.column_types.get(cell.column_index).map(String::as_str);
            Some(
                tagged_blob(database_type, cell, value, column_type)
                    .map(|blob| (cell.row_index, cell.column_index, blob)),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    for value in result.rows.iter_mut().flatten() {
        if value.as_str().is_some_and(|text| text.starts_with("0x") || text.starts_with("0X")) {
            *value = json!({ SQLITE_TEXT_CELL_KEY: value.take() });
        }
    }
    for (row, column, blob) in blobs {
        result.rows[row][column] = blob;
    }
    Ok(())
}

/// The key of a page's last row, as the boundary of the next page. A BLOB key has to be compared as bytes: its
/// text sorts before every BLOB, so the same page would be read forever.
pub(crate) fn last_row_key(
    database_type: DatabaseType,
    result: &QueryResult,
    key_indices: &[usize],
) -> Result<Vec<Value>, String> {
    let Some((row_index, row)) = result.rows.iter().enumerate().next_back() else {
        return Ok(Vec::new());
    };
    // Only a key shown as text can be a BLOB in disguise.
    let may_hold_blob = is_sqlite_family(database_type)
        && key_indices.iter().any(|&column| row.get(column).is_some_and(Value::is_string));
    let blobs = if may_hold_blob { located_blobs(result)? } else { &[] };
    key_indices
        .iter()
        .map(|&column| {
            let value = row.get(column).unwrap_or(&Value::Null);
            let column_type = result.column_types.get(column).map(String::as_str);
            blobs
                .iter()
                .find(|cell| cell.row_index == row_index && cell.column_index == column)
                .map_or_else(|| Ok(value.clone()), |cell| tagged_blob(database_type, cell, value, column_type))
        })
        .collect()
}

/// A BLOB's SQL literal must be built from complete bytes, never a guessed preview.
fn tagged_blob(
    database_type: DatabaseType,
    cell: &RawBlobCell,
    value: &Value,
    column_type: Option<&str>,
) -> Result<Value, String> {
    if value.get(SQLITE_BLOB_CELL_KEY).is_some() {
        return Ok(value.clone());
    }
    if let Some(hex) = &cell.hex {
        return Ok(json!({ SQLITE_BLOB_CELL_KEY: hex }));
    }
    let Some(text) = value.as_str() else {
        // Cloudflare D1 and rqlite can show a BLOB as its array of bytes, which the SQL writer reads itself.
        return Ok(value.clone());
    };
    let hex = match (database_type, cell.sqlite_display) {
        (DatabaseType::Sqlite, Some(SqliteBlobDisplay::Utf8)) => crate::db::hex_encode(text.as_bytes()),
        (DatabaseType::Sqlite, Some(SqliteBlobDisplay::Hex)) => text
            .strip_prefix("0x")
            .filter(|hex| is_hex(hex))
            .ok_or("SQLite returned an invalid BLOB representation.")?
            .to_string(),
        (DatabaseType::Sqlite, Some(SqliteBlobDisplay::Truncated)) => {
            return Err("The SQLite SSH worker truncated a BLOB value. The incomplete bytes cannot be exported.".into());
        }
        (DatabaseType::Sqlite, None) => legacy_sqlite_blob_hex(text, column_type)?,
        (DatabaseType::Rqlite, _) => {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(text) {
                crate::db::hex_encode(&bytes)
            } else {
                sqlite_hex_preview(text).unwrap_or_else(|| crate::db::hex_encode(text.as_bytes()))
            }
        }
        _ => sqlite_hex_preview(text).unwrap_or_else(|| crate::db::hex_encode(text.as_bytes())),
    };
    Ok(json!({ SQLITE_BLOB_CELL_KEY: hex }))
}

fn legacy_sqlite_blob_hex(text: &str, column_type: Option<&str>) -> Result<String, String> {
    let Some(hex) = text.strip_prefix("0x").filter(|hex| is_hex(hex)) else {
        return Ok(crate::db::hex_encode(text.as_bytes()));
    };
    let text_affinity = crate::db::sqlite::is_sqlite_text_affinity(column_type);
    let preview_limit = 2 * MAX_SQLITE_BLOB_LOCATOR_BYTES;
    if hex.len() < preview_limit {
        if !text_affinity {
            return Ok(hex.to_string());
        }
        // An older worker would display a complete UTF-8 BLOB as text rather than as hex.
        let decoded: Vec<_> = (0..hex.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&hex[at..at + 2], 16))
            .collect::<Result<_, _>>()
            .map_err(|_| "SQLite returned an invalid BLOB representation.")?;
        if std::str::from_utf8(&decoded).is_ok() {
            return Ok(crate::db::hex_encode(text.as_bytes()));
        }
    } else if text_affinity && hex.len() > preview_limit {
        return Ok(crate::db::hex_encode(text.as_bytes()));
    }
    Err("The SQLite SSH worker did not report whether this BLOB preview is exact. Update the worker or export with a smaller batch size.".into())
}

fn sqlite_hex_preview(text: &str) -> Option<String> {
    text.strip_prefix("0x").filter(|hex| is_hex(hex)).map(str::to_string)
}

fn is_hex(hex: &str) -> bool {
    hex.len().is_multiple_of(2) && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(rows: Vec<Vec<Value>>, blobs: Option<Vec<(usize, usize)>>) -> QueryResult {
        serde_json::from_value(json!({
            "columns": ["a", "b"],
            "rows": rows,
            "raw_blob_cells": blobs.map(|blobs| {
                blobs.into_iter().map(|(row, column)| json!({"row_index": row, "column_index": column})).collect::<Vec<_>>()
            }),
            "affected_rows": 0,
            "execution_time_ms": 0,
        }))
        .unwrap()
    }

    #[test]
    fn a_blob_without_kept_bytes_is_read_back_out_of_the_shown_value() {
        let mut result = page(vec![vec![json!("AP8="), json!([0, 255])]], Some(vec![(0, 0), (0, 1)]));
        tag_sqlite_cells(DatabaseType::Rqlite, &mut result).unwrap();
        assert_eq!(result.rows, vec![vec![json!({ "$dbxSqliteBlob": "00ff" }), json!([0, 255])]]);

        // Identical strings from a TEXT column can represent different SQLite BLOBs.
        let mut result = page(vec![vec![json!("0xff"), json!("0xff")]], Some(vec![(0, 0), (0, 1)]));
        result.column_types = vec!["TEXT".into(), "TEXT".into()];
        let cells = result.raw_blob_cells.as_mut().unwrap();
        cells[0].sqlite_display = Some(SqliteBlobDisplay::Utf8);
        cells[1].sqlite_display = Some(SqliteBlobDisplay::Hex);
        assert_eq!(
            last_row_key(DatabaseType::Sqlite, &result, &[0, 1]).unwrap(),
            vec![json!({ "$dbxSqliteBlob": "30786666" }), json!({ "$dbxSqliteBlob": "ff" })]
        );
        tag_sqlite_cells(DatabaseType::Sqlite, &mut result).unwrap();
        assert_eq!(result.rows, vec![vec![json!({ "$dbxSqliteBlob": "30786666" }), json!({ "$dbxSqliteBlob": "ff" })]]);
    }

    #[test]
    fn an_unknown_or_truncated_worker_blob_is_not_exported_or_used_as_a_key() {
        let mut result = page(vec![vec![json!("0xff"), json!("0x41")]], Some(vec![(0, 0), (0, 1)]));
        result.column_types = vec!["TEXT".into(), "TEXT".into()];
        assert!(last_row_key(DatabaseType::Sqlite, &result, &[0]).unwrap_err().contains("BLOB preview"));
        assert_eq!(
            last_row_key(DatabaseType::Sqlite, &result, &[1]).unwrap(),
            vec![json!({ "$dbxSqliteBlob": "30783431" })]
        );
        result.raw_blob_cells.as_mut().unwrap()[0].sqlite_display = Some(SqliteBlobDisplay::Truncated);
        assert!(tag_sqlite_cells(DatabaseType::Sqlite, &mut result).unwrap_err().contains("truncated a BLOB"));
    }

    #[test]
    fn a_page_that_cannot_tell_blobs_from_text_is_refused() {
        let mut result = page(vec![vec![json!("0x00"), json!(1)]], None);
        assert!(tag_sqlite_cells(DatabaseType::Sqlite, &mut result).unwrap_err().contains("BLOB"));
        assert!(last_row_key(DatabaseType::Sqlite, &result, &[0]).is_err());
        assert_eq!(last_row_key(DatabaseType::Sqlite, &result, &[1]).unwrap(), vec![json!(1)]);
        // Other databases report no BLOB cells and are left alone.
        tag_sqlite_cells(DatabaseType::Mysql, &mut result).unwrap();
        assert_eq!(result.rows, vec![vec![json!("0x00"), json!(1)]]);
        assert_eq!(last_row_key(DatabaseType::Mysql, &result, &[0]).unwrap(), vec![json!("0x00")]);
    }
}
