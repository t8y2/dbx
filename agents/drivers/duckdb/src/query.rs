#![allow(clippy::items_after_test_module)]

use std::net::Ipv4Addr;

use chrono::{DateTime, Duration as ChronoDuration, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime, Offset, Utc};
use chrono_tz::Tz;
use duckdb::core::{LogicalTypeHandle, LogicalTypeId};
use duckdb::types::{TimeUnit, Value, ValueRef};
use duckdb::OptionalExt;

use crate::wire as db;

const MAX_ROWS: usize = 10000;

#[cfg(test)]
#[path = "query_inet_tests.rs"]
mod inet_tests;
#[cfg(test)]
#[path = "query_timezone_tests.rs"]
mod timezone_tests;

fn query_result_row_limit(max_rows: Option<usize>) -> usize {
    max_rows.unwrap_or(MAX_ROWS).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duckdb_execute_preserves_double_precision() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        let result = duckdb_execute(
            &con,
            "SELECT 12.34567::DOUBLE AS sample, 0.5::DOUBLE AS half, 99.99::DOUBLE AS price, 1.0::DOUBLE AS one",
        )
        .expect("execute double query");

        assert_eq!(result.columns, vec!["sample", "half", "price", "one"]);
        let row = &result.rows[0];
        assert_eq!(row[0], serde_json::json!(12.34567));
        assert_eq!(row[1], serde_json::json!(0.5));
        assert_eq!(row[2], serde_json::json!(99.99));
        assert_eq!(row[3], serde_json::json!(1.0));
    }

    #[test]
    fn duckdb_execute_create_insert_select_double() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        con.execute_batch("CREATE TABLE tmp1 (tmp_double DOUBLE)").expect("create table");
        con.execute_batch("INSERT INTO tmp1 VALUES (45.678), (12.345), (99.999)").expect("insert");

        let result = duckdb_execute(&con, "SELECT tmp_double FROM tmp1 ORDER BY tmp_double").expect("select doubles");

        assert_eq!(result.rows.len(), 3);
        assert_eq!(result.rows[0][0], serde_json::json!(12.345));
        assert_eq!(result.rows[1][0], serde_json::json!(45.678));
        assert_eq!(result.rows[2][0], serde_json::json!(99.999));
    }

    #[test]
    fn duckdb_execute_returns_dml_returning_rows() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        con.execute_batch("CREATE TABLE users (id INTEGER, name VARCHAR)").expect("create table");

        let inserted =
            duckdb_execute(&con, "INSERT INTO users VALUES (1, 'Ada') RETURNING id, name").expect("insert returning");
        let updated = duckdb_execute(&con, "UPDATE users SET name = 'Ada Lovelace' RETURNING id, name")
            .expect("update returning");
        let deleted = duckdb_execute(&con, "DELETE FROM users RETURNING id, name").expect("delete returning");

        assert_eq!(inserted.rows, vec![vec![serde_json::json!(1), serde_json::json!("Ada")]]);
        assert_eq!(updated.rows, vec![vec![serde_json::json!(1), serde_json::json!("Ada Lovelace")]]);
        assert_eq!(deleted.rows, vec![vec![serde_json::json!(1), serde_json::json!("Ada Lovelace")]]);
    }

    #[test]
    fn duckdb_execute_returns_rows_for_from_first_query() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        con.execute_batch("CREATE TABLE users (id INTEGER, name VARCHAR)").expect("create table");
        con.execute_batch("INSERT INTO users VALUES (2, 'Grace'), (1, 'Ada')").expect("insert");

        let result = duckdb_execute(&con, "FROM users ORDER BY id").expect("execute from-first query");

        assert_eq!(result.columns, vec!["id", "name"]);
        assert_eq!(result.rows.len(), 2);
        assert_eq!(result.rows[0], vec![serde_json::json!(1), serde_json::json!("Ada")]);
        assert_eq!(result.rows[1], vec![serde_json::json!(2), serde_json::json!("Grace")]);
    }

    #[test]
    fn duckdb_execute_returns_rows_for_summarize_query() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        con.execute_batch("CREATE TABLE metrics (value INTEGER)").expect("create table");
        con.execute_batch("INSERT INTO metrics VALUES (1), (2), (NULL)").expect("insert");

        let result = duckdb_execute(&con, "SUMMARIZE metrics").expect("execute summarize query");

        assert!(!result.columns.is_empty());
        assert!(!result.rows.is_empty());
    }

    #[test]
    fn duckdb_execute_handles_various_types() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        let result = duckdb_execute(
            &con,
            "SELECT 42 AS int_val, true AS bool_val, 'hello' AS text_val, 3.14::FLOAT AS float_val, 123456789012345::BIGINT AS big_val",
        )
        .expect("execute mixed types query");

        let row = &result.rows[0];
        assert_eq!(row[0], serde_json::json!(42));
        assert_eq!(row[1], serde_json::json!(true));
        assert_eq!(row[2], serde_json::Value::String("hello".to_string()));
        assert!(row[3].is_number());
        assert_eq!(row[4], serde_json::json!(123456789012345_i64));
    }

    #[test]
    fn duckdb_execute_returns_list_values_as_json_arrays() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        let result = duckdb_execute(&con, "SELECT ['a','b','c','d'];").expect("execute list query");

        assert_eq!(result.rows, vec![vec![serde_json::json!(["a", "b", "c", "d"])]]);
    }

    #[test]
    fn duckdb_execute_preserves_nulls_inside_list_values() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        let result = duckdb_execute(&con, "SELECT [1, NULL, 3] AS items;").expect("execute nullable list query");

        assert_eq!(result.columns, vec!["items"]);
        assert_eq!(result.rows, vec![vec![serde_json::json!([1, null, 3])]]);
    }

    #[test]
    fn duckdb_execute_returns_nested_complex_values_as_json() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        let result = duckdb_execute(
            &con,
            "SELECT {'name': 'Ada', 'scores': [10, 20]} AS profile, MAP(['x', 'y'], [1, 2]) AS lookup, [1, 2, 3]::INTEGER[3] AS fixed_items",
        )
        .expect("execute complex values query");

        assert_eq!(result.columns, vec!["profile", "lookup", "fixed_items"]);
        assert_eq!(
            result.rows,
            vec![vec![
                serde_json::json!({ "name": "Ada", "scores": [10, 20] }),
                serde_json::json!([
                    { "key": "x", "value": 1 },
                    { "key": "y", "value": 2 },
                ]),
                serde_json::json!([1, 2, 3]),
            ]]
        );
    }

    #[test]
    fn duckdb_execute_resolves_current_date_arithmetic() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");

        let result = duckdb_execute(&con, "SELECT CURRENT_DATE - 4 AS d").expect("execute CURRENT_DATE - literal");
        let expected = (Utc::now().date_naive() - ChronoDuration::days(4)).to_string();
        assert_eq!(result.rows[0][0], serde_json::Value::String(expected));

        con.execute_batch("CREATE VIEW recent AS SELECT CURRENT_DATE - 4 AS start_date, CURRENT_DATE - 1 AS end_date")
            .expect("create view using CURRENT_DATE arithmetic");
        let view_result =
            duckdb_execute(&con, "SELECT * FROM recent").expect("query view built on CURRENT_DATE arithmetic");
        assert_eq!(view_result.rows.len(), 1);
    }

    #[test]
    fn duckdb_execute_formats_temporal_values_by_column_type() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        let result = duckdb_execute(
            &con,
            "SELECT DATE '2026-05-14' AS d, TIME '16:58:15' AS t, TIMESTAMP '2026-05-14 16:58:15.0' AS ts, NULL::TIMESTAMP AS nts",
        )
        .expect("execute temporal query");

        assert_eq!(result.columns, vec!["d", "t", "ts", "nts"]);
        assert_eq!(
            result.rows,
            vec![vec![
                serde_json::Value::String("2026-05-14".to_string()),
                serde_json::Value::String("16:58:15".to_string()),
                serde_json::Value::String("2026-05-14 16:58:15".to_string()),
                serde_json::Value::Null,
            ]]
        );
    }

    #[test]
    fn duckdb_execute_preserves_timezone_marker_only_for_timestamptz() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        con.execute_batch("SET TimeZone = 'Asia/Shanghai'").expect("set session timezone");
        con.execute_batch("CREATE VIEW events AS SELECT TIMESTAMPTZ '2025-02-10 20:37:56+00' AS occurred_at")
            .expect("create view");

        let result = duckdb_execute(
            &con,
            "SELECT occurred_at, occurred_at::VARCHAR AS session_value, \
             TIMESTAMP '2025-02-10 20:37:56' AS naive_value, \
             NULL::TIMESTAMPTZ AS missing_value, \
             TIMESTAMPTZ '2025-02-10 20:37:56.123456+00' AS precise_value FROM events",
        )
        .expect("query view with temporal values");

        assert_eq!(result.rows[0][0], serde_json::json!("2025-02-11 04:37:56+08"));
        assert_eq!(result.rows[0][1], serde_json::json!("2025-02-11 04:37:56+08"));
        assert_eq!(result.rows[0][2], serde_json::json!("2025-02-10 20:37:56"));
        assert_eq!(result.rows[0][3], serde_json::Value::Null);
        assert_eq!(result.rows[0][4], serde_json::json!("2025-02-11 04:37:56.123456+08"));
    }

    #[test]
    fn duckdb_execute_uses_dst_offset_for_each_instant() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        con.execute_batch("SET TimeZone = 'America/New_York'").expect("set session timezone");
        let result = duckdb_execute(
            &con,
            "SELECT TIMESTAMPTZ '2025-01-15 12:00:00+00' AS winter, TIMESTAMPTZ '2025-07-15 12:00:00+00' AS summer",
        )
        .expect("execute timestamptz query");

        assert_eq!(result.rows[0][0], serde_json::json!("2025-01-15 07:00:00-05"));
        assert_eq!(result.rows[0][1], serde_json::json!("2025-07-15 08:00:00-04"));
    }

    #[test]
    fn duckdb_session_timezone_accepts_fixed_offsets() {
        assert!(DuckDbSessionTimezone::parse("+08").is_some());
        assert!(DuckDbSessionTimezone::parse("-05:30").is_some());
        assert!(DuckDbSessionTimezone::parse("+24").is_none());
        assert_eq!(format_utc_offset(0), "+00");
        assert_eq!(format_utc_offset(8 * 3600), "+08");
        assert_eq!(format_utc_offset(-(5 * 3600 + 30 * 60)), "-05:30");
    }

    #[test]
    fn duckdb_execute_populates_column_types_for_computed_columns() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        con.execute_batch("CREATE TABLE tab (val INTEGER); INSERT INTO tab VALUES (100);")
            .expect("create and insert table");

        // Reproduces issue #12364: select (数值列+1.10) as 金额 from tab;
        let result = duckdb_execute(
            &con,
            "SELECT (val + 1.10) AS \"金额\", (val * 2)::BIGINT AS doubled, 'item_' || val::VARCHAR AS label, val > 50 AS is_high FROM tab",
        )
        .expect("execute computed columns query");

        assert_eq!(result.columns, vec!["金额", "doubled", "label", "is_high"]);
        assert_eq!(result.column_types.len(), 4);
        assert!(
            result.column_types[0].starts_with("DECIMAL"),
            "expected DECIMAL type for computed decimal column, got {}",
            result.column_types[0]
        );
        assert_eq!(result.column_types[1], "BIGINT");
        assert_eq!(result.column_types[2], "VARCHAR");
        assert_eq!(result.column_types[3], "BOOLEAN");
    }

    #[test]
    fn duckdb_execute_populates_column_types_for_various_data_types() {
        let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
        let result = duckdb_execute(
            &con,
            "SELECT 42 AS int_val, 3.14::FLOAT AS float_val, 12.34::DOUBLE AS double_val, 123.45::DECIMAL(10,2) AS dec_val, 'abc' AS text_val, DATE '2026-01-01' AS d_val, [1, 2, 3] AS list_val",
        )
        .expect("execute mixed literals");

        assert_eq!(result.column_types[0], "INTEGER");
        assert_eq!(result.column_types[1], "FLOAT");
        assert_eq!(result.column_types[2], "DOUBLE");
        assert_eq!(result.column_types[3], "DECIMAL(10, 2)");
        assert_eq!(result.column_types[4], "VARCHAR");
        assert_eq!(result.column_types[5], "DATE");
        assert_eq!(result.column_types[6], "INTEGER[]");
    }

    #[test]
    fn duckdb_use_context_sql_quotes_special_characters() {
        assert_eq!(duckdb_use_context_sql("1", Some("a")), r#"USE "1"."a""#);
        assert_eq!(duckdb_use_context_sql("1", None), r#"USE "1""#);
        assert_eq!(duckdb_use_context_sql("1", Some("   ")), r#"USE "1""#);
        assert_eq!(
            duckdb_use_context_sql("my db", Some(r#"sales "2026".a; DROP TABLE x; --"#)),
            r#"USE "my db"."sales ""2026"".a; DROP TABLE x; --""#
        );
    }

    #[test]
    fn duckdb_execute_for_database_switches_schema_and_resolves_unqualified_tables() {
        let dir = std::env::temp_dir().join(format!("dbx-duckdb-schema-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        // Reproduce issue #16511: file named `1.duckdb` gives primary catalog `"1"`
        // while DBX addresses the primary database as `"main"`.
        let db_path = dir.join("1.duckdb");
        let con = duckdb::Connection::open(&db_path).expect("open 1.duckdb");

        let special_schemas = ["a", "b", "my schema", "a.b", r#"a"b"#, "a'b"];
        con.execute_batch("CREATE TABLE main.items (src VARCHAR); INSERT INTO main.items VALUES ('from_main');")
            .expect("seed main");
        for schema in special_schemas {
            let quoted = duckdb_quote_ident(schema);
            let value = schema.replace('\'', "''");
            con.execute_batch(&format!(
                "CREATE SCHEMA {quoted}; \
                 CREATE TABLE {quoted}.items (src VARCHAR); \
                 INSERT INTO {quoted}.items VALUES ('from:{value}');"
            ))
            .expect("seed schema");
        }

        for schema in special_schemas {
            let ctx = duckdb_execute_for_database(
                &con,
                &[],
                Some("main"),
                Some(schema),
                "SELECT current_database(), current_schema()",
                None,
            )
            .expect("query current context");
            assert_eq!(ctx.rows, vec![vec![serde_json::json!("1"), serde_json::json!(schema)]]);

            let rows =
                duckdb_execute_for_database(&con, &[], Some("main"), Some(schema), "SELECT src FROM items", None)
                    .expect("query unqualified table");
            assert_eq!(rows.rows, vec![vec![serde_json::json!(format!("from:{schema}"))]]);
        }

        // Passing database=None with schema=Some switches schema inside the current catalog.
        let ctx_without_db = duckdb_execute_for_database(
            &con,
            &[],
            None,
            Some("a"),
            "SELECT current_database(), current_schema()",
            None,
        )
        .expect("switch schema with database=None");
        assert_eq!(ctx_without_db.rows, vec![vec![serde_json::json!("1"), serde_json::json!("a")]]);

        // Switching explicitly back to `main` restores `current_schema() = main`.
        let back_to_main = duckdb_execute_for_database(
            &con,
            &[],
            Some("main"),
            Some("main"),
            "SELECT current_schema(), src FROM items",
            None,
        )
        .expect("switch back to main");
        assert_eq!(back_to_main.rows, vec![vec![serde_json::json!("main"), serde_json::json!("from_main")]]);

        // Switching to a nonexistent schema fails cleanly without poisoning the connection.
        let err = duckdb_execute_for_database(&con, &[], Some("main"), Some("missing_schema"), "SELECT 1", None)
            .expect_err("missing schema should fail");
        assert!(err.contains("missing_schema") || err.contains("Catalog Error"), "unexpected error: {err}");
        let probe = duckdb_execute_for_database(&con, &[], Some("main"), Some("b"), "SELECT src FROM items", None)
            .expect("connection stays healthy after missing schema");
        assert_eq!(probe.rows, vec![vec![serde_json::json!("from:b")]]);

        drop(con);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn duckdb_execute_for_database_switches_schema_in_attached_and_colliding_catalogs() {
        let dir = std::env::temp_dir().join(format!("dbx-duckdb-attached-schema-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let primary_path = dir.join("1.duckdb");
        let attached_path = dir.join("analytics.duckdb");
        {
            let attached_con = duckdb::Connection::open(&attached_path).expect("create attached db");
            attached_con
                .execute_batch(
                    "CREATE SCHEMA reporting; \
                     CREATE TABLE reporting.metrics (src VARCHAR); \
                     INSERT INTO reporting.metrics VALUES ('attached_reporting');",
                )
                .expect("seed attached db");
        }

        let con = duckdb::Connection::open(&primary_path).expect("open primary db");
        con.execute_batch(
            "CREATE SCHEMA analytics; \
             CREATE TABLE analytics.metrics (src VARCHAR); \
             INSERT INTO analytics.metrics VALUES ('primary_schema_analytics');",
        )
        .expect("seed colliding primary schema");
        crate::schema::duckdb_attach_database(&con, "analytics", attached_path.to_str().unwrap(), false)
            .expect("attach analytics");
        let attached_names = vec!["analytics".to_string()];

        let attached_res = duckdb_execute_for_database(
            &con,
            &attached_names,
            Some("analytics"),
            Some("reporting"),
            "SELECT current_database(), current_schema(), src FROM metrics",
            None,
        )
        .expect("query attached schema");
        assert_eq!(
            attached_res.rows,
            vec![vec![
                serde_json::json!("analytics"),
                serde_json::json!("reporting"),
                serde_json::json!("attached_reporting"),
            ]]
        );

        // Even when primary DB has a schema named `analytics` colliding with the
        // attached catalog alias, `USE "1"."analytics"` unambiguously selects the schema.
        let primary_res = duckdb_execute_for_database(
            &con,
            &attached_names,
            Some("main"),
            Some("analytics"),
            "SELECT current_database(), current_schema(), src FROM metrics",
            None,
        )
        .expect("query colliding schema in primary catalog");
        assert_eq!(
            primary_res.rows,
            vec![vec![
                serde_json::json!("1"),
                serde_json::json!("analytics"),
                serde_json::json!("primary_schema_analytics"),
            ]]
        );

        drop(con);
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
pub fn duckdb_execute(con: &duckdb::Connection, sql: &str) -> Result<db::QueryResult, String> {
    duckdb_execute_with_max_rows(con, sql, None)
}

#[derive(Clone, Copy)]
enum DuckDbColumnDecodeKind {
    Default,
    TimestampTz,
    Inet,
}

fn duckdb_is_inet_logical_type(handle: &LogicalTypeHandle) -> bool {
    // The inet extension models INET as STRUCT(ip_type UTINYINT, address HUGEINT, mask USMALLINT)
    // with logical type alias "INET"; detect it by alias only so user STRUCTs keep their JSON shape.
    handle.id() == LogicalTypeId::Struct
        && handle.get_alias().is_some_and(|alias| alias.trim().eq_ignore_ascii_case("INET"))
}

fn duckdb_column_decode_kind(handle: &LogicalTypeHandle) -> DuckDbColumnDecodeKind {
    if duckdb_is_inet_logical_type(handle) {
        DuckDbColumnDecodeKind::Inet
    } else if handle.id() == LogicalTypeId::TimestampTZ {
        DuckDbColumnDecodeKind::TimestampTz
    } else {
        DuckDbColumnDecodeKind::Default
    }
}

fn duckdb_column_type_name(handle: &LogicalTypeHandle) -> String {
    // Only top-level INET columns are serialized as text; keep nested INET children rendered
    // with their expanded STRUCT signature so the type label matches the value representation.
    if duckdb_is_inet_logical_type(handle) {
        "INET".to_string()
    } else {
        duckdb_logical_type_to_string(handle)
    }
}

fn duckdb_value_to_json(
    row: &duckdb::Row<'_>,
    idx: usize,
    decode_kind: DuckDbColumnDecodeKind,
    session_timezone: Option<DuckDbSessionTimezone>,
) -> serde_json::Value {
    let Ok(value_ref) = row.get_ref(idx) else {
        return serde_json::Value::Null;
    };
    match value_ref {
        ValueRef::Null => serde_json::Value::Null,
        ValueRef::Boolean(b) => serde_json::Value::Bool(b),
        ValueRef::TinyInt(i) => serde_json::Value::Number((i as i64).into()),
        ValueRef::SmallInt(i) => serde_json::Value::Number((i as i64).into()),
        ValueRef::Int(i) => serde_json::Value::Number((i as i64).into()),
        ValueRef::BigInt(i) => serde_json::Value::Number(i.into()),
        ValueRef::HugeInt(i) => serde_json::Value::String(i.to_string()),
        ValueRef::UTinyInt(i) => serde_json::Value::Number((i as u64).into()),
        ValueRef::USmallInt(i) => serde_json::Value::Number((i as u64).into()),
        ValueRef::UInt(i) => serde_json::Value::Number((i as u64).into()),
        ValueRef::UBigInt(i) => serde_json::Value::Number(i.into()),
        ValueRef::Float(f) => {
            serde_json::Number::from_f64(f as f64).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
        }
        ValueRef::Double(f) => {
            serde_json::Number::from_f64(f).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
        }
        ValueRef::Decimal(d) => serde_json::Value::String(d.to_string()),
        ValueRef::Date32(days) => {
            duckdb_date32_to_string(days).map(serde_json::Value::String).unwrap_or(serde_json::Value::Null)
        }
        ValueRef::Time64(unit, value) => {
            duckdb_time64_to_string(unit, value).map(serde_json::Value::String).unwrap_or(serde_json::Value::Null)
        }
        ValueRef::Timestamp(unit, value) => {
            let formatted = match decode_kind {
                DuckDbColumnDecodeKind::TimestampTz => duckdb_timestamptz_to_string(unit, value, session_timezone),
                _ => duckdb_timestamp_to_string(unit, value),
            };
            formatted.map(serde_json::Value::String).unwrap_or(serde_json::Value::Null)
        }
        ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .map(|s| serde_json::Value::String(s.to_string()))
            .unwrap_or(serde_json::Value::Null),
        ValueRef::Blob(bytes) => {
            let hex: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
            serde_json::Value::String(format!("\\x{hex}"))
        }
        ValueRef::Interval { months, days, nanos } => {
            serde_json::Value::String(duckdb_interval_to_string(months, days, nanos))
        }
        ValueRef::Struct(..) => {
            let owned = value_ref.to_owned();
            if matches!(decode_kind, DuckDbColumnDecodeKind::Inet) {
                if let Some(inet) = duckdb_inet_value_to_string(&owned) {
                    return serde_json::Value::String(inet);
                }
            }
            duckdb_owned_value_to_json(&owned)
        }
        ValueRef::List(..) | ValueRef::Array(..) | ValueRef::Map(..) | ValueRef::Enum(..) | ValueRef::Union(..) => {
            duckdb_owned_value_to_json(&value_ref.to_owned())
        }
        _ => duckdb_owned_value_to_json(&value_ref.to_owned()),
    }
}

fn duckdb_inet_value_to_string(value: &Value) -> Option<String> {
    let Value::Struct(entries) = value else {
        return None;
    };
    let mut ip_type = None;
    let mut address = None;
    let mut mask = None;
    for (key, field) in entries.iter() {
        match (key.as_str(), field) {
            ("ip_type", Value::UTinyInt(value)) => ip_type = Some(*value),
            ("address", Value::HugeInt(value)) => address = Some(*value),
            ("mask", Value::USmallInt(value)) => mask = Some(*value),
            _ => {}
        }
    }
    format_duckdb_inet(ip_type?, address?, mask?)
}

fn format_duckdb_inet(ip_type: u8, address: i128, mask: u16) -> Option<String> {
    match ip_type {
        1 => {
            if mask > 32 {
                return None;
            }
            // IPv4 keeps the network-order u32 in the low bits and never flips the sign bit.
            let addr = u32::try_from(address).ok()?;
            let ip = Ipv4Addr::from(addr).to_string();
            Some(if mask == 32 { ip } else { format!("{ip}/{mask}") })
        }
        2 => {
            if mask > 128 {
                return None;
            }
            // duckdb-inet stores IPv6 as a signed HUGEINT with the top bit flipped so
            // signed ordering matches address ordering; flip it back before formatting.
            let addr = (address as u128) ^ (1u128 << 127);
            let ip = format_duckdb_ipv6(addr);
            Some(if mask == 128 { ip } else { format!("{ip}/{mask}") })
        }
        _ => None,
    }
}

/// Port of duckdb-inet `ipaddress_to_string_ipv6` so output matches DuckDB's own
/// `CAST(inet AS VARCHAR)`. Rust's `Ipv6Addr` Display differs on the legacy
/// IPv4-compatible (`::a.b.c.d`) and IPv4-translated (`::ffff:0:a.b.c.d`) forms.
fn format_duckdb_ipv6(address: u128) -> String {
    let mut quibbles = [0u16; 8];
    for (index, quibble) in quibbles.iter_mut().enumerate() {
        *quibble = ((address >> ((7 - index) * 16)) & 0xffff) as u16;
    }

    // Longest run of consecutive zero quibbles (at least two); ties keep the leftmost.
    let mut zero_start = 8usize;
    let mut zero_len = 0usize;
    let mut run_start = 8usize;
    for (index, &quibble) in quibbles.iter().enumerate() {
        if quibble == 0 {
            if run_start == 8 {
                run_start = index;
            }
        } else if run_start != 8 {
            let run_len = index - run_start;
            if run_len > 1 && run_len > zero_len {
                zero_start = run_start;
                zero_len = run_len;
            }
            run_start = 8;
        }
    }
    if run_start != 8 {
        let run_len = 8 - run_start;
        if run_len > 1 && run_len > zero_len {
            zero_start = run_start;
            zero_len = run_len;
        }
    }

    let zero_end = zero_start + zero_len;
    let mut out = String::new();
    let mut index = 0;
    while index < 8 {
        if index > 0 {
            out.push(':');
        }
        if index >= zero_start && index < zero_end {
            if index == 0 {
                out.push(':');
            }
            index = zero_end - 1;
            if index == 7 {
                out.push(':');
            }
        } else if (index == 6 && zero_start == 0 && zero_end == 6 && quibbles[7] != 1)
            || (index == 6 && zero_start == 0 && zero_end == 5 && quibbles[5] == 0xffff)
            || (index == 6 && zero_start == 0 && zero_end == 4 && quibbles[4] == 0xffff && quibbles[5] == 0)
        {
            out.push_str(&Ipv4Addr::from((address & 0xffff_ffff) as u32).to_string());
            break;
        } else {
            out.push_str(&format!("{:x}", quibbles[index]));
        }
        index += 1;
    }
    out
}

fn duckdb_owned_value_to_json(value: &Value) -> serde_json::Value {
    match value {
        Value::Null => serde_json::Value::Null,
        Value::Boolean(b) => serde_json::Value::Bool(*b),
        Value::TinyInt(i) => serde_json::Value::Number((*i as i64).into()),
        Value::SmallInt(i) => serde_json::Value::Number((*i as i64).into()),
        Value::Int(i) => serde_json::Value::Number((*i as i64).into()),
        Value::BigInt(i) => serde_json::Value::Number((*i).into()),
        Value::HugeInt(i) => serde_json::Value::String(i.to_string()),
        Value::UTinyInt(i) => serde_json::Value::Number((*i as u64).into()),
        Value::USmallInt(i) => serde_json::Value::Number((*i as u64).into()),
        Value::UInt(i) => serde_json::Value::Number((*i as u64).into()),
        Value::UBigInt(i) => serde_json::Value::Number((*i).into()),
        Value::Float(f) => {
            serde_json::Number::from_f64(*f as f64).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
        }
        Value::Double(f) => {
            serde_json::Number::from_f64(*f).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
        }
        Value::Decimal(d) => serde_json::Value::String(d.to_string()),
        Value::Timestamp(unit, value) => {
            duckdb_timestamp_to_string(*unit, *value).map(serde_json::Value::String).unwrap_or(serde_json::Value::Null)
        }
        Value::Text(text) | Value::Enum(text) => serde_json::Value::String(text.clone()),
        Value::Blob(bytes) => {
            let hex: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
            serde_json::Value::String(format!("\\x{hex}"))
        }
        Value::Date32(days) => {
            duckdb_date32_to_string(*days).map(serde_json::Value::String).unwrap_or(serde_json::Value::Null)
        }
        Value::Time64(unit, value) => {
            duckdb_time64_to_string(*unit, *value).map(serde_json::Value::String).unwrap_or(serde_json::Value::Null)
        }
        Value::Interval { months, days, nanos } => {
            serde_json::Value::String(duckdb_interval_to_string(*months, *days, *nanos))
        }
        Value::List(values) | Value::Array(values) => {
            serde_json::Value::Array(values.iter().map(duckdb_owned_value_to_json).collect())
        }
        Value::Struct(entries) => serde_json::Value::Object(
            entries.iter().map(|(key, value)| (key.clone(), duckdb_owned_value_to_json(value))).collect(),
        ),
        Value::Map(entries) => serde_json::Value::Array(
            entries
                .iter()
                .map(|(key, value)| {
                    serde_json::json!({
                        "key": duckdb_owned_value_to_json(key),
                        "value": duckdb_owned_value_to_json(value),
                    })
                })
                .collect(),
        ),
        Value::Union(value) => duckdb_owned_value_to_json(value),
        _ => serde_json::Value::Null,
    }
}

fn duckdb_interval_to_string(months: i32, days: i32, nanos: i64) -> String {
    let mut parts = Vec::new();
    if months != 0 {
        let years = months / 12;
        let rem = months % 12;
        if years != 0 {
            parts.push(format!("{} year{}", years, if years.abs() != 1 { "s" } else { "" }));
        }
        if rem != 0 {
            parts.push(format!("{} mon{}", rem, if rem.abs() != 1 { "s" } else { "" }));
        }
    }
    if days != 0 {
        parts.push(format!("{} day{}", days, if days.abs() != 1 { "s" } else { "" }));
    }
    if nanos != 0 {
        let total_secs = nanos / 1_000_000_000;
        let hours = total_secs / 3600;
        let mins = (total_secs % 3600) / 60;
        let secs = total_secs % 60;
        let sub_nanos = (nanos % 1_000_000_000).unsigned_abs();
        if sub_nanos > 0 {
            parts.push(format!(
                "{:02}:{:02}:{:02}.{}",
                hours,
                mins,
                secs,
                format_temporal_without_empty_fraction(format!("0.{:09}", sub_nanos)).trim_start_matches("0.")
            ));
        } else {
            parts.push(format!("{:02}:{:02}:{:02}", hours, mins, secs));
        }
    }
    if parts.is_empty() {
        "00:00:00".to_string()
    } else {
        parts.join(" ")
    }
}

fn duckdb_date32_to_string(days: i32) -> Option<String> {
    let epoch = NaiveDate::from_ymd_opt(1970, 1, 1)?;
    epoch.checked_add_signed(ChronoDuration::days(i64::from(days))).map(|date| date.to_string())
}

fn duckdb_time64_to_string(unit: TimeUnit, value: i64) -> Option<String> {
    let nanos = duckdb_time_unit_to_nanos(unit, value)?;
    let seconds = nanos.div_euclid(1_000_000_000);
    let nanos_remainder = nanos.rem_euclid(1_000_000_000) as u32;
    if !(0..86_400).contains(&seconds) {
        return None;
    }
    let time = NaiveTime::from_num_seconds_from_midnight_opt(seconds as u32, nanos_remainder)?;
    Some(format_temporal_without_empty_fraction(time.to_string()))
}

#[derive(Clone, Copy)]
enum DuckDbSessionTimezone {
    Zone(Tz),
    Fixed(FixedOffset),
}

impl DuckDbSessionTimezone {
    fn parse(name: &str) -> Option<Self> {
        let name = name.trim();
        if let Ok(zone) = name.parse::<Tz>() {
            return Some(Self::Zone(zone));
        }
        parse_fixed_utc_offset(name).map(Self::Fixed)
    }

    fn to_local(self, instant: DateTime<Utc>) -> (NaiveDateTime, i32) {
        match self {
            Self::Zone(zone) => {
                let local = instant.with_timezone(&zone);
                (local.naive_local(), local.offset().fix().local_minus_utc())
            }
            Self::Fixed(offset) => {
                let local = instant.with_timezone(&offset);
                (local.naive_local(), local.offset().fix().local_minus_utc())
            }
        }
    }
}

fn parse_fixed_utc_offset(value: &str) -> Option<FixedOffset> {
    let (sign, rest) = match value.as_bytes().first()? {
        b'+' => (1, &value[1..]),
        b'-' => (-1, &value[1..]),
        _ => return None,
    };
    let (hours, minutes) = match rest.split_once(':') {
        Some((hours, minutes)) => (hours.parse::<i32>().ok()?, minutes.parse::<i32>().ok()?),
        None if rest.len() == 4 => (rest[..2].parse::<i32>().ok()?, rest[2..].parse::<i32>().ok()?),
        None if rest.len() <= 2 => (rest.parse::<i32>().ok()?, 0),
        None => return None,
    };
    if !(0..=23).contains(&hours) || !(0..=59).contains(&minutes) {
        return None;
    }
    FixedOffset::east_opt(sign * (hours * 3600 + minutes * 60))
}

fn duckdb_session_timezone(con: &duckdb::Connection) -> Result<Option<DuckDbSessionTimezone>, String> {
    let name: Option<String> = con
        .query_row("SELECT value FROM duckdb_settings() WHERE lower(name) = 'timezone'", [], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())?;
    Ok(name.as_deref().and_then(DuckDbSessionTimezone::parse))
}

fn duckdb_timestamptz_to_string(
    unit: TimeUnit,
    value: i64,
    session_timezone: Option<DuckDbSessionTimezone>,
) -> Option<String> {
    let nanos = duckdb_time_unit_to_nanos(unit, value)?;
    let seconds = nanos.div_euclid(1_000_000_000);
    let nanos_remainder = nanos.rem_euclid(1_000_000_000) as u32;
    let instant: DateTime<Utc> = DateTime::from_timestamp(seconds, nanos_remainder)?;
    Some(match session_timezone {
        Some(session_timezone) => {
            let (local, offset_seconds) = session_timezone.to_local(instant);
            format!("{}{}", format_naive_datetime(local), format_utc_offset(offset_seconds))
        }
        None => format!("{}+00", format_naive_datetime(instant.naive_utc())),
    })
}

fn format_utc_offset(offset_seconds: i32) -> String {
    let sign = if offset_seconds < 0 { '-' } else { '+' };
    let total_minutes = offset_seconds.unsigned_abs() / 60;
    let (hours, minutes) = (total_minutes / 60, total_minutes % 60);
    if minutes == 0 {
        format!("{sign}{hours:02}")
    } else {
        format!("{sign}{hours:02}:{minutes:02}")
    }
}

fn duckdb_timestamp_to_string(unit: TimeUnit, value: i64) -> Option<String> {
    let nanos = duckdb_time_unit_to_nanos(unit, value)?;
    let seconds = nanos.div_euclid(1_000_000_000);
    let nanos_remainder = nanos.rem_euclid(1_000_000_000) as u32;
    let dt: DateTime<Utc> = DateTime::from_timestamp(seconds, nanos_remainder)?;
    Some(format_naive_datetime(dt.naive_utc()))
}

fn duckdb_time_unit_to_nanos(unit: TimeUnit, value: i64) -> Option<i64> {
    match unit {
        TimeUnit::Second => value.checked_mul(1_000_000_000),
        TimeUnit::Millisecond => value.checked_mul(1_000_000),
        TimeUnit::Microsecond => value.checked_mul(1_000),
        TimeUnit::Nanosecond => Some(value),
    }
}

fn format_naive_datetime(value: NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_nanos() == 0 {
        value.format("%Y-%m-%d %H:%M:%S").to_string()
    } else {
        format_temporal_without_empty_fraction(value.to_string())
    }
}

fn format_temporal_without_empty_fraction(value: String) -> String {
    if !value.contains('.') {
        return value;
    }
    let trimmed = value.trim_end_matches('0').trim_end_matches('.');
    trimmed.to_string()
}

pub(crate) fn duckdb_logical_type_to_string(handle: &LogicalTypeHandle) -> String {
    match handle.id() {
        LogicalTypeId::Boolean => "BOOLEAN".to_string(),
        LogicalTypeId::Tinyint => "TINYINT".to_string(),
        LogicalTypeId::Smallint => "SMALLINT".to_string(),
        LogicalTypeId::Integer | LogicalTypeId::IntegerLiteral => "INTEGER".to_string(),
        LogicalTypeId::Bigint => "BIGINT".to_string(),
        LogicalTypeId::Hugeint => "HUGEINT".to_string(),
        LogicalTypeId::UTinyint => "UTINYINT".to_string(),
        LogicalTypeId::USmallint => "USMALLINT".to_string(),
        LogicalTypeId::UInteger => "UINTEGER".to_string(),
        LogicalTypeId::UBigint => "UBIGINT".to_string(),
        LogicalTypeId::UHugeint => "UHUGEINT".to_string(),
        LogicalTypeId::Float => "FLOAT".to_string(),
        LogicalTypeId::Double => "DOUBLE".to_string(),
        LogicalTypeId::Decimal => {
            let width = handle.decimal_width();
            let scale = handle.decimal_scale();
            if width > 0 {
                format!("DECIMAL({}, {})", width, scale)
            } else {
                "DECIMAL".to_string()
            }
        }
        LogicalTypeId::Varchar | LogicalTypeId::StringLiteral => "VARCHAR".to_string(),
        LogicalTypeId::Blob => "BLOB".to_string(),
        LogicalTypeId::Timestamp => "TIMESTAMP".to_string(),
        LogicalTypeId::TimestampTZ => "TIMESTAMPTZ".to_string(),
        LogicalTypeId::TimestampS => "TIMESTAMP_S".to_string(),
        LogicalTypeId::TimestampMs => "TIMESTAMP_MS".to_string(),
        LogicalTypeId::TimestampNs => "TIMESTAMP_NS".to_string(),
        LogicalTypeId::Date => "DATE".to_string(),
        LogicalTypeId::Time => "TIME".to_string(),
        LogicalTypeId::TimeTZ => "TIMETZ".to_string(),
        LogicalTypeId::TimeNs => "TIME_NS".to_string(),
        LogicalTypeId::Interval => "INTERVAL".to_string(),
        LogicalTypeId::Uuid => "UUID".to_string(),
        LogicalTypeId::Bit => "BIT".to_string(),
        LogicalTypeId::Enum => {
            if let Some(alias) = handle.get_alias() {
                let trimmed = alias.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
            "ENUM".to_string()
        }
        LogicalTypeId::List => {
            if handle.num_children() > 0 {
                let child = handle.child(0);
                format!("{}[]", duckdb_logical_type_to_string(&child))
            } else {
                "LIST".to_string()
            }
        }
        LogicalTypeId::Array => {
            if handle.num_children() > 0 {
                let child = handle.child(0);
                format!("{}[array]", duckdb_logical_type_to_string(&child))
            } else {
                "ARRAY".to_string()
            }
        }
        LogicalTypeId::Map => {
            if handle.num_children() >= 2 {
                let key = handle.child(0);
                let val = handle.child(1);
                format!("MAP({}, {})", duckdb_logical_type_to_string(&key), duckdb_logical_type_to_string(&val))
            } else {
                "MAP".to_string()
            }
        }
        LogicalTypeId::Struct => {
            let count = handle.num_children();
            if count > 0 {
                let mut fields = Vec::with_capacity(count);
                for idx in 0..count {
                    fields.push(format!(
                        "{}: {}",
                        handle.child_name(idx),
                        duckdb_logical_type_to_string(&handle.child(idx))
                    ));
                }
                format!("STRUCT({})", fields.join(", "))
            } else {
                "STRUCT".to_string()
            }
        }
        LogicalTypeId::Union => "UNION".to_string(),
        LogicalTypeId::Geometry => "GEOMETRY".to_string(),
        LogicalTypeId::Variant => "VARIANT".to_string(),
        LogicalTypeId::Bignum => "BIGNUM".to_string(),
        LogicalTypeId::Any => "ANY".to_string(),
        LogicalTypeId::SqlNull => "NULL".to_string(),
        _ => {
            if let Some(alias) = handle.get_alias() {
                let trimmed = alias.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
            String::new()
        }
    }
}

pub fn duckdb_execute_with_max_rows(
    con: &duckdb::Connection,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<db::QueryResult, String> {
    let start = std::time::Instant::now();
    let row_limit = query_result_row_limit(max_rows);
    let sql = crate::sql::rewrite_duckdb_current_date_literal_arithmetic(sql);
    let sql = sql.as_ref();

    if crate::sql::starts_with_duckdb_result_sql_keyword(sql) {
        let mut stmt = con.prepare(sql).map_err(|e| e.to_string())?;
        // DuckDB cannot answer another query while a result set is being streamed.
        let session_timezone = duckdb_session_timezone(con)?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let stmt_ref = rows.as_ref().ok_or("DuckDB statement unavailable")?;
        let col_count = stmt_ref.column_count();
        let columns: Vec<String> = (0..col_count)
            .map(|i| stmt_ref.column_name(i).map(|s| s.to_string()).unwrap_or_else(|_| "?".to_string()))
            .collect();
        let mut column_types = Vec::with_capacity(col_count);
        let mut column_decode_kinds = Vec::with_capacity(col_count);
        for i in 0..col_count {
            let logical_type = stmt_ref.column_logical_type(i);
            column_decode_kinds.push(duckdb_column_decode_kind(&logical_type));
            column_types.push(duckdb_column_type_name(&logical_type));
        }

        let mut result_rows = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let vals: Vec<serde_json::Value> = (0..col_count)
                .map(|i| duckdb_value_to_json(row, i, column_decode_kinds[i], session_timezone))
                .collect();
            result_rows.push(vals);
            if result_rows.len() > row_limit {
                break;
            }
        }

        let truncated = result_rows.len() > row_limit;
        if truncated {
            result_rows.truncate(row_limit);
        }
        Ok(db::QueryResult {
            columns,
            column_types,
            column_sortables: vec![],
            rows: result_rows,
            affected_rows: 0,
            execution_time_ms: start.elapsed().as_millis(),
            truncated,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
        })
    } else {
        let affected = con.execute(sql, []).map_err(|e| e.to_string())?;
        Ok(db::QueryResult {
            columns: vec![],
            column_types: Vec::new(),
            column_sortables: vec![],
            rows: vec![],
            affected_rows: affected as u64,
            execution_time_ms: start.elapsed().as_millis(),
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
        })
    }
}
pub(crate) fn duckdb_execute_for_database(
    con: &duckdb::Connection,
    attached_names: &[String],
    database: Option<&str>,
    schema: Option<&str>,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<db::QueryResult, String> {
    duckdb_apply_execution_context(con, attached_names, database, schema)?;
    duckdb_execute_with_max_rows(con, sql, max_rows)
}

fn duckdb_apply_execution_context(
    con: &duckdb::Connection,
    attached_names: &[String],
    database: Option<&str>,
    schema: Option<&str>,
) -> Result<(), String> {
    let database = database.filter(|database| !database.trim().is_empty());
    let schema = schema.filter(|schema| !schema.trim().is_empty());
    match (database, schema) {
        (Some(database), Some(schema)) => {
            let catalog = resolve_duckdb_execution_catalog(con, attached_names, database)?;
            let use_sql = duckdb_use_context_sql(&catalog, Some(schema));
            con.execute_batch(&use_sql).map_err(|e| e.to_string())?;
        }
        (None, Some(schema)) => {
            let catalog = crate::schema::duckdb_current_database(con)?;
            let use_sql = duckdb_use_context_sql(&catalog, Some(schema));
            con.execute_batch(&use_sql).map_err(|e| e.to_string())?;
        }
        (Some(database), None) => {
            let catalog = resolve_duckdb_execution_catalog(con, attached_names, database)?;
            let use_sql = duckdb_use_context_sql(&catalog, None);
            con.execute_batch(&use_sql).map_err(|e| e.to_string())?;
        }
        (None, None) => {}
    }
    Ok(())
}

fn resolve_duckdb_execution_catalog(
    con: &duckdb::Connection,
    attached_names: &[String],
    database: &str,
) -> Result<String, String> {
    if database.trim() == "main" {
        crate::schema::duckdb_primary_catalog(con, attached_names)
    } else {
        Ok(database.to_string())
    }
}

pub(crate) fn duckdb_use_context_sql(catalog: &str, schema: Option<&str>) -> String {
    match schema.filter(|schema| !schema.trim().is_empty()) {
        Some(schema) => format!("USE {}.{}", duckdb_quote_ident(catalog), duckdb_quote_ident(schema)),
        None => format!("USE {}", duckdb_quote_ident(catalog)),
    }
}

fn duckdb_quote_ident(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}
