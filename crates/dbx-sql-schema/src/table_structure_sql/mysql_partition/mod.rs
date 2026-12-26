//! Native MySQL/InnoDB partition plans. No raw SQL, object name override or
//! client-supplied original definition is accepted as an operation.
mod definition;
mod parse;
#[cfg(test)]
mod tests;
mod validate;
pub use validate::{TextCheck, TextColumn};

use super::{
    create_table::build_create_table_sql_impl, dialect::StructureDialect, util::quote_ident, CreateTableDialectOptions,
    MySqlPartitionMethod as Method, MysqlTableCharsetChange, TableStructureSqlOptions,
};
use crate::models::connection::DatabaseType;
use crate::types::mysql_partition::{PartitionCatalog, PartitionDependencies, PartitionLayout};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const CONTRACT: u8 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Strategy {
    pub method: Method,
    #[serde(default)]
    pub linear: bool,
    pub algorithm: Option<u8>,
    #[serde(default)]
    pub columns: Vec<String>,
    pub expression: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase", deny_unknown_fields)]
pub enum Atom {
    Integer(String),
    Text(String),
    Null,
    MaxValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Subpartition {
    pub name: String,
    #[serde(default)]
    pub comment: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Item {
    pub name: String,
    /// RANGE: one exclusive upper tuple. LIST: one or more tuples.
    #[serde(default)]
    pub values: Vec<Vec<Atom>>,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub children: Vec<Subpartition>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Definition {
    pub strategy: Strategy,
    pub subpartition: Option<Strategy>,
    pub subpartition_count: Option<u32>,
    /// HASH/KEY allow implicit names. RANGE/LIST get their count from items.
    pub count: Option<u32>,
    #[serde(default)]
    pub items: Vec<Item>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    Create { options: Box<TableStructureSqlOptions>, charset: Option<MysqlTableCharsetChange>, definition: Definition },
    Enable { definition: Definition },
    Repartition { definition: Definition },
    Remove,
    Add { items: Vec<Item> },
    Reorganize { sources: Vec<String>, items: Vec<Item> },
    Resize { count: u32 },
    Drop { name: String },
    Truncate { name: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Impact {
    Create,
    Local,
    Redistribute,
    Rebuild,
    DropDataAndDefinition,
    ClearData,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub sql: String,
    pub impact: Impact,
    pub before: Option<Definition>,
    pub after: Option<Definition>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    New,
    Ordinary,
    Partitioned,
    Unsupported,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Design {
    pub contract: u8,
    pub state: State,
    pub definition: Option<Definition>,
    pub layout: Option<PartitionLayout>,
    pub dependencies: PartitionDependencies,
    pub blocked_reason: Option<String>,
}

pub fn design(catalog: &PartitionCatalog) -> Design {
    let parsed = parse::existing(catalog);
    let (state, definition, blocked_reason) = match parsed {
        Ok(Some(def)) => (State::Partitioned, Some(def), None),
        Ok(None) if catalog.create_table.is_some() => (State::Ordinary, None, None),
        Ok(None) => (State::New, None, None),
        Err(reason) => (State::Unsupported, None, Some(reason)),
    };
    Design {
        contract: CONTRACT,
        state,
        definition,
        layout: catalog.layout.clone(),
        dependencies: catalog.dependencies.clone(),
        blocked_reason,
    }
}

fn id(name: &str) -> Result<String, String> {
    if name.trim().is_empty() || name.ends_with(' ') || name.chars().count() > 64 || name.contains('\0') {
        return Err("Invalid MySQL partition identifier".into());
    }
    Ok(quote_ident(StructureDialect::Mysql, name))
}

fn new_table(
    catalog: &PartitionCatalog,
    options: &TableStructureSqlOptions,
    charset: &Option<MysqlTableCharsetChange>,
    definition: &Definition,
) -> Result<String, String> {
    if options.database_type != Some(DatabaseType::Mysql)
        || options.is_gaussdb_m_mode
        || options.foreign_table
        || options
            .driver_profile
            .as_deref()
            .is_some_and(|p| !p.trim().is_empty() && !p.trim().eq_ignore_ascii_case("mysql"))
        || options.table_name != catalog.table
        || options.table_name.trim() != options.table_name
        || options.schema.as_deref().is_some_and(|s| !s.is_empty() && s != catalog.database)
        || !options.mysql_engine.as_deref().unwrap_or(&catalog.engine).eq_ignore_ascii_case("InnoDB")
        || options.triggers.iter().any(|t| !t.marked_for_drop)
        || options.primary_key_change.is_some()
        || options.oracle_foreign_key_changes.is_some()
        || options.oracle_constraint_changes.is_some()
        || options.transwarp_create.is_some()
    {
        return Err("Partitioned CREATE requires one native MySQL InnoDB table with no additional operations".into());
    }
    let deps = validate::new_dependencies(options)?;
    let clause = definition::render(catalog, &deps, definition)?;
    let dialect = CreateTableDialectOptions { mysql_table_charset: charset.clone(), ..Default::default() };
    let mut options = options.clone();
    parse::prepare_create(catalog, &mut options)?;
    let result = build_create_table_sql_impl(options, Some(clause), Some(&catalog.server_version), dialect).sql;
    if !result.warnings.is_empty() {
        return Err(result.warnings.join("\n"));
    }
    let [statement] = result.statements.as_slice() else {
        return Err("Partitioned CREATE must be a single statement".into());
    };
    // The shared editor also accepts column defaults, index and generated expressions.
    // Make sure the completed statement still targets this table and has our exact definition.
    parse::verify_create(catalog, statement, definition)?;
    Ok(statement.clone())
}

/// Structural plan only: preview and apply must also run `Plan::text_check`
/// with ranks from the same MySQL session before accepting a plan. The effective
/// database is selected by the caller on the same session as the eventual DDL.
pub fn plan(catalog: &PartitionCatalog, change: &Change) -> Result<Plan, String> {
    let table = id(&catalog.table)?;
    let before = parse::existing(catalog)?;
    if let Change::Create { options, charset, definition } = change {
        if catalog.create_table.is_some() {
            return Err("Table already exists".into());
        }
        return Ok(Plan {
            sql: new_table(catalog, options, charset, definition)?,
            impact: Impact::Create,
            before: None,
            after: Some(definition.clone()),
        });
    }
    if catalog.create_table.is_none() {
        return Err("The target table no longer exists".into());
    }
    let deps = &catalog.dependencies;
    let (clause, impact, after) = match change {
        Change::Enable { definition } | Change::Repartition { definition } => {
            let canonical = parse::canonical(definition)?;
            if before.is_some() != matches!(change, Change::Repartition { .. }) || before.as_ref() == Some(&canonical) {
                return Err("Partition state changed or the definition is unchanged".into());
            }
            (definition::render(catalog, deps, &canonical)?, Impact::Rebuild, Some(canonical))
        }
        Change::Remove if before.is_some() => ("REMOVE PARTITIONING".into(), Impact::Rebuild, None),
        _ => {
            let old = before.as_ref().ok_or("The target is not a partitioned table")?;
            let (clause, impact, next) = local_change(catalog, old, change)?;
            (clause, impact, Some(next))
        }
    };
    Ok(Plan { sql: format!("ALTER TABLE {table} {clause};"), impact, before, after })
}

fn local_change(
    catalog: &PartitionCatalog,
    old: &Definition,
    change: &Change,
) -> Result<(String, Impact, Definition), String> {
    let mut next = old.clone();
    let layout = catalog.layout.as_ref().ok_or("Missing MySQL partition layout")?;
    let named = |name: &str| layout.entries.iter().position(|e| e.parent.name == name).ok_or("Unknown MySQL partition");
    let strategy = &old.strategy;
    let (sql, impact) = match change {
        Change::Resize { count } if strategy.is_hash() => {
            let current = old.count.ok_or("Missing MySQL partition count")?;
            if *count == 0 || *count == current || *count > 8192 {
                return Err("Choose a different valid partition count".into());
            }
            let sql = if *count > current {
                format!("ADD PARTITION PARTITIONS {}", count - current)
            } else {
                format!("COALESCE PARTITION {}", current - count)
            };
            next.count = Some(*count);
            // The server assigns physical names on resize. Do not invent those names in the preview.
            next.items.clear();
            (sql, Impact::Redistribute)
        }
        Change::Truncate { name } => {
            if named(name).is_err() && !layout.entries.iter().flat_map(|e| &e.children).any(|c| c.name == *name) {
                return Err("Unknown MySQL partition or subpartition".into());
            }
            (format!("TRUNCATE PARTITION {}", id(name)?), Impact::ClearData)
        }
        Change::Drop { name } if !strategy.is_hash() => {
            if next.items.len() <= 1 {
                return Err("Cannot drop the last partition".into());
            }
            next.items.remove(named(name)?);
            (format!("DROP PARTITION {}", id(name)?), Impact::DropDataAndDefinition)
        }
        Change::Add { items } if !strategy.is_hash() && !items.is_empty() => {
            next.items.extend_from_slice(items);
            (format!("ADD PARTITION ({})", definition::items(catalog, strategy, items)?), Impact::Local)
        }
        Change::Reorganize { sources, items } if !strategy.is_hash() && !sources.is_empty() && !items.is_empty() => {
            let positions = sources.iter().map(|s| named(s)).collect::<Result<Vec<_>, _>>()?;
            let selected: HashSet<_> = positions.iter().copied().collect();
            if selected.len() != sources.len()
                || !positions.windows(2).all(|w| w[0] < w[1] && (!strategy.is_range() || w[0] + 1 == w[1]))
            {
                return Err("Select distinct partitions in order; RANGE partitions must be adjacent".into());
            }
            let original = positions.iter().map(|&i| &old.items[i]).collect::<Vec<_>>();
            if strategy.is_range() {
                if original.last().map(|p| &p.values) != items.last().map(|p| &p.values) {
                    return Err("Keep the outer RANGE boundary when reorganizing partitions".into());
                }
            } else {
                let values = original.iter().flat_map(|p| &p.values).collect::<HashSet<_>>();
                if values != items.iter().flat_map(|p| &p.values).collect() {
                    return Err("Keep the complete LIST value set when reorganizing partitions".into());
                }
            }
            next.items =
                old.items.iter().enumerate().filter(|(i, _)| !selected.contains(i)).map(|(_, v)| v.clone()).collect();
            next.items.splice(positions[0]..positions[0], items.iter().cloned());
            if &next == old {
                return Err("No partition changes".into());
            }
            let names = sources.iter().map(|s| id(s)).collect::<Result<Vec<_>, _>>()?.join(", ");
            (
                format!("REORGANIZE PARTITION {names} INTO ({})", definition::items(catalog, strategy, items)?),
                Impact::Redistribute,
            )
        }
        _ => return Err("This operation is not valid for the current MySQL partition strategy".into()),
    };
    validate::definition(&next, &catalog.dependencies)?;
    Ok((sql, impact, next))
}
