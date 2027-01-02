//! One isolated TDS connection for the lifetime of an MCP session. Never
//! reconnect or replay a statement, including a commit with a lost response.
use async_trait::async_trait;
use dbx_core::{
    db::sqlserver::{self, ManualTransactionStatus, SqlServerClient},
    models::connection::DatabaseType,
};
use tokio::sync::OwnedMutexGuard;

use super::{TransactionIo, TransactionIoError, TransactionIoSuccess, TransactionState};

pub(crate) struct SqlServerTransactionIo {
    client: OwnedMutexGuard<SqlServerClient>,
    database: String,
    default_schema: Option<String>,
}

fn transaction_state(status: ManualTransactionStatus) -> Result<TransactionState, String> {
    match (status.count, status.xact_state) {
        (0, Some(0)) => Ok(TransactionState::Idle),
        (1, Some(1)) => Ok(TransactionState::Active),
        (1, Some(-1)) => Ok(TransactionState::RollbackOnly),
        _ => Err(format!(
            "Cannot verify a single SQL Server transaction (@@TRANCOUNT={}, XACT_STATE={:?}).",
            status.count, status.xact_state
        )),
    }
}

async fn probe(client: &mut SqlServerClient) -> Result<TransactionState, String> {
    transaction_state(sqlserver::manual_transaction_status(client).await?)
}

impl SqlServerTransactionIo {
    pub(crate) async fn new(mut client: OwnedMutexGuard<SqlServerClient>, database: &str) -> Result<Self, String> {
        // Verify a named catalog using the server's collation, not a local
        // case fold. Bind an unspecified login default to its actual DB_NAME
        // so it receives the same policy checks as an explicit database.
        let binding = client
            .query(
                "SELECT DB_NAME(), @@OPTIONS & 2, CASE WHEN DB_ID(@P1) = DB_ID() THEN 1 ELSE 0 END, SCHEMA_NAME()",
                &[&database],
            )
            .await
            .map_err(|e| e.to_string())?
            .into_row()
            .await
            .map_err(|e| e.to_string())?
            .ok_or("SQL Server did not report its current database.")?;
        let actual = binding
            .try_get::<&str, _>(0)
            .map_err(|e| e.to_string())?
            .filter(|name| !name.trim().is_empty())
            .ok_or("SQL Server did not report its current database.")?;
        let implicit = binding.try_get::<i32, _>(1).map_err(|e| e.to_string())?;
        let same_database = binding.try_get::<i32, _>(2).map_err(|e| e.to_string())?;
        let default_schema = binding
            .try_get::<&str, _>(3)
            .map_err(|e| e.to_string())?
            .filter(|name| !name.trim().is_empty())
            .map(str::to_owned);
        if implicit != Some(0)
            || (!database.is_empty() && same_database != Some(1))
            || probe(&mut client).await? != TransactionState::Idle
        {
            return Err(
                "SQL Server requires an idle session in the requested database with IMPLICIT_TRANSACTIONS OFF.".into(),
            );
        }
        Ok(Self { client, database: actual.to_owned(), default_schema })
    }

    async fn schema_matches_default(&mut self, schema: &str) -> Result<bool, TransactionIoError> {
        if self.default_schema.as_deref() == Some(schema) {
            return Ok(true);
        }
        let row = self
            .client
            .query("SELECT CASE WHEN SCHEMA_ID(@P1) = SCHEMA_ID() THEN 1 ELSE 0 END", &[&schema])
            .await
            .map_err(|e| TransactionIoError::Transport(e.to_string()))?
            .into_row()
            .await
            .map_err(|e| TransactionIoError::Transport(e.to_string()))?;
        Ok(row.and_then(|row| row.try_get::<i32, _>(0).ok().flatten()).is_some_and(|matched| matched == 1))
    }
}

/// Apply `schema` to a validated SQL Server pinned-transaction statement by
/// strictly qualifying unqualified DML/query relations (never silently falling
/// back to unmodified SQL on parse failure, span failure, or default-schema-
/// dependent DDL/metadata calls) unless the session's active default schema
/// already matches `schema`.
#[cfg(test)]
pub(crate) fn prepare_sqlserver_transaction_sql(
    sql: &str,
    schema: Option<&str>,
    default_schema_matches: bool,
) -> Result<String, String> {
    let Some(requested) = schema.map(str::trim).filter(|schema| !schema.is_empty()) else {
        return Ok(sql.to_string());
    };
    match dbx_core::query::try_qualify_sql_for_execution_schema(DatabaseType::SqlServer, sql, Some(requested)) {
        dbx_core::query::SqlExecutionSchemaOutcome::Qualified(rewritten) => Ok(rewritten),
        dbx_core::query::SqlExecutionSchemaOutcome::Unsupported { reason } => {
            if default_schema_matches {
                Ok(sql.to_string())
            } else {
                Err(format!(
                    "SQL Server pinned transactions cannot apply schema \"{requested}\" when the login default schema differs ({reason}); schema-qualify the object (for example [{requested}].table)."
                ))
            }
        }
    }
}

#[async_trait]
impl TransactionIo for SqlServerTransactionIo {
    fn database_type(&self) -> DatabaseType {
        DatabaseType::SqlServer
    }

    fn verified_database(&self) -> Option<&str> {
        Some(&self.database)
    }

    async fn prepare_sql_for_schema(&mut self, sql: &str, schema: Option<&str>) -> Result<String, TransactionIoError> {
        let Some(requested) = schema.map(str::trim).filter(|schema| !schema.is_empty()) else {
            return Ok(sql.to_string());
        };
        match dbx_core::query::try_qualify_sql_for_execution_schema(DatabaseType::SqlServer, sql, Some(requested)) {
            dbx_core::query::SqlExecutionSchemaOutcome::Qualified(rewritten) => Ok(rewritten),
            dbx_core::query::SqlExecutionSchemaOutcome::Unsupported { reason } => {
                if self.schema_matches_default(requested).await? {
                    Ok(sql.to_string())
                } else {
                    Err(TransactionIoError::Policy(format!(
                        "SQL Server pinned transactions cannot apply schema \"{requested}\" when the login default schema differs ({reason}); schema-qualify the object (for example [{requested}].table)."
                    )))
                }
            }
        }
    }

    async fn execute(
        &mut self,
        sql: &str,
        max_rows: Option<usize>,
    ) -> Result<TransactionIoSuccess, TransactionIoError> {
        // Use the draining path even for a limited SELECT. An unread TDS
        // transaction descriptor would invalidate the next operation.
        let result = sqlserver::execute_query_with_max_rows(&mut self.client, sql, max_rows).await;
        if let Err(message) = &result {
            if sql == "COMMIT" || sqlserver::is_driver_panic_error(message) {
                return Err(TransactionIoError::Transport(message.clone()));
            }
        }
        let state = probe(&mut self.client).await.map_err(TransactionIoError::Transport)?;
        match result {
            Err(message) => Err(TransactionIoError::SqlServer { state, message }),
            Ok(_) if state == TransactionState::RollbackOnly => Err(TransactionIoError::SqlServer {
                state,
                message: "SQL Server requires a rollback before this session can continue.".to_owned(),
            }),
            Ok(result) => Ok(TransactionIoSuccess { result, in_transaction: state == TransactionState::Active }),
        }
    }

    async fn ping_in_transaction(&mut self) -> Result<bool, TransactionIoError> {
        probe(&mut self.client)
            .await
            .map(|state| state != TransactionState::Idle)
            .map_err(TransactionIoError::Transport)
    }

    async fn disconnect(&mut self) {
        // The pool was detached before publishing this owner. Dropping the
        // worker releases the last client even after cancellation or timeout.
    }
}

/// Accept a single parsed T-SQL statement, never a script. Check write
/// eligibility again after acquiring the lease, when the state is stable.
pub(crate) fn validate_statement(sql: &str, state: Option<TransactionState>) -> Result<(), String> {
    use sqlparser::{
        ast::{
            AlterTableOperation, Expr, Function, FunctionArg, FunctionArgExpr, FunctionArguments, LimitClause,
            ObjectName, Query, Select, SelectItem, Statement, TableFactor, Value, Visit, Visitor,
        },
        dialect::MsSqlDialect,
        parser::Parser,
        tokenizer::{Location, Token, Tokenizer},
    };
    use std::{collections::HashSet, ops::ControlFlow};

    fn safe_builtin(function: &Function) -> bool {
        let [part] = function.name.0.as_slice() else { return false };
        let Some(name) = part.as_ident().filter(|ident| ident.quote_style.is_none()) else { return false };
        let FunctionArguments::List(args) = &function.args else { return false };
        match name.value.to_ascii_uppercase().as_str() {
            // Metadata functions can cross a database boundary without a
            // qualified table in the AST. Require a local literal object
            // (1-part or 2-part schema.object, using the same delimiter-aware
            // T-SQL multipart parser as dbx-core, and disallowing temp `#`).
            "OBJECT_ID" | "COL_LENGTH" => {
                let Some(FunctionArg::Unnamed(FunctionArgExpr::Expr(Expr::Value(value)))) = args.args.first() else {
                    return false;
                };
                matches!(
                    &value.value,
                    Value::SingleQuotedString(name) | Value::NationalStringLiteral(name)
                        if dbx_core::query::parse_sqlserver_multipart_object_name(name).is_some_and(|parts| {
                            (1..=2).contains(&parts.len()) && !parts.iter().any(|part| part.contains('#'))
                        })
                )
            }
            "DB_NAME" => args.args.is_empty(),
            "OBJECT_NAME" => args.args.len() == 1,
            "ABS" | "AVG" | "CAST" | "CEILING" | "COALESCE" | "CONCAT" | "CONVERT" | "COUNT" | "COUNT_BIG"
            | "DATALENGTH" | "DATEADD" | "DATEDIFF" | "DATEPART" | "DAY" | "FLOOR" | "GETDATE" | "GETUTCDATE"
            | "ISNULL" | "LEFT" | "LEN" | "LOWER" | "LTRIM" | "MAX" | "MIN" | "MONTH" | "NEWID" | "NULLIF"
            | "REPLACE" | "RIGHT" | "ROUND" | "ROW_NUMBER" | "RTRIM" | "SUBSTRING" | "SUM" | "SYSDATETIME" | "TRIM"
            | "UPPER" | "XACT_STATE" | "YEAR" => true,
            _ => false,
        }
    }

    // T-SQL does not require semicolons. The parser can consume the first
    // word of the next statement as an alias. Require an explicit boundary
    // for every unquoted alias, independently of its keyword dictionary.
    struct Scope {
        explicit_aliases: HashSet<Location>,
    }
    impl Visitor for Scope {
        type Break = &'static str;

        fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<Self::Break> {
            // sqlparser accepts a standalone FETCH as part of SELECT. T-SQL
            // requires ORDER BY and OFFSET in the same query for pagination.
            if query.fetch.is_some()
                && (query.order_by.is_none()
                    || !matches!(query.limit_clause, Some(LimitClause::LimitOffset { offset: Some(_), .. })))
            {
                return ControlFlow::Break("SQL Server FETCH requires ORDER BY and OFFSET in the same query.");
            }
            ControlFlow::Continue(())
        }

        fn pre_visit_select(&mut self, select: &Select) -> ControlFlow<Self::Break> {
            for item in &select.projection {
                if let SelectItem::ExprWithAlias { alias, .. } = item {
                    if alias.quote_style.is_none() && !self.explicit_aliases.contains(&alias.span.start) {
                        return ControlFlow::Break("Use AS or a delimited identifier for SQL Server column aliases.");
                    }
                }
            }
            ControlFlow::Continue(())
        }

        fn pre_visit_relation(&mut self, name: &ObjectName) -> ControlFlow<Self::Break> {
            if name.0.len() > 2
                || name.0.iter().any(|part| {
                    part.as_ident().is_none_or(|ident| ident.value.starts_with('#') || ident.value.is_empty())
                })
            {
                return ControlFlow::Break(
                    "SQL Server transaction sessions require local tables in the bound database.",
                );
            }
            ControlFlow::Continue(())
        }

        fn pre_visit_table_factor(&mut self, table: &TableFactor) -> ControlFlow<Self::Break> {
            let alias = match table {
                TableFactor::Table { args: None, alias, .. }
                | TableFactor::Derived { alias, .. }
                | TableFactor::NestedJoin { alias, .. } => alias,
                _ => return ControlFlow::Break("Table functions are not allowed in SQL Server transaction sessions."),
            };
            if alias.as_ref().is_some_and(|alias| !alias.explicit && alias.name.quote_style.is_none()) {
                return ControlFlow::Break("Use AS or a delimited identifier for SQL Server table aliases.");
            }
            ControlFlow::Continue(())
        }

        fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<Self::Break> {
            if let Expr::Function(function) = expr {
                if !safe_builtin(function) {
                    return ControlFlow::Break("Only known SQL Server built-ins are allowed in transaction sessions.");
                }
            }
            ControlFlow::Continue(())
        }
    }

    let dialect = MsSqlDialect {};
    let statements = Parser::parse_sql(&dialect, sql).map_err(|error| format!("Cannot verify T-SQL: {error}"))?;
    let [statement] = statements.as_slice() else {
        return Err("Transaction session calls must contain exactly one SQL statement.".to_string());
    };
    let query = matches!(statement, Statement::Query(_));
    let mut tokens = Tokenizer::new(&dialect, sql).tokenize_with_location().map_err(|error| error.to_string())?;
    tokens.retain(|token| !matches!(token.token, Token::Whitespace(_)));
    let keyword = |token: &Token, expected: &str| matches!(token, Token::Word(word) if word.quote_style.is_none() && word.value.eq_ignore_ascii_case(expected));
    let sequence = tokens.windows(3).any(|parts| {
        keyword(&parts[0].token, "NEXT") && keyword(&parts[1].token, "VALUE") && keyword(&parts[2].token, "FOR")
    });
    if sequence
        || sqlserver::manual_transaction_control_conflict(sql)
        || tokens.iter().enumerate().any(|(index, token)| {
            let Token::Word(word) = &token.token else { return false };
            if word.quote_style.is_some() {
                return false;
            }
            match word.value.to_ascii_uppercase().as_str() {
                // The generic Fetch AST drops FIRST/NEXT, ROW(S) and ONLY.
                // Require the complete pagination clause, not a cursor name.
                "FETCH" => {
                    let at =
                        |offset: usize, name: &str| tokens.get(index + offset).is_some_and(|t| keyword(&t.token, name));
                    !(at(1, "FIRST") || at(1, "NEXT")) || !(at(3, "ROW") || at(3, "ROWS")) || !at(4, "ONLY")
                }
                "GO" | "EXEC" | "EXECUTE" | "OPENQUERY" | "OPENROWSET" | "OPENDATASOURCE" | "OUTPUT" | "BULK"
                | "BEGIN" | "COMMIT" | "ROLLBACK" | "SAVE" | "USE" => true,
                // A WITH-prefixed write can parse as Statement::Query.
                "INTO" | "INSERT" | "DELETE" | "UPDATE" | "MERGE" | "CREATE" | "ALTER" | "DROP" => query,
                _ => false,
            }
        })
    {
        return Err(
            "Transaction control, cursor operations, external access, sequences and output clauses are not allowed."
                .into(),
        );
    }

    match statement {
        Statement::Query(_) => {}
        Statement::Insert(insert) if insert.output.is_none() && insert.returning.is_none() => {}
        Statement::Update(update) if update.output.is_none() && update.returning.is_none() => {}
        Statement::Delete(delete) if delete.output.is_none() && delete.returning.is_none() => {}
        Statement::AlterTable(alter)
            if !alter.operations.is_empty()
                && alter.operations.iter().all(|op| matches!(op, AlterTableOperation::AddColumn { .. })) => {}
        _ => {
            return Err(
                "SQL Server transaction sessions allow SELECT, INSERT, UPDATE, DELETE and ALTER TABLE ADD column."
                    .into(),
            )
        }
    }
    if !query && state.is_some_and(|state| state != TransactionState::Active) {
        return Err("SQL Server writes require an active transaction. Use dbx_begin_transaction first.".into());
    }
    let explicit_aliases =
        tokens.windows(2).filter(|pair| keyword(&pair[0].token, "AS")).map(|pair| pair[1].span.start).collect();
    if let ControlFlow::Break(reason) = statement.visit(&mut Scope { explicit_aliases }) {
        return Err(reason.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlserver_fetch_is_only_allowed_as_ordered_pagination() {
        for sql in [
            r#"SELECT 1 FETCH "c""#,
            r#"SELECT 1 AS x FETCH "c""#,
            r#"SELECT id FROM dbo.t ORDER BY id OFFSET 0 ROWS FETCH NEXT "c""#,
            "SELECT 1 FETCH NEXT 1 ROWS ONLY",
            "SELECT * FROM (SELECT 1 AS id FETCH NEXT 1 ROWS ONLY) AS t",
        ] {
            for state in [None, Some(TransactionState::Idle), Some(TransactionState::Active)] {
                assert!(validate_statement(sql, state).is_err(), "{sql} in {state:?}");
            }
        }
        for sql in [
            "SELECT id FROM dbo.t ORDER BY id OFFSET 0 ROWS FETCH /* page */ FIRST 1 ROW ONLY",
            "SELECT 'FETCH' AS [fetch] /* FETCH NEXT */",
        ] {
            validate_statement(sql, Some(TransactionState::Idle)).unwrap_or_else(|e| panic!("{sql}: {e}"));
        }
    }

    #[test]
    fn sqlserver_requires_unambiguous_alias_boundaries_before_and_after_queueing() {
        for state in [None, Some(TransactionState::Idle), Some(TransactionState::Active)] {
            for sql in ["SELECT 1 SHUTDOWN", "SELECT 1 CHECKPOINT", "SELECT 1 RECONFIGURE"] {
                assert!(validate_statement(sql, state).is_err(), "{sql} in {state:?}");
            }
            for sql in [
                "SELECT 1 AS /* label */ result",
                "SELECT 1 [checkpoint]",
                "SELECT t.id AS id FROM dbo.t AS t ORDER BY t.id OFFSET 10 ROWS FETCH NEXT 10 ROWS ONLY",
            ] {
                validate_statement(sql, state).unwrap_or_else(|e| panic!("{sql}: {e}"));
            }
        }
    }

    #[test]
    fn transaction_scope_rejects_unsafe_tsql_even_without_a_semicolon() {
        for sql in [
            "BEGIN TRANSACTION",
            "ROLLBACK TRAN",
            "SELECT 1 COMMIT",
            "SELECT 1; ROLLBACK",
            "SELECT 1\nGO\nSELECT 2",
            "SELECT 1; SELECT 2",
            "SAVE TRAN s",
            "SET IMPLICIT_TRANSACTIONS ON",
            "USE master",
            "EXEC('COMMIT')",
            "EXEC sp_executesql N'ROLLBACK'",
            "DBCC CHECKDB",
            "SELECT * INTO dbo.copy FROM dbo.t",
            "INSERT INTO dbo.t OUTPUT INSERTED.id VALUES(1)",
            "UPDATE dbo.t SET id = NEXT VALUE FOR dbo.seq",
            "SELECT * FROM OPENQUERY(remote, 'SELECT 1')",
            "SELECT dbo.fn()",
            "SELECT OBJECT_ID('other.dbo.t')",
            "SELECT OBJECT_ID('[other].[app_schema].[foo.bar]')",
            "SELECT OBJECT_ID('other..t')",
            "SELECT OBJECT_ID('[other]..[foo.bar]')",
            "SELECT OBJECT_ID('#tmp')",
            "SELECT OBJECT_ID('[#tmp]')",
            "SELECT OBJECT_ID('dbo.#tmp')",
            "SELECT OBJECT_ID('[unclosed')",
            "SELECT OBJECT_ID('[a]b.c')",
            "SELECT OBJECT_ID('[foo] bar')",
            "SELECT OBJECT_ID('\"foo\" bar')",
            "SELECT OBJECT_ID('foo[bar]')",
            "SELECT OBJECT_ID('foo;bar')",
            "SELECT OBJECT_ID('dbo.')",
            "SELECT OBJECT_ID(CONCAT('other.', 'dbo.t'))",
            "SELECT DB_NAME(1)",
            "SELECT OBJECT_NAME(42, 1)",
            "WITH src AS (SELECT 1 AS n) DELETE FROM dbo.t",
            "INSERT INTO other.dbo.t VALUES (1)",
            "SELECT * FROM dbo.some_func()",
            "DELETE FROM remote.dbo.t",
            "SELECT * FROM other.dbo.t",
            "SELECT * FROM #tmp",
            "ALTER TABLE other.dbo.t ADD x int",
            "ALTER TABLE dbo.t DROP COLUMN x",
            "DROP DATABASE other",
            "CREATE TABLE dbo.t(x int)",
        ] {
            assert!(validate_statement(sql, Some(TransactionState::Active)).is_err(), "unexpectedly allowed {sql}");
        }
    }

    #[test]
    fn transaction_scope_allows_inspection_and_active_writes() {
        for sql in [
            "SELECT @@SPID, @@TRANCOUNT, XACT_STATE()",
            "SELECT name, max_length FROM sys.columns WHERE object_id = OBJECT_ID('dbo.test_table')",
            "SELECT OBJECT_ID('[app_schema].[foo.bar]')",
            "SELECT OBJECT_ID(N'\"app_schema\".\"foo.bar\"')",
            "SELECT COL_LENGTH('[app_schema].[foo.bar]', 'id')",
            "SELECT OBJECT_ID('[foo.bar]')",
            "SELECT OBJECT_ID('my table')",
            "SELECT OBJECT_ID('app_schema.my table')",
            "SELECT 'ROLLBACK', [commit] FROM dbo.test_table /* BEGIN */",
        ] {
            validate_statement(sql, Some(TransactionState::Idle)).unwrap_or_else(|e| panic!("{sql}: {e}"));
        }
        for sql in [
            "UPDATE dbo.t SET v = 2 WHERE id = 1",
            "INSERT INTO dbo.t(id) VALUES (1)",
            "DELETE FROM dbo.t WHERE id = 1",
            "ALTER TABLE dbo.test_table ADD test_col INT NULL;",
        ] {
            validate_statement(sql, Some(TransactionState::Active)).unwrap_or_else(|e| panic!("{sql}: {e}"));
            assert!(validate_statement(sql, Some(TransactionState::Idle)).is_err());
        }
    }

    #[test]
    fn requires_consistent_count_and_committability() {
        let state = |count, xact_state| transaction_state(ManualTransactionStatus { count, xact_state });
        assert_eq!(state(0, Some(0)).unwrap(), TransactionState::Idle);
        assert_eq!(state(1, Some(1)).unwrap(), TransactionState::Active);
        assert_eq!(state(1, Some(-1)).unwrap(), TransactionState::RollbackOnly);
        for (count, value) in [(0, Some(1)), (1, Some(0)), (2, Some(1)), (0, None), (1, None)] {
            assert!(state(count, value).is_err());
        }
    }

    #[test]
    fn prepares_sqlserver_transaction_schema_and_rejects_unqualified_default_dependent_ddl() {
        assert_eq!(
            prepare_sqlserver_transaction_sql("SELECT id FROM invoices", Some("app_schema"), false).unwrap(),
            "SELECT id FROM [app_schema].invoices"
        );
        assert_eq!(
            prepare_sqlserver_transaction_sql("UPDATE invoices SET v = 2 WHERE id = 1", Some("app_schema"), false)
                .unwrap(),
            "UPDATE [app_schema].invoices SET v = 2 WHERE id = 1"
        );
        assert_eq!(
            prepare_sqlserver_transaction_sql("SELECT id FROM dbo.invoices", Some("app_schema"), false).unwrap(),
            "SELECT id FROM dbo.invoices"
        );
        assert_eq!(prepare_sqlserver_transaction_sql("SELECT 1", Some("app_schema"), false).unwrap(), "SELECT 1");
        assert_eq!(
            prepare_sqlserver_transaction_sql(
                "ALTER TABLE app_schema.invoices ADD note INT",
                Some("app_schema"),
                false
            )
            .unwrap(),
            "ALTER TABLE app_schema.invoices ADD note INT"
        );
        assert_eq!(
            prepare_sqlserver_transaction_sql("ALTER TABLE invoices ADD note INT", Some("app_schema"), true).unwrap(),
            "ALTER TABLE invoices ADD note INT"
        );
        assert!(
            prepare_sqlserver_transaction_sql("ALTER TABLE invoices ADD note INT", Some("app_schema"), false).is_err()
        );
        assert!(prepare_sqlserver_transaction_sql(
            "ALTER TABLE app_schema.invoices ADD cid INT REFERENCES other(id)",
            Some("app_schema"),
            false
        )
        .is_err());
        assert_eq!(
            prepare_sqlserver_transaction_sql(
                "ALTER TABLE app_schema.invoices ADD cid INT REFERENCES app_schema.other(id)",
                Some("app_schema"),
                false
            )
            .unwrap(),
            "ALTER TABLE app_schema.invoices ADD cid INT REFERENCES app_schema.other(id)"
        );
        assert!(prepare_sqlserver_transaction_sql("SELECT OBJECT_ID('invoices')", Some("app_schema"), false).is_err());
        assert!(prepare_sqlserver_transaction_sql("SELECT OBJECT_ID('my table')", Some("app_schema"), false).is_err());
        assert!(prepare_sqlserver_transaction_sql("SELECT OBJECT_ID(N'[foo.bar]')", Some("app_schema"), false).is_err());
        assert!(prepare_sqlserver_transaction_sql(
            "ALTER TABLE app_schema.invoices ADD obj_id INT DEFAULT OBJECT_ID('[foo.bar]')",
            Some("app_schema"),
            false
        )
        .is_err());
        assert_eq!(
            prepare_sqlserver_transaction_sql("SELECT OBJECT_ID('app_schema.invoices')", Some("app_schema"), false)
                .unwrap(),
            "SELECT OBJECT_ID('app_schema.invoices')"
        );
        assert_eq!(
            prepare_sqlserver_transaction_sql("SELECT OBJECT_ID('app_schema.my table')", Some("app_schema"), false)
                .unwrap(),
            "SELECT OBJECT_ID('app_schema.my table')"
        );
        assert_eq!(
            prepare_sqlserver_transaction_sql("SELECT OBJECT_ID('[app_schema].[foo.bar]')", Some("app_schema"), false)
                .unwrap(),
            "SELECT OBJECT_ID('[app_schema].[foo.bar]')"
        );
        // Unparseable T-SQL must never silently fall back to unmodified SQL when
        // the login default schema differs from the requested schema.
        assert!(prepare_sqlserver_transaction_sql("SELECT * FROM (((( broken", Some("app_schema"), false).is_err());
        // Production runs the strict qualifier first (avoiding a default-schema
        // server probe on qualifiable DML) and falls back to `default_schema_matches`
        // only when qualification returns Unsupported.
        assert_eq!(
            prepare_sqlserver_transaction_sql("SELECT id FROM invoices", Some("app_schema"), true).unwrap(),
            "SELECT id FROM [app_schema].invoices"
        );
        assert_eq!(
            prepare_sqlserver_transaction_sql("SELECT OBJECT_ID(N'[foo.bar]')", Some("app_schema"), true).unwrap(),
            "SELECT OBJECT_ID(N'[foo.bar]')"
        );
    }
}
