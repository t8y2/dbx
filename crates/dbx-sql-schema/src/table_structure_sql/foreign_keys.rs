use super::dialect::{database_label, StructureDialect};
use super::types::{EditableStructureForeignKey, ForeignKeyInfo, TableStructureSqlOptions};
use super::util::{clean, qualified_new_table_with, qualified_table_with, quote_ident_with, quote_new_ident_with};

pub(super) fn build_foreign_key_sql(options: &TableStructureSqlOptions, warnings: &mut Vec<String>) -> Vec<String> {
    build_foreign_key_sql_with_mode(options, warnings, false)
}

pub(super) fn build_foreign_key_sql_for_new_table(
    options: &TableStructureSqlOptions,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    build_foreign_key_sql_with_mode(options, warnings, true)
}

fn build_foreign_key_sql_with_mode(
    options: &TableStructureSqlOptions,
    warnings: &mut Vec<String>,
    for_new_table: bool,
) -> Vec<String> {
    if options.foreign_keys.is_empty() {
        return Vec::new();
    }

    let database_label = database_label(options.database_type);
    let capabilities = super::dialect::capabilities_for(options.database_type, options.driver_profile.as_deref());
    let dialect = capabilities.dialect;
    if !capabilities.foreign_key {
        if has_foreign_key_edits(&options.foreign_keys) {
            warnings.push(format!("Editing foreign keys is not supported for {database_label} from this editor."));
        }
        return Vec::new();
    }

    let identifier_quote = options.identifier_quote.as_deref();
    let table = if for_new_table {
        qualified_new_table_with(
            options.database_type,
            dialect,
            options.schema.as_deref(),
            &options.table_name,
            identifier_quote,
        )
    } else {
        qualified_table_with(dialect, options.schema.as_deref(), &options.table_name, identifier_quote)
    };
    let mut statements = Vec::new();

    for foreign_key in &options.foreign_keys {
        if foreign_key.marked_for_drop {
            if let Some(original) = &foreign_key.original {
                statements.push(drop_foreign_key_sql(dialect, &table, &original.name, identifier_quote));
            }
            continue;
        }

        if let Some(original) = &foreign_key.original {
            if !has_foreign_key_change(foreign_key, original) {
                continue;
            }
            statements.push(drop_foreign_key_sql(dialect, &table, &original.name, identifier_quote));
        }

        if let Some(sql) = create_foreign_key_sql(
            options.database_type,
            dialect,
            &table,
            foreign_key,
            warnings,
            for_new_table,
            identifier_quote,
        ) {
            statements.push(sql);
        }
    }

    statements
}

fn has_foreign_key_edits(foreign_keys: &[EditableStructureForeignKey]) -> bool {
    foreign_keys.iter().any(|foreign_key| {
        if foreign_key.marked_for_drop {
            return foreign_key.original.is_some();
        }

        match &foreign_key.original {
            Some(original) => has_foreign_key_change(foreign_key, original),
            None => has_foreign_key_definition(foreign_key),
        }
    })
}

fn has_foreign_key_definition(foreign_key: &EditableStructureForeignKey) -> bool {
    !clean(&foreign_key.name).is_empty()
        || !clean(&foreign_key.column).is_empty()
        || !clean(&foreign_key.ref_schema).is_empty()
        || !clean(&foreign_key.ref_table).is_empty()
        || !clean(&foreign_key.ref_column).is_empty()
        || !clean(&foreign_key.on_update).is_empty()
        || !clean(&foreign_key.on_delete).is_empty()
}

fn has_foreign_key_change(foreign_key: &EditableStructureForeignKey, original: &ForeignKeyInfo) -> bool {
    clean(&foreign_key.name) != clean(&original.name)
        || clean(&foreign_key.column) != clean(&original.column)
        || clean(&foreign_key.ref_schema) != clean(original.ref_schema.as_deref().unwrap_or(""))
        || clean(&foreign_key.ref_table) != clean(&original.ref_table)
        || clean(&foreign_key.ref_column) != clean(&original.ref_column)
        || normalize_action(&foreign_key.on_update) != normalize_action(original.on_update.as_deref().unwrap_or(""))
        || normalize_action(&foreign_key.on_delete) != normalize_action(original.on_delete.as_deref().unwrap_or(""))
}

fn drop_foreign_key_sql(dialect: StructureDialect, table: &str, name: &str, identifier_quote: Option<&str>) -> String {
    match dialect {
        StructureDialect::Mysql => {
            format!("ALTER TABLE {table} DROP FOREIGN KEY {};", quote_ident_with(dialect, name, identifier_quote))
        }
        StructureDialect::Postgres
        | StructureDialect::Oracle
        | StructureDialect::Dameng
        | StructureDialect::SqlServer => {
            format!("ALTER TABLE {table} DROP CONSTRAINT {};", quote_ident_with(dialect, name, identifier_quote))
        }
        _ => unreachable!("foreign key SQL requested for unsupported dialect"),
    }
}

fn create_foreign_key_sql(
    database_type: Option<crate::models::connection::DatabaseType>,
    dialect: StructureDialect,
    table: &str,
    foreign_key: &EditableStructureForeignKey,
    warnings: &mut Vec<String>,
    for_new_table: bool,
    identifier_quote: Option<&str>,
) -> Option<String> {
    let name = clean(&foreign_key.name);
    let columns = identifier_list(&foreign_key.column);
    let ref_table = clean(&foreign_key.ref_table);
    let ref_columns = identifier_list(&foreign_key.ref_column);
    if name.is_empty() || columns.is_empty() || ref_table.is_empty() || ref_columns.is_empty() {
        warnings.push("Foreign key name, column, referenced table, and referenced column are required.".to_string());
        return None;
    }
    if columns.len() != ref_columns.len() {
        warnings.push(format!("Foreign key \"{name}\" must have the same number of local and referenced columns."));
        return None;
    }

    let ref_target = if clean(&foreign_key.ref_schema).is_empty() {
        quote_ident_with(dialect, &ref_table, identifier_quote)
    } else {
        format!(
            "{}.{}",
            quote_ident_with(dialect, &foreign_key.ref_schema, identifier_quote),
            quote_ident_with(dialect, &ref_table, identifier_quote)
        )
    };

    let constraint_name = if for_new_table {
        quote_new_ident_with(database_type, dialect, &name, identifier_quote)
    } else {
        quote_ident_with(dialect, &name, identifier_quote)
    };
    let local_columns = columns
        .iter()
        .map(|column| {
            if for_new_table {
                quote_new_ident_with(database_type, dialect, column, identifier_quote)
            } else {
                quote_ident_with(dialect, column, identifier_quote)
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let referenced_columns = ref_columns
        .iter()
        .map(|column| quote_ident_with(dialect, column, identifier_quote))
        .collect::<Vec<_>>()
        .join(", ");
    let mut sql = format!(
        "ALTER TABLE {table} ADD CONSTRAINT {constraint_name} FOREIGN KEY ({local_columns}) REFERENCES {ref_target} ({referenced_columns})"
    );

    if let Some(action) = action_clause(dialect, "ON DELETE", &foreign_key.on_delete, warnings) {
        sql.push(' ');
        sql.push_str(&action);
    }
    if let Some(action) = action_clause(dialect, "ON UPDATE", &foreign_key.on_update, warnings) {
        sql.push(' ');
        sql.push_str(&action);
    }
    sql.push(';');
    Some(sql)
}

fn action_clause(dialect: StructureDialect, prefix: &str, value: &str, warnings: &mut Vec<String>) -> Option<String> {
    let action = normalize_action(value);
    if action.is_empty() {
        return None;
    }
    if dialect == StructureDialect::Dameng && action == "SET DEFAULT" {
        return Some(format!("{prefix} {action}"));
    }
    if dialect == StructureDialect::SqlServer && action == "RESTRICT" {
        return Some(format!("{prefix} NO ACTION"));
    }
    if dialect == StructureDialect::Oracle {
        if prefix == "ON UPDATE" {
            if action != "NO ACTION" {
                warnings.push(format!("Oracle does not support {prefix} {action}."));
            }
            return None;
        }
        return match action.as_str() {
            "CASCADE" | "SET NULL" => Some(format!("{prefix} {action}")),
            "NO ACTION" => None,
            _ => {
                warnings.push(format!("Unsupported Oracle foreign key action \"{}\".", clean(value)));
                None
            }
        };
    }
    match action.as_str() {
        "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION" => Some(format!("{prefix} {action}")),
        _ => {
            warnings.push(format!("Unsupported foreign key action \"{}\".", clean(value)));
            None
        }
    }
}

fn normalize_action(value: &str) -> String {
    clean(value).split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase()
}

fn identifier_list(value: &str) -> Vec<String> {
    value.split(',').map(clean).filter(|value| !value.is_empty()).collect()
}

// The generic editor represents composite keys as comma-separated pairs. Validate the
// replacement before emitting any DDL, especially the DROP of an existing constraint.
pub(super) fn dameng_foreign_key_error(options: &TableStructureSqlOptions) -> Option<String> {
    if options.database_type != Some(crate::models::connection::DatabaseType::Dameng)
        || !has_foreign_key_edits(&options.foreign_keys)
    {
        return None;
    }
    let valid_rule =
        |rule: &str| matches!(normalize_action(rule).as_str(), "CASCADE" | "SET NULL" | "SET DEFAULT" | "NO ACTION");
    let mut originals = std::collections::HashSet::new();
    for old in options.foreign_keys.iter().filter_map(|fk| fk.original.as_ref()) {
        if old.name.trim().is_empty() || old.name.trim() != old.name || !originals.insert(old.name.as_str()) {
            return Some("Missing or ambiguous Dameng foreign key identity.".into());
        }
    }
    let mut names = std::collections::HashSet::new();
    for fk in &options.foreign_keys {
        if fk.marked_for_drop {
            // The builder emits statements in input order. Only an earlier
            // explicit DROP frees a name for a subsequent replacement.
            if let Some(old) = &fk.original {
                originals.remove(old.name.as_str());
            }
            continue;
        }
        let name = fk.name.trim();
        // Replacements are emitted one key at a time. A name still owned by a
        // different constraint would fail at ADD after the previous DROP.
        if originals.contains(name) && fk.original.as_ref().map(|old| old.name.as_str()) != Some(name) {
            return Some(format!("Apply changes to the existing Dameng foreign key {name} before reusing its name."));
        }
        if name.is_empty() || fk.name != name || !names.insert(name) {
            return Some("Dameng foreign key names must be nonempty and unique.".into());
        }
        if let Some(old) = &fk.original {
            if !has_foreign_key_change(fk, old) {
                continue;
            }
            let schema = old.ref_schema.as_deref().unwrap_or_default();
            if schema.trim().is_empty()
                || schema != schema.trim()
                || old.ref_table.trim().is_empty()
                || old.ref_table != old.ref_table.trim()
                || !old.on_update.as_deref().is_some_and(valid_rule)
                || !old.on_delete.as_deref().is_some_and(valid_rule)
            {
                return Some(format!(
                    "Cannot replace Dameng foreign key {name} without its referenced schema and referential actions."
                ));
            }
        }
        if fk.ref_table.trim().is_empty()
            || fk.ref_schema.trim().is_empty()
            || fk.ref_table != fk.ref_table.trim()
            || fk.ref_schema != fk.ref_schema.trim()
            || [&fk.on_delete, &fk.on_update].iter().any(|rule| !rule.is_empty() && !valid_rule(rule))
        {
            return Some(format!("Check the referenced table and actions for Dameng foreign key {name}."));
        }
        let local: Vec<_> = fk.column.split(',').map(str::trim).collect();
        let remote: Vec<_> = fk.ref_column.split(',').map(str::trim).collect();
        let invalid = |cols: &[&str]| {
            let mut unique = std::collections::HashSet::new();
            cols.iter().any(|column| column.is_empty() || !unique.insert(*column))
        };
        if local.len() != remote.len()
            || invalid(&local)
            || invalid(&remote)
            || local
                .iter()
                .any(|column| !options.columns.iter().any(|c| !c.marked_for_drop && c.name.trim() == *column))
        {
            return Some(format!("Check local and referenced column pairs for Dameng foreign key {name}."));
        }
    }
    None
}
