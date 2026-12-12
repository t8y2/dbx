use super::database_export::{database_export_query_options, DatabaseExportRequest};
use crate::connection::AppState;
use crate::models::connection::DatabaseType;
use crate::object_source_sql::{
    oracle_export_session_user, oracle_grant_catalog_access_denied, OracleExportGrantCatalog,
    ORACLE_EXPORT_SESSION_USER_SQL,
};
use crate::types::QueryResult;
use std::collections::BTreeSet;

struct GrantCatalog {
    sql: OracleExportGrantCatalog,
    complete: bool,
}

pub(super) struct OracleExportGrantReader<'a> {
    state: &'a AppState,
    request: &'a DatabaseExportRequest,
    options: crate::query::QueryExecutionOptions,
    objects: GrantCatalog,
    columns: Option<GrantCatalog>,
}

pub(super) struct ExportObjectGrants {
    pub statements: BTreeSet<String>,
    pub complete: bool,
}

impl<'a> OracleExportGrantReader<'a> {
    pub async fn open(
        state: &'a AppState,
        request: &'a DatabaseExportRequest,
        database_type: DatabaseType,
        client_session_id: &str,
        includes_relations: bool,
    ) -> Result<Self, String> {
        let options =
            database_export_query_options(state, &request.connection_id, client_session_id, Some(usize::MAX)).await;
        let login = grant_query(state, request, &options, ORACLE_EXPORT_SESSION_USER_SQL).await?;
        let owner_visible = oracle_export_session_user(&login.rows)? == request.schema;
        let objects = select_grant_catalog(state, request, &options, database_type, false, owner_visible).await?;
        let columns = if includes_relations {
            Some(select_grant_catalog(state, request, &options, database_type, true, owner_visible).await?)
        } else {
            None
        };
        Ok(Self { state, request, options, objects, columns })
    }

    pub async fn read(
        &self,
        name: &str,
        include_columns: bool,
        target_schema: &str,
    ) -> Result<ExportObjectGrants, String> {
        let mut complete = self.objects.complete;
        let mut statements = self.read_catalog(&self.objects, name, target_schema).await?;
        if include_columns {
            let columns = self.columns.as_ref().ok_or("Column grant catalog is unavailable")?;
            statements.extend(self.read_catalog(columns, name, target_schema).await?);
            complete &= columns.complete;
        }
        Ok(ExportObjectGrants { statements, complete })
    }

    async fn read_catalog(
        &self,
        catalog: &GrantCatalog,
        name: &str,
        target_schema: &str,
    ) -> Result<BTreeSet<String>, String> {
        let sql = catalog.sql.read_sql(&self.request.schema, name);
        let grants = grant_query(self.state, self.request, &self.options, &sql).await?;
        grants.rows.iter().map(|row| catalog.sql.grant_ddl(row, name, target_schema)).collect()
    }
}

async fn select_grant_catalog(
    state: &AppState,
    request: &DatabaseExportRequest,
    options: &crate::query::QueryExecutionOptions,
    database_type: DatabaseType,
    columns: bool,
    owner_visible: bool,
) -> Result<GrantCatalog, String> {
    let (privileged, visible) = OracleExportGrantCatalog::for_export(database_type, columns);
    match grant_query(state, request, options, &privileged.probe_sql()).await {
        Ok(_) => Ok(GrantCatalog { sql: privileged, complete: true }),
        Err(error) if oracle_grant_catalog_access_denied(&error) => {
            Ok(GrantCatalog { sql: visible, complete: owner_visible })
        }
        Err(error) => Err(error),
    }
}

async fn grant_query(
    state: &AppState,
    request: &DatabaseExportRequest,
    options: &crate::query::QueryExecutionOptions,
    sql: &str,
) -> Result<QueryResult, String> {
    let result = crate::query::execute_sql_statement_with_options(
        state,
        &request.connection_id,
        &request.database,
        sql,
        None,
        None,
        options.clone(),
    )
    .await?;
    if result.has_more || result.truncated {
        return Err("Object grant query returned an incomplete result".into());
    }
    Ok(result)
}
