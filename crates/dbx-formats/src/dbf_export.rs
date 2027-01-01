use std::borrow::Cow;
use std::collections::HashSet;

use chrono::{Datelike, Local};
use encoding_rs::GBK;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbfExportData {
    columns: Vec<String>,
    column_types: Vec<String>,
    rows: Vec<Vec<Value>>,
}

// dBASE III without memo files. Widths (including the field names) are byte counts.
struct Field {
    name: Vec<u8>,
    width: usize,
    scale: Option<usize>,
}

fn encode(text: &str) -> Result<Cow<'_, [u8]>, String> {
    let (bytes, _, errors) = GBK.encode(text);
    if errors || text.contains('\0') || GBK.decode_without_bom_handling(&bytes).0 != text {
        return Err("not representable in DBF (GBK)".into());
    }
    Ok(bytes)
}

fn cell(value: &Value) -> Result<Cow<'_, [u8]>, String> {
    match value {
        Value::Null => Ok(Cow::Borrowed(&[])),
        Value::String(text) => encode(text),
        Value::Number(_) | Value::Bool(_) => Ok(Cow::Owned(value.to_string().into_bytes())),
        _ => Err("convert structured values to text before exporting DBF".into()),
    }
}

fn field(name: &str, sql_type: &str, rows: &[Vec<Value>], index: usize) -> Result<Field, String> {
    let bytes = encode(name)?;
    if bytes.is_empty()
        || bytes.len() > 10
        || name.starts_with(|c: char| c.is_ascii_digit())
        || name.chars().any(|c| !c.is_alphanumeric() && c != '_')
    {
        return Err("use a field alias of at most 10 GBK bytes (letters, digits and underscores)".into());
    }
    let sql_type = sql_type.trim().to_ascii_uppercase();
    let kind = sql_type.split(['(', ' ']).next().unwrap_or_default();
    let mut args = sql_type
        .split_once('(')
        .and_then(|(_, s)| s.split_once(')'))
        .map(|(args, _)| args)
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().parse::<usize>().unwrap_or(0));
    let size = args.next().unwrap_or(0);
    let decimal = matches!(kind, "NUMERIC" | "DECIMAL" | "NUMBER" | "DEC");
    let mut numeric = decimal
        || matches!(
            kind,
            "INT" | "INT2" | "INT4" | "INT8" | "INTEGER" | "SMALLINT" | "MEDIUMINT" | "BIGINT" | "TINYINT"
        );
    let mut scale = if decimal { args.next().unwrap_or(0) } else { 0 };
    let mut whole = if decimal { size.saturating_sub(scale).max(1) } else { 1 };
    let mut width = match kind {
        "CHAR" | "VARCHAR" | "VARCHAR2" | "NCHAR" | "NVARCHAR" | "NVARCHAR2" | "CHARACTER" if size <= 254 => {
            size.max(1)
        }
        _ => 1,
    };
    for (i, row) in rows.iter().enumerate() {
        if row[index].is_null() {
            continue;
        }
        let value = cell(&row[index]).map_err(|e| format!("row {}: {e}", i + 1))?;
        if value.len() > 254 {
            return Err(format!("row {} exceeds 254 GBK bytes", i + 1));
        }
        width = width.max(value.len());
        if numeric {
            let text = std::str::from_utf8(&value).unwrap_or_default();
            let (left, right) = text.split_once('.').unwrap_or((text, ""));
            let digits = left.strip_prefix('-').unwrap_or(left);
            numeric = !digits.is_empty()
                && digits.bytes().chain(right.bytes()).all(|b| b.is_ascii_digit())
                && !text.ends_with('.');
            whole = whole.max(left.len());
            scale = scale.max(right.len());
        }
    }
    // Preserve the original lexeme as text if the dBASE numeric limits would
    // require rounding, exponent conversion or dropping the sign.
    let number_width = whole.saturating_add(scale).saturating_add(usize::from(scale > 0));
    numeric &= number_width <= 19 && scale <= 15;
    Ok(Field {
        name: bytes.into_owned(),
        width: if numeric { number_width } else { width },
        scale: numeric.then_some(scale),
    })
}

pub fn format_dbf(data: DbfExportData) -> Result<Vec<u8>, String> {
    let count = data.columns.len();
    if !(1..=128).contains(&count)
        || (!data.column_types.is_empty() && data.column_types.len() != count)
        || data.rows.iter().any(|row| row.len() != count)
    {
        return Err("DBF requires 1–128 columns with matching types and row widths".into());
    }
    let mut names = HashSet::new();
    let mut fields = Vec::with_capacity(count);
    for (i, name) in data.columns.iter().enumerate() {
        let field = field(name, data.column_types.get(i).map(String::as_str).unwrap_or_default(), &data.rows, i)
            .map_err(|e| format!("DBF column {}: {e}", i + 1))?;
        if !names.insert(name.to_uppercase()) {
            return Err(format!("DBF column {}: use a unique field alias", i + 1));
        }
        fields.push(field);
    }
    let header = 33 + 32 * count;
    let record = 1 + fields.iter().map(|f| f.width).sum::<usize>();
    // Fixed-width padding can amplify even a small request with mostly NULLs.
    if record > 4000 || data.rows.len() > (64 * 1024 * 1024 - header - 1) / record {
        return Err("DBF limit: 4000 bytes per record and 64 MiB per export".into());
    }
    let mut buf = vec![b' '; header + record * data.rows.len() + 1];
    buf[..header].fill(0);
    let today = Local::now();
    buf[..4].copy_from_slice(&[0x03, (today.year() - 1900) as u8, today.month() as u8, today.day() as u8]);
    buf[4..8].copy_from_slice(&(data.rows.len() as u32).to_le_bytes());
    buf[8..10].copy_from_slice(&(header as u16).to_le_bytes());
    buf[10..12].copy_from_slice(&(record as u16).to_le_bytes());
    buf[29] = 0x7a; // Simplified Chinese, Windows code page 936
    for (i, f) in fields.iter().enumerate() {
        let pos = 32 * (i + 1);
        buf[pos..pos + f.name.len()].copy_from_slice(&f.name);
        buf[pos + 11] = if f.scale.is_some() { b'N' } else { b'C' };
        buf[pos + 16] = f.width as u8;
        buf[pos + 17] = f.scale.unwrap_or(0) as u8;
    }
    buf[header - 1] = 0x0d;
    let mut pos = header;
    for row in &data.rows {
        pos += 1; // space means a live record
        for (value, f) in row.iter().zip(&fields) {
            let bytes = cell(value)?;
            let dest = &mut buf[pos..pos + f.width];
            if let Some(scale) = f.scale {
                if !value.is_null() {
                    let integer = bytes.split(|&b| b == b'.').next().unwrap_or_default();
                    let end = f.width - scale - usize::from(scale > 0);
                    dest[end - integer.len()..end].copy_from_slice(integer);
                    if scale > 0 {
                        dest[end] = b'.';
                        dest[end + 1..].fill(b'0');
                        if let Some(fraction) = bytes.get(integer.len() + 1..) {
                            dest[end + 1..end + 1 + fraction.len()].copy_from_slice(fraction);
                        }
                    }
                }
            } else {
                dest[..bytes.len()].copy_from_slice(&bytes);
            }
            pos += f.width;
        }
    }
    buf[pos] = 0x1a;
    Ok(buf)
}
