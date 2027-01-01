//! Table statements with a condition or an order typed by the user.
//!
//! The text goes into the statement as it is, so `1=1) ; DELETE FROM x; --` could end
//! it and begin another, which no confirmation has seen. The functions here build the
//! statement and refuse it when it is more than one read. The clients take these
//! statements from here, not from the builders.

use crate::data::transfer::is_mysql_family_target;
use crate::data_grid_sql::{
    self, DataGridColumnDistinctValuesSqlOptions, DataGridConditionalUpdateSqlOptions, DataGridCountSqlOptions,
};
use crate::models::connection::DatabaseType;
use crate::query_execution_sql::has_dialect_specific_write;
use crate::sql_dialect::{build_table_data_select_sql_with_database, TableDataSelectSqlOptions};
use crate::sql_risk::{classify_sql_risk_for_database, SqlRisk};

/// `apps/desktop/src/i18n/backend-errors.ts` translates this text.
pub const NOT_A_CONDITION: &str =
    "WHERE and ORDER BY take a condition and an order, not other statements. Nothing was run.";

/// Refuses a table statement that its typed text turned into something else than one read.
///
/// It is split as the execution would split it, so comments, strings and quotes follow the
/// dialect, and text that runs as one statement is never refused for a `;` in it.
///
/// A dialect the SQL parser does not know, or cannot parse, is judged by its words: a write
/// verb outside comments, strings and quotes is refused. A connection of no known type is
/// treated as generic JDBC.
pub fn require_table_read(sql: &str, database_type: Option<DatabaseType>) -> Result<(), String> {
    let database_type = database_type.unwrap_or(DatabaseType::Jdbc);
    require_one_read(sql, database_type)?;
    // With `NO_BACKSLASH_ESCAPES` in its SQL mode, MySQL ends the string `'\'` at the second
    // quote. The mode is not known here. Another statement only runs after a valid first one.
    if is_mysql_family_target(&database_type) && sql.contains('\\') {
        let statements = crate::sql::split_sql_statements_for_database(&sql.replace('\\', "/"), database_type);
        let outfile = statements.iter().any(|sql| has_dialect_specific_write(sql, database_type));
        let first_runs = statements.first().is_some_and(|first| {
            sqlparser::parser::Parser::parse_sql(&sqlparser::dialect::MySqlDialect {}, first).is_ok()
        });
        if outfile || (statements.len() > 1 && first_runs) {
            return Err(NOT_A_CONDITION.into());
        }
    }
    Ok(())
}

fn require_one_read(sql: &str, database_type: DatabaseType) -> Result<(), String> {
    let single = crate::sql::split_sql_statements_for_database(sql, database_type).len() == 1;
    let reads = match database_type {
        // The classifier takes the MATCH of nGQL for a write.
        DatabaseType::Nebula => !crate::query_execution_sql::contains_dangerous_sql_keyword(sql),
        DatabaseType::SqlServer if begins_another_sqlserver_statement(sql) => false,
        _ => classify_sql_risk_for_database(sql, database_type) == Ok(SqlRisk::ReadOnly),
    };
    if single && reads {
        Ok(())
    } else {
        Err(NOT_A_CONDITION.into())
    }
}

/// T-SQL needs no `;` between statements. These reserved words begin one and appear in no
/// condition; those that write are found by the classifier.
fn begins_another_sqlserver_statement(sql: &str) -> bool {
    const STATEMENTS: &[&str] = &[
        "BEGIN",
        "BREAK",
        "CHECKPOINT",
        "CLOSE",
        "CONTINUE",
        "DEALLOCATE",
        "DECLARE",
        "DUMP",
        "GOTO",
        "IF",
        "LOAD",
        "OPEN",
        "PRINT",
        "RAISERROR",
        "READTEXT",
        "RETURN",
        "REVERT",
        "SAVE",
        "SET",
        "SETUSER",
        "TRIGGER",
        "USE",
        "WAITFOR",
        "WHILE",
    ];
    let contains = |keyword: &&str| {
        crate::query_execution_sql::contains_unquoted_keyword(sql, &sqlparser::dialect::MsSqlDialect {}, keyword)
    };
    STATEMENTS.iter().any(contains)
}

/// A page of a table.
pub fn table_select_sql(options: TableDataSelectSqlOptions, include_database_name: bool) -> Result<String, String> {
    let typed = is_typed(&options.where_input) || is_typed(&options.order_by);
    let database_type = options.database_type;
    checked(build_table_data_select_sql_with_database(options, include_database_name), typed, database_type)
}

pub fn count_sql(options: DataGridCountSqlOptions) -> Result<String, String> {
    let (typed, database_type) = (is_typed(&options.where_input), options.database_type);
    checked(data_grid_sql::build_data_grid_count_sql(options), typed, database_type)
}

pub fn column_distinct_values_sql(options: DataGridColumnDistinctValuesSqlOptions) -> Result<String, String> {
    let (typed, database_type) = (is_typed(&options.where_input), options.database_type);
    checked(data_grid_sql::build_data_grid_column_distinct_values_sql(options), typed, database_type)
}

/// The statement itself writes, so its condition is checked in a read of the same table.
pub fn conditional_update_sql(options: DataGridConditionalUpdateSqlOptions) -> Result<Option<String>, String> {
    let read = TableDataSelectSqlOptions {
        database_type: options.database_type,
        table_name: options.table_meta.table_name.clone(),
        where_input: Some(options.where_input.clone()),
        ..Default::default()
    };
    table_select_sql(read, false)?;
    Ok(data_grid_sql::build_data_grid_conditional_update_sql(options))
}

fn is_typed(text: &Option<String>) -> bool {
    text.as_deref().is_some_and(|text| !text.trim().is_empty())
}

fn checked(sql: String, typed: bool, database_type: Option<DatabaseType>) -> Result<String, String> {
    if typed {
        require_table_read(&sql, database_type)?;
    }
    Ok(sql)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The first page and a later one, which some dialects build differently.
    fn pages(database_type: Option<DatabaseType>, condition: &str, order: &str) -> Vec<Result<String, String>> {
        let page = |offset| TableDataSelectSqlOptions {
            database_type,
            schema: Some("s".into()),
            table_name: "t".into(),
            columns: vec!["id".into(), "name".into()],
            where_input: Some(condition.into()),
            order_by: Some(order.into()),
            limit: Some(10),
            offset: Some(offset),
            ..Default::default()
        };
        [0, 10].map(|offset| table_select_sql(page(offset), false)).into()
    }

    fn accepts(database_type: DatabaseType, condition: &str, order: &str) {
        for page in pages(Some(database_type), condition, order) {
            assert!(page.is_ok(), "{database_type:?} must accept WHERE {condition} ORDER BY {order}");
        }
    }

    fn refuses(database_type: DatabaseType, condition: &str, order: &str) {
        for page in pages(Some(database_type), condition, order) {
            assert_eq!(page, Err(NOT_A_CONDITION.into()), "{database_type:?} WHERE {condition} ORDER BY {order}");
        }
    }

    #[test]
    fn no_type_lets_the_text_begin_another_statement() {
        for database_type in DatabaseType::ALL {
            // The builder for MetricsQL leaves out both.
            if *database_type == DatabaseType::VictoriaMetrics {
                continue;
            }
            for (condition, order) in [
                ("1=1) ; DELETE FROM x; --", ""),
                ("1=1; DROP TABLE x", ""),
                ("name = 'a' ; UPDATE x SET a = 1 WHERE (1=1", ""),
                ("", "a; DELETE FROM x --"),
                ("id = 1", "id; TRUNCATE TABLE x"),
            ] {
                refuses(*database_type, condition, order);
            }
        }
        for page in pages(None, "1=1) ; DELETE FROM x; --", "") {
            assert!(page.is_err());
        }
    }

    #[test]
    fn every_type_takes_ordinary_conditions() {
        for database_type in DatabaseType::ALL {
            for (condition, order) in [
                ("", ""),
                ("id = 1", "id DESC"),
                ("WHERE id = 1;", "id ASC NULLS LAST"),
                ("(id = 1) OR (id = 2)", ""),
                ("name = 'a; b' /* c; d */", "lower(name), id"),
                ("name IN ('update', 'delete; x') AND deleted = 0", "update_time DESC"),
                ("id IN (SELECT id FROM u WHERE note <> 'drop; table')", ""),
                ("REPLACE(name, 'a', 'b') = 'O''Brien; x'", "CASE WHEN id > 1 THEN 0 ELSE 1 END"),
            ] {
                accepts(*database_type, condition, order);
            }
        }
        for page in pages(None, "name = 'a; b'", "id") {
            assert!(page.is_ok());
        }
    }

    #[test]
    fn comments_strings_and_quotes_follow_the_dialect() {
        use DatabaseType::*;
        for (database_type, condition, order) in [
            (Postgres, "name = 'a; b' -- c; d", ""),
            (Postgres, "data @> '{\"a\": 1}'::jsonb AND note = $$a;b$$ AND e = E'a\\'; b'", "name COLLATE \"C\" DESC"),
            (Mysql, "name = 'it\\'s; ok' # c; d\n", "`delete`"),
            (Mysql, "MATCH(a) AGAINST('x' IN BOOLEAN MODE) AND j->'$.a' = 1", "FIELD(id, 3, 1)"),
            (Doris, "name MATCH_ANY 'a b'", ""),
            (Doris, "id IN (SELECT /*+ SET_VAR(query_timeout = 1) */ id FROM u)", ""),
            (Oracle, "name = q'[it's; ok]' AND ROWNUM < 5", "NLSSORT(name, 'NLS_SORT=BINARY')"),
            (Oracle, "id IN (SELECT /*+ INDEX(u i) */ id FROM u) AND a.id = b.id(+)", ""),
            (SqlServer, "[a;b] = N'x; y' AND CONVERT(date, d, 23) > '2020-01-01'", "[id] DESC"),
            (SqlServer, "id IN (SELECT TOP 5 id FROM u WITH (NOLOCK) ORDER BY id)", "NEWID()"),
            (ClickHouse, "arrayExists(x -> x > 1, arr) AND name = 'it\\'s; ok'", ""),
            (Neo4j, "n.name =~ 'a.*' AND toLower(n.name) CONTAINS 'x; y'", "n.name DESC"),
            (Nebula, "v.t.name == 'delete; x'", ""),
            (Salesforce, "Subject = 'Delete request'", "CreatedDate DESC"),
        ] {
            accepts(database_type, condition, order);
        }
        for (database_type, condition, order) in [
            // PostgreSQL ends the string here, MySQL does not.
            (Postgres, "name = '\\'; DELETE FROM x; --'", ""),
            // One statement each, but not a read.
            (Mysql, "", "id INTO OUTFILE '/tmp/x' --"),
            (Neo4j, "true DELETE n //", ""),
            // T-SQL needs no semicolon, and splits at GO.
            (SqlServer, "1=1) DELETE FROM x --", ""),
            (SqlServer, "1=1) EXEC sp_x --", ""),
            (SqlServer, "", "id EXEC sp_x --"),
            (SqlServer, "1=1) SET ROWCOUNT 1 --", ""),
            (SqlServer, "1=1) USE other_db --", ""),
            (SqlServer, "", "id WAITFOR DELAY '00:10' --"),
            (SqlServer, "1=1) DISABLE TRIGGER t ON x --", ""),
            (SqlServer, "1=1)\nGO\nEXEC sp_x\nGO\n--", ""),
        ] {
            refuses(database_type, condition, order);
        }
        // One string, but two statements with `NO_BACKSLASH_ESCAPES`.
        refuses(Mysql, "name = '\\'); DELETE FROM x; --'", "");
        // There too the first part is incomplete, so nothing runs.
        accepts(Mysql, "name = '\\'; DELETE FROM x; --'", "");
        accepts(Mysql, "name = 'it\\'s; ok' AND path LIKE 'C:\\\\%'", "");
        accepts(SqlServer, "[set] = 'use' AND IIF(a = 1, 2, 3) = 2", "[open] DESC");
    }

    #[test]
    fn a_generic_jdbc_connection_follows_the_rules_of_its_database() {
        for (url, order) in [
            ("jdbc:mysql://h/d", "id INTO OUTFILE '/tmp/x' --"),
            ("jdbc:sqlserver://h;databaseName=d", "id EXEC sp_x --"),
        ] {
            let config = json!({
                "id": "j", "name": "j", "db_type": "jdbc", "host": "h", "port": 0, "username": "", "password": "",
                "connection_string": url,
            });
            let config = serde_json::from_value(config).unwrap();
            let dialect = crate::sql::sql_file_parsing_dialect(&config, DatabaseType::Jdbc);
            let sql = format!("SELECT * FROM t ORDER BY {order}");
            assert_eq!(require_table_read(&sql, Some(dialect)), Err(NOT_A_CONDITION.into()), "{url}");
        }
    }

    #[test]
    fn a_count_the_values_of_a_column_and_an_update_check_their_condition() {
        for (condition, taken) in [("name = 'a; b'", true), ("1=1) ; DELETE FROM x; --", false)] {
            let count = json!({ "databaseType": "postgres", "tableName": "t", "whereInput": condition });
            assert_eq!(count_sql(serde_json::from_value(count).unwrap()).is_ok(), taken);

            let distinct = json!({
                "databaseType": "postgres", "tableName": "t", "columnName": "name", "whereInput": condition,
            });
            assert_eq!(column_distinct_values_sql(serde_json::from_value(distinct).unwrap()).is_ok(), taken);

            let update = json!({
                "databaseType": "mysql",
                "tableMeta": {
                    "tableName": "t",
                    "primaryKeys": ["id"],
                    "columns": [
                        { "name": "id", "data_type": "int", "is_nullable": false, "is_primary_key": true },
                        { "name": "name", "data_type": "text", "is_nullable": true, "is_primary_key": false },
                    ],
                },
                "columnName": "name",
                "value": "x",
                "whereInput": condition,
            });
            let update = conditional_update_sql(serde_json::from_value(update).unwrap());
            assert_eq!(update.is_ok_and(|sql| sql.is_some()), taken);
        }
    }
}
