//! Comparing two schemas, or the rows of their tables, and changing the target where the
//! user says so. What was found stays here under an ID of the application: it can be larger
//! than what is on the screen by far.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use dbx_core::data_compare::DataCompareSyncPlan;
use dbx_core::database_manifest::{DatabaseCompareMode, supports_compare_mode};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{
    QueryExecutionOptions, commit_manual_transaction, connection_readonly_name,
    execute_multi_core_with_options_for_client, execute_schema_diff_deploy, rollback_manual_transaction,
};
use dbx_core::schema::{get_columns_core, list_functions_core, list_tables_core};
use dbx_core::schema_compare::{
    CompareEndpoint, ComparedDefinitions, ComparedObject, DestructiveStatement, SchemaCompareOptions,
    SchemaComparePlan, SchemaCompareProgress, SchemaCompareRequest, SchemaComparison, SchemaScriptOptions,
    compare_schemas, compared_server_version, compares_routines, deploys_routines, destructive_statements,
    routine_name,
};
use dbx_core::table_compare::{
    ComparedRow, ComparedTable, DifferenceKind, FailedStatement, TableChoice, TableCompareRequest, compare_tables,
    plan_tables, sync_tables, sync_tables_in_transaction,
};
use dbx_core::xlsx_export::build_xlsx_workbook_multi_with_font_family;
use serde::{Deserialize, Serialize};

use crate::query::statement_error;
use crate::session::{Session, Target, configured};
use crate::settings::Nothing;

/// What was compared and is still on the screen.
#[derive(Default)]
pub(crate) struct Comparisons(Mutex<HashMap<String, Comparison>>);

#[derive(Clone)]
enum Comparison {
    Schemas(Arc<Mutex<SchemaComparison>>),
    Tables(Arc<Tables>),
}

struct Tables {
    target: CompareEndpoint,
    tables: Vec<ComparedTable>,
    /// The script the user looks at, and its number: what runs is what was agreed to.
    plan: Mutex<(usize, DataCompareSyncPlan)>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Comparisons {
    fn keep(&self, id: String, comparison: Comparison) {
        locked(&self.0).insert(id, comparison);
    }

    fn schemas(&self, id: &str) -> Result<Arc<Mutex<SchemaComparison>>, String> {
        match locked(&self.0).get(id) {
            Some(Comparison::Schemas(comparison)) => Ok(Arc::clone(comparison)),
            _ => Err("This comparison is over. Compare again.".into()),
        }
    }

    fn tables(&self, id: &str) -> Result<Arc<Tables>, String> {
        match locked(&self.0).get(id) {
            Some(Comparison::Tables(comparison)) => Ok(Arc::clone(comparison)),
            _ => Err("This comparison is over. Compare again.".into()),
        }
    }
}

/// The types of databases that can be compared.
#[derive(Serialize)]
pub(crate) struct ComparableTypes {
    schemas: Vec<DatabaseType>,
    data: Vec<DatabaseType>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComparePair {
    source_connection_id: String,
    target_connection_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompareAbilities {
    /// Procedures and functions can be compared.
    routines: bool,
    /// The script can wait in a transaction for the user to commit it.
    transaction: bool,
}

#[derive(Deserialize)]
pub(crate) struct NamesRequest {
    #[serde(flatten)]
    target: Target,
    /// List procedures and functions instead of tables.
    routines: bool,
}

#[derive(Deserialize)]
pub(crate) struct ColumnsRequest {
    #[serde(flatten)]
    target: Target,
    table: String,
}

#[derive(Serialize)]
pub(crate) struct ComparableColumn {
    name: String,
    key: bool,
    /// It tells when or by whom a row was made or changed, by its name.
    audit: bool,
}

#[derive(Deserialize)]
pub(crate) struct SchemasRequest {
    id: String,
    source: CompareEndpoint,
    target: CompareEndpoint,
    options: SchemaCompareOptions,
}

/// News of a comparison of schemas: how far it is, and then what came out.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum SchemasNews<'a> {
    Progress(SchemaCompareProgress),
    #[serde(rename_all = "camelCase")]
    Found {
        objects: &'a [ComparedObject],
        dependencies: Vec<(String, Vec<String>, Vec<String>)>,
        version: Option<&'a str>,
        /// Routines can be deployed, not only compared.
        deploys_routines: bool,
    },
}

#[derive(Deserialize)]
pub(crate) struct SelectRequest {
    id: String,
    objects: Vec<usize>,
    selected: bool,
}

#[derive(Deserialize)]
pub(crate) struct PlanRequest {
    id: String,
    /// One object, or `None` for what is selected.
    object: Option<usize>,
    /// The routines that are selected instead of the other objects.
    routines: bool,
    script: SchemaScriptOptions,
}

#[derive(Deserialize)]
pub(crate) struct DefinitionsRequest {
    id: String,
    object: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScriptRequest {
    #[serde(flatten)]
    target: Target,
    sql: String,
    /// The user has agreed to what the script drops.
    #[serde(default)]
    destructive_confirmed: bool,
    #[serde(default)]
    continue_on_error: bool,
}

/// What came of a script that changes a schema.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeployOutcome {
    /// `committed`, `completed_with_errors`, `mixed`, `rolled_back` or another word for a failure.
    status: String,
    executed: usize,
    statements: usize,
    affected_rows: u64,
    error: Option<String>,
    failures: Vec<StatementFailure>,
}

#[derive(Serialize)]
pub(crate) struct StatementFailure {
    index: usize,
    error: String,
}

#[derive(Deserialize)]
pub(crate) struct TablesRequest {
    id: String,
    #[serde(flatten)]
    request: TableCompareRequest,
}

/// News of a comparison of tables: which is next, or what came out for one.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum TablesNews<'a> {
    Next(usize),
    Found(&'a ComparedTable),
}

#[derive(Deserialize)]
pub(crate) struct RowsRequest {
    id: String,
    table: usize,
    kind: DifferenceKind,
    from: usize,
    count: usize,
}

#[derive(Deserialize)]
pub(crate) struct ChoicesRequest {
    id: String,
    choices: Vec<TableChoice>,
}

#[derive(Serialize)]
pub(crate) struct TablesPlan {
    number: usize,
    inserts: usize,
    updates: usize,
    deletes: usize,
    statements: usize,
    sql: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncRequest {
    /// Of the target, for its password.
    #[serde(rename = "connectionId")]
    _connection_id: String,
    comparison: String,
    /// The plan the user agreed to.
    number: usize,
    /// Leave the changes in a transaction the user commits.
    transaction: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum SyncNews {
    Done(usize),
    Failed(Vec<FailedStatement>),
    Waiting(String),
}

#[derive(Deserialize)]
pub(crate) struct FinishRequest {
    transaction: String,
    commit: bool,
}

#[derive(Deserialize)]
pub(crate) struct WorkbookRequest {
    id: String,
    path: String,
}

#[derive(Deserialize)]
pub(crate) struct ForgetRequest {
    id: String,
}

fn endpoint(target: Target) -> CompareEndpoint {
    let schema = target.schema.unwrap_or_default();
    CompareEndpoint { connection_id: target.connection_id, database: target.database, schema }
}

fn has_transactions(database_type: DatabaseType) -> bool {
    use DatabaseType::*;
    matches!(
        database_type,
        Postgres
            | Gaussdb
            | OpenGauss
            | Mysql
            | Oracle
            | Jdbc
            | OceanbaseOracle
            | Dameng
            | SqlServer
            | Kingbase
            | Highgo
    )
}

pub(crate) fn comparable_types(_: Nothing) -> Result<ComparableTypes, String> {
    let types = |mode: DatabaseCompareMode| {
        let entries = dbx_core::database_manifest::entries().iter().map(|entry| entry.db_type);
        entries.filter(|database_type| supports_compare_mode(database_type, mode)).collect()
    };
    Ok(ComparableTypes { schemas: types(DatabaseCompareMode::Schema), data: types(DatabaseCompareMode::Data) })
}

impl Session {
    pub(crate) fn compare_abilities(&self, pair: ComparePair) -> Result<CompareAbilities, String> {
        let source = self.database_type(&pair.source_connection_id)?;
        let target = self.database_type(&pair.target_connection_id)?;
        Ok(CompareAbilities { routines: compares_routines(source, target), transaction: has_transactions(target) })
    }

    pub(crate) fn compare_version(&self, target: Target) -> Result<Option<String>, String> {
        self.run(move |state| async move { compared_server_version(&state, &endpoint(target)).await })
    }

    /// The names to choose from: those of the tables, or of the procedures and functions with
    /// their arguments.
    pub(crate) fn comparable_names(&self, request: NamesRequest) -> Result<Vec<String>, String> {
        self.run(move |state| async move {
            let at = endpoint(request.target);
            let (id, database, schema) = (&at.connection_id, &at.database, &at.schema);
            if request.routines {
                let routines = list_functions_core(&state, id, database, schema).await?;
                return Ok(routines.iter().map(|routine| routine_name(&routine.name, &routine.arguments)).collect());
            }
            let tables = list_tables_core(&state, id, database, schema, None, None, None, None, None).await?;
            let tables = tables.into_iter().filter(|table| !table.table_type.to_uppercase().contains("VIEW"));
            Ok(tables.map(|table| table.name).collect())
        })
    }

    pub(crate) fn comparable_columns(&self, request: ColumnsRequest) -> Result<Vec<ComparableColumn>, String> {
        self.run(move |state| async move {
            let at = endpoint(request.target);
            let columns = get_columns_core(&state, &at.connection_id, &at.database, &at.schema, &request.table).await?;
            let column = |column: dbx_core::db::ColumnInfo| {
                let name = column.name.to_lowercase();
                let audit = name.contains("create") || name.contains("update");
                ComparableColumn { name: column.name, key: column.is_primary_key, audit }
            };
            Ok(columns.into_iter().map(column).collect())
        })
    }

    pub(crate) fn compare_schemas(self: &Session, request: SchemasRequest) -> Result<String, String> {
        let comparisons = Arc::clone(&self.comparisons);
        self.start(move |state, task| async move {
            let SchemasRequest { id, source, target, options } = request;
            let hear = {
                let task = Arc::clone(&task);
                move |progress| task.report(&SchemasNews::Progress(progress))
            };
            let compared = compare_schemas(&state, SchemaCompareRequest { source, target, options }, &hear);
            // It only reads, so it can stop anywhere.
            let comparison = tokio::select! {
                _ = task.cancellation.cancelled() => return Err("Comparison cancelled".into()),
                comparison = compared => comparison?,
            };
            task.tell(&SchemasNews::Found {
                objects: comparison.objects(),
                dependencies: comparison.dependencies(),
                version: comparison.target_version.as_deref(),
                deploys_routines: deploys_routines(comparison.target_type),
            });
            comparisons.keep(id, Comparison::Schemas(Arc::new(Mutex::new(comparison))));
            Ok(())
        })
    }

    /// Take objects into the script or leave them out. It returns all that are in it then.
    pub(crate) fn select_compared(&self, request: SelectRequest) -> Result<Vec<usize>, String> {
        let comparison = self.comparisons.schemas(&request.id)?;
        let mut comparison = locked(&comparison);
        comparison.select(&request.objects, request.selected)?;
        Ok(comparison.objects().iter().filter(|object| object.selected).map(|object| object.id).collect())
    }

    pub(crate) fn plan_schemas(&self, request: PlanRequest) -> Result<SchemaComparePlan, String> {
        let comparison = self.comparisons.schemas(&request.id)?;
        let comparison = locked(&comparison);
        match request.object {
            Some(object) => comparison.plan_object(object, &request.script),
            None => Ok(comparison.plan(request.routines, &request.script)),
        }
    }

    pub(crate) fn compared_definitions(&self, request: DefinitionsRequest) -> Result<ComparedDefinitions, String> {
        let comparison = self.comparisons.schemas(&request.id)?;
        // The lock is not held on the runtime: this is a thread of the application.
        let comparison = locked(&comparison);
        self.wait(comparison.definitions(&self.state, request.object))
    }

    pub(crate) fn destructive_script(&self, request: ScriptRequest) -> Result<Vec<DestructiveStatement>, String> {
        Ok(destructive_statements(&request.sql, self.database_type(&request.target.connection_id)?))
    }

    pub(crate) fn deploy_script(&self, request: ScriptRequest) -> Result<DeployOutcome, String> {
        self.run(move |state| async move {
            let (at, sql) = (endpoint(request.target), request.sql);
            let config = configured(&state, &at.connection_id).await?;
            if let Some(name) = connection_readonly_name(&state, &at.connection_id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            let schema = Some(at.schema.as_str()).filter(|schema| !schema.is_empty());
            // ClickHouse has no transactions, so its script runs like one that goes on.
            if request.continue_on_error || config.db_type == DatabaseType::ClickHouse {
                let options = QueryExecutionOptions {
                    continue_on_error: request.continue_on_error,
                    max_rows: Some(1),
                    ..Default::default()
                };
                let results = execute_multi_core_with_options_for_client(
                    &state,
                    &at.connection_id,
                    &at.database,
                    &sql,
                    schema,
                    None,
                    options,
                )
                .await?;
                let mut outcome = DeployOutcome {
                    status: "committed".into(),
                    executed: results.len(),
                    statements: results.len(),
                    ..Default::default()
                };
                for (index, result) in results.iter().enumerate() {
                    outcome.affected_rows += result.result.affected_rows;
                    if result.execution_error || result.error.is_some() {
                        outcome.failures.push(StatementFailure { index, error: statement_error(result) });
                    }
                }
                if !outcome.failures.is_empty() {
                    outcome.status = "completed_with_errors".into();
                }
                return Ok(outcome);
            }
            let confirmed = request.destructive_confirmed;
            let result =
                execute_schema_diff_deploy(&state, &at.connection_id, &at.database, &[sql], schema, confirmed).await;
            Ok(DeployOutcome {
                status: result.status,
                executed: result.executed_count,
                statements: result.statement_count,
                affected_rows: result.metadata["affected_rows"].as_u64().unwrap_or(0),
                error: result.error,
                failures: Vec::new(),
            })
        })
    }

    pub(crate) fn compare_data(&self, request: TablesRequest) -> Result<String, String> {
        let comparisons = Arc::clone(&self.comparisons);
        self.start(move |state, task| async move {
            let TablesRequest { id, request } = request;
            let hear = {
                let task = Arc::clone(&task);
                move |index, table: Option<&ComparedTable>| match table {
                    Some(table) => task.tell(&TablesNews::Found(table)),
                    None => task.report(&TablesNews::Next(index)),
                }
            };
            let tables = tokio::select! {
                _ = task.cancellation.cancelled() => return Err("Comparison cancelled".into()),
                tables = compare_tables(&state, &request, &hear) => tables?,
            };
            let plan = Mutex::new((0, plan_tables(&[], &[])));
            comparisons.keep(id, Comparison::Tables(Arc::new(Tables { target: request.target, tables, plan })));
            Ok(())
        })
    }

    pub(crate) fn compared_rows(&self, request: RowsRequest) -> Result<Vec<ComparedRow>, String> {
        let comparison = self.comparisons.tables(&request.id)?;
        let table = comparison.tables.get(request.table).ok_or("The comparison has no such table")?;
        Ok(table.rows(request.kind, request.from, request.count))
    }

    pub(crate) fn plan_data(&self, request: ChoicesRequest) -> Result<TablesPlan, String> {
        let comparison = self.comparisons.tables(&request.id)?;
        let plan = plan_tables(&comparison.tables, &request.choices);
        let mut kept = locked(&comparison.plan);
        *kept = (kept.0 + 1, plan);
        let plan = &kept.1;
        Ok(TablesPlan {
            number: kept.0,
            inserts: plan.insert_count,
            updates: plan.update_count,
            deletes: plan.delete_count,
            statements: plan.statement_count,
            sql: plan.sync_sql.clone(),
        })
    }

    pub(crate) fn sync_data(&self, request: SyncRequest) -> Result<String, String> {
        let comparison = self.comparisons.tables(&request.comparison)?;
        let statements = {
            let plan = locked(&comparison.plan);
            if plan.0 != request.number {
                return Err("The selection has changed since. Look at the script again.".into());
            }
            plan.1.sync_statements.clone()
        };
        self.start(move |state, task| async move {
            let target = &comparison.target;
            if let Some(name) = connection_readonly_name(&state, &target.connection_id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            let hear = {
                let task = Arc::clone(&task);
                move |done| task.report(&SyncNews::Done(done))
            };
            if request.transaction {
                let transaction = sync_tables_in_transaction(&state, target, &statements, &hear).await?;
                task.tell(&SyncNews::Waiting(transaction));
                return Ok(());
            }
            let failed = sync_tables(&state, target, &statements, &hear).await;
            if !failed.is_empty() {
                task.tell(&SyncNews::Failed(failed));
            }
            Ok(())
        })
    }

    pub(crate) fn finish_sync(&self, request: FinishRequest) -> Result<(), String> {
        self.run(move |state| async move {
            if request.commit {
                commit_manual_transaction(&state, &request.transaction).await?;
            } else {
                rollback_manual_transaction(&state, &request.transaction).await?;
            }
            Ok(())
        })
    }

    /// Write all rows that differ to a workbook with a sheet for each table.
    pub(crate) fn export_compared(&self, request: WorkbookRequest) -> Result<(), String> {
        let comparison = self.comparisons.tables(&request.id)?;
        let sheets: Vec<_> = comparison.tables.iter().filter_map(ComparedTable::sheet).collect();
        let workbook = build_xlsx_workbook_multi_with_font_family(&sheets, false, None, false, None)?;
        std::fs::write(request.path, workbook).map_err(|error| error.to_string())
    }

    pub(crate) fn forget_comparison(&self, request: ForgetRequest) -> Result<(), String> {
        locked(&self.comparisons.0).remove(&request.id);
        Ok(())
    }
}
