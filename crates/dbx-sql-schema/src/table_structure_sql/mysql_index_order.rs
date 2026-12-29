use super::dialect::StructureDialect;
use super::indexes::{has_existing_index_change_for_database, normalized_index_type};
use super::types::{IndexInfo, MysqlIndexDirection, MysqlOrderContext, TableStructureSqlOptions};
use super::util::quote_ident;
use crate::models::connection::DatabaseType;
use std::collections::HashSet;

impl MysqlIndexDirection {
    pub(super) fn keyword(self) -> &'static str {
        match self {
            Self::Asc => "ASC",
            Self::Desc => "DESC",
        }
    }
}

impl MysqlOrderContext {
    fn supported(&self) -> bool {
        let mut parts = self.version.split('.');
        let is_mysql_8 = parts.next() == Some("8")
            && parts.next().is_some_and(|part| part.parse::<u16>().is_ok())
            && parts.next().is_some_and(|part| part.split('-').next().is_some_and(|v| v.parse::<u16>().is_ok()));
        let identity =
            format!("{} {}", self.version, self.server_comment.as_deref().unwrap_or_default()).to_ascii_lowercase();
        is_mysql_8
            && self.engine.eq_ignore_ascii_case("innodb")
            && !["mariadb", "tidb", "oceanbase", "doris", "starrocks", "gauss", "polardb", "vitess", "percona"]
                .iter()
                .any(|other| identity.contains(other))
    }
}

fn original_directions(original: &IndexInfo) -> Option<Vec<MysqlIndexDirection>> {
    if !original.key_metadata_complete
        || original.visibility.as_deref() != Some("VISIBLE")
        || original.is_primary
        || !original.index_type.as_deref().is_some_and(|kind| kind.eq_ignore_ascii_case("BTREE"))
        || original.key_is_expression.len() != original.columns.len()
        || original.key_is_expression.iter().any(|expression| *expression)
        || original.key_directions.len() != original.columns.len()
        || !plain_keys(&original.columns)
    {
        return None;
    }
    original
        .key_directions
        .iter()
        .map(|d| match d.as_str() {
            "ASC" => Some(MysqlIndexDirection::Asc),
            "DESC" => Some(MysqlIndexDirection::Desc),
            _ => None,
        })
        .collect()
}

fn plain_keys(columns: &[String]) -> bool {
    let mut seen = HashSet::new();
    !columns.is_empty() && columns.iter().all(|key| !key.trim().is_empty() && seen.insert(key.to_ascii_lowercase()))
}

/// Resolve the replacement before column DDL (including AUTO_INCREMENT coverage)
/// or any destructive index DDL can be emitted. Legacy, unordered requests keep
/// their old path; a known descending definition must never fall back to it.
pub(super) fn prepare_mysql_index_order(
    options: &mut TableStructureSqlOptions,
    creating: bool,
) -> Result<Option<u8>, String> {
    let native = options.database_type == Some(DatabaseType::Mysql)
        && !options.is_gaussdb_m_mode
        && options
            .driver_profile
            .as_deref()
            .is_none_or(|s| s.trim().is_empty() || s.trim().eq_ignore_ascii_case("mysql"));
    let prefixes_supported = native
        || (options.database_type == Some(DatabaseType::Mysql)
            && !options.is_gaussdb_m_mode
            && options.driver_profile.as_deref().is_some_and(|s| s.trim().eq_ignore_ascii_case("polardb")));
    let mut uses_prefixes = false;
    let mut context = None;
    for index in &mut options.indexes {
        if index.marked_for_drop
            || (!creating
                && index.original.is_some()
                && !has_existing_index_change_for_database(index, options.database_type))
        {
            continue;
        }
        let has_prefix = index.original.as_ref().is_some_and(|o| o.key_prefix_lengths.iter().any(Option::is_some));
        if index.key_prefix_lengths.is_some() || has_prefix {
            // Never rebuild an existing prefix as a full column unless the
            // client explicitly supplied a replacement for every key.
            if !prefixes_supported
                || index.is_primary
                || !matches!(normalized_index_type(index).as_str(), "" | "BTREE")
                || index.name.trim().is_empty()
                || !plain_keys(&index.columns)
                || index.key_prefix_lengths.as_ref().is_none_or(|lengths| {
                    lengths.len() != index.columns.len() || lengths.iter().flatten().any(|n| !(1..=3072).contains(n))
                })
                || index.original.as_ref().is_some_and(|o| {
                    original_directions(o).is_none()
                        || o.key_prefix_lengths.len() != o.columns.len()
                        || (!native && o.key_directions.iter().any(|d| d == "DESC"))
                })
            {
                return Err(format!("Cannot safely apply key prefix lengths for MySQL index \"{}\".", index.name));
            }
            uses_prefixes = true;
        }
        let known_desc =
            native && index.original.as_ref().is_some_and(|o| o.key_directions.iter().any(|d| d == "DESC"));
        if index.key_directions.is_none() && index.mysql_order_context.is_none() && !known_desc {
            continue;
        }
        let unsupported = || {
            format!(
                "Index \"{}\" requires a native MySQL 8 InnoDB secondary BTREE index with known key order.",
                index.name
            )
        };
        let current = index.mysql_order_context.as_ref().ok_or_else(unsupported)?;
        if !native
            || !current.supported()
            || context.is_some_and(|previous| previous != current)
            || options.mysql_engine.as_ref().is_some_and(|engine| !creating || !engine.eq_ignore_ascii_case("InnoDB"))
            || index.is_primary
            || !matches!(normalized_index_type(index).as_str(), "" | "BTREE")
            || index.name.trim().is_empty()
            || index.name.trim() != index.name
            || !plain_keys(&index.columns)
        {
            return Err(unsupported());
        }
        context = Some(current);
        if let Some(original) = &index.original {
            let directions = original_directions(original).ok_or_else(|| format!(
                "Cannot safely rebuild index \"{}\". Refresh metadata and check its key order, visibility, expressions and prefixes.", original.name
            ))?;
            if index.key_directions.is_none() && index.columns == original.columns {
                index.key_directions = Some(directions);
            }
        }
        if index.key_directions.as_ref().is_none_or(|d| d.len() != index.columns.len()) {
            return Err(format!("Index \"{}\" needs one direction per key column.", index.name));
        }
    }
    Ok(if uses_prefixes { Some(2) } else { context.map(|_| 1) })
}

/// Only called for validated plain keys. Never interpret an identifier as SQL.
pub(super) fn ordered_mysql_key_sql(
    column: &str,
    prefix: Option<u32>,
    direction: Option<MysqlIndexDirection>,
) -> String {
    let mut key = quote_ident(StructureDialect::Mysql, column);
    if let Some(length) = prefix {
        key.push_str(&format!("({length})"));
    }
    if direction == Some(MysqlIndexDirection::Desc) {
        key.push_str(" DESC");
    }
    key
}
