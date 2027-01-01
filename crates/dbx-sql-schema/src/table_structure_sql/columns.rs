#[cfg(feature = "duckdb-sidecar")]
use super::column_alter::build_duckdb_existing_column_sql;
use super::column_alter::build_transwarp_existing_column_clause;
use super::column_alter::{
    build_clickhouse_existing_column_sql, build_dameng_existing_column_sql, build_doris_existing_column_sql,
    build_h2_existing_column_sql, build_informix_existing_column_sql, build_iris_existing_column_sql,
    build_mysql_existing_column_clause, build_oracle_like_existing_column_sql, build_oscar_existing_column_sql,
    build_postgres_existing_column_sql, build_questdb_existing_column_sql, build_saphana_existing_column_sql,
    build_sqlite_existing_column_sql, build_sqlserver_drop_default_constraint_sql, build_sqlserver_existing_column_sql,
    build_sundb_existing_column_sql, build_xugu_existing_column_sql, dameng_drops_identity, has_column_extra_change,
    has_existing_column_attribute_change, sqlserver_column_needs_computed_rebuild,
    validate_dameng_existing_identity_change,
};
use super::column_format::{
    column_definition, column_definition_with, has_dameng_identity, has_sqlserver_identity,
    is_dameng_identity_compatible_type, is_mysql_character_data_type, is_sqlserver_computed_column_draft,
    is_sqlserver_identity_compatible_type, normalize_mysql_generated_storage, original_is_mysql_generated_column,
    original_mysql_generated_clause, original_mysql_generated_values, validate_sqlserver_computed_column,
};
use super::comments::build_sqlserver_column_comment_sql_for_profile;
use super::dialect::{capabilities_for, database_label, is_oracle_like, supports_named_primary_key, StructureDialect};
use super::indexes::has_existing_index_change_for_database;
use super::types::{ColumnInfo, EditableStructureColumn, TableStructureSqlOptions};
use super::util::{
    clean, is_protected_manticore_id_column, normalize_default, original_comment, original_default,
    qualified_table_with, quote_ident, quote_ident_with, quote_new_ident_with, quote_string,
};
use crate::models::connection::DatabaseType;
use std::collections::HashSet;

pub(super) fn build_column_sql(options: &TableStructureSqlOptions, warnings: &mut Vec<String>) -> Vec<String> {
    let capabilities = capabilities_for(options.database_type, options.driver_profile.as_deref());
    let dialect = capabilities.dialect;
    let identifier_quote = options.identifier_quote.as_deref();
    let table = qualified_table_with(dialect, options.schema.as_deref(), &options.table_name, identifier_quote);
    let database_label = database_label(options.database_type);
    let active_columns: Vec<_> = options.columns.iter().filter(|column| !column.marked_for_drop).collect();
    if dialect == StructureDialect::Mysql {
        // A generated column whose expression was left empty renders as a plain
        // column; surface the silent drop of the user's intent instead.
        for column in &active_columns {
            // An empty expression on a formerly generated column is the explicit
            // "remove the attribute" edit, not a mistake — warn only when the
            // column was plain before, where a missing expression drops the
            // user's intent of adding a generated column.
            let removes_generated_attribute = column
                .original
                .as_ref()
                .and_then(|original| original.extra.as_deref())
                .and_then(original_mysql_generated_values)
                .is_some();
            if !removes_generated_attribute
                && column
                    .extra
                    .as_ref()
                    .and_then(|extra| extra.generated.as_ref())
                    .is_some_and(|generated| generated.expression.trim().is_empty())
            {
                warnings.push(format!(
                    "Column \"{}\" is marked as generated but its expression is empty; the generated-column clause was omitted from the DDL.",
                    column.name
                ));
            }
            // MySQL rejects several generated-column conversions via MODIFY:
            // a plain column may only become a STORED generated column, only a
            // STORED generated column may become plain again, and VIRTUAL and
            // STORED cannot be switched (those need DROP + ADD). Surface the
            // rejected shape as a warning instead of emitting DDL the server
            // will refuse.
            let original_generated = column
                .original
                .as_ref()
                .and_then(|original| original.extra.as_deref())
                .and_then(original_mysql_generated_values);
            if let Some(generated) = column.extra.as_ref().and_then(|extra| extra.generated.as_ref()) {
                if !generated.expression.trim().is_empty() {
                    match original_generated {
                        // The conversion restriction applies to MODIFY of an
                        // existing plain column; ADD accepts VIRTUAL freely.
                        None if column.original.is_some() => {
                            if normalize_mysql_generated_storage(generated.storage.as_deref()) == "VIRTUAL" {
                                warnings.push(format!(
                                    "Column \"{}\": MySQL only allows converting a plain column into a STORED generated column; a VIRTUAL generated column requires dropping and re-adding the column.",
                                    column.name
                                ));
                            }
                        }
                        None => {}
                        Some((_, original_storage))
                            if normalize_mysql_generated_storage(generated.storage.as_deref()) != original_storage =>
                        {
                            warnings.push(format!(
                                "Column \"{}\": MySQL cannot switch a generated column between VIRTUAL and STORED in place; the column must be dropped and re-added.",
                                column.name
                            ));
                        }
                        Some(_) => {}
                    }
                }
            } else if let Some((_, original_storage)) = original_generated {
                if original_storage == "VIRTUAL" {
                    warnings.push(format!(
                        "Column \"{}\": MySQL only allows converting a STORED generated column back to a plain column; removing a VIRTUAL generated attribute requires dropping and re-adding the column.",
                        column.name
                    ));
                }
            }
        }
    }
    if dialect == StructureDialect::Dameng {
        let identity_columns: Vec<_> = active_columns.iter().filter(|column| has_dameng_identity(column)).collect();
        if identity_columns.len() > 1
            || identity_columns.iter().any(|column| {
                column.extra.as_ref().and_then(|extra| extra.identity.as_ref()).and_then(|identity| identity.increment)
                    == Some(0)
            })
        {
            return Vec::new();
        }
        let mut valid_identity_changes = true;
        for column in &active_columns {
            if has_dameng_identity(column) && !is_dameng_identity_compatible_type(&column.data_type) {
                warnings.push(format!(
                    "Dameng identity column \"{}\" must use tinyint, smallint, int, integer, bigint, number, numeric, or decimal/dec with scale 0.",
                    column.name
                ));
                valid_identity_changes = false;
            } else if column.original.is_some() && !validate_dameng_existing_identity_change(column, warnings) {
                valid_identity_changes = false;
            }
        }
        if !valid_identity_changes {
            return Vec::new();
        }
    }
    if dialect == StructureDialect::SqlServer {
        let identity_columns: Vec<_> = active_columns.iter().filter(|column| has_sqlserver_identity(column)).collect();
        if identity_columns.len() > 1
            || identity_columns.iter().any(|column| {
                column.original.is_none()
                    && column
                        .extra
                        .as_ref()
                        .and_then(|extra| extra.identity.as_ref())
                        .and_then(|identity| identity.increment)
                        == Some(0)
            })
        {
            return Vec::new();
        }
    }
    if is_oracle_like(dialect)
        && active_columns.is_empty()
        && options.columns.iter().any(|column| column.marked_for_drop)
    {
        warnings.push("Oracle does not allow dropping all columns from a table. Keep at least one column or drop the table instead.".to_string());
        return Vec::new();
    }
    let has_original_column_positions = active_columns.iter().any(|column| column.original_position.is_some());
    let mut simulated_column_order =
        if has_original_column_positions { original_active_column_order(&active_columns) } else { Vec::new() };
    // Pre-compute the minimal set of existing columns that really need an explicit move.
    // For MySQL/ClickHouse we keep the largest already-ordered subset in place and only
    // emit FIRST/AFTER SQL for columns outside that subset.
    let reordered_existing_column_ids =
        if has_original_column_positions && matches!(dialect, StructureDialect::Mysql | StructureDialect::ClickHouse) {
            planned_existing_column_move_ids(&active_columns)
        } else {
            HashSet::new()
        };
    let kingbase_mysql = super::column_format::kingbase_mysql(options.database_type, identifier_quote);
    let mysql_primary_key_change =
        if (options.database_type == Some(DatabaseType::Mysql) && !options.is_gaussdb_m_mode) || kingbase_mysql {
            primary_key_change(options)
        } else {
            None
        };
    // MySQL validates AUTO_INCREMENT against the statement's final index layout. Keep the
    // dependent column and key clauses together so no implicit commit exposes an invalid middle state.
    // Explicit key replacement joins the same single-ALTER path even without AUTO_INCREMENT, so
    // the DROP and ADD of a pure key reorder can never be split across two implicit commits.
    let mysql_coalesced_primary_key_change = mysql_primary_key_change.as_ref().filter(|change| {
        (explicit_primary_key_order(options).is_some() && !change.old_ids.is_empty())
            || options.columns.iter().any(|column| mysql_auto_increment_touches_primary_key(column, change))
    });
    let mut mysql_primary_key_column_clauses = Vec::new();
    let mut statements = Vec::new();
    // DM8 owns identity at table level, so remove the old identity before any per-column ADD,
    // even when the target column appears earlier in the submitted draft.
    if dialect == StructureDialect::Dameng
        && options.columns.iter().any(|column| !column.marked_for_drop && dameng_drops_identity(column))
    {
        statements.push(format!("ALTER TABLE {table} DROP IDENTITY;"));
    }

    for column in &options.columns {
        if column.marked_for_drop {
            let Some(original) = &column.original else {
                continue;
            };
            if !capabilities.drop_column {
                warnings.push(format!("Dropping columns is not supported for {database_label} from this editor."));
                continue;
            }
            if original.is_primary_key {
                warnings.push(format!("Primary key column \"{}\" cannot be dropped from this editor.", original.name));
                continue;
            }
            if is_protected_manticore_id_column(dialect, &original.name) {
                warnings.push("Manticore Search id column cannot be dropped from this editor.".to_string());
                continue;
            }
            statements.extend(build_drop_column_sql(dialect, &table, original, identifier_quote));
            continue;
        }

        let active_index = active_columns.iter().position(|active| active.id == column.id).unwrap_or(0);
        let position_clause = if has_original_column_positions && options.database_type != Some(DatabaseType::Transwarp)
        {
            column_position_clause(dialect, &active_columns, active_index)
        } else {
            String::new()
        };
        let desired_previous_column_id = active_previous_column_id(&active_columns, active_index);
        // A position change only matters when this column is part of the planned move set
        // and its predecessor still differs in the simulated order.
        let has_position_change = has_original_column_positions
            && matches!(dialect, StructureDialect::Mysql | StructureDialect::ClickHouse)
            && reordered_existing_column_ids.contains(&column.id)
            && column.original.is_some()
            && column.original_position.is_some()
            && simulated_column_position_changed(&simulated_column_order, &column.id, desired_previous_column_id);

        if column.original.is_none() {
            if dialect == StructureDialect::Db2 {
                if let Some(error) = super::column_alter::db2_add_column_error(column) {
                    warnings.push(error);
                    continue;
                }
            }
            if !capabilities.add_column {
                warnings.push(format!("Adding columns is not supported for {database_label} from this editor."));
                continue;
            }
            if dialect == StructureDialect::SqlServer && validate_sqlserver_computed_column(column).is_some() {
                continue;
            }
            if dialect == StructureDialect::SqlServer
                && !is_sqlserver_computed_column_draft(column)
                && has_sqlserver_identity(column)
                && !is_sqlserver_identity_compatible_type(&column.data_type)
            {
                warnings.push(format!(
                    "SQL Server identity column \"{}\" must use tinyint, smallint, int, bigint, or decimal/numeric with scale 0.",
                    column.name
                ));
                continue;
            }
            if !capabilities.comment && !clean(&column.comment).is_empty() {
                warnings.push(format!(
                    "Column comments are not supported for {database_label} from this editor; the comment for \"{}\" was ignored.",
                    column.name
                ));
            }
            if mysql_coalesced_primary_key_change
                .is_some_and(|change| mysql_auto_increment_touches_primary_key(column, change))
            {
                mysql_primary_key_column_clauses.push(format!(
                    "ADD COLUMN {}{position_clause}",
                    column_definition(StructureDialect::Mysql, column, None)
                ));
            } else {
                statements.extend(build_add_column_sql(
                    dialect,
                    options.database_type,
                    capabilities.comment,
                    &table,
                    column,
                    &position_clause,
                    options.schema.as_deref(),
                    &options.table_name,
                    options.driver_profile.as_deref(),
                    identifier_quote,
                ));
            }
            if has_original_column_positions
                && matches!(dialect, StructureDialect::Mysql | StructureDialect::ClickHouse)
            {
                apply_simulated_column_position(&mut simulated_column_order, &column.id, desired_previous_column_id);
            }
            continue;
        }

        // A column handing its primary key membership over to another column keeps its
        // AUTO_INCREMENT flag in the submitted draft, which MySQL rejects (ERROR 1075) once
        // the column is no longer keyed. Rewrite it inside the same coalesced ALTER even
        // though the draft reports no change on the column itself.
        let clears_orphaned_auto_increment = mysql_coalesced_primary_key_change
            .is_some_and(|change| mysql_orphans_auto_increment_column(options, column, change));

        if !has_existing_column_attribute_change(column)
            && !has_column_extra_change(dialect, column)
            && !has_position_change
            && !clears_orphaned_auto_increment
        {
            continue;
        }
        let original = column.original.as_ref().unwrap();
        let has_rename = column.name != original.name;
        let has_comment_change = clean(&column.comment) != original_comment(column);
        let has_attribute_change = column.data_type.trim() != original.data_type.trim()
            || column.is_nullable != original.is_nullable
            || normalize_default(Some(&column.default_value)) != original_default(column)
            || (has_comment_change && capabilities.comment)
            || (is_mysql_character_data_type(&column.data_type)
                && (column.character_set.trim() != original.character_set.as_deref().unwrap_or("")
                    || column.collation.trim() != original.collation.as_deref().unwrap_or("")))
            || has_column_extra_change(dialect, column);
        if has_comment_change && !capabilities.comment {
            warnings.push(format!(
                "Column comments are not supported for {database_label} from this editor; the comment change for \"{}\" was ignored.",
                original.name
            ));
        }
        if has_position_change && !capabilities.reorder_column {
            warnings.push(format!("Reordering columns is not supported for {database_label} from this editor."));
        }
        if has_rename && !capabilities.rename_column {
            warnings.push(format!("Renaming columns is not supported for {database_label} from this editor."));
        }
        if has_attribute_change && !capabilities.alter_existing_column && dialect != StructureDialect::Sqlite {
            warnings.push(format!("Editing existing columns is not supported for {database_label} yet."));
        }
        if (has_position_change && !capabilities.reorder_column)
            || (has_rename && !capabilities.rename_column)
            || (has_attribute_change && !capabilities.alter_existing_column && dialect != StructureDialect::Sqlite)
        {
            continue;
        }
        if dialect == StructureDialect::Mysql
            && original_is_mysql_generated_column(column)
            && original_mysql_generated_clause(column).is_none()
            // An edited generated value no longer depends on the introspected
            // expression, so the column may be altered (or un-generated) safely.
            && column.extra.as_ref().and_then(|extra| extra.generated.as_ref()).is_none()
        {
            warnings.push(format!(
                "Column \"{}\" is generated, but its generation expression could not be loaded; no ALTER statement was generated to avoid removing the generated-column definition.",
                original.name
            ));
            continue;
        }
        if !has_rename && !has_attribute_change && !has_position_change && !clears_orphaned_auto_increment {
            continue;
        }

        let coalesce_with_key = mysql_coalesced_primary_key_change
            .is_some_and(|change| mysql_auto_increment_touches_primary_key(column, change));
        match dialect {
            StructureDialect::Spark => {
                statements.extend(super::column_alter::build_spark_column_sql(&table, column, warnings))
            }
            StructureDialect::Mysql => {
                let rewritten;
                let effective_column = if clears_orphaned_auto_increment {
                    rewritten = without_auto_increment(column);
                    &rewritten
                } else {
                    column
                };
                let position = if has_position_change { &position_clause } else { "" };
                let clause = if options.database_type == Some(DatabaseType::Transwarp) {
                    build_transwarp_existing_column_clause(effective_column)
                } else {
                    build_mysql_existing_column_clause(effective_column, position)
                };
                if coalesce_with_key {
                    mysql_primary_key_column_clauses.push(clause);
                } else {
                    statements.push(format!("ALTER TABLE {table} {clause};"));
                }
            }
            StructureDialect::Sundb => statements.extend(build_sundb_existing_column_sql(&table, column)),
            StructureDialect::Doris => statements.extend(build_doris_existing_column_sql(&table, column, "")),
            StructureDialect::Postgres => {
                if coalesce_with_key {
                    mysql_primary_key_column_clauses.push(build_mysql_existing_column_clause(column, ""));
                } else if kingbase_mysql && super::column_alter::kingbase_auto_increment_changed(column) {
                    let clause = build_mysql_existing_column_clause(column, "");
                    statements.push(format!("ALTER TABLE {table} {clause};"));
                } else {
                    statements.extend(build_postgres_existing_column_sql(&table, column, identifier_quote));
                }
            }
            StructureDialect::Oracle => {
                if options.database_type == Some(crate::models::connection::DatabaseType::Iris) {
                    statements.extend(build_iris_existing_column_sql(&table, column));
                } else if options.database_type == Some(crate::models::connection::DatabaseType::Xugu) {
                    statements.extend(build_xugu_existing_column_sql(&table, column));
                } else {
                    statements.extend(build_oracle_like_existing_column_sql(
                        dialect,
                        &table,
                        column,
                        options.database_type,
                    ))
                }
            }
            StructureDialect::Dameng => {
                statements.extend(build_dameng_existing_column_sql(&table, column, false, warnings))
            }
            // 神通 MODIFY 语法与 Oracle 有差异（NULL/NOT NULL 须单独一条），用专属实现。
            StructureDialect::Oscar => statements.extend(build_oscar_existing_column_sql(dialect, &table, column)),
            StructureDialect::H2 => statements.extend(build_h2_existing_column_sql(&table, column)),
            StructureDialect::ClickHouse => statements.extend(build_clickhouse_existing_column_sql(
                &table,
                column,
                if has_position_change { &position_clause } else { "" },
            )),
            StructureDialect::Informix => statements.extend(build_informix_existing_column_sql(&table, column)),
            StructureDialect::SqlServer => {
                if sqlserver_column_needs_computed_rebuild(column) {
                    let dependencies = sqlserver_computed_rebuild_dependencies(options, &original.name);
                    if !dependencies.is_empty() {
                        warnings.push(format!(
                            "Cannot rebuild SQL Server computed column \"{}\": drop dependent index or foreign key ({}) first.",
                            original.name,
                            dependencies.join(", ")
                        ));
                        continue;
                    }
                }
                statements.extend(build_sqlserver_existing_column_sql(
                    &table,
                    column,
                    options.schema.as_deref(),
                    &options.table_name,
                    options.driver_profile.as_deref(),
                    warnings,
                ))
            }
            StructureDialect::Sqlite => statements.extend(build_sqlite_existing_column_sql(&table, column, warnings)),
            #[cfg(feature = "duckdb-sidecar")]
            StructureDialect::DuckDb => statements.extend(build_duckdb_existing_column_sql(&table, column)),
            StructureDialect::Questdb => statements.extend(build_questdb_existing_column_sql(&table, column)),
            StructureDialect::Db2 => {
                statements.extend(super::column_alter::build_db2_existing_column_sql(&table, column, warnings))
            }
            StructureDialect::SapHana => statements.extend(build_saphana_existing_column_sql(&table, column, true)),
            _ => warnings.push(format!("Editing existing columns is not supported for {database_label} yet.")),
        }
        if has_position_change {
            apply_simulated_column_position(&mut simulated_column_order, &column.id, desired_previous_column_id);
        }
    }

    if let Some(change) = mysql_coalesced_primary_key_change {
        let mut clauses = Vec::new();
        if !change.old_ids.is_empty() {
            clauses.push("DROP PRIMARY KEY".to_string());
        }
        clauses.append(&mut mysql_primary_key_column_clauses);
        if !change.new_names.is_empty() {
            let ordered_index = options
                .indexes
                .iter()
                .filter_map(|index| index.original.as_ref())
                .find(|original| {
                    original.is_primary && (!original.key_directions.is_empty() || original.visibility.is_some())
                })
                .filter(|_| options.database_type == Some(DatabaseType::Mysql) && !change.old_ids.is_empty());
            let pk_list = if let Some(primary) = ordered_index {
                let Some(keys) = replacement_primary_key_parts(options, primary, StructureDialect::Mysql)
                    .filter(|_| primary.key_metadata_complete)
                else {
                    warnings.push("Cannot rebuild the MySQL primary key with incomplete key metadata. Refresh the table structure and try again.".to_string());
                    return Vec::new();
                };
                keys
            } else {
                change
                    .new_names
                    .iter()
                    .map(|name| quote_ident_with(StructureDialect::Mysql, name, options.identifier_quote.as_deref()))
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            // A pure add may carry a user-supplied constraint name (stored as the
            // MySQL primary key index symbol). Replacing an existing key keeps the
            // anonymous form: MySQL cannot DROP a PK by symbol, so a rename would
            // silently diverge from the dropped constraint.
            let constraint = if change.old_ids.is_empty() {
                new_primary_key_constraint_clause(options, StructureDialect::Mysql)
            } else {
                String::new()
            };
            clauses.push(format!("ADD {constraint}PRIMARY KEY ({pk_list})"));
        }
        statements.push(format!("ALTER TABLE {table} {};", clauses.join(", ")));
    } else {
        // Keep the existing key while column DDL validates. This avoids leaving a table
        // without a key when an incoming key column cannot be made valid.
        statements.extend(build_primary_key_sql(options, dialect, &table, warnings));
    }

    statements
}

fn was_primary_key_column(column: &EditableStructureColumn) -> bool {
    column.original.as_ref().is_some_and(|original| original.is_primary_key)
}

/// Columns that should appear in `ADD PRIMARY KEY (...)` (must remain on the table).
fn appears_in_add_primary_key(column: &EditableStructureColumn) -> bool {
    column.is_primary_key && !column.marked_for_drop
}

/// Explicit ordered primary-key column list, present only when the caller
/// supplied the field. `Some` always opts into strict validation; only `None`
/// keeps the legacy table-order behaviour.
fn explicit_primary_key_order(options: &TableStructureSqlOptions) -> Option<&[String]> {
    options.primary_key_columns.as_deref()
}

fn primary_key_columns_mismatch_warning() -> String {
    "Primary key column order does not match the current primary key columns. Refresh the table structure and try again."
        .to_string()
}

/// Active primary-key members ordered by the explicit `primary_key_columns`
/// list when one is supplied.
///
/// The list must name every active member exactly once by its exact draft SQL
/// name (the same spelling the caller submits in `columns`), without blank
/// entries: a stale, partial or loosely matched list is refused instead of
/// silently emitting a different key order. Without an explicit list the
/// historical table-order behaviour is preserved.
pub(super) fn ordered_primary_key_columns(
    options: &TableStructureSqlOptions,
) -> Result<Vec<&EditableStructureColumn>, String> {
    let members: Vec<&EditableStructureColumn> =
        options.columns.iter().filter(|column| appears_in_add_primary_key(column)).collect();
    let Some(order) = explicit_primary_key_order(options) else {
        return Ok(members);
    };
    if order.len() != members.len() || order.iter().any(|name| clean(name).is_empty()) {
        return Err(primary_key_columns_mismatch_warning());
    }
    let mut used = vec![false; members.len()];
    let mut ordered = Vec::with_capacity(order.len());
    for name in order {
        // Explicit requests come from the same normalized names as `columns`;
        // metadata compatibility matching belongs only to the persisted index map.
        let matched = members
            .iter()
            .enumerate()
            .find(|(index, column)| !used[*index] && column.name == *name)
            .map(|(index, column)| (index, *column));
        let Some((index, column)) = matched else {
            return Err(primary_key_columns_mismatch_warning());
        };
        used[index] = true;
        ordered.push(column);
    }
    Ok(ordered)
}

/// Draft column ids of the persisted primary-key members in the database's
/// real key order. Prefers the introspected PRIMARY index columns (ordered by
/// the server); falls back to the original table positions when no usable
/// primary index metadata is present, matching the legacy table order.
pub(super) fn original_primary_key_order_ids(options: &TableStructureSqlOptions) -> Vec<&str> {
    let original_pk_columns: Vec<&EditableStructureColumn> =
        options.columns.iter().filter(|column| was_primary_key_column(column)).collect();
    if original_pk_columns.is_empty() {
        return Vec::new();
    }
    if let Some(ordered) = options
        .indexes
        .iter()
        .filter_map(|index| index.original.as_ref())
        .find(|original| original.is_primary && !original.columns.is_empty())
        .and_then(|primary| map_primary_index_column_ids(primary, &original_pk_columns))
    {
        return ordered;
    }
    let mut fallback = original_pk_columns;
    fallback.sort_by_key(|column| column.original_position.unwrap_or(usize::MAX));
    fallback.into_iter().map(|column| column.id.as_str()).collect()
}

fn map_primary_index_column_ids<'a>(
    primary: &super::types::IndexInfo,
    original_pk_columns: &[&'a EditableStructureColumn],
) -> Option<Vec<&'a str>> {
    if primary.columns.len() != original_pk_columns.len() {
        return None;
    }
    let mut used = vec![false; original_pk_columns.len()];
    let mut ordered = Vec::with_capacity(primary.columns.len());
    for name in &primary.columns {
        let target = clean(name);
        let matched = original_pk_columns
            .iter()
            .enumerate()
            .find(|(index, column)| {
                !used[*index] && column.original.as_ref().is_some_and(|original| original.name == *name)
            })
            .or_else(|| {
                original_pk_columns.iter().enumerate().find(|(index, column)| {
                    !used[*index] && column.original.as_ref().is_some_and(|original| clean(&original.name) == target)
                })
            })
            .or_else(|| {
                original_pk_columns.iter().enumerate().find(|(index, column)| {
                    !used[*index]
                        && column
                            .original
                            .as_ref()
                            .is_some_and(|original| clean(&original.name).eq_ignore_ascii_case(&target))
                })
            })?;
        let (index, column) = matched;
        used[index] = true;
        ordered.push(column.id.as_str());
    }
    Some(ordered)
}

struct PrimaryKeyChange<'a> {
    old_ids: HashSet<&'a str>,
    new_ids: HashSet<&'a str>,
    new_names: Vec<&'a str>,
}

fn primary_key_change(options: &TableStructureSqlOptions) -> Option<PrimaryKeyChange<'_>> {
    if options.columns.iter().any(|column| column.marked_for_drop && was_primary_key_column(column)) {
        return None;
    }

    let old_ids: HashSet<&str> = options
        .columns
        .iter()
        .filter(|column| was_primary_key_column(column))
        .map(|column| column.id.as_str())
        .collect();
    let new_columns = ordered_primary_key_columns(options).ok()?;
    let new_ids: HashSet<&str> = new_columns.iter().map(|column| column.id.as_str()).collect();
    // A pure reorder of an unchanged key is a real DDL change, but only when the
    // draft explicitly carries a key order: legacy payloads derive the order from
    // the physical table columns, and moving those columns is not a PK edit.
    let order_changed = explicit_primary_key_order(options).is_some()
        && old_ids == new_ids
        && !old_ids.is_empty()
        && original_primary_key_order_ids(options)
            != new_columns.iter().map(|column| column.id.as_str()).collect::<Vec<_>>();
    if old_ids == new_ids && !order_changed {
        return None;
    }

    let new_names = new_columns.iter().map(|column| column.name.as_str()).collect();
    Some(PrimaryKeyChange { old_ids, new_ids, new_names })
}

/// Whether the primary-key ALTER will execute on a MyISAM table.
///
/// MyISAM supports AUTO_INCREMENT in a later key part (a grouped sequence),
/// while InnoDB requires it to lead a key. The ALTER statements run before an
/// engine change commits, so the persisted engine decides; only a persisted
/// MyISAM table that is not being converted to another engine gets the
/// relaxed rule. Unknown engines fail closed under the InnoDB rule.
fn mysql_alter_allows_grouped_auto_increment(options: &TableStructureSqlOptions) -> bool {
    let current_myisam =
        options.original_mysql_engine.as_deref().is_some_and(|engine| engine.trim().eq_ignore_ascii_case("MyISAM"));
    if !current_myisam {
        return false;
    }
    !options.mysql_engine.as_deref().is_some_and(|engine| !engine.trim().eq_ignore_ascii_case("MyISAM"))
}

/// MySQL/InnoDB requires an AUTO_INCREMENT column to lead some index. When the
/// draft sends an explicit key order, refuse a primary key that would leave an
/// AUTO_INCREMENT key column without a leading key: the ALTER would fail with
/// ERROR 1075, and coalescing the clauses cannot fix that final state. A draft
/// that runs on MyISAM accepts the grouped key-part rule instead.
fn mysql_auto_increment_primary_key_order_error(
    options: &TableStructureSqlOptions,
    change: &PrimaryKeyChange<'_>,
) -> Option<String> {
    if options.database_type != Some(DatabaseType::Mysql) || options.is_gaussdb_m_mode {
        return None;
    }
    if explicit_primary_key_order(options).is_none() || change.new_names.is_empty() {
        return None;
    }
    let grouped = mysql_alter_allows_grouped_auto_increment(options);
    options
        .columns
        .iter()
        .filter(|column| {
            appears_in_add_primary_key(column)
                && column.extra.as_ref().is_some_and(|extra| extra.auto_increment.unwrap_or(false))
        })
        .find(|column| {
            let leads_primary = change.new_names.first().is_some_and(|first| {
                clean(first).eq_ignore_ascii_case(&clean(&column.name))
            }) || (grouped
                && change
                    .new_names
                    .iter()
                    .any(|name| clean(name).eq_ignore_ascii_case(&clean(&column.name))));
            !leads_primary && !mysql_column_leads_kept_index(options, column)
        })
        .map(|column| {
            format!(
                "AUTO_INCREMENT column \"{}\" must lead the primary key or another kept index. MySQL/InnoDB rejects this primary key order (ERROR 1075); move the column first or lead an index with it.",
                column.name
            )
        })
}

fn unsupported_primary_key_change_warning(options: &TableStructureSqlOptions, change: &PrimaryKeyChange<'_>) -> String {
    let action = if change.old_ids.is_empty() { "Adding" } else { "Changing" };
    format!("{action} primary keys is not supported for {} from this editor.", database_label(options.database_type))
}

pub(super) fn validate_primary_key_change_scope(options: &TableStructureSqlOptions) -> Vec<String> {
    if let Some(original) = options
        .columns
        .iter()
        .find(|column| column.marked_for_drop && was_primary_key_column(column))
        .and_then(|column| column.original.as_ref())
    {
        return vec![format!("Primary key column \"{}\" cannot be dropped from this editor.", original.name)];
    }

    if let Err(message) = ordered_primary_key_columns(options) {
        return vec![message];
    }

    let Some(change) = primary_key_change(options) else { return Vec::new() };
    let capabilities = capabilities_for(options.database_type, options.driver_profile.as_deref());
    let supported =
        if change.old_ids.is_empty() { capabilities.add_primary_key } else { capabilities.alter_primary_key };
    if !supported {
        return vec![unsupported_primary_key_change_warning(options, &change)];
    }
    if capabilities.dialect == StructureDialect::Dameng && !change.old_ids.is_empty() {
        if !change.new_ids.is_empty() {
            return vec![
                "Dameng commits primary-key DDL separately. Replacing this primary key could leave the table without one if the new key is rejected.".to_string(),
            ];
        }
        if dameng_primary_key_constraint_name(options).is_none() {
            return vec![
                "Could not determine the existing Dameng primary key constraint name. Refresh the table structure and try again.".to_string(),
            ];
        }
    }

    if let Some(warning) = mysql_auto_increment_primary_key_order_error(options, &change) {
        return vec![warning];
    }
    Vec::new()
}

fn mysql_auto_increment_touches_primary_key(column: &EditableStructureColumn, change: &PrimaryKeyChange<'_>) -> bool {
    column.extra.as_ref().is_some_and(|extra| extra.auto_increment.unwrap_or(false))
        && (change.old_ids.contains(column.id.as_str()) || change.new_ids.contains(column.id.as_str()))
}

/// MySQL allows AUTO_INCREMENT only on a column that leads some key, so a column handing the
/// primary key over to another column must lose the flag in the same statement — unless an
/// already existing index that survives this change still keys it.
fn mysql_orphans_auto_increment_column(
    options: &TableStructureSqlOptions,
    column: &EditableStructureColumn,
    change: &PrimaryKeyChange<'_>,
) -> bool {
    column.original.is_some()
        && column.extra.as_ref().is_some_and(|extra| extra.auto_increment.unwrap_or(false))
        && change.old_ids.contains(column.id.as_str())
        && !change.new_ids.contains(column.id.as_str())
        && !mysql_column_leads_kept_index(options, column)
}

/// Whether a persisted, non-primary index keys this column for the whole change.
///
/// Only an index the draft leaves completely untouched counts. One created by this draft is
/// added after the column DDL, and an edited one is rebuilt as DROP + CREATE after it, so
/// neither covers the column while the coalesced ALTER runs — and the DROP would hit the very
/// same ERROR 1075. Matching is against the persisted names on both sides, so a draft that
/// swaps two column names cannot credit one column's index to the other.
///
/// This applies the InnoDB rule that the auto column must *lead* an index. MyISAM also accepts
/// it in a later position of a multi-column index; a persisted MyISAM table that keeps its
/// engine accepts grouped keys, while an unknown engine fails closed under the InnoDB rule.
fn mysql_column_leads_kept_index(options: &TableStructureSqlOptions, column: &EditableStructureColumn) -> bool {
    let Some(original_name) = column.original.as_ref().map(|original| original.name.as_str()) else {
        return false;
    };
    let grouped = mysql_alter_allows_grouped_auto_increment(options);
    options.indexes.iter().any(|index| {
        !index.marked_for_drop
            && !has_existing_index_change_for_database(index, options.database_type)
            && index.original.as_ref().is_some_and(|original| {
                !original.is_primary
                    && original.columns.iter().enumerate().any(|(position, name)| {
                        (grouped || position == 0) && clean(name).eq_ignore_ascii_case(original_name)
                    })
            })
    })
}

fn without_auto_increment(column: &EditableStructureColumn) -> EditableStructureColumn {
    let mut cleared = column.clone();
    if let Some(extra) = cleared.extra.as_mut() {
        extra.auto_increment = Some(false);
    }
    cleared
}

/// Keep sort directions attached to the persisted column identity even when
/// a draft renames and reorders a composite primary key in the same change.
fn replacement_primary_key_parts(
    options: &TableStructureSqlOptions,
    primary: &super::types::IndexInfo,
    dialect: StructureDialect,
) -> Option<String> {
    let original: Vec<_> = options.columns.iter().filter(|column| was_primary_key_column(column)).collect();
    let ids = map_primary_index_column_ids(primary, &original)?;
    if ids.len() != primary.key_directions.len()
        || primary.key_directions.iter().any(|dir| !matches!(dir.as_str(), "ASC" | "DESC"))
    {
        return None;
    }
    let mut keys = Vec::new();
    for column in ordered_primary_key_columns(options).ok()? {
        let name = quote_ident_with(dialect, &column.name, options.identifier_quote.as_deref());
        let direction = if was_primary_key_column(column) {
            let position = ids.iter().position(|id| *id == column.id)?;
            &primary.key_directions[position]
        } else {
            "ASC"
        };
        if dialect == StructureDialect::Mysql && direction == "ASC" {
            keys.push(name);
        } else {
            keys.push(format!("{name} {direction}"));
        }
    }
    Some(keys.join(", "))
}

pub(super) fn build_primary_key_sql(
    options: &TableStructureSqlOptions,
    dialect: StructureDialect,
    table: &str,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    let capabilities = capabilities_for(options.database_type, options.driver_profile.as_deref());

    // Membership by draft id (set equality) plus the explicit key order when the
    // draft carries one: a pure rename of the same key columns is not a PK change,
    // but a reorder against the persisted key order is. A draft that drops a PK
    // column is also rejected here.
    let Some(change) = primary_key_change(options) else { return Vec::new() };

    let supported =
        if change.old_ids.is_empty() { capabilities.add_primary_key } else { capabilities.alter_primary_key };
    if !supported {
        warnings.push(unsupported_primary_key_change_warning(options, &change));
        return Vec::new();
    }

    // PostgreSQL and SQL Server replace the persisted primary key by constraint name (neither
    // engine has a dependable default naming rule), so the name must come from index metadata.
    let persisted_primary_key = match options.database_type {
        Some(DatabaseType::Postgres) | Some(DatabaseType::SqlServer) if !change.old_ids.is_empty() => {
            let mut primary_indexes = options
                .indexes
                .iter()
                .filter_map(|index| index.original.as_ref().filter(|original| original.is_primary));
            match (primary_indexes.next(), primary_indexes.next()) {
                (Some(primary_index), None) if !primary_index.name.is_empty() => Some(primary_index),
                _ => {
                    let engine = if options.database_type == Some(DatabaseType::SqlServer) {
                        "SQL Server"
                    } else {
                        "PostgreSQL"
                    };
                    warnings.push(format!(
                        "Could not determine the existing {engine} primary key constraint name. Refresh the table structure and try again."
                    ));
                    return Vec::new();
                }
            }
        }
        _ => None,
    };

    let persisted_primary_key_name = if dialect == StructureDialect::Dameng {
        dameng_primary_key_constraint_name(options)
    } else {
        persisted_primary_key.map(|index| index.name.as_str())
    };
    let mut sqlserver_definition = None;
    if dialect == StructureDialect::SqlServer && options.primary_key_columns.is_some() && !change.new_names.is_empty() {
        if let Some(primary) = persisted_primary_key {
            sqlserver_definition =
                primary.index_type.as_deref().filter(|kind| matches!(*kind, "CLUSTERED" | "NONCLUSTERED")).and_then(
                    |kind| {
                        replacement_primary_key_parts(options, primary, dialect).map(|keys| format!("{kind} ({keys})"))
                    },
                );
            if sqlserver_definition.is_none() {
                warnings.push(
                    "Cannot rebuild the SQL Server primary key without its index type and column directions. Refresh the table structure and try again.".to_string(),
                );
                return Vec::new();
            }
        }
    }
    let mut statements = Vec::new();
    if !change.old_ids.is_empty() {
        let Some(drop_sql) = drop_primary_key_statement(dialect, table, options, persisted_primary_key_name) else {
            warnings.push(format!(
                "Changing primary keys is not supported for {} from this editor.",
                database_label(options.database_type)
            ));
            return Vec::new();
        };
        statements.push(drop_sql);
    }

    if !change.new_names.is_empty() {
        let identifier_quote = options.identifier_quote.as_deref();
        let definition = sqlserver_definition.unwrap_or_else(|| {
            let pk_list = change
                .new_names
                .iter()
                .map(|name| quote_ident_with(dialect, name, identifier_quote))
                .collect::<Vec<_>>()
                .join(", ");
            format!("({pk_list})")
        });
        // DM8: ADD [CONSTRAINT name] PRIMARY KEY; anonymous form matches Navicat/DBeaver/MySQL editors.
        // A pure add (no previous key to replace) may carry a user-supplied name; a replacement
        // keeps the persisted name so Postgres/SqlServer DROP + ADD stays on the same constraint.
        let constraint = if change.old_ids.is_empty() {
            new_primary_key_constraint_clause(options, dialect)
        } else {
            persisted_primary_key_name
                .map(|name| format!("CONSTRAINT {} ", quote_ident_with(dialect, name, identifier_quote)))
                .unwrap_or_default()
        };
        statements.push(format!("ALTER TABLE {table} ADD {constraint}PRIMARY KEY {definition};"));
    }

    statements
}

/// `"CONSTRAINT <name> "` for a user-supplied primary key name, or empty when
/// the name is blank or the dialect does not persist PK constraint names.
pub(super) fn new_primary_key_constraint_clause(
    options: &TableStructureSqlOptions,
    dialect: StructureDialect,
) -> String {
    options
        .primary_key_name
        .as_deref()
        .map(clean)
        .filter(|name| !name.is_empty())
        .filter(|_| supports_named_primary_key(dialect))
        .map(|name| {
            format!(
                "CONSTRAINT {} ",
                quote_new_ident_with(options.database_type, dialect, &name, options.identifier_quote.as_deref())
            )
        })
        .unwrap_or_default()
}

fn dameng_primary_key_constraint_name(options: &TableStructureSqlOptions) -> Option<&str> {
    let mut primary_indexes =
        options.indexes.iter().filter_map(|index| index.original.as_ref().filter(|original| original.is_primary));
    let original = primary_indexes.next()?;
    if primary_indexes.next().is_some() {
        return None;
    }
    original.primary_key_constraint_name.as_deref().filter(|name| !name.is_empty())
}

/// Dialect-specific DROP for an existing primary key.
///
/// - MySQL: `DROP PRIMARY KEY`
/// - Dameng (DM8): DROP CONSTRAINT uses the separately introspected PK name and
///   retains the server's default RESTRICT behavior. The server rejects clustered keys.
/// - Postgres: `DROP CONSTRAINT <persisted primary index name>` for PostgreSQL;
///   other Postgres-compatible engines retain the existing default-name behavior.
/// - SQL Server: `DROP CONSTRAINT <persisted primary index name>`; the caller resolves the name
///   from the index metadata (server-generated names like `PK__orders__3213E83F` have no rule).
fn drop_primary_key_statement(
    dialect: StructureDialect,
    table: &str,
    options: &TableStructureSqlOptions,
    persisted_primary_key_name: Option<&str>,
) -> Option<String> {
    match dialect {
        StructureDialect::Postgres => {
            let fallback_name;
            let pk_name = if let Some(name) = persisted_primary_key_name {
                name
            } else {
                let raw_table = options.table_name.split('.').next_back().unwrap_or(&options.table_name);
                fallback_name = format!("{}_pkey", clean(raw_table));
                &fallback_name
            };
            Some(format!(
                "ALTER TABLE {table} DROP CONSTRAINT {};",
                quote_ident_with(dialect, pk_name, options.identifier_quote.as_deref())
            ))
        }
        StructureDialect::SqlServer | StructureDialect::Dameng => {
            let pk_name = persisted_primary_key_name?;
            Some(format!("ALTER TABLE {table} DROP CONSTRAINT {};", quote_ident(dialect, pk_name)))
        }
        // 神通 Oscar 实测支持 `ALTER TABLE ... DROP PRIMARY KEY`（与 MySQL 一致）。
        StructureDialect::Mysql | StructureDialect::Sundb | StructureDialect::Oscar => {
            Some(format!("ALTER TABLE {table} DROP PRIMARY KEY;"))
        }
        _ => None,
    }
}

fn sqlserver_computed_rebuild_dependencies(options: &TableStructureSqlOptions, column_name: &str) -> Vec<String> {
    let mut dependencies = Vec::new();
    for index in &options.indexes {
        let Some(original) = index.original.as_ref() else {
            continue;
        };
        if original.is_primary {
            continue;
        }
        let references_column = original
            .columns
            .iter()
            .chain(original.included_columns.iter().flatten())
            .any(|candidate| clean(candidate).eq_ignore_ascii_case(column_name));
        if references_column && !dependencies.iter().any(|existing| existing == &original.name) {
            dependencies.push(original.name.clone());
        }
    }
    for fk in &options.foreign_keys {
        let Some(original) = fk.original.as_ref() else {
            continue;
        };
        let references_column =
            original.column.split(',').any(|candidate| clean(candidate).eq_ignore_ascii_case(column_name));
        if references_column && !dependencies.iter().any(|existing| existing == &original.name) {
            dependencies.push(original.name.clone());
        }
    }
    dependencies
}

pub(super) fn build_add_column_sql(
    dialect: StructureDialect,
    database_type: Option<crate::models::connection::DatabaseType>,
    supports_comments: bool,
    table: &str,
    column: &EditableStructureColumn,
    position_clause: &str,
    schema: Option<&str>,
    table_name: &str,
    driver_profile: Option<&str>,
    identifier_quote: Option<&str>,
) -> Vec<String> {
    let definition = column_definition_with(dialect, column, database_type, identifier_quote);
    let mut statements = if matches!(database_type, Some(DatabaseType::Transwarp | DatabaseType::Spark)) {
        vec![format!("ALTER TABLE {table} ADD COLUMNS ({definition});")]
    } else if is_oracle_like(dialect) || matches!(dialect, StructureDialect::Informix | StructureDialect::SapHana) {
        vec![format!("ALTER TABLE {table} ADD ({definition});")]
    } else {
        let add_keyword = if dialect == StructureDialect::SqlServer
            || database_type == Some(crate::models::connection::DatabaseType::Kingbase)
        {
            "ADD"
        } else {
            "ADD COLUMN"
        };
        vec![format!("ALTER TABLE {table} {add_keyword} {definition}{position_clause};")]
    };
    if supports_comments
        && matches!(
            dialect,
            StructureDialect::Postgres
                | StructureDialect::Sundb
                | StructureDialect::Oracle
                | StructureDialect::Dameng
                | StructureDialect::Oscar
                | StructureDialect::Db2
                | StructureDialect::SapHana
        )
        && !clean(&column.comment).is_empty()
    {
        statements.push(format!(
            "COMMENT ON COLUMN {table}.{} IS {};",
            quote_ident_with(dialect, &column.name, identifier_quote),
            quote_string(&clean(&column.comment))
        ));
    }
    if dialect == StructureDialect::ClickHouse && !clean(&column.comment).is_empty() {
        statements.push(format!(
            "ALTER TABLE {table} COMMENT COLUMN {} {};",
            quote_ident_with(dialect, &column.name, identifier_quote),
            quote_string(&clean(&column.comment))
        ));
    }
    if dialect == StructureDialect::SqlServer && !clean(&column.comment).is_empty() {
        statements.extend(build_sqlserver_column_comment_sql_for_profile(
            table,
            schema,
            table_name,
            &column.name,
            &column.comment,
            driver_profile,
        ));
    }
    statements
}

pub(super) fn build_drop_column_sql(
    dialect: StructureDialect,
    table: &str,
    original: &ColumnInfo,
    identifier_quote: Option<&str>,
) -> Vec<String> {
    let column_name = &original.name;
    if dialect == StructureDialect::Sundb {
        return vec![format!(
            "ALTER TABLE {table} SET UNUSED {};",
            quote_ident_with(dialect, column_name, identifier_quote)
        )];
    }
    if matches!(dialect, StructureDialect::Informix | StructureDialect::SapHana) {
        return vec![format!(
            "ALTER TABLE {table} DROP ({});",
            quote_ident_with(dialect, column_name, identifier_quote)
        )];
    }
    let mut statements = Vec::new();
    // SQL Server refuses to drop a column that a default constraint still depends on (error 5074).
    if dialect == StructureDialect::SqlServer && !normalize_default(original.column_default.as_ref()).is_empty() {
        statements.push(build_sqlserver_drop_default_constraint_sql(table, column_name));
    }
    statements
        .push(format!("ALTER TABLE {table} DROP COLUMN {};", quote_ident_with(dialect, column_name, identifier_quote)));
    statements
}

pub(super) fn column_position_clause(
    dialect: StructureDialect,
    columns: &[&EditableStructureColumn],
    index: usize,
) -> String {
    if !matches!(dialect, StructureDialect::Mysql | StructureDialect::ClickHouse) {
        return String::new();
    }
    if index == 0 {
        return " FIRST".to_string();
    }
    format!(" AFTER {}", quote_ident(dialect, columns.get(index - 1).map(|column| column.name.as_str()).unwrap_or("")))
}

pub(super) fn original_active_column_order(columns: &[&EditableStructureColumn]) -> Vec<String> {
    let mut original_columns: Vec<_> = columns
        .iter()
        .filter(|column| column.original.is_some() && column.original_position.is_some())
        .copied()
        .collect();
    original_columns.sort_by_key(|column| column.original_position.unwrap_or(0));
    original_columns.into_iter().map(|column| column.id.clone()).collect()
}

/// Returns the ids of existing columns that must be explicitly moved to reach the target order.
///
/// The function keeps the longest subsequence of existing columns whose relative order is already
/// correct, and marks only the remaining columns for FIRST/AFTER reordering SQL.
pub(super) fn planned_existing_column_move_ids(columns: &[&EditableStructureColumn]) -> HashSet<String> {
    // Only existing columns with an original position participate in move planning.
    // Newly added columns are positioned directly from the target order.
    let reorderable_columns: Vec<_> = columns
        .iter()
        .filter_map(|column| {
            column
                .original
                .as_ref()
                .zip(column.original_position)
                .map(|_| (column.id.as_str(), column.original_position.unwrap_or(0)))
        })
        .collect();
    if reorderable_columns.len() < 2 {
        return HashSet::new();
    }

    // Map the target order back to original positions, then keep the largest increasing subsequence.
    let original_positions: Vec<_> = reorderable_columns.iter().map(|(_, position)| *position).collect();
    // Columns inside the LIS can stay where they are; everything else needs an explicit move.
    let kept_indices: HashSet<_> = longest_increasing_subsequence_indices(&original_positions).into_iter().collect();

    reorderable_columns
        .into_iter()
        .enumerate()
        .filter(|(index, _)| !kept_indices.contains(index))
        .map(|(_, (column_id, _))| column_id.to_string())
        .collect()
}

/// Returns the indices of one longest increasing subsequence within `values`.
///
/// In the reorder planner, an increasing subsequence represents existing columns whose relative
/// order still matches the original table layout, so they can remain untouched.
fn longest_increasing_subsequence_indices(values: &[usize]) -> Vec<usize> {
    if values.is_empty() {
        return Vec::new();
    }

    // O(n^2) is sufficient here because table editors deal with relatively small column counts
    // and the simpler implementation is easier to maintain.
    let mut lengths = vec![1; values.len()];
    let mut previous = vec![None; values.len()];
    let mut best_end_index = 0;

    for current_index in 0..values.len() {
        for previous_index in 0..current_index {
            if values[previous_index] < values[current_index] && lengths[previous_index] + 1 > lengths[current_index] {
                lengths[current_index] = lengths[previous_index] + 1;
                previous[current_index] = Some(previous_index);
            }
        }

        if lengths[current_index] > lengths[best_end_index] {
            best_end_index = current_index;
        }
    }

    // Reconstruct the subsequence by following the predecessor chain backwards.
    let mut indices = Vec::new();
    let mut cursor = Some(best_end_index);
    while let Some(index) = cursor {
        indices.push(index);
        cursor = previous[index];
    }
    indices.reverse();
    indices
}

pub(super) fn active_previous_column_id<'a>(columns: &[&'a EditableStructureColumn], index: usize) -> Option<&'a str> {
    if index == 0 {
        None
    } else {
        columns.get(index - 1).map(|column| column.id.as_str())
    }
}

pub(super) fn simulated_column_position_changed(
    simulated_column_order: &[String],
    column_id: &str,
    desired_previous_column_id: Option<&str>,
) -> bool {
    let Some(index) = simulated_column_order.iter().position(|id| id == column_id) else {
        return false;
    };
    let current_previous_column_id = if index == 0 { None } else { Some(simulated_column_order[index - 1].as_str()) };
    current_previous_column_id != desired_previous_column_id
}

pub(super) fn apply_simulated_column_position(
    simulated_column_order: &mut Vec<String>,
    column_id: &str,
    desired_previous_column_id: Option<&str>,
) {
    if let Some(index) = simulated_column_order.iter().position(|id| id == column_id) {
        simulated_column_order.remove(index);
    }
    let index = desired_previous_column_id
        .and_then(|previous_id| simulated_column_order.iter().position(|id| id == previous_id).map(|index| index + 1))
        .unwrap_or(0);
    simulated_column_order.insert(index, column_id.to_string());
}
