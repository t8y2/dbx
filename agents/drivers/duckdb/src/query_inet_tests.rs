use super::*;
use duckdb::types::OrderedMap;
use std::net::Ipv6Addr;

fn encode_ipv4(address: &str, mask: u16) -> (u8, i128, u16) {
    let addr: Ipv4Addr = address.parse().unwrap();
    (1, u32::from(addr) as i128, mask)
}

fn encode_ipv6(address: &str, mask: u16) -> (u8, i128, u16) {
    let addr: Ipv6Addr = address.parse().unwrap();
    let stored = u128::from(addr) ^ (1u128 << 127);
    (2, stored as i128, mask)
}

fn inet_struct_type(fields: &[(&str, LogicalTypeHandle)]) -> LogicalTypeHandle {
    LogicalTypeHandle::struct_type(fields)
}

fn plain_inet_struct_type() -> LogicalTypeHandle {
    inet_struct_type(&[
        ("ip_type", LogicalTypeHandle::from(LogicalTypeId::UTinyint)),
        ("address", LogicalTypeHandle::from(LogicalTypeId::Hugeint)),
        ("mask", LogicalTypeHandle::from(LogicalTypeId::USmallint)),
    ])
}

/// Builds the physical STRUCT payload the inet extension stores for an INET value.
fn inet_struct_literal(address: &str, mask: u16) -> String {
    if let Ok(addr) = address.parse::<Ipv4Addr>() {
        format!("{{'ip_type': 1::UTINYINT, 'address': {}::HUGEINT, 'mask': {mask}::USMALLINT}}", u32::from(addr))
    } else {
        let addr: Ipv6Addr = address.parse().unwrap();
        let stored = (u128::from(addr) ^ (1u128 << 127)) as i128;
        assert_ne!(stored, i128::MIN, "use an address other than :: in SQL literals");
        let stored = if stored < 0 { format!("-{}", stored.unsigned_abs()) } else { stored.to_string() };
        format!("{{'ip_type': 2::UTINYINT, 'address': {stored}::HUGEINT, 'mask': {mask}::USMALLINT}}")
    }
}

#[test]
fn format_duckdb_inet_matches_duckdb_varchar_output() {
    let cases: Vec<((u8, i128, u16), &str)> = vec![
        (encode_ipv4("192.168.1.1", 32), "192.168.1.1"),
        (encode_ipv4("192.168.1.1", 24), "192.168.1.1/24"),
        (encode_ipv4("0.0.0.0", 0), "0.0.0.0/0"),
        (encode_ipv4("255.255.255.255", 32), "255.255.255.255"),
        (encode_ipv4("255.255.255.255", 31), "255.255.255.255/31"),
        (encode_ipv6("2001:db8::1", 128), "2001:db8::1"),
        (encode_ipv6("2001:db8::1", 64), "2001:db8::1/64"),
        (encode_ipv6("::1", 128), "::1"),
        (encode_ipv6("::1", 0), "::1/0"),
        (encode_ipv6("::", 128), "::"),
        (encode_ipv6("::", 0), "::/0"),
        (encode_ipv6("ffff::1", 128), "ffff::1"),
        (encode_ipv6("2001:db8:100:0:c59b:cef3::", 96), "2001:db8:100:0:c59b:cef3::/96"),
        (encode_ipv6("2001:db8:1::ab9:c0a8:102", 128), "2001:db8:1::ab9:c0a8:102"),
        (encode_ipv6("::ffff:192.0.2.128", 96), "::ffff:192.0.2.128/96"),
        (encode_ipv6("::192.0.2.128", 96), "::192.0.2.128/96"),
        (encode_ipv6("::ffff:0:192.0.2.128", 96), "::ffff:0:192.0.2.128/96"),
        (encode_ipv6("64:ff9b::192.0.2.128", 96), "64:ff9b::c000:280/96"),
        (encode_ipv6("2001:db8:0:0:1:0:0:1", 128), "2001:db8::1:0:0:1"),
        (encode_ipv6("2001:0:0:1:0:0:0:1", 128), "2001:0:0:1::1"),
    ];

    for ((ip_type, address, mask), expected) in cases {
        assert_eq!(
            format_duckdb_inet(ip_type, address, mask).as_deref(),
            Some(expected),
            "ip_type={ip_type} address={address} mask={mask}"
        );
    }
}

#[test]
fn format_duckdb_inet_rejects_invalid_payloads() {
    assert_eq!(format_duckdb_inet(0, 0, 0), None);
    assert_eq!(format_duckdb_inet(3, 0, 0), None);
    assert_eq!(format_duckdb_inet(1, 3232235777, 33), None);
    assert_eq!(format_duckdb_inet(1, -1, 32), None);
    assert_eq!(format_duckdb_inet(1, (u32::MAX as i128) + 1, 32), None);
    assert_eq!(format_duckdb_inet(2, 0, 129), None);
}

#[test]
fn duckdb_inet_value_to_string_requires_well_typed_fields() {
    let struct_value = |entries: Vec<(&str, Value)>| {
        Value::Struct(OrderedMap::from(
            entries.into_iter().map(|(key, value)| (key.to_string(), value)).collect::<Vec<_>>(),
        ))
    };

    let reordered = struct_value(vec![
        ("mask", Value::USmallInt(24)),
        ("address", Value::HugeInt(3232235777)),
        ("ip_type", Value::UTinyInt(1)),
    ]);
    assert_eq!(duckdb_inet_value_to_string(&reordered).as_deref(), Some("192.168.1.1/24"));

    let missing_mask = struct_value(vec![("ip_type", Value::UTinyInt(1)), ("address", Value::HugeInt(3232235777))]);
    assert_eq!(duckdb_inet_value_to_string(&missing_mask), None);

    let wrong_ip_type = struct_value(vec![
        ("ip_type", Value::Int(1)),
        ("address", Value::HugeInt(3232235777)),
        ("mask", Value::USmallInt(24)),
    ]);
    assert_eq!(duckdb_inet_value_to_string(&wrong_ip_type), None);

    assert_eq!(duckdb_inet_value_to_string(&Value::Null), None);
}

#[test]
fn duckdb_column_type_name_recognizes_inet_alias_only() {
    let plain = plain_inet_struct_type();
    assert_eq!(duckdb_column_type_name(&plain), "STRUCT(ip_type: UTINYINT, address: HUGEINT, mask: USMALLINT)");

    let mut inet = plain_inet_struct_type();
    inet.set_alias("INET");
    assert_eq!(duckdb_column_type_name(&inet), "INET");

    let mut lower = plain_inet_struct_type();
    lower.set_alias("inet");
    assert_eq!(duckdb_column_type_name(&lower), "INET");

    let mut other = plain_inet_struct_type();
    other.set_alias("POINT");
    assert_eq!(duckdb_column_type_name(&other), "STRUCT(ip_type: UTINYINT, address: HUGEINT, mask: USMALLINT)");

    // Nested INET stays expanded because nested values keep their struct JSON representation.
    let list = LogicalTypeHandle::list(&inet);
    assert_eq!(duckdb_column_type_name(&list), "STRUCT(ip_type: UTINYINT, address: HUGEINT, mask: USMALLINT)[]");
}

#[test]
fn duckdb_column_decode_kind_identifies_inet_and_timestamptz() {
    let mut inet = plain_inet_struct_type();
    inet.set_alias("INET");
    assert!(matches!(duckdb_column_decode_kind(&inet), DuckDbColumnDecodeKind::Inet));
    assert!(matches!(duckdb_column_decode_kind(&plain_inet_struct_type()), DuckDbColumnDecodeKind::Default));

    let timestamptz = LogicalTypeHandle::from(LogicalTypeId::TimestampTZ);
    assert!(matches!(duckdb_column_decode_kind(&timestamptz), DuckDbColumnDecodeKind::TimestampTz));
    let timestamp = LogicalTypeHandle::from(LogicalTypeId::Timestamp);
    assert!(matches!(duckdb_column_decode_kind(&timestamp), DuckDbColumnDecodeKind::Default));
}

#[test]
fn duckdb_inet_value_to_string_decodes_duckdb_struct_rows() {
    let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
    let cases = [
        (inet_struct_literal("192.168.1.1", 32), "192.168.1.1"),
        (inet_struct_literal("192.168.1.1", 24), "192.168.1.1/24"),
        (inet_struct_literal("0.0.0.0", 0), "0.0.0.0/0"),
        (inet_struct_literal("2001:db8::1", 128), "2001:db8::1"),
        (inet_struct_literal("2001:db8::1", 64), "2001:db8::1/64"),
        (inet_struct_literal("::1", 128), "::1"),
        (inet_struct_literal("::ffff:192.0.2.128", 96), "::ffff:192.0.2.128/96"),
        (inet_struct_literal("::192.0.2.128", 96), "::192.0.2.128/96"),
        (inet_struct_literal("::ffff:0:192.0.2.128", 96), "::ffff:0:192.0.2.128/96"),
    ];
    for (literal, expected) in cases {
        let mut stmt = con.prepare(&format!("SELECT {literal} AS ip")).expect("prepare struct literal");
        let mut rows = stmt.query([]).expect("query struct literal");
        let row = rows.next().expect("read row").expect("row present");
        let value = row.get_ref(0).expect("read struct value").to_owned();
        assert_eq!(duckdb_inet_value_to_string(&value).as_deref(), Some(expected), "literal={literal}");
    }
}

#[test]
fn duckdb_execute_keeps_plain_struct_with_inet_field_names_as_json() {
    let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
    let result = duckdb_execute(
        &con,
        "SELECT {'ip_type': 1::UTINYINT, 'address': 3232235777::HUGEINT, 'mask': 24::USMALLINT} AS raw",
    )
    .expect("execute struct query");

    assert_eq!(result.column_types, vec!["STRUCT(ip_type: UTINYINT, address: HUGEINT, mask: USMALLINT)"]);
    assert_eq!(
        result.rows,
        vec![vec![serde_json::json!({
            "ip_type": 1,
            "address": "3232235777",
            "mask": 24,
        })]]
    );
}

#[test]
fn duckdb_value_to_json_falls_back_to_struct_json_for_invalid_inet_payloads() {
    let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
    let mut stmt = con
        .prepare(
            "SELECT {'ip_type': 0::UTINYINT, 'address': 0::HUGEINT, 'mask': 0::USMALLINT} AS invalid_type, \
             {'ip_type': 1::UTINYINT, 'address': 1::HUGEINT, 'mask': 33::USMALLINT} AS invalid_mask, \
             {'ip_type': 1::UTINYINT, 'address': 3232235777::HUGEINT} AS missing_mask, \
             NULL::STRUCT(ip_type UTINYINT, address HUGEINT, mask USMALLINT) AS missing_value",
        )
        .expect("prepare fallback query");
    let mut rows = stmt.query([]).expect("query fallback structs");
    let row = rows.next().expect("read row").expect("row present");
    let values: Vec<serde_json::Value> =
        (0..4).map(|i| duckdb_value_to_json(row, i, DuckDbColumnDecodeKind::Inet, None)).collect();

    assert_eq!(values[0], serde_json::json!({ "ip_type": 0, "address": "0", "mask": 0 }));
    assert_eq!(values[1], serde_json::json!({ "ip_type": 1, "address": "1", "mask": 33 }));
    assert_eq!(values[2], serde_json::json!({ "ip_type": 1, "address": "3232235777" }));
    assert_eq!(values[3], serde_json::Value::Null);
}

#[test]
#[ignore = "requires the DuckDB inet extension to be installed locally"]
fn duckdb_execute_serializes_real_inet_extension_columns() {
    let con = duckdb::Connection::open_in_memory().expect("connect in-memory DuckDB");
    con.execute_batch("SET autoinstall_known_extensions = false; SET autoload_known_extensions = false; LOAD inet;")
        .expect("load inet extension");

    let expected = [
        Some("192.168.1.1"),
        Some("192.168.1.1/24"),
        Some("0.0.0.0/0"),
        Some("2001:db8::1"),
        Some("2001:db8::1/64"),
        Some("::"),
        Some("::1"),
        Some("ffff::1"),
        Some("::ffff:192.0.2.128"),
        Some("::192.0.2.128"),
        Some("::ffff:0:192.0.2.128"),
        Some("ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
        None,
    ];
    let literals = [
        "'192.168.1.1'::INET",
        "'192.168.1.1/24'::INET",
        "'0.0.0.0/0'::INET",
        "'2001:db8::1'::INET",
        "'2001:db8::1/64'::INET",
        "'::'::INET",
        "'::1'::INET",
        "'ffff::1'::INET",
        "'::ffff:192.0.2.128'::INET",
        "'::192.0.2.128'::INET",
        "'::ffff:0:192.0.2.128'::INET",
        "'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'::INET",
        "NULL::INET",
    ];
    let values = literals.iter().map(|literal| format!("({literal})")).collect::<Vec<_>>();
    let result = duckdb_execute(
        &con,
        &format!(
            "SELECT ip, CAST(ip AS VARCHAR) AS expected, NULL::INET AS missing, [ip] AS nested \
             FROM (VALUES {}) AS t(ip)",
            values.join(", ")
        ),
    )
    .expect("execute INET extension query");

    assert_eq!(result.columns, vec!["ip", "expected", "missing", "nested"]);
    assert_eq!(
        result.column_types,
        vec!["INET", "VARCHAR", "INET", "STRUCT(ip_type: UTINYINT, address: HUGEINT, mask: USMALLINT)[]"]
    );
    assert_eq!(result.rows.len(), expected.len());
    for (row, expected) in result.rows.iter().zip(expected) {
        match expected {
            Some(text) => {
                assert_eq!(row[0], serde_json::json!(text));
                assert_eq!(row[1], serde_json::json!(text));
                assert_eq!(row[2], serde_json::Value::Null);
                assert!(row[3].as_array().is_some_and(|items| items.len() == 1 && items[0].is_object()));
            }
            None => {
                assert_eq!(row[0], serde_json::Value::Null);
                assert_eq!(row[1], serde_json::Value::Null);
                assert_eq!(row[2], serde_json::Value::Null);
                assert_eq!(row[3], serde_json::json!([null]));
            }
        }
    }

    let empty = duckdb_execute(&con, "SELECT NULL::INET AS ip WHERE false").expect("execute empty INET query");
    assert_eq!(empty.columns, vec!["ip"]);
    assert_eq!(empty.column_types, vec!["INET"]);
    assert!(empty.rows.is_empty());
}
