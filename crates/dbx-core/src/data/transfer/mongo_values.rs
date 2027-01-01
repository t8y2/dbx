//! Values of SQL rows as MongoDB Extended JSON.
//!
//! The drivers return most values as text. Written as they are, a number, a date or an array
//! would become a string in MongoDB. A value that its BSON type cannot hold exactly stays text,
//! except that a BSON date has milliseconds.

use mongodb::bson::Decimal128;
use serde_json::{json, Map, Value};

use crate::db;

pub(super) fn sql_rows_to_mongo_documents(
    columns: &[db::ColumnInfo],
    rows: &[Vec<Value>],
    mysql_timestamps: &[usize],
) -> Vec<Value> {
    let types = columns
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let projected_millis = mysql_timestamps.binary_search(&index).ok().map(|position| columns.len() + position);
            (column.data_type.trim().to_ascii_lowercase(), projected_millis)
        })
        .collect::<Vec<_>>();
    rows.iter()
        .map(|row| {
            let fields =
                columns.iter().zip(&types).enumerate().map(|(index, (column, (data_type, projected_millis)))| {
                    let value = match (row.get(index), projected_millis) {
                        (None | Some(Value::Null), _) => Value::Null,
                        (Some(value), None) => mongo_value(value, data_type),
                        (Some(value), Some(position)) => row
                            .get(*position)
                            .and_then(mysql_timestamp_millis)
                            .map(bson_date)
                            .unwrap_or_else(|| value.clone()),
                    };
                    (column.name.clone(), value)
                });
            Value::Object(fields.collect::<Map<_, _>>())
        })
        .collect()
}

fn mysql_timestamp_millis(value: &Value) -> Option<i64> {
    let millis = value.as_i64().or_else(|| value.as_str()?.parse().ok())?;
    // MySQL can return zero for the special zero timestamp. A real TIMESTAMP
    // starts at 1970-01-01 00:00:01 UTC.
    (millis >= 1_000).then_some(millis)
}

fn mongo_value(value: &Value, data_type: &str) -> Value {
    if let Some(element_type) = data_type.strip_suffix("[]") {
        let parsed = value.as_str().and_then(parse_postgres_array);
        return match parsed.as_ref().unwrap_or(value) {
            Value::Array(values) => values
                .iter()
                .map(|value| mongo_value(value, if value.is_array() { data_type } else { element_type }))
                .collect(),
            other => other.clone(),
        };
    }
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        other => return plain_json(other.clone()),
    };
    let converted = match data_type.split(['(', ' ']).next().unwrap_or_default() {
        "smallint" | "integer" | "int" | "int2" | "int4" | "tinyint" | "mediumint" | "smallserial" | "serial"
        | "year" => match text.parse::<i32>() {
            Ok(number) => Some(json!({"$numberInt": number.to_string()})),
            Err(_) => long_integer(&text),
        },
        "bigint" | "int8" | "bigserial" => long_integer(&text),
        "real" | "float" | "float4" | "float8" | "double" => {
            text.parse::<f64>().ok().map(|_| json!({"$numberDouble": text}))
        }
        "numeric" | "decimal" => decimal(&text),
        "bool" | "boolean" => match text.as_str() {
            "t" | "true" => Some(true.into()),
            "f" | "false" => Some(false.into()),
            _ => None,
        },
        "json" | "jsonb" => serde_json::from_str(&text).ok().filter(is_plain_json),
        "timestamp" | "timestamptz" | "datetime" => date_time(&text),
        "bytea" | "blob" | "tinyblob" | "mediumblob" | "longblob" | "binary" | "varbinary" => binary(&text),
        _ => None,
    };
    converted.unwrap_or_else(|| plain_json(value.clone()))
}

fn long_integer(text: &str) -> Option<Value> {
    match text.parse::<i64>() {
        Ok(number) => Some(json!({"$numberLong": number.to_string()})),
        // An unsigned 64-bit integer of MySQL.
        Err(_) => text.parse::<u64>().ok().map(|number| json!({"$numberDecimal": number.to_string()})),
    }
}

fn decimal(text: &str) -> Option<Value> {
    // Use the same exact Decimal128 parser as the BSON write path.
    text.parse::<Decimal128>().ok().map(|number| json!({"$numberDecimal": number.to_string()}))
}

/// A time without a zone counts as UTC, as MongoDB has no other.
fn date_time(text: &str) -> Option<Value> {
    let millis = chrono::DateTime::parse_from_rfc3339(text).map(|time| time.timestamp_millis()).or_else(|_| {
        chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f")
            .map(|time| time.and_utc().timestamp_millis())
    });
    millis.ok().map(bson_date)
}

fn bson_date(millis: i64) -> Value {
    json!({"$date": {"$numberLong": millis.to_string()}})
}

fn binary(text: &str) -> Option<Value> {
    use base64::Engine;
    let digits = text.strip_prefix("\\x").or_else(|| text.strip_prefix("0x"))?;
    if digits.len() % 2 != 0 || !digits.bytes().all(|digit| digit.is_ascii_hexdigit()) {
        return None;
    }
    let bytes = (0..digits.len()).step_by(2).map(|index| u8::from_str_radix(&digits[index..index + 2], 16).ok());
    let bytes = bytes.collect::<Option<Vec<u8>>>()?;
    Some(json!({"$binary": {"base64": base64::engine::general_purpose::STANDARD.encode(bytes), "subType": "00"}}))
}

/// JSON that Extended JSON would read differently, or not exactly, stays text.
fn plain_json(value: Value) -> Value {
    if is_plain_json(&value) {
        value
    } else {
        Value::String(value.to_string())
    }
}

fn is_plain_json(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().all(is_plain_json),
        Value::Object(fields) => fields.iter().all(|(key, value)| !key.starts_with('$') && is_plain_json(value)),
        Value::Number(number) => {
            let text = number.as_str();
            number.as_i64().is_some()
                || (text.contains(['.', 'e', 'E']) && crate::types::decimal_round_trips_through_f64(text))
        }
        _ => true,
    }
}

/// `{1,NULL,"a,b",{2}}` as JSON, with every element as text. `None` for anything else, such as
/// an array with its own bounds (`[0:1]={1,2}`).
fn parse_postgres_array(text: &str) -> Option<Value> {
    let mut chars = text.chars().peekable();
    let array = parse_array_level(&mut chars)?;
    chars.next().is_none().then_some(array)
}

fn parse_array_level(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<Value> {
    if chars.next()? != '{' {
        return None;
    }
    let mut values = Vec::new();
    if chars.next_if_eq(&'}').is_some() {
        return Some(Value::Array(values));
    }
    loop {
        let value = match *chars.peek()? {
            '{' => parse_array_level(chars)?,
            '"' => {
                chars.next();
                let mut text = String::new();
                loop {
                    match chars.next()? {
                        '"' => break,
                        '\\' => text.push(chars.next()?),
                        character => text.push(character),
                    }
                }
                Value::String(text)
            }
            _ => {
                let mut text = String::new();
                while let Some(character) = chars.next_if(|character| !matches!(character, ',' | '}')) {
                    text.push(character);
                }
                if text == "NULL" {
                    Value::Null
                } else {
                    Value::String(text)
                }
            }
        };
        values.push(value);
        match chars.next()? {
            ',' => {}
            '}' => return Some(Value::Array(values)),
            _ => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(name: &str, data_type: &str) -> db::ColumnInfo {
        db::ColumnInfo { name: name.to_string(), data_type: data_type.to_string(), ..Default::default() }
    }

    #[test]
    fn values_get_the_bson_type_of_their_column() {
        for (data_type, value, expected) in [
            ("integer", json!("-5"), json!({"$numberInt": "-5"})),
            ("INTEGER", json!(5_000_000_000_i64), json!({"$numberLong": "5000000000"})),
            ("bigint", json!("9223372036854775807"), json!({"$numberLong": "9223372036854775807"})),
            ("bigint unsigned", json!("18446744073709551615"), json!({"$numberDecimal": "18446744073709551615"})),
            ("double precision", json!("0.1"), json!({"$numberDouble": "0.1"})),
            ("real", json!("NaN"), json!({"$numberDouble": "NaN"})),
            ("numeric(20,4)", json!("12345.6700"), json!({"$numberDecimal": "12345.6700"})),
            ("boolean", json!(true), json!(true)),
            ("jsonb", json!(r#"{"a":[1,{"b":null}]}"#), json!({"a": [1, {"b": null}]})),
            (
                "timestamp(6) without time zone",
                json!("1969-12-31 23:59:59.5"),
                json!({"$date": {"$numberLong": "-500"}}),
            ),
            ("timestamp with time zone", json!("1970-01-01T00:00:01+00:00"), json!({"$date": {"$numberLong": "1000"}})),
            ("bytea", json!("\\x00ff10"), json!({"$binary": {"base64": "AP8Q", "subType": "00"}})),
            ("blob", json!("0x"), json!({"$binary": {"base64": "", "subType": "00"}})),
        ] {
            assert_eq!(mongo_value(&value, &data_type.to_ascii_lowercase()), expected, "{data_type}");
        }
    }

    #[test]
    fn values_without_an_exact_bson_type_stay_text() {
        for (data_type, value) in [
            ("numeric", "12345678901234567890123456789012345.6"),
            ("timestamp without time zone", "infinity"),
            ("datetime", "0000-00-00 00:00:00"),
            ("date", "2026-01-02"),
            ("time without time zone", "03:04:05"),
            ("uuid", "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"),
            ("text", "42"),
            ("json", r#"{"$date":"x"}"#),
            ("json", r#"[12345678901234567890]"#),
            ("json", r#"{"rate":1e-999}"#),
            ("json", r#"{"rate":1e999}"#),
            ("json", r#"{"rate":8e-324}"#),
            ("integer[]", "[0:1]={1,2}"),
        ] {
            assert_eq!(mongo_value(&json!(value), data_type), json!(value), "{data_type}");
        }
        assert_eq!(mongo_value(&Value::Null, "integer"), Value::Null);
        let too_small = format!("0.{}1", "0".repeat(6999));
        assert_eq!(mongo_value(&json!(too_small), "numeric"), json!(too_small));
        assert_eq!(
            mongo_value(&json!(r#"{"rate":3.141592653589793}"#), "jsonb"),
            json!({"rate": std::f64::consts::PI})
        );
    }

    #[test]
    fn postgres_arrays_become_arrays() {
        assert_eq!(
            mongo_value(&json!("{{1,2},{3,NULL}}"), "integer[]"),
            json!([[{"$numberInt": "1"}, {"$numberInt": "2"}], [{"$numberInt": "3"}, null]])
        );
        assert_eq!(
            mongo_value(&json!(r#"{x,"q\"uote","back\\slash","{b},c",NULL,"NULL",""}"#), "text[]"),
            json!(["x", "q\"uote", "back\\slash", "{b},c", null, "NULL", ""])
        );
        assert_eq!(mongo_value(&json!("{}"), "text[]"), json!([]));
        assert_eq!(mongo_value(&json!("{t,f}"), "boolean[]"), json!([true, false]));
        assert_eq!(
            mongo_value(&json!(["1970-01-01 00:00:01"]), "timestamp without time zone[]"),
            json!([{"$date": {"$numberLong": "1000"}}])
        );
        assert_eq!(mongo_value(&json!(r#"{"{\"k\":1}"}"#), "json[]"), json!([{"k": 1}]));
    }

    #[test]
    fn mysql_timestamps_use_the_server_instant_and_preserve_zero_timestamps() {
        let columns = [column("event", "timestamp(6)"), column("wall_clock", "datetime(6)")];
        let rows = [
            vec![json!("1970-01-01 08:00:01.234567"), json!("1970-01-01 08:00:01.234567"), json!("1234")],
            vec![json!("0000-00-00 00:00:00"), Value::Null, json!(0)],
            vec![Value::Null, Value::Null, Value::Null],
        ];
        assert_eq!(
            sql_rows_to_mongo_documents(&columns, &rows, &[0]),
            [
                json!({"event": bson_date(1_234), "wall_clock": bson_date(28_801_234)}),
                json!({"event": "0000-00-00 00:00:00", "wall_clock": null}),
                json!({"event": null, "wall_clock": null}),
            ]
        );
    }

    #[test]
    fn rows_fill_missing_values_with_null() {
        let documents =
            sql_rows_to_mongo_documents(&[column("id", "integer"), column("name", "text")], &[vec![json!("1")]], &[]);
        assert_eq!(documents, [json!({"id": {"$numberInt": "1"}, "name": null})]);
    }
}
