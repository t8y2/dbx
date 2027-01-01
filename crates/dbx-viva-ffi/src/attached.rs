//! More database files in the connection of a SQLite or DuckDB file. The name and the
//! statement follow `createDatabaseSql.ts` of the web client. Also the copy of a SQLite file.

use dbx_core::connection::PoolKind;
use dbx_core::db_admin_sql::{
    DuckDbAttachDatabaseSqlOptions, SqliteAttachDatabaseSqlOptions, build_duckdb_attach_database_sql,
    build_sqlite_attach_database_sql,
};
use dbx_core::models::connection::{AttachedDatabaseConfig, DatabaseType};
use dbx_core::schema;
use dbx_core::sqlite_backup::{SqliteBackupOptions, backup_sqlite_database};
use serde::{Deserialize, Serialize};

use crate::connections::{ConnectionSummary, store};
use crate::session::Session;
use crate::settings::EDITOR_SETTINGS;

#[derive(Deserialize)]
pub(crate) struct AttachRequest {
    id: String,
    path: String,
}

/// A file as the connection is going to call it, and the statement for that.
#[derive(Serialize)]
pub(crate) struct Attachment {
    name: String,
    path: String,
    sql: String,
}

#[derive(Deserialize)]
pub(crate) struct AttachedRequest {
    id: String,
    name: String,
    path: String,
}

impl Session {
    pub(crate) fn plan_attachment(&self, request: AttachRequest) -> Result<Attachment, String> {
        let duckdb = self.connection(&request.id)?.db_type == DatabaseType::DuckDb;
        let AttachRequest { id, mut path } = request;
        self.run(move |state| async move {
            state.get_or_create_pool(&id, None).await?;
            let databases = schema::list_databases_core(&state, &id).await?;
            let mut taken: Vec<String> = databases.into_iter().map(|database| database.name).collect();
            if duckdb {
                let named = [".duckdb", ".db"].iter().any(|end| path.to_lowercase().ends_with(end));
                if !named {
                    path.push_str(".duckdb");
                }
                let name = free_name(name_of(&path, "duckdb_database"), &taken);
                let options = DuckDbAttachDatabaseSqlOptions { path: path.clone(), name: name.clone() };
                return Ok(Attachment { sql: build_duckdb_attach_database_sql(options), name, path });
            }
            taken.extend(["main".into(), "temp".into()]);
            let name = free_name(name_of(&path, "sqlite_database"), &taken);
            let options = SqliteAttachDatabaseSqlOptions { path: path.clone(), name: name.clone() };
            Ok(Attachment { sql: build_sqlite_attach_database_sql(options), name, path })
        })
    }

    /// Copy the SQLite file of a connection, also while it is written to.
    pub(crate) fn copy_sqlite_file(&self, request: AttachRequest) -> Result<(), String> {
        let source_path = self.connection(&request.id)?.host.trim().to_string();
        self.run(move |state| async move {
            let key = state.get_or_create_pool(&request.id, None).await?;
            let Some(PoolKind::Sqlite(pool)) = state.pool_handle(&key).await else {
                return Err("SQLite backup is only available for SQLite connections".into());
            };
            backup_sqlite_database(pool, SqliteBackupOptions { source_path, destination_path: request.path }).await
        })
    }

    /// Attach the file whenever the connection is opened, and show it in the tree.
    pub(crate) fn keep_attachment(&self, request: AttachedRequest) -> Result<ConnectionSummary, String> {
        self.run(move |state| async move {
            let _guard = EDITOR_SETTINGS.lock().await;
            let mut saved = state.storage.load_connections().await?;
            saved.retain(|config| config.id == request.id);
            let config = saved.first_mut().ok_or("Connection config not found")?;
            if let Some(visible) = &mut config.visible_databases
                && !visible.contains(&request.name)
            {
                visible.push(request.name.clone());
            }
            config.attached_databases.push(AttachedDatabaseConfig { name: request.name, path: request.path });
            store(&state, &saved).await?;
            Ok(ConnectionSummary::from(&saved[0]))
        })
    }
}

/// The name of a file without its ending, as a word.
fn name_of(path: &str, otherwise: &str) -> String {
    let file = path.rsplit(['/', '\\']).next().unwrap_or_default();
    let stem = file.rsplit_once('.').map_or(file, |(stem, _)| stem);
    let words: Vec<_> =
        stem.split(|c: char| !c.is_alphanumeric() && c != '_').filter(|word| !word.is_empty()).collect();
    let name = words.join("_").trim_matches('_').to_string();
    if name.is_empty() { otherwise.into() } else { name }
}

fn free_name(name: String, taken: &[String]) -> String {
    let free = |name: &str| !taken.iter().any(|other| other.to_lowercase() == name.to_lowercase());
    if free(&name) {
        return name;
    }
    (2..).map(|number| format!("{name}_{number}")).find(|name| free(name)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_gets_a_name_that_is_free() {
        for (path, name) in [
            ("/data/商店 shop-2.v1.db", "商店_shop_2_v1"),
            ("C:\\files\\a.sqlite", "a"),
            ("/data/--.db", "sqlite_database"),
            ("/data/_a__b_.db", "a__b"),
        ] {
            assert_eq!(name_of(path, "sqlite_database"), name);
        }
        let taken = ["main".into(), "A".into(), "a_2".into()];
        assert_eq!(free_name("a".into(), &taken), "a_3");
        assert_eq!(free_name("b".into(), &taken), "b");
    }
}
