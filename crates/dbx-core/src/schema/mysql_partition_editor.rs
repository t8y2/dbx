//! Snapshot and preview boundary for native MySQL table partition editing.
//! Neither transport may supply the schema, dependencies, or executable SQL.
use super::{
    connection_config, is_native_mysql_browser_config, is_shardingsphere_proxy_config, mysql_browser_explicit_budget,
    AppState, ConnectionConfig, MysqlMode, PoolKind,
};
use crate::connection::connection_configs_pool_equivalent;
use crate::db::mysql;
use crate::table_structure_sql::mysql_partition::{self as ddl, Change, Design, Plan, CONTRACT};
use crate::types::mysql_partition::PartitionCatalog;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

mod apply;
pub(crate) use apply::PreviewTickets;
pub use apply::{apply, Confirmation, Outcome, Preview};

/// A single effective catalog. In particular, a schema alias cannot override
/// the database that was checked by the Web route or shown at confirmation.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pub connection_id: String,
    pub database: String,
    pub table: String,
    pub creating: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub target: Target,
    pub revision: String,
    pub read_only: bool,
    #[serde(flatten)]
    pub design: Design,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub contract: u8,
    pub target: Target,
    pub revision: String,
    pub change: Change,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Prepared {
    pub production: bool,
    pub contract: u8,
    pub target: Target,
    pub plan_revision: String,
    #[serde(flatten)]
    pub plan: Plan,
}

fn digest(value: &impl Serialize) -> Result<String, String> {
    let bytes = serde_json::to_vec(value).map_err(|e| format!("Cannot encode MySQL partition plan: {e}"))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn native(config: &ConnectionConfig) -> Result<(), String> {
    if !is_native_mysql_browser_config(config)
        || is_shardingsphere_proxy_config(config)
        || config.plugin_id.is_some()
        || mysql::data_charset_for_config(config)?.is_some()
    {
        return Err("Partition editing requires native MySQL without a proxy or legacy text codec".into());
    }
    Ok(())
}

async fn load<T>(
    state: &AppState,
    target: &Target,
    operation: impl AsyncFnOnce(&mut mysql_async::Conn, &ConnectionConfig, &PartitionCatalog, u64) -> Result<T, String>,
) -> Result<T, String> {
    if [&target.connection_id, &target.database, &target.table].iter().any(|s| s.trim().is_empty() || s.contains('\0'))
    {
        return Err("MySQL partition editing requires a connection, database and table".into());
    }
    let lifecycle = state.connection_lifecycle_snapshot(&target.connection_id);
    let config = connection_config(state, &target.connection_id).await.ok_or("MySQL connection not found")?;
    native(&config)?;
    let key =
        state.get_or_create_metadata_pool_for_session(&target.connection_id, Some(&target.database), None).await?;
    let Some(PoolKind::Mysql(pool, MysqlMode::Normal | MysqlMode::Bare)) = state.pool_handle(&key).await else {
        return Err("MySQL partition metadata requires a native MySQL pool".into());
    };
    let result = mysql::partition_catalog::with_metadata(&pool, mysql_browser_explicit_budget(&config), async |conn| {
        let catalog =
            mysql::partition_catalog::read_on_conn(conn, &target.database, &target.table, target.creating).await?;
        operation(conn, &config, &catalog, lifecycle.generation()).await
    })
    .await?;
    let current = connection_config(state, &target.connection_id).await.ok_or("MySQL connection closed")?;
    if !state.connection_lifecycle_is_current(&target.connection_id, &lifecycle)
        || !connection_configs_pool_equivalent(&config, &current)
        || config.read_only != current.read_only
        || config.is_production != current.is_production
        || config.production_databases != current.production_databases
    {
        return Err("Connection changed while reading MySQL partitions; refresh the editor".into());
    }
    native(&current)?;
    Ok(result)
}

fn revision(
    target: &Target,
    config: &ConnectionConfig,
    catalog: &PartitionCatalog,
    generation: u64,
) -> Result<String, String> {
    native(config)?;
    if target.connection_id != config.id
        || target.table != catalog.table
        || target.database != catalog.database
        || target.creating != catalog.create_table.is_none()
    {
        return Err("MySQL partition target mismatch".into());
    }
    // Include the resolved names (also for implicitly named HASH/KEY partitions),
    // never optimizer estimates or the live AUTO_INCREMENT counter.
    let mut layout = catalog.layout.clone();
    if let Some(layout) = &mut layout {
        for item in &mut layout.entries {
            item.parent.estimated_rows = None;
            for child in &mut item.children {
                child.estimated_rows = None;
            }
        }
    }
    digest(&(
        CONTRACT,
        target,
        (generation, &config.host, config.port, &config.username, config.read_only),
        (config.is_production, &config.production_databases),
        (&catalog.server_uuid, &catalog.server_version, &catalog.server_comment),
        (&catalog.sql_mode, &catalog.character_set, &catalog.collation, &catalog.time_zone),
        &catalog.engine,
        &catalog.create_table,
        &catalog.dependencies,
        layout,
    ))
}

pub async fn get_design(state: &AppState, target: Target) -> Result<Snapshot, String> {
    load(state, &target, async |_, config, catalog, generation| {
        Ok(Snapshot {
            revision: revision(&target, config, catalog, generation)?,
            target: target.clone(),
            read_only: config.read_only,
            design: ddl::design(catalog),
        })
    })
    .await
}

fn build_preview(
    config: &ConnectionConfig,
    catalog: &PartitionCatalog,
    generation: u64,
    draft: &Draft,
) -> Result<Prepared, String> {
    if draft.contract != CONTRACT {
        return Err("Incompatible MySQL partition editor version".into());
    }
    if draft.target.creating != matches!(draft.change, Change::Create { .. }) {
        return Err("Unexpected MySQL partition operation for this table".into());
    }
    if config.read_only {
        return Err("MySQL connection is read-only".into());
    }
    if revision(&draft.target, config, catalog, generation)? != draft.revision {
        return Err("MySQL table or connection changed; refresh before editing partitions".into());
    }
    let plan = ddl::plan(catalog, &draft.change)?;
    let plan_revision = digest(&(draft, &plan))?;
    let production = crate::production_safety::is_production_database(config, &draft.target.database);
    Ok(Prepared { production, contract: CONTRACT, target: draft.target.clone(), plan_revision, plan })
}

async fn checked_preview(
    conn: &mut mysql_async::Conn,
    config: &ConnectionConfig,
    catalog: &PartitionCatalog,
    generation: u64,
    draft: &Draft,
) -> Result<Prepared, String> {
    let mut prepared = build_preview(config, catalog, generation, draft)?;
    if let Some(check) = prepared.plan.text_check(catalog, &draft.change)? {
        let mut names = Vec::new();
        let mut ranks = Vec::new();
        for col in check.columns() {
            let (name, order) = mysql::partition_catalog::text_ranks(
                conn,
                &catalog.database,
                col.charset.as_deref(),
                col.collation.as_deref(),
                &col.values,
            )
            .await?;
            names.push(name);
            ranks.push(order);
        }
        check.validate(&ranks)?;
        // CREATE can inherit a different default between preview and apply.
        prepared.plan_revision = digest(&(&prepared.plan_revision, names, ranks))?;
    }
    Ok(prepared)
}

pub async fn preview(state: &AppState, draft: &Draft) -> Result<Preview, String> {
    let plan = load(state, &draft.target, async |conn, config, catalog, generation| {
        checked_preview(conn, config, catalog, generation, draft).await
    })
    .await?;
    state.partition_previews.issue(plan, draft).await
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_connection_config;
    use super::*;
    use crate::models::connection::DatabaseType;
    use crate::types::mysql_partition::{
        PartitionColumn, PartitionDependencies, PartitionEntry, PartitionLayout, PartitionLeaf,
    };

    pub(super) fn sample() -> (ConnectionConfig, PartitionCatalog, Draft) {
        let config = test_connection_config(DatabaseType::Mysql);
        let target = Target {
            connection_id: config.id.clone(),
            database: "demo".into(),
            table: "orders".into(),
            creating: false,
        };
        let catalog = PartitionCatalog {
            database: target.database.clone(),
            table: target.table.clone(),
            server_uuid: "fixture".into(),
            server_version: "8.0.27".into(),
            server_comment: "MySQL Community Server - GPL".into(),
            time_zone: "+00:00".into(),
            sql_mode: "STRICT_TRANS_TABLES".into(),
            character_set: "utf8mb4".into(),
            collation: "utf8mb4_bin".into(),
            engine: "InnoDB".into(),
            create_table: Some(
                "CREATE TABLE `orders` (`id` int) ENGINE=InnoDB /*!50100 PARTITION BY HASH (`id`) PARTITIONS 2 */"
                    .into(),
            ),
            dependencies: PartitionDependencies {
                columns: vec![PartitionColumn {
                    name: "id".into(),
                    data_type: "int".into(),
                    nullable: false,
                    collation: None,
                }],
                ..Default::default()
            },
            layout: Some(PartitionLayout {
                method: "HASH".into(),
                expression: Some("`id`".into()),
                submethod: None,
                subexpression: None,
                entries: (0..2)
                    .map(|i| PartitionEntry {
                        parent: PartitionLeaf {
                            name: format!("p{i}"),
                            position: i + 1,
                            comment: String::new(),
                            estimated_rows: Some("1".into()),
                        },
                        description: None,
                        children: vec![],
                    })
                    .collect(),
            }),
        };
        let draft = Draft {
            contract: CONTRACT,
            revision: revision(&target, &config, &catalog, 1).unwrap(),
            target,
            change: Change::Resize { count: 4 },
        };
        (config, catalog, draft)
    }

    #[test]
    fn mysql_partition_revision_binds_the_target_and_definition_not_row_estimates() {
        let (config, mut catalog, mut draft) = sample();
        let expected = build_preview(&config, &catalog, 1, &draft).unwrap().plan_revision;
        assert!(build_preview(&config, &catalog, 2, &draft).unwrap_err().contains("changed"));
        catalog.layout.as_mut().unwrap().entries[0].parent.estimated_rows = None;
        assert_eq!(build_preview(&config, &catalog, 1, &draft).unwrap().plan_revision, expected);
        draft.change = Change::Truncate { name: "p0".into() };
        assert_ne!(build_preview(&config, &catalog, 1, &draft).unwrap().plan_revision, expected);
        draft.target.database = "other".into();
        assert!(build_preview(&config, &catalog, 1, &draft).is_err());
        draft.target.database = "demo".into();
        catalog.sql_mode = "NO_BACKSLASH_ESCAPES".into();
        assert!(build_preview(&config, &catalog, 1, &draft).is_err());
        catalog.sql_mode = "STRICT_TRANS_TABLES".into();
        catalog.layout.as_mut().unwrap().entries[0].parent.name = "renamed".into();
        assert!(build_preview(&config, &catalog, 1, &draft).unwrap_err().contains("changed"));
    }

    #[test]
    fn mysql_partition_cannot_authorize_old_clients_proxies_or_read_only_connections() {
        let (mut config, catalog, mut draft) = sample();
        draft.contract = 0;
        assert!(build_preview(&config, &catalog, 1, &draft).is_err());
        draft.contract = CONTRACT;
        config.read_only = true;
        assert!(build_preview(&config, &catalog, 1, &draft).is_err());
        config.read_only = false;
        config.production_databases.push(draft.target.database.clone());
        assert!(build_preview(&config, &catalog, 1, &draft).unwrap_err().contains("changed"));
        config.production_databases.clear();
        for profile in ["tdsql", "tidb", "doris", "oceanbase-mysql"] {
            config.driver_profile = Some(profile.into());
            assert!(native(&config).is_err());
        }
        assert!(native(&test_connection_config(DatabaseType::Jdbc)).is_err());
    }

    #[test]
    fn mysql_partition_transport_does_not_accept_raw_sql_or_leak_the_ddl() {
        let (config, catalog, draft) = sample();
        let preview = serde_json::to_value(build_preview(&config, &catalog, 1, &draft).unwrap()).unwrap();
        assert_eq!(preview["sql"], "ALTER TABLE `orders` ADD PARTITION PARTITIONS 2;");
        assert!(preview["planRevision"].is_string());
        assert!(!preview.to_string().contains("CREATE TABLE"));
        let mut data = serde_json::to_value(&draft).unwrap();
        assert!(serde_json::from_value::<Draft>(data.clone()).is_ok());
        data["change"]["sql"] = "not a draft".into();
        assert!(serde_json::from_value::<Draft>(data).is_err());
    }
}
