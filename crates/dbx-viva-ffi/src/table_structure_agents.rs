//! What the structure of a table of Oracle, Dameng and KingbaseES has of its own.

use dbx_core::connection::AppState;
use dbx_core::db::ColumnInfo;
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::execute_sql_statement;
use dbx_core::table_structure_sql::{ColumnExtra, ColumnIdentity};
use regex::Regex;

use crate::session::Target;

/// The types of Dameng, in the order of the web client.
pub(crate) const DAMENG_TYPES: &[&str] = &[
    "number",
    "numeric",
    "decimal",
    "dec",
    "integer",
    "int",
    "bigint",
    "smallint",
    "tinyint",
    "byte",
    "float",
    "double",
    "real",
    "double precision",
    "bit",
    "binary",
    "varbinary",
    "raw",
    "char",
    "character",
    "varchar2",
    "varchar",
    "rowid",
    "bool",
    "boolean",
    "date",
    "time",
    "timestamp",
    "datetime",
    "time with time zone",
    "timestamp with time zone",
    "timestamp with local time zone",
    "interval year",
    "interval month",
    "interval year to month",
    "interval day",
    "interval hour",
    "interval minute",
    "interval second",
    "interval day to hour",
    "interval day to minute",
    "interval day to second",
    "interval hour to minute",
    "interval hour to second",
    "interval minute to second",
    "text",
    "long",
    "longvarchar",
    "image",
    "longvarbinary",
    "blob",
    "clob",
    "bfile",
    "json",
    "jsonb",
];

/// The length a type of Dameng starts with. One without this takes none.
pub(crate) fn dameng_length(name: &str) -> Option<&'static str> {
    Some(match name {
        "bigint" | "boolean" | "bool" | "byte" | "date" | "double" | "double precision" | "float" | "integer"
        | "int" | "long" | "real" | "smallint" | "text" | "tinyint" => return None,
        "decimal" | "numeric" | "number" => "10,0",
        "char" | "character" | "binary" | "bit" => "1",
        "varchar" | "varchar2" | "varbinary" => "255",
        _ => "",
    })
}

/// The types of Oracle, in the order of the web client.
pub(crate) const ORACLE_TYPES: &[&str] = &[
    "number",
    "integer",
    "float",
    "binary_float",
    "binary_double",
    "char",
    "nchar",
    "varchar2",
    "nvarchar2",
    "clob",
    "nclob",
    "long",
    "date",
    "timestamp",
    "timestamp with time zone",
    "timestamp with local time zone",
    "interval year to month",
    "interval day to second",
    "raw",
    "long raw",
    "blob",
    "bfile",
    "boolean",
    "json",
    "vector",
    "rowid",
    "urowid",
    "xmltype",
    "sdo_geometry",
];

/// The length a type of Oracle starts with, as `getDefaultLengthForType` of the web client.
pub(crate) fn oracle_length(name: &str) -> Option<&'static str> {
    Some(match name {
        "number" => "10,0",
        "integer" => "11",
        "char" | "nchar" => "1",
        "varchar2" | "nvarchar2" => "255",
        _ => "",
    })
}

/// The type of a column with its length, which the server lists beside it. Left out, the
/// next change of the column would drop it.
pub(crate) fn whole_type(database_type: DatabaseType, column: &ColumnInfo) -> String {
    let name = column.data_type.split_whitespace().collect::<Vec<_>>().join(" ");
    if column.data_type.contains('(') {
        return column.data_type.clone();
    }
    let positive = |number: Option<i32>| number.filter(|number| *number > 0);
    let length = match name.to_lowercase().as_str() {
        "binary" | "bpchar" | "char" | "character" | "character varying" | "nchar" | "nvarchar" | "nvarchar2"
        | "varbinary" | "varchar" | "varchar2" => {
            positive(column.character_maximum_length).map(|length| length.to_string())
        }
        // Dameng has the precision of a time where a number has its scale.
        "timestamp" | "time" if database_type == DatabaseType::Dameng => {
            column.numeric_scale.map(|scale| scale.to_string())
        }
        "decimal" | "number" | "numeric" => positive(column.numeric_precision).map(|precision| {
            let scale = column.numeric_scale.filter(|scale| *scale >= 0);
            scale.map_or(precision.to_string(), |scale| format!("{precision},{scale}"))
        }),
        _ => None,
    };
    length.map_or_else(|| column.data_type.clone(), |length| format!("{name}({length})"))
}

/// The numbers a column counts with: IDENTITY(1, 1).
pub(crate) fn counted(extra: Option<&str>) -> ColumnExtra {
    let extra = extra.unwrap_or_default().to_lowercase();
    if extra == "auto_increment" {
        return ColumnExtra { auto_increment: Some(true), ..Default::default() };
    }
    if !extra.contains("identity") {
        return ColumnExtra::default();
    }
    let numbers = Regex::new(r"identity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)").expect("the pattern is constant");
    let identity = numbers.captures(&extra).map(|found| ColumnIdentity {
        generation: None,
        seed: found[1].parse().ok(),
        increment: found[2].parse().ok(),
        current_value: None,
    });
    ColumnExtra { auto_increment: Some(true), identity, ..Default::default() }
}

const DROP_KEY: &str = " DROP PRIMARY KEY;";

/// Only newer versions of Dameng know DROP PRIMARY KEY. All of them drop a constraint by
/// its name, which is not the name of the index the core has.
pub(crate) async fn name_dropped_key(
    state: &AppState,
    target: &Target,
    schema: &str,
    name: &str,
    statements: &mut [String],
) -> Result<(), String> {
    if !statements.iter().any(|statement| statement.ends_with(DROP_KEY)) {
        return Ok(());
    }
    let text = |value: &str| value.replace('\'', "''");
    let sql = format!(
        "SELECT CONSTRAINT_NAME FROM ALL_CONSTRAINTS WHERE CONSTRAINT_TYPE = 'P' AND OWNER = '{}' AND TABLE_NAME = '{}'",
        text(schema),
        text(name),
    );
    let Target { connection_id, database, .. } = target;
    let found = execute_sql_statement(state, connection_id, database, &sql, Some(schema), None).await?;
    if let Some(name) = found.rows.first().and_then(|row| row.first()).and_then(|name| name.as_str()) {
        statements.iter_mut().for_each(|statement| drop_by_name(statement, name));
    }
    Ok(())
}

fn drop_by_name(statement: &mut String, name: &str) {
    if let Some(table) = statement.strip_suffix(DROP_KEY) {
        *statement = format!("{table} DROP CONSTRAINT \"{}\";", name.replace('"', "\"\""));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_type_keeps_the_length_the_server_lists_beside_it() {
        let whole = |database_type, fields: serde_json::Value| {
            let mut column = json!({
                "name": "a", "is_nullable": true, "column_default": null, "is_primary_key": false, "extra": null,
                "comment": null, "numeric_precision": null, "numeric_scale": null, "character_maximum_length": null,
            });
            column.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            whole_type(database_type, &serde_json::from_value(column).unwrap())
        };
        let dameng = DatabaseType::Dameng;
        assert_eq!(whole(dameng, json!({"data_type": "VARCHAR", "character_maximum_length": 80})), "VARCHAR(80)");
        assert_eq!(
            whole(dameng, json!({"data_type": "VARCHAR(80 BYTE)", "character_maximum_length": 80})),
            "VARCHAR(80 BYTE)"
        );
        assert_eq!(whole(dameng, json!({"data_type": "TIMESTAMP", "numeric_scale": 6})), "TIMESTAMP(6)");
        assert_eq!(
            whole(dameng, json!({"data_type": "DECIMAL", "numeric_precision": 10, "numeric_scale": 2})),
            "DECIMAL(10,2)"
        );
        assert_eq!(whole(dameng, json!({"data_type": "INT", "numeric_precision": 10})), "INT");
        assert_eq!(whole(DatabaseType::Kingbase, json!({"data_type": "timestamp", "numeric_scale": 6})), "timestamp");
    }

    #[test]
    fn an_identity_has_its_numbers() {
        let found = counted(Some("IDENTITY(5, -2)"));
        let identity = found.identity.unwrap();
        assert_eq!((found.auto_increment, identity.seed, identity.increment), (Some(true), Some(5), Some(-2)));
        assert_eq!(counted(None).auto_increment, None);
    }

    #[test]
    fn a_key_is_dropped_by_its_name() {
        let mut statement = "ALTER TABLE \"S\".\"T\" DROP PRIMARY KEY;".to_string();
        drop_by_name(&mut statement, "CONS1");
        assert_eq!(statement, "ALTER TABLE \"S\".\"T\" DROP CONSTRAINT \"CONS1\";");
        let mut other = "ALTER TABLE \"S\".\"T\" DROP COLUMN \"PRIMARY KEY\";".to_string();
        drop_by_name(&mut other, "CONS1");
        assert!(other.ends_with("\"PRIMARY KEY\";"));
    }
}
