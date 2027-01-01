//! The fields of MongoDB documents as SQL columns.
//!
//! A document names its fields and types itself, so a column must fit every value its field has
//! anywhere in the collection, not only those of the first batch.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use chrono::{DateTime, Datelike, Utc};
use serde_json::{json, Value};

use super::{is_json_type, is_postgres_family_target};
use crate::connection::AppState;
use crate::db;
use crate::models::connection::DatabaseType;

/// The largest integer up to which every integer is exact as a double.
const MAX_EXACT_DOUBLE: i64 = 9_007_199_254_740_992;

/// The browser view of a document, with the dates and ObjectIds of its Extended JSON, and with
/// plain numbers for the integers that JavaScript cannot hold.
///
/// The browser view writes a date as the text `ISODate("…")`, as a text could be too.
pub(super) fn typed_document(browser: Value, extended: Option<&Value>) -> Value {
    if let Some(wrapper) = extended.filter(|value| date_millis(value).is_some() || object_id(value).is_some()) {
        return wrapper.clone();
    }
    match browser {
        Value::Array(values) => values
            .into_iter()
            .enumerate()
            .map(|(index, value)| typed_document(value, extended.and_then(|extended| extended.get(index))))
            .collect(),
        Value::Object(fields) => {
            if let Some(long) = (fields.len() == 1).then(|| fields.get("$numberLong").and_then(integer)).flatten() {
                return long.into();
            }
            let typed = fields.into_iter().map(|(name, value)| {
                let value = typed_document(value, extended.and_then(|extended| extended.get(&name)));
                (name, value)
            });
            Value::Object(typed.collect())
        }
        scalar => scalar,
    }
}

fn wrapped<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().filter(|fields| fields.len() == 1)?.get(key)
}

fn date_millis(value: &Value) -> Option<i64> {
    wrapped(value, "$date").and_then(|date| integer(wrapped(date, "$numberLong")?))
}

fn object_id(value: &Value) -> Option<&str> {
    wrapped(value, "$oid")?.as_str()
}

/// An integer as the driver writes it: a number, or text when JavaScript cannot hold it.
fn integer(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.parse().ok(),
        Value::Object(_) => integer(wrapped(value, "$numberLong")?),
        _ => None,
    }
}

/// Everything a field holds: the types as `$type` names them, and the ranges that decide
/// whether a column type fits.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct MongoField {
    types: BTreeSet<String>,
    longs: Option<(i64, i64)>,
    dates: Option<(i64, i64)>,
}

impl MongoField {
    fn add(&mut self, type_name: &str, range: Option<(i64, i64)>) {
        self.types.insert(type_name.to_string());
        let known = match type_name {
            "long" => &mut self.longs,
            "date" => &mut self.dates,
            _ => return,
        };
        if let Some((min, max)) = range {
            *known = Some(known.map_or((min, max), |(known_min, known_max)| (known_min.min(min), known_max.max(max))));
        }
    }

    fn column_type(&self, target: &DatabaseType) -> &'static str {
        let types = self
            .types
            .iter()
            .map(String::as_str)
            .filter(|name| !matches!(*name, "null" | "undefined"))
            .collect::<Vec<_>>();
        let only = |names: &[&str]| types.iter().all(|name| names.contains(name));
        if types.is_empty() {
            "text"
        } else if types.iter().any(|name| matches!(*name, "array" | "object")) {
            // Only JSON also holds the other values of such a field.
            "json"
        } else if only(&["int", "long"]) {
            "bigint"
        } else if only(&["int", "long", "double"])
            && self.longs.is_none_or(|(min, max)| min >= -MAX_EXACT_DOUBLE && max <= MAX_EXACT_DOUBLE)
        {
            "double"
        } else if only(&["bool"]) {
            "boolean"
        } else if only(&["objectId"]) {
            "varchar(24)"
        } else if only(&["date"]) && self.dates.is_some_and(|dates| timestamp_holds(dates, target)) {
            "timestamp(3)"
        } else {
            "text"
        }
    }
}

fn timestamp_holds((min, max): (i64, i64), target: &DatabaseType) -> bool {
    // ClickHouse moves an earlier or later time to the end of its range without an error.
    let years = if *target == DatabaseType::ClickHouse { 1900..=2261 } else { 1..=9999 };
    [min, max]
        .into_iter()
        .all(|millis| DateTime::<Utc>::from_timestamp_millis(millis).is_some_and(|time| years.contains(&time.year())))
}

/// The fields of all documents, from one aggregation on the server. An error leaves the fields
/// of the first batch.
pub(super) async fn read_mongo_fields(
    state: &AppState,
    connection_id: &str,
    database: &str,
    collection: &str,
) -> Result<Vec<(String, MongoField)>, String> {
    let of_type = |type_name: &str, value: Value| json!({"$cond": [{"$eq": ["$type", type_name]}, value, null]});
    let value = json!({"$ifNull": [
        of_type("long", json!("$field.v")),
        of_type("date", json!({"$subtract": ["$field.v", {"$date": "1970-01-01T00:00:00Z"}]})),
    ]});
    let pipeline = json!([
        {"$project": {"field": {"$objectToArray": "$$ROOT"}}},
        {"$unwind": {"path": "$field", "includeArrayIndex": "position"}},
        {"$project": {"field": 1, "position": 1, "type": {"$type": "$field.v"}}},
        {"$group": {
            "_id": {"name": "$field.k", "type": "$type"},
            "position": {"$min": "$position"},
            "min": {"$min": value},
            "max": {"$max": value},
        }},
    ]);
    let result = crate::mongo_ops::mongo_aggregate_documents_core(
        state,
        connection_id,
        database,
        collection,
        &pipeline.to_string(),
        Some(100_000),
        Some(r#"{"allowDiskUse":true}"#),
    )
    .await?;
    fields_from_groups(&result.documents).ok_or_else(|| "unexpected aggregation result".to_string())
}

fn fields_from_groups(groups: &[Value]) -> Option<Vec<(String, MongoField)>> {
    let mut fields = BTreeMap::<String, (i64, MongoField)>::new();
    for group in groups {
        let name = group["_id"]["name"].as_str()?;
        let position = integer(&group["position"])?;
        let (first, field) = fields.entry(name.to_string()).or_insert_with(|| (position, MongoField::default()));
        *first = position.min(*first);
        field.add(group["_id"]["type"].as_str()?, integer(&group["min"]).zip(integer(&group["max"])));
    }
    let mut fields = fields.into_iter().collect::<Vec<_>>();
    fields.sort_by_key(|(_, (position, _))| *position);
    Some(fields.into_iter().map(|(name, (_, field))| (name, field)).collect())
}

pub(super) fn mongo_fields_from_documents(documents: &[Value]) -> Vec<(String, MongoField)> {
    let mut fields = Vec::<(String, MongoField)>::new();
    let mut indexes = HashMap::<String, usize>::new();
    for (name, value) in documents.iter().filter_map(Value::as_object).flatten() {
        let index = *indexes.entry(name.clone()).or_insert_with(|| {
            fields.push((name.clone(), MongoField::default()));
            fields.len() - 1
        });
        let (type_name, number) = match value {
            Value::Null => ("null", None),
            Value::Bool(_) => ("bool", None),
            Value::Number(number) => number.as_i64().map_or(("double", None), |number| ("long", Some(number))),
            Value::String(_) => ("string", None),
            Value::Array(_) => ("array", None),
            Value::Object(_) if object_id(value).is_some() => ("objectId", None),
            Value::Object(_) => match date_millis(value) {
                Some(millis) => ("date", Some(millis)),
                None => ("object", None),
            },
        };
        fields[index].1.add(type_name, number.map(|number| (number, number)));
    }
    fields
}

pub(super) fn sql_columns(fields: &[(String, MongoField)], target: &DatabaseType) -> Vec<db::ColumnInfo> {
    fields
        .iter()
        .map(|(name, field)| db::ColumnInfo {
            name: name.clone(),
            data_type: field.column_type(target).to_string(),
            is_nullable: true,
            ..Default::default()
        })
        .collect()
}

/// A field as the value of a column. Arrays and objects stay as they are, for the literal of
/// the target database.
pub(super) fn sql_value(value: Value, column_type: Option<&str>, target: &DatabaseType) -> Value {
    let base = column_type.unwrap_or_default().split(['(', ' ']).next().unwrap_or_default().to_ascii_lowercase();
    if let Some(time) = date_millis(&value).and_then(DateTime::<Utc>::from_timestamp_millis) {
        if matches!(base.as_str(), "timestamp" | "timestamptz" | "datetime" | "datetime2") {
            // PostgreSQL would otherwise read the time in the zone of the session.
            let zone = if is_postgres_family_target(target) { "+00" } else { "" };
            return format!("{}{zone}", time.format("%Y-%m-%d %H:%M:%S%.3f")).into();
        }
    }
    let value = plain_json(value);
    if value.is_null() || value.is_array() || value.is_object() {
        value
    } else if is_json_type(column_type.unwrap_or_default()) {
        // A text or number next to arrays in the same field is JSON too.
        value.to_string().into()
    } else if base == "text" && !value.is_string() {
        // Rows of one statement must agree on the type of a column.
        value.to_string().into()
    } else {
        value
    }
}

/// Dates as ISO 8601 and ObjectIds as their 24 digits, also inside arrays and objects.
fn plain_json(value: Value) -> Value {
    if let Some(id) = object_id(&value) {
        return id.into();
    }
    if let Some(millis) = date_millis(&value) {
        return match DateTime::<Utc>::from_timestamp_millis(millis) {
            Some(time) => time.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string().into(),
            None => millis.into(),
        };
    }
    match value {
        Value::Array(values) => values.into_iter().map(plain_json).collect(),
        Value::Object(fields) => {
            Value::Object(fields.into_iter().map(|(name, value)| (name, plain_json(value))).collect())
        }
        scalar => scalar,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(millis: i64) -> Value {
        json!({"$date": {"$numberLong": millis.to_string()}})
    }

    fn column_types(documents: &[Value], target: DatabaseType) -> Vec<(String, String)> {
        sql_columns(&mongo_fields_from_documents(documents), &target)
            .into_iter()
            .map(|column| (column.name, column.data_type))
            .collect()
    }

    fn column_type(values: &[Value], target: DatabaseType) -> String {
        let documents = values.iter().map(|value| json!({"f": value})).collect::<Vec<_>>();
        column_types(&documents, target)[0].1.clone()
    }

    #[test]
    fn documents_keep_dates_object_ids_and_long_integers() {
        let id = json!({"$oid": "507f1f77bcf86cd799439011"});
        let typed = typed_document(
            json!({
                "_id": id, "at": "ISODate(\"1970-01-01T00:00:01Z\")", "note": "ISODate(\"1970-01-01T00:00:01Z\")",
                "n": {"$numberLong": "9007199254740993"}, "in": [{"at": "ISODate(\"1970-01-01T00:00:02Z\")"}], "d": "1.50"
            }),
            Some(&json!({
                "_id": id, "at": date(1000), "note": "ISODate(\"1970-01-01T00:00:01Z\")",
                "n": {"$numberLong": "9007199254740993"}, "in": [{"at": date(2000)}], "d": {"$numberDecimal": "1.50"}
            })),
        );
        assert_eq!(
            typed,
            json!({
                "_id": id, "at": date(1000), "note": "ISODate(\"1970-01-01T00:00:01Z\")",
                "n": 9007199254740993_i64, "in": [{"at": date(2000)}], "d": "1.50"
            })
        );
        assert_eq!(typed_document(json!({"a": [1]}), None), json!({"a": [1]}));
    }

    #[test]
    fn a_column_fits_every_value_of_its_field() {
        let id = json!({"$oid": "507f1f77bcf86cd799439011"});
        let big = json!(9007199254740993_i64);
        for (values, expected) in [
            (vec![json!(1), json!(null)], "bigint"),
            (vec![json!(1), json!(1.5)], "double"),
            (vec![big, json!(1.5)], "text"),
            (vec![json!(1), json!("a")], "text"),
            (vec![json!(true), json!(1)], "text"),
            (vec![json!("a"), json!([1])], "json"),
            (vec![json!(null)], "text"),
            (vec![id.clone()], "varchar(24)"),
            (vec![id, json!("a")], "text"),
            (vec![date(0), json!(null)], "timestamp(3)"),
            (vec![date(0), json!("a")], "text"),
            (vec![date(-62135596800001)], "text"),
            (vec![date(253402300800000)], "text"),
        ] {
            assert_eq!(column_type(&values, DatabaseType::Postgres), expected, "{values:?}");
        }
        let year_one = [date(-62135596800000)];
        assert_eq!(column_type(&year_one, DatabaseType::Postgres), "timestamp(3)");
        assert_eq!(column_type(&year_one, DatabaseType::ClickHouse), "text");
    }

    #[test]
    fn groups_of_the_server_give_all_fields_in_their_order() {
        let group = |name: &str, type_name: &str, position: i64, min: Value, max: Value| json!({"_id": {"name": name, "type": type_name}, "position": position, "min": min, "max": max});
        let fields = fields_from_groups(&[
            group("late", "string", 2, json!(null), json!(null)),
            group("n", "double", 1, json!(null), json!(null)),
            group("n", "long", 1, json!("-9007199254740993"), json!({"$numberLong": "5"})),
            group("_id", "objectId", 0, json!(null), json!(null)),
            group("at", "date", 3, json!(0), json!(5)),
        ])
        .unwrap();
        let columns = sql_columns(&fields, &DatabaseType::Mysql);
        assert_eq!(
            columns.iter().map(|column| (column.name.as_str(), column.data_type.as_str())).collect::<Vec<_>>(),
            [("_id", "varchar(24)"), ("n", "text"), ("late", "text"), ("at", "timestamp(3)")]
        );
        assert_eq!(fields_from_groups(&[json!({"ok": 1})]), None);
    }

    #[test]
    fn fields_follow_the_order_of_the_documents() {
        let documents = [json!({"b": 1, "a": 2}), json!({"a": 3, "c": 4})];
        let names = mongo_fields_from_documents(&documents).into_iter().map(|(name, _)| name).collect::<Vec<_>>();
        assert_eq!(names, ["b", "a", "c"]);
    }

    #[test]
    fn values_follow_the_type_of_their_column() {
        let id = json!({"$oid": "507f1f77bcf86cd799439011"});
        let time = date(1767323045678);
        for (value, column_type, target, expected) in [
            (time.clone(), "timestamp(3)", DatabaseType::Postgres, json!("2026-01-02 03:04:05.678+00")),
            (time.clone(), "timestamp(3)", DatabaseType::Mysql, json!("2026-01-02 03:04:05.678")),
            (time.clone(), "text", DatabaseType::Mysql, json!("2026-01-02T03:04:05.678Z")),
            (time.clone(), "jsonb", DatabaseType::Postgres, json!("\"2026-01-02T03:04:05.678Z\"")),
            (id.clone(), "varchar(24)", DatabaseType::Postgres, json!("507f1f77bcf86cd799439011")),
            (
                json!([id, {"at": time}]),
                "json",
                DatabaseType::Mysql,
                json!(["507f1f77bcf86cd799439011", {"at": "2026-01-02T03:04:05.678Z"}]),
            ),
            (json!(5), "text", DatabaseType::Postgres, json!("5")),
            (json!(5), "bigint", DatabaseType::Postgres, json!(5)),
            (json!(null), "text", DatabaseType::Postgres, json!(null)),
        ] {
            assert_eq!(sql_value(value, Some(column_type), &target), expected, "{column_type} {target:?}");
        }
    }
}
