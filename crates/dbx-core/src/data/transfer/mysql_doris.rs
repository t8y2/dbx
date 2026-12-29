//! MySQL to a MySQL connection using the Doris driver profile. SHOW CREATE TABLE from MySQL contains inline indexes,
//! storage options and update expressions that are not a Doris table definition.
use super::*;

pub(super) fn is_pair(
    source: &DatabaseType,
    target: &DatabaseType,
    source_profile: Option<&str>,
    target_profile: Option<&str>,
) -> bool {
    // Standalone Doris connections do not advertise data transfer. The
    // supported route uses MySQL pools (and the selected database) on both ends.
    *source == DatabaseType::Mysql
        && *target == DatabaseType::Mysql
        && source_profile.is_none_or(|name| name.trim().is_empty() || name.trim().eq_ignore_ascii_case("mysql"))
        && db::doris::is_native_profile(target, target_profile)
}

// A MySQL connection can point at Doris. Do not let the MySQL rebuild
// path rename an existing table before discovering that its constraints
// and table model cannot be recreated by the converter.
pub(super) fn rebuild_error() -> String {
    format!(
        "{}: rebuilding tables is not supported for Doris.",
        crate::transfer_rebuild::DROP_TARGET_UNSUPPORTED_DATABASE
    )
}

pub(super) fn validate_target(request: &TransferRequest) -> Result<(), String> {
    if request.drop_target_before_create {
        return Err(rebuild_error());
    }
    if resolve_external_transfer_catalog(request.target_catalog.as_deref(), &DatabaseType::Mysql).is_some() {
        return Err("MySQL to Doris table creation requires the internal catalog".into());
    }
    validate_database(request)
}

pub(super) fn validate_database(request: &TransferRequest) -> Result<(), String> {
    // Both CREATE and INSERT must use the database selected on the MySQL pool.
    if !request.target_schema.is_empty() && request.target_schema != request.target_database {
        return Err("Doris target schema must match the selected MySQL connection database".into());
    }
    Ok(())
}

fn column_type(column: &db::ColumnInfo) -> Result<String, String> {
    let raw = column.data_type.trim().to_ascii_uppercase();
    let base = raw.split(['(', ' ']).next().unwrap_or_default();
    let unsupported = || format!("MySQL column '{}' has no safe automatic Doris mapping for '{}'", column.name, raw);
    // SHOW COLUMNS can be the only source of precision. Distinguish omitted
    // parameters from malformed ones instead of silently rounding to scale 0.
    let (spec, modifiers) = if let Some((_, rest)) = raw.split_once('(') {
        let (args, tail) = rest.split_once(')').ok_or_else(unsupported)?;
        (Some(args), tail)
    } else {
        (None, &raw[base.len()..])
    };
    let mut unsigned = false;
    for word in modifiers.split_whitespace() {
        match word {
            "UNSIGNED" | "ZEROFILL" => unsigned = true,
            "SIGNED" => {}
            "PRECISION" if base == "DOUBLE" => {}
            _ => return Err(unsupported()),
        }
    }
    let mut args = spec.into_iter().flat_map(|s| s.split(','));
    let parse = |s: &str| s.trim().parse::<i32>().map_err(|_| unsupported());
    let first = args.next().map(parse).transpose()?;
    let second = args.next().map(parse).transpose()?;
    if args.next().is_some() || (second.is_some() && !matches!(base, "DECIMAL" | "NUMERIC" | "FLOAT" | "DOUBLE")) {
        return Err(unsupported());
    }
    Ok(match base {
        "TINYINT" if unsigned => "SMALLINT".into(),
        "SMALLINT" if unsigned => "INT".into(),
        "MEDIUMINT" => "INT".into(),
        "INT" | "INTEGER" if unsigned => "BIGINT".into(),
        "BIGINT" if unsigned => "LARGEINT".into(),
        "INTEGER" => "INT".into(),
        "TINYINT" | "SMALLINT" | "INT" | "BIGINT" | "FLOAT" | "DOUBLE" | "DATE" => base.into(),
        "TIMESTAMP" | "DATETIME" => match first {
            None | Some(0) => "DATETIME".into(),
            Some(p @ 1..=6) => format!("DATETIME({p})"),
            _ => return Err(unsupported()),
        },
        "DECIMAL" | "NUMERIC" => {
            let precision = column.numeric_precision.or(first).ok_or_else(unsupported)?;
            let scale = column.numeric_scale.or(second).unwrap_or(0);
            if !(1..=38).contains(&precision) || !(0..=precision).contains(&scale) {
                return Err(unsupported());
            }
            format!("DECIMAL({precision},{scale})")
        }
        "CHAR" | "VARCHAR" => {
            // MySQL declares characters, Doris declares bytes. Use VARCHAR for
            // CHAR too, so widening to UTF-8 bytes cannot introduce padding.
            let chars = column.character_maximum_length.or(first).filter(|n| *n > 0).ok_or_else(unsupported)?;
            if chars > 65533 / 4 {
                "STRING".into()
            } else {
                format!("VARCHAR({})", chars * 4)
            }
        }
        "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" => "STRING".into(),
        _ => return Err(unsupported()),
    })
}

fn literal(text: &str) -> String {
    quote_string_literal(&text.replace('\\', "\\\\"))
}

fn definition(column: &db::ColumnInfo) -> Result<String, String> {
    if column.name.trim().is_empty() || is_mysql_generated_column_extra(column.extra.as_deref()) {
        return Err(format!("Cannot transfer unnamed or generated MySQL column '{}' to Doris", column.name));
    }
    let ty = column_type(column)?;
    if column.is_primary_key && matches!(ty.as_str(), "STRING" | "FLOAT" | "DOUBLE") {
        return Err(format!("Doris cannot use column '{}' of type {ty} as a unique key", column.name));
    }
    let mut sql = format!("{} {ty}", quote_identifier(&column.name, &DatabaseType::Doris));
    if column.is_primary_key || !column.is_nullable {
        sql.push_str(" NOT NULL");
    } else {
        sql.push_str(" NULL");
    }
    // Keep explicitly copied IDs. A fresh Doris AUTO_INCREMENT sequence does
    // not reserve imported IDs and could overwrite them on a UNIQUE KEY table.
    if let Some(value) = column.column_default.as_deref() {
        let upper = value.to_ascii_uppercase();
        let now = upper.strip_prefix("CURRENT_TIMESTAMP");
        if ty.starts_with("DATETIME")
            && now.is_some_and(|s| matches!(s, "" | "()" | "(0)" | "(1)" | "(2)" | "(3)" | "(4)" | "(5)" | "(6)"))
        {
            sql.push_str(" DEFAULT ");
            sql.push_str(upper.trim_end_matches("()"));
        } else if column.extra.as_deref().is_some_and(|extra| extra.to_ascii_uppercase().contains("DEFAULT_GENERATED"))
        {
            return Err(format!("Cannot translate MySQL default expression for '{}' to Doris", column.name));
        } else {
            sql.push_str(" DEFAULT ");
            sql.push_str(&literal(value));
        }
    }
    if let Some(comment) = column.comment.as_deref().filter(|s| !s.is_empty()) {
        sql.push_str(" COMMENT ");
        sql.push_str(&literal(comment));
    }
    Ok(sql)
}

pub(super) fn create_table(columns: &[db::ColumnInfo], table: &str, comment: Option<&str>) -> Result<String, String> {
    let Some(first) = columns.first() else {
        return Err(format!("Cannot create Doris table '{table}' without column metadata"));
    };
    // Doris requires the model keys to lead the column list. Transfer INSERTs
    // name each target column, so keep the order within each group.
    let (keys, values): (Vec<_>, Vec<_>) = columns.iter().partition(|c| c.is_primary_key);
    let definitions = keys.iter().chain(&values).map(|c| definition(c)).collect::<Result<Vec<_>, _>>()?;
    let name = quote_identifier(table, &DatabaseType::Doris);
    // A concurrent CREATE must be reported to the executor. A successful
    // no-op would skip preexisting-column validation before an overwrite.
    let mut ddl = format!("CREATE TABLE {name} (\n  {}\n) ENGINE=OLAP", definitions.join(",\n  "));
    let distribute = if keys.is_empty() {
        // Never invent uniqueness for a source without a primary key.
        if matches!(column_type(first)?.as_str(), "STRING" | "FLOAT" | "DOUBLE") {
            return Err(format!("Doris needs a sortable leading column for table '{table}'"));
        }
        let key = quote_identifier(&first.name, &DatabaseType::Doris);
        ddl.push_str(&format!("\nDUPLICATE KEY ({key})"));
        key
    } else {
        let names = keys.iter().map(|c| quote_identifier(&c.name, &DatabaseType::Doris)).collect::<Vec<_>>().join(", ");
        ddl.push_str(&format!("\nUNIQUE KEY ({names})"));
        names
    };
    if let Some(comment) = comment.filter(|s| !s.is_empty()) {
        ddl.push_str(&format!("\nCOMMENT {}", literal(comment)));
    }
    ddl.push_str(&format!("\nDISTRIBUTED BY HASH ({distribute}) BUCKETS AUTO"));
    Ok(ddl)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, data_type: &str, primary: bool) -> db::ColumnInfo {
        db::ColumnInfo { name: name.into(), data_type: data_type.into(), is_primary_key: primary, ..Default::default() }
    }

    #[test]
    fn mysql_table_uses_doris_model_after_column_list() {
        let mut id = col("ID", "varchar(32)", true);
        id.character_maximum_length = Some(32);
        let mut field = col("BJJJ_ID", "varchar(32)", false);
        field.is_nullable = true;
        field.is_unique = true;
        field.comment = Some("报检单'id".into());
        let mut time = col("optime", "datetime", false);
        time.column_default = Some("CURRENT_TIMESTAMP".into());
        time.extra = Some("DEFAULT_GENERATED on update CURRENT_TIMESTAMP".into());
        let ddl = create_table(&[id, field, time], "bj_jyxm", Some("检验项目")).unwrap();
        assert_eq!(ddl, "CREATE TABLE `bj_jyxm` (\n  `ID` VARCHAR(128) NOT NULL,\n  `BJJJ_ID` VARCHAR(128) NULL COMMENT '报检单''id',\n  `optime` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP\n) ENGINE=OLAP\nUNIQUE KEY (`ID`)\nCOMMENT '检验项目'\nDISTRIBUTED BY HASH (`ID`) BUCKETS AUTO");
    }

    #[test]
    fn composite_keys_lead_and_identifiers_and_defaults_are_quoted() {
        let mut value = col("desc", "varchar(4)", false);
        value.is_nullable = true;
        value.column_default = Some("a\\'b".into());
        let cols = [value, col("k`1", "bigint(20) unsigned", true), col("k2", "int(11)", true)];
        let ddl = create_table(&cols, "Order`s", None).unwrap();
        assert!(ddl.starts_with("CREATE TABLE `Order``s` (\n  `k``1` LARGEINT NOT NULL,\n  `k2` INT NOT NULL,"));
        assert!(ddl.contains("`desc` VARCHAR(16) NULL DEFAULT 'a\\\\''b'"));
        assert!(ddl.ends_with("UNIQUE KEY (`k``1`, `k2`)\nDISTRIBUTED BY HASH (`k``1`, `k2`) BUCKETS AUTO"));
    }

    #[test]
    fn no_primary_key_never_collapses_duplicate_rows() {
        let cols = [col("k", "smallint unsigned", false), col("v", "decimal(12,3)", false)];
        let ddl = create_table(&cols, "events", None).unwrap();
        assert!(ddl.contains("`k` INT NOT NULL"));
        assert!(ddl.contains("`v` DECIMAL(12,3) NOT NULL"));
        assert!(ddl.starts_with("CREATE TABLE `events` ("));
        assert!(ddl.contains("DUPLICATE KEY (`k`)"));
        assert!(!ddl.contains("UNIQUE"));
    }

    #[test]
    fn copies_explicit_ids_without_restarting_the_sequence_and_keeps_fractional_datetimes() {
        let mut id = col("id", "int(11)", true);
        id.extra = Some("auto_increment".into());
        let mut time = col("created_at", "timestamp(3)", false);
        time.is_nullable = true;
        time.column_default = Some("current_timestamp(3)".into());
        let ddl = create_table(&[id, time], "items", None).unwrap();
        assert!(ddl.contains("`id` INT NOT NULL"));
        assert!(!ddl.contains("AUTO_INCREMENT"));
        assert!(ddl.contains("`created_at` DATETIME(3) NULL DEFAULT CURRENT_TIMESTAMP(3)"));
    }

    #[test]
    fn invalid_precision_must_not_silently_round_values() {
        for ty in ["decimal(10,)", "numeric(10,x)", "decimal(10,2,1)", "timestamp(3", "datetime(1,2)"] {
            assert!(column_type(&col("v", ty, false)).is_err(), "{ty}");
        }
        assert_eq!(column_type(&col("v", "bigint(20)unsigned", false)).unwrap(), "LARGEINT");
        assert_eq!(column_type(&col("v", "double precision", false)).unwrap(), "DOUBLE");
        assert_eq!(column_type(&col("v", "decimal(12) unsigned", false)).unwrap(), "DECIMAL(12,0)");
        assert_eq!(column_type(&col("v", "decimal(12, 4)", false)).unwrap(), "DECIMAL(12,4)");
    }

    #[test]
    fn refuses_incomplete_or_unrepresentable_metadata() {
        assert!(create_table(&[], "empty", None).is_err());
        for ty in ["text", "decimal(40,2)", "varchar(20000)", "blob", "int); bad", "float", "datetime(9)"] {
            assert!(create_table(&[col("k", ty, true)], "t", None).is_err(), "{ty}");
        }
        let mut derived = col("calc", "int", false);
        derived.extra = Some("VIRTUAL GENERATED".into());
        assert!(create_table(&[derived], "t", None).is_err());
    }
}
