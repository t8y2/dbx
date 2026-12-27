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
        // A connection init script can switch catalogs or enable implicit
        // transactions. Do not let either override the MCP session binding.
        let binding =
            sqlserver::execute_simple_batch_with_max_rows(&mut client, "SELECT DB_NAME(), @@OPTIONS & 2", Some(1))
                .await?;
        let row = binding.iter().find_map(|result| result.rows.first());
        if !row.is_some_and(|row| {
            row.get(1).and_then(|flag| flag.as_i64()) == Some(0)
                && row.first().and_then(|name| name.as_str()) == Some(database)
        }) || probe(&mut client).await? != TransactionState::Idle
        {
            return Err(
                "SQL Server requires an idle session in the requested database with IMPLICIT_TRANSACTIONS OFF.".into(),
            );
        }
        Ok(Self { client })
    }
}

#[async_trait]
impl TransactionIo for SqlServerTransactionIo {
    fn database_type(&self) -> DatabaseType {
        DatabaseType::SqlServer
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
            AlterTableOperation, Expr, Function, FunctionArg, FunctionArgExpr, FunctionArguments, ObjectName,
            Statement, TableFactor, Value, Visit, Visitor,
        },
        dialect::MsSqlDialect,
        parser::Parser,
        tokenizer::{Token, Tokenizer},
    };
    use std::ops::ControlFlow;

    fn safe_builtin(function: &Function) -> bool {
        let [part] = function.name.0.as_slice() else { return false };
        let Some(name) = part.as_ident().filter(|ident| ident.quote_style.is_none()) else { return false };
        let FunctionArguments::List(args) = &function.args else { return false };
        match name.value.to_ascii_uppercase().as_str() {
            // Metadata functions can cross a database boundary without a
            // qualified table in the AST. Require a local literal object.
            "OBJECT_ID" | "COL_LENGTH" => {
                let Some(FunctionArg::Unnamed(FunctionArgExpr::Expr(Expr::Value(value)))) = args.args.first() else {
                    return false;
                };
                matches!(&value.value, Value::SingleQuotedString(name) | Value::NationalStringLiteral(name)
                    if name.matches('.').count() <= 1 && !name.contains('#'))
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

    struct Scope;
    impl Visitor for Scope {
        type Break = &'static str;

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
            match table {
                TableFactor::Table { args: None, .. }
                | TableFactor::Derived { .. }
                | TableFactor::NestedJoin { .. } => ControlFlow::Continue(()),
                _ => ControlFlow::Break("Table functions are not allowed in SQL Server transaction sessions."),
            }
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
    let tokens = Tokenizer::new(&dialect, sql).tokenize().map_err(|error| error.to_string())?;
    if sqlserver::manual_transaction_control_conflict(sql)
        || tokens.iter().any(|token| {
            let Token::Word(word) = token else { return false };
            if word.quote_style.is_some() {
                return false;
            }
            match word.value.to_ascii_uppercase().as_str() {
                "GO" | "EXEC" | "EXECUTE" | "OPENQUERY" | "OPENROWSET" | "OPENDATASOURCE" | "OUTPUT" | "NEXT"
                | "BULK" | "BEGIN" | "COMMIT" | "ROLLBACK" | "SAVE" | "USE" => true,
                // A WITH-prefixed write can parse as Statement::Query.
                "INTO" | "INSERT" | "DELETE" | "UPDATE" | "MERGE" | "CREATE" | "ALTER" | "DROP" => query,
                _ => false,
            }
        })
    {
        return Err("Transaction control, external access, sequences and output clauses are not allowed.".into());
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
    if let ControlFlow::Break(reason) = statement.visit(&mut Scope) {
        return Err(reason.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
