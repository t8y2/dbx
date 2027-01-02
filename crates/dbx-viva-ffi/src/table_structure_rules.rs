//! What the web client's table editor knows about the databases that have no rules of their
//! own in `table_structure.rs`. js/build-structure.mjs writes the file from the web client's
//! code, and the app reads the same one.

use std::{collections::HashMap, sync::LazyLock};

use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::table_structure_sql::StarRocksAlterOptions;
use serde::Deserialize;

use crate::hosted::Hosted;
use crate::tree::database_type;

const SOURCE: &str = include_str!("../../../apps/desktop-viva/structure_rules.json");
const STARROCKS: &str = include_str!("../js/starrocks.js");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Rules {
    pub(crate) indexes: bool,
    pub(crate) foreign_keys: bool,
    /// Each type with the length it starts with, or none when it takes no length.
    pub(crate) types: Vec<(String, Option<String>)>,
}

#[derive(Deserialize)]
struct Written {
    databases: HashMap<String, Rules>,
}

/// The type whose table rules a connection follows: Doris and StarRocks are saved as MySQL.
pub(crate) fn followed(config: &ConnectionConfig) -> DatabaseType {
    serde_json::from_value(database_type(config).into()).unwrap_or(config.db_type)
}

pub(crate) fn of(database_type: DatabaseType) -> Option<&'static Rules> {
    static WRITTEN: LazyLock<Written> =
        LazyLock::new(|| serde_json::from_str(SOURCE).expect("the file is written by build-structure.mjs"));
    WRITTEN.databases.get(database_type.as_str())
}

/// What the planner has to know of a StarRocks table, read from its DDL by the web client's
/// code. Without it no column can be added.
pub(crate) fn starrocks_table(ddl: &str, server_version: &str) -> Result<StarRocksAlterOptions, String> {
    let script = Hosted::load(STARROCKS, "starrocks", 1 << 20)?;
    let read: String = script.call("alterOptions", (ddl, server_version))?;
    serde_json::from_str(&read).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::*;

    #[test]
    fn the_rules_are_made_from_the_sources_as_they_are() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let written: serde_json::Value = serde_json::from_str(SOURCE).unwrap();
        let mut found = Sha256::new();
        for file in written["sources"].as_array().unwrap() {
            found.update(std::fs::read(root.join(file.as_str().unwrap())).unwrap_or_default());
        }
        assert_eq!(
            written["sha256"].as_str().unwrap(),
            format!("{:x}", found.finalize()),
            "The web client's code has changed: run crates/dbx-viva-ffi/js/build-structure.mjs"
        );
    }

    #[test]
    fn a_profile_of_mysql_follows_the_rules_of_its_own() {
        let config = |db_type: &str, profile: &str| -> ConnectionConfig {
            serde_json::from_value(serde_json::json!({
                "id": "1", "name": "", "db_type": db_type, "driver_profile": profile,
                "host": "", "port": 9030, "username": "", "password": ""
            }))
            .unwrap()
        };
        assert_eq!(followed(&config("mysql", "starrocks")), DatabaseType::StarRocks);
        assert_eq!(followed(&config("mysql", "selectdb")), DatabaseType::Doris);
        assert_eq!(followed(&config("mysql", "tidb")), DatabaseType::Mysql);
    }

    #[test]
    fn the_model_of_a_starrocks_table_is_read_from_its_ddl() {
        let ddl = "CREATE TABLE `items` (`id` bigint NOT NULL, `tags` array<varchar(10)>) ENGINE=OLAP \
                   PRIMARY KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 1";
        let table = starrocks_table(ddl, "3.3.0").unwrap();
        let table = serde_json::to_value(table).unwrap_or_default();
        assert_eq!(table["model"], "primary");
        assert_eq!(table["columnNames"], serde_json::json!(["id", "tags"]));
    }

    #[test]
    fn rules_are_there_for_what_the_web_client_lets_be_changed() {
        for database_type in [DatabaseType::OpenGauss, DatabaseType::Doris, DatabaseType::H2, DatabaseType::Firebird] {
            assert!(of(database_type).is_some(), "{}", database_type.as_str());
        }
        assert!(of(DatabaseType::Trino).is_none());
    }
}
