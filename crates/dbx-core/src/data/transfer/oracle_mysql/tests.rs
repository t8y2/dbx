use super::*;
use serde_json::json;

fn column(name: &str, kind: &str, default: Option<&str>) -> db::ColumnInfo {
    db::ColumnInfo {
        name: name.into(),
        data_type: kind.into(),
        is_nullable: true,
        column_default: default.map(str::to_owned),
        ..Default::default()
    }
}

#[test]
fn bounded_numbers_and_exact_page_values() {
    assert_eq!(map_column_type("NUMBER", &DatabaseType::Oracle, &DatabaseType::Mysql), "DECIMAL(65,30)");
    assert_eq!(mapped_type("number(38, 12)").unwrap().unwrap(), "DECIMAL(38,12)");
    for kind in ["NUMBER(10,-2)", "NUMBER(3,5)", "NUMBER(*,2)", "NUMBER(38,31)", "NUMBER(39)", "NUMBER(0)"] {
        assert!(validate_schema(&[column("n", kind, None)]).is_err(), "{kind}");
    }
    let plan = |ty| projection(&[column("n", "NUMBER", None)], &["n".into()], &[column("n", ty, None)]).unwrap();
    let wide = plan("decimal(65,30)");
    assert!(wide.sql.contains("'TM9'"));
    for value in [
        "12345678901",
        "123456789012345",
        "-123456789012345.12345",
        "12345678901234567890123456789012345.123456789012345678901234567890",
    ] {
        let mut row = vec![vec![json!(value)]];
        wide.normalize(&mut row, 0).unwrap();
        assert_eq!(row[0][0].to_string(), value.trim_end_matches('0'));
    }
    for value in [json!("1E35"), json!("1E-31"), json!("0.0000000000000000000000000000001"), json!(1.1)] {
        assert!(wide.normalize(&mut [vec![value]], 0).is_err());
    }
    let narrow = plan("decimal(10,2)");
    assert!(narrow.normalize(&mut [vec![json!("1.001")]], 0).is_err());
    assert!(plan("decimal(10,0)").normalize(&mut [vec![json!("12345678901")]], 0).is_err());
    let mut row = vec![vec![json!("1200E-4")], vec![Value::Null]];
    narrow.normalize(&mut row, 0).unwrap();
    assert_eq!(row[0][0].to_string(), "0.12");
}

#[test]
fn number_target_uses_actual_integer_ranges() {
    for (kind, last, beyond) in [
        ("TINYINT", "-128", "-129"),
        ("INT(11) UNSIGNED", "4294967295", "4294967296"),
        ("BIGINT", "9223372036854775807", "9223372036854775808"),
        ("BIGINT UNSIGNED", "18446744073709551615", "18446744073709551616"),
    ] {
        let domain = NumberTarget::parse(kind).unwrap();
        assert_eq!(domain.literal(last).as_deref(), Some(last));
        assert!(domain.literal(beyond).is_none());
        assert!(domain.literal("0.1").is_none());
    }
    let unsigned = NumberTarget::parse("DECIMAL(5,2) UNSIGNED").unwrap();
    assert!(unsigned.literal("-0.01").is_none());
    assert_eq!(unsigned.literal("1.20").as_deref(), Some("1.2"));
}

// Only session-local temporary tables in a disposable utf8mb4 MySQL 8 database.
#[tokio::test]
#[ignore = "requires DBX_LIVE_ORACLE_MYSQL_URL"]
async fn mysql_round_trip() {
    use mysql_async::prelude::Queryable;
    let url = std::env::var("DBX_LIVE_ORACLE_MYSQL_URL").unwrap();
    let mut conn = mysql_async::Conn::new(mysql_async::Opts::from_url(&url).unwrap()).await.unwrap();
    let ddl =
        |cols: &[db::ColumnInfo], name: &str| {
            validate_schema(cols).unwrap();
            generate_create_table_ddl(cols, name, "", "", &DatabaseType::Mysql, &DatabaseType::Oracle, None, None)
                .replacen("CREATE TABLE IF NOT EXISTS", "CREATE TEMPORARY TABLE", 1)
        };
    let numbers = [column("N", "NUMBER", None)];
    conn.query_drop(ddl(&numbers, "dbx_numbers")).await.unwrap();
    let names = vec!["N".to_string()];
    let types = vec![Some("NUMBER".to_string())];
    let target = [column("N", "decimal(65,30)", None)];
    let mut integers = vec![vec![json!("12345678901")], vec![json!("123456789012345")]];
    projection(&numbers, &names[..1], &target[..1]).unwrap().normalize(&mut integers, 0).unwrap();
    conn.query_drop(generate_insert_typed(
        &names[..1],
        &types[..1],
        &integers,
        "dbx_numbers",
        "",
        &DatabaseType::Mysql,
        None,
    ))
    .await
    .unwrap();
    assert_eq!(
        conn.query_first::<u64, _>("SELECT COUNT(*) FROM dbx_numbers WHERE N IN (12345678901,123456789012345)")
            .await
            .unwrap(),
        Some(2)
    );
}
