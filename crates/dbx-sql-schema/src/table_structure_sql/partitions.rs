use super::create_table::build_create_table_sql_with_partition_clause;
use super::dialect::{capabilities_for, StructureDialect};
use super::types::{
    MySqlPartitionMethod, TablePartitionBoundDraft, TablePartitionDefinition, TablePartitionOperation,
    TablePartitionOperationKind, TablePartitionSqlOptions, TableStructureSqlOptions, TableStructureSqlResult,
};
use super::util::{quote_ident, quote_ident_with};
use crate::models::connection::DatabaseType;
use crate::types::PgPartitionKind;

/// Engines whose PostgreSQL-style declarative-partition DDL has been verified.
/// Only PostgreSQL and KingbaseES expose the same `pg_partitioned_table` catalog
/// and `CREATE TABLE ... PARTITION OF` / `ATTACH` / `DETACH` syntax.
fn supports_pg_partition_ddl(database_type: Option<DatabaseType>) -> bool {
    matches!(database_type, Some(DatabaseType::Postgres | DatabaseType::Kingbase))
}

/// Engines whose MySQL-compatible `PARTITION BY` and `ALTER TABLE ... PARTITION`
/// DDL has been verified.
fn supports_mysql_family_partition_ddl(database_type: Option<DatabaseType>) -> bool {
    matches!(database_type, Some(DatabaseType::Goldendb))
}

/// Builds `CREATE TABLE ... PARTITION BY ...` for a table being created.
///
/// Kept separate from `build_create_table_sql` so the widely-used plain builder
/// keeps its signature; shares its implementation through
/// `build_create_table_sql_with_partition_clause`.
pub fn build_create_partitioned_table_sql(
    options: TableStructureSqlOptions,
    definition: TablePartitionDefinition,
) -> TableStructureSqlResult {
    let dialect = capabilities_for(options.database_type, options.driver_profile.as_deref()).dialect;
    if dialect == StructureDialect::Postgres && supports_pg_partition_ddl(options.database_type) {
        let mut warnings = Vec::new();
        let Some(clause) = format_pg_partition_clause(&definition, options.identifier_quote.as_deref(), &mut warnings)
        else {
            return TableStructureSqlResult { statements: Vec::new(), warnings };
        };
        return build_create_table_sql_with_partition_clause(options, Some(clause));
    }
    if dialect == StructureDialect::Mysql && supports_mysql_family_partition_ddl(options.database_type) {
        let mut warnings = Vec::new();
        let Some(clause) = format_mysql_partition_clause(&definition, &mut warnings) else {
            return TableStructureSqlResult { statements: Vec::new(), warnings };
        };
        return build_create_table_sql_with_partition_clause(options, Some(clause));
    }
    TableStructureSqlResult {
        statements: Vec::new(),
        warnings: vec!["Partitioning is not supported for this database engine.".to_string()],
    }
}

/// Renders the `PARTITION BY` clause for PostgreSQL / Kingbase.
fn format_pg_partition_clause(
    definition: &TablePartitionDefinition,
    identifier_quote: Option<&str>,
    warnings: &mut Vec<String>,
) -> Option<String> {
    let keyword = match definition.kind {
        PgPartitionKind::Range => "RANGE",
        PgPartitionKind::List => "LIST",
        PgPartitionKind::Hash => "HASH",
    };
    let expression = definition.expression.trim();
    let key = if !expression.is_empty() {
        expression.to_string()
    } else {
        let columns = definition
            .columns
            .iter()
            .map(|column| column.trim())
            .filter(|column| !column.is_empty())
            .collect::<Vec<_>>();
        if columns.is_empty() {
            warnings.push("A partition key needs at least one column or an expression.".to_string());
            return None;
        }
        columns
            .iter()
            .map(|column| quote_ident_with(StructureDialect::Postgres, column, identifier_quote))
            .collect::<Vec<_>>()
            .join(", ")
    };
    Some(format!("PARTITION BY {keyword} ({key})"))
}

fn resolve_mysql_partition_method(definition: &TablePartitionDefinition) -> MySqlPartitionMethod {
    if let Some(method) = definition.mysql_method {
        return method;
    }
    match definition.kind {
        PgPartitionKind::Hash => MySqlPartitionMethod::Hash,
        PgPartitionKind::Range => MySqlPartitionMethod::Range,
        PgPartitionKind::List => MySqlPartitionMethod::List,
    }
}

/// Renders a MySQL/GoldenDB `PARTITION BY ...` clause, including `PARTITIONS N`
/// for `HASH`/`KEY` or inline `(PARTITION ...)` definitions for `RANGE`/`LIST`.
fn format_mysql_partition_clause(definition: &TablePartitionDefinition, warnings: &mut Vec<String>) -> Option<String> {
    let method = resolve_mysql_partition_method(definition);
    let keyword = match method {
        MySqlPartitionMethod::Hash => "HASH",
        MySqlPartitionMethod::Key => "KEY",
        MySqlPartitionMethod::Range => "RANGE",
        MySqlPartitionMethod::RangeColumns => "RANGE COLUMNS",
        MySqlPartitionMethod::List => "LIST",
        MySqlPartitionMethod::ListColumns => "LIST COLUMNS",
    };

    let columns_only = matches!(
        method,
        MySqlPartitionMethod::Key | MySqlPartitionMethod::RangeColumns | MySqlPartitionMethod::ListColumns
    );
    let expression = definition.expression.trim();
    let columns =
        definition.columns.iter().map(|column| column.trim()).filter(|column| !column.is_empty()).collect::<Vec<_>>();

    let key = if !columns_only && !expression.is_empty() {
        expression.to_string()
    } else if !columns.is_empty() {
        columns.iter().map(|column| quote_ident(StructureDialect::Mysql, column)).collect::<Vec<_>>().join(", ")
    } else if method == MySqlPartitionMethod::Key {
        // MySQL/GoldenDB allows `PARTITION BY KEY ()` to use the table's primary key.
        String::new()
    } else {
        warnings.push("A partition key needs at least one column or an expression.".to_string());
        return None;
    };

    match method {
        MySqlPartitionMethod::Hash | MySqlPartitionMethod::Key => {
            let count = definition.partition_count.unwrap_or(0);
            if count == 0 {
                warnings.push("A HASH/KEY partition definition requires a partition count >= 1.".to_string());
                return None;
            }
            Some(format!("PARTITION BY {keyword} ({key}) PARTITIONS {count}"))
        }
        MySqlPartitionMethod::Range
        | MySqlPartitionMethod::RangeColumns
        | MySqlPartitionMethod::List
        | MySqlPartitionMethod::ListColumns => {
            if definition.initial_partitions.is_empty() {
                warnings.push("A RANGE/LIST partition definition requires at least one initial partition.".to_string());
                return None;
            }
            let is_range = matches!(method, MySqlPartitionMethod::Range | MySqlPartitionMethod::RangeColumns);
            let mut items = Vec::with_capacity(definition.initial_partitions.len());
            for item in &definition.initial_partitions {
                let name = item.name.trim();
                let bound = item.bound_expression.trim();
                if name.is_empty() {
                    warnings.push("Each initial partition requires a partition name.".to_string());
                    return None;
                }
                if bound.is_empty() {
                    warnings.push(format!("Partition `{name}` requires a bound expression."));
                    return None;
                }
                let quoted_name = quote_ident(StructureDialect::Mysql, name);
                let clause = if is_range { format_mysql_less_than(bound) } else { format!("VALUES IN ({bound})") };
                items.push(format!("  PARTITION {quoted_name} {clause}"));
            }
            Some(format!("PARTITION BY {keyword} ({key}) (\n{}\n)", items.join(",\n")))
        }
    }
}

fn format_mysql_less_than(bound: &str) -> String {
    let trimmed = bound.trim();
    if trimmed.eq_ignore_ascii_case("MAXVALUE") {
        "VALUES LESS THAN MAXVALUE".to_string()
    } else {
        format!("VALUES LESS THAN ({trimmed})")
    }
}

/// Builds the DDL for explicit partition maintenance operations.
///
/// Gated to verified engines; a refusal empties the statement list and pushes
/// one warning so an unsupported request never silently degrades.
pub fn build_table_partition_operation_sql(options: TablePartitionSqlOptions) -> TableStructureSqlResult {
    if options.operations.is_empty() {
        return TableStructureSqlResult { statements: Vec::new(), warnings: Vec::new() };
    }
    let dialect = capabilities_for(options.database_type, options.driver_profile.as_deref()).dialect;
    if dialect == StructureDialect::Postgres && supports_pg_partition_ddl(options.database_type) {
        let default_schema = options.schema.as_deref().unwrap_or("");
        let mut warnings = Vec::new();
        let mut statements = Vec::new();
        for operation in &options.operations {
            if let Some(statement) = build_pg_operation_sql(
                operation,
                default_schema,
                &options.table_name,
                options.identifier_quote.as_deref(),
                &mut warnings,
            ) {
                statements.push(statement);
            }
        }
        return TableStructureSqlResult { statements, warnings };
    }
    if dialect == StructureDialect::Mysql && supports_mysql_family_partition_ddl(options.database_type) {
        let default_schema = options.schema.as_deref().unwrap_or("");
        let mut warnings = Vec::new();
        let mut statements = Vec::new();
        for operation in &options.operations {
            if let Some(statement) =
                build_mysql_operation_sql(operation, default_schema, &options.table_name, &mut warnings)
            {
                statements.push(statement);
            }
        }
        return TableStructureSqlResult { statements, warnings };
    }
    TableStructureSqlResult {
        statements: Vec::new(),
        warnings: vec!["Partition operations are not supported for this database engine.".to_string()],
    }
}

fn build_pg_operation_sql(
    operation: &TablePartitionOperation,
    default_schema: &str,
    default_parent_table: &str,
    identifier_quote: Option<&str>,
    warnings: &mut Vec<String>,
) -> Option<String> {
    let dialect = StructureDialect::Postgres;
    let parent_schema = pick(&operation.parent_schema, default_schema);
    let parent_table = pick(&operation.parent_table, default_parent_table);
    let child_schema = pick(&operation.schema, &parent_schema);
    let name = operation.name.trim();
    if parent_table.is_empty() {
        warnings.push("A partition operation requires a parent table.".to_string());
        return None;
    }
    if name.is_empty() {
        warnings.push("A partition operation requires a partition name.".to_string());
        return None;
    }

    let parent = qualify_with(dialect, &parent_schema, &parent_table, identifier_quote);
    let child = qualify_with(dialect, &child_schema, name, identifier_quote);
    match operation.kind {
        TablePartitionOperationKind::Create => {
            let bound = require_pg_bound(operation, "create", warnings)?;
            Some(format!("CREATE TABLE {child} PARTITION OF {parent} {bound};"))
        }
        TablePartitionOperationKind::Attach => {
            let bound = require_pg_bound(operation, "attach", warnings)?;
            Some(format!("ALTER TABLE {parent} ATTACH PARTITION {child} {bound};"))
        }
        TablePartitionOperationKind::Detach => {
            reject_bound(operation, "detach", warnings)?;
            let concurrently = if operation.concurrently { " CONCURRENTLY" } else { "" };
            Some(format!("ALTER TABLE {parent} DETACH PARTITION {child}{concurrently};"))
        }
        TablePartitionOperationKind::Drop => {
            reject_bound(operation, "drop", warnings)?;
            Some(format!("DROP TABLE {child};"))
        }
        TablePartitionOperationKind::Truncate | TablePartitionOperationKind::Coalesce => {
            warnings.push("This partition operation is not supported for PostgreSQL.".to_string());
            None
        }
    }
}

fn build_mysql_operation_sql(
    operation: &TablePartitionOperation,
    table_schema: &str,
    table_name: &str,
    warnings: &mut Vec<String>,
) -> Option<String> {
    let dialect = StructureDialect::Mysql;
    if table_name.trim().is_empty() {
        warnings.push("A partition operation requires a parent table.".to_string());
        return None;
    }
    // A subpartition's parent is a partition name, never an independent table.
    if (!operation.parent_schema.trim().is_empty() && operation.parent_schema != table_schema)
        || (!operation.parent_table.trim().is_empty() && operation.parent_table != table_name)
    {
        warnings.push("GoldenDB partition operations must target the edited table.".to_string());
        return None;
    }
    let parent = qualify(dialect, table_schema, table_name);

    match operation.kind {
        TablePartitionOperationKind::Create => {
            if let Some(count) = operation.count {
                if count == 0 {
                    warnings.push("ADD PARTITION PARTITIONS requires a count >= 1.".to_string());
                    return None;
                }
                return Some(format!("ALTER TABLE {parent} ADD PARTITION PARTITIONS {count};"));
            }
            let name = operation.name.trim();
            if name.is_empty() {
                warnings.push("A partition create operation requires a partition name.".to_string());
                return None;
            }
            let quoted_name = quote_ident(dialect, name);
            let Some(bound) = operation.bound.as_ref() else {
                warnings.push("A partition create operation requires a bound definition.".to_string());
                return None;
            };
            let bound_sql = match bound {
                TablePartitionBoundDraft::LessThan { value } => {
                    let trimmed = value.trim();
                    if trimmed.is_empty() {
                        warnings.push("A RANGE partition bound requires a VALUES LESS THAN expression.".to_string());
                        return None;
                    }
                    format_mysql_less_than(trimmed)
                }
                TablePartitionBoundDraft::List { values } => {
                    let cleaned = values.iter().map(|v| v.trim()).filter(|v| !v.is_empty()).collect::<Vec<_>>();
                    if cleaned.is_empty() {
                        warnings.push("A LIST partition bound needs at least one value.".to_string());
                        return None;
                    }
                    format!("VALUES IN ({})", cleaned.join(", "))
                }
                _ => {
                    warnings.push("Unsupported bound kind for MySQL/GoldenDB partition creation.".to_string());
                    return None;
                }
            };
            Some(format!("ALTER TABLE {parent} ADD PARTITION (PARTITION {quoted_name} {bound_sql});"))
        }
        TablePartitionOperationKind::Drop => {
            reject_bound(operation, "drop", warnings)?;
            let name = operation.name.trim();
            if name.is_empty() {
                warnings.push("A partition drop operation requires a partition name.".to_string());
                return None;
            }
            let quoted_name = quote_ident(dialect, name);
            Some(format!("ALTER TABLE {parent} DROP PARTITION {quoted_name};"))
        }
        TablePartitionOperationKind::Truncate => {
            reject_bound(operation, "truncate", warnings)?;
            let name = operation.name.trim();
            if name.is_empty() {
                warnings.push("A partition truncate operation requires a partition name.".to_string());
                return None;
            }
            let quoted_name = quote_ident(dialect, name);
            Some(format!("ALTER TABLE {parent} TRUNCATE PARTITION {quoted_name};"))
        }
        TablePartitionOperationKind::Coalesce => {
            reject_bound(operation, "coalesce", warnings)?;
            let count = operation.count.unwrap_or(0);
            if count == 0 {
                warnings.push("COALESCE PARTITION requires a count >= 1.".to_string());
                return None;
            }
            Some(format!("ALTER TABLE {parent} COALESCE PARTITION {count};"))
        }
        TablePartitionOperationKind::Attach | TablePartitionOperationKind::Detach => {
            warnings.push("ATTACH/DETACH partition operations are not supported for GoldenDB.".to_string());
            None
        }
    }
}

fn require_pg_bound(operation: &TablePartitionOperation, action: &str, warnings: &mut Vec<String>) -> Option<String> {
    let Some(bound) = operation.bound.as_ref() else {
        warnings.push(format!("A partition {action} operation requires a bound definition."));
        return None;
    };
    format_pg_bound(bound, warnings)
}

fn reject_bound(operation: &TablePartitionOperation, action: &str, warnings: &mut Vec<String>) -> Option<()> {
    if operation.bound.is_some() {
        warnings.push(format!("A partition {action} operation must not carry a bound definition."));
        return None;
    }
    Some(())
}

/// Renders a bound as the `FOR VALUES ...` clause PostgreSQL expects (or a bare
/// `DEFAULT`). Returns `None` and records a warning when the bound is
/// malformed, so the caller can drop just that statement.
fn format_pg_bound(bound: &TablePartitionBoundDraft, warnings: &mut Vec<String>) -> Option<String> {
    match bound {
        TablePartitionBoundDraft::Default => Some("DEFAULT".to_string()),
        TablePartitionBoundDraft::Range { from, to } => {
            if from.is_empty() || from.len() != to.len() {
                warnings
                    .push("A RANGE partition bound needs a FROM and TO tuple of equal, non-zero length.".to_string());
                return None;
            }
            let from = from.iter().map(|value| value.trim()).collect::<Vec<_>>().join(", ");
            let to = to.iter().map(|value| value.trim()).collect::<Vec<_>>().join(", ");
            Some(format!("FOR VALUES FROM ({from}) TO ({to})"))
        }
        TablePartitionBoundDraft::List { values } => {
            if values.is_empty() {
                warnings.push("A LIST partition bound needs at least one value.".to_string());
                return None;
            }
            let values = values.iter().map(|value| value.trim()).collect::<Vec<_>>().join(", ");
            Some(format!("FOR VALUES IN ({values})"))
        }
        TablePartitionBoundDraft::Hash { modulus, remainder } => {
            if *modulus <= 0 || *remainder < 0 || remainder >= modulus {
                warnings.push("A HASH partition bound needs MODULUS > 0 and 0 <= REMAINDER < MODULUS.".to_string());
                return None;
            }
            Some(format!("FOR VALUES WITH (MODULUS {modulus}, REMAINDER {remainder})"))
        }
        TablePartitionBoundDraft::LessThan { .. } => {
            warnings.push("VALUES LESS THAN bounds are only supported for MySQL-compatible engines.".to_string());
            None
        }
    }
}

fn pick(value: &str, fallback: &str) -> String {
    let value = value.trim();
    if value.is_empty() {
        fallback.trim().to_string()
    } else {
        value.to_string()
    }
}

fn qualify(dialect: StructureDialect, schema: &str, table: &str) -> String {
    qualify_with(dialect, schema, table, None)
}

fn qualify_with(dialect: StructureDialect, schema: &str, table: &str, identifier_quote: Option<&str>) -> String {
    if schema.is_empty() {
        quote_ident_with(dialect, table, identifier_quote)
    } else {
        format!(
            "{}.{}",
            quote_ident_with(dialect, schema, identifier_quote),
            quote_ident_with(dialect, table, identifier_quote)
        )
    }
}
