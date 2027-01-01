use super::column_format::{
    clickhouse_column_type, column_data_type, column_definition, has_dameng_identity,
    is_dameng_identity_compatible_type, is_mysql_character_data_type, is_sqlserver_computed_column_draft,
    is_sqlserver_computed_explicit_removal, normalize_generation_expression, normalize_mysql_generated_storage,
    normalize_sqlserver_computed_persisted, original_is_mysql_generated_column, original_is_sqlserver_computed_column,
    original_is_sqlserver_computed_column_extra, original_mysql_generated_clause, original_mysql_generated_values,
    original_sqlserver_computed_clause, original_sqlserver_computed_values, sqlserver_computed_clause,
    strip_outer_parentheses, validate_sqlserver_computed_column,
};
use super::columns::{build_add_column_sql, build_drop_column_sql};
use super::comments::build_sqlserver_column_comment_sql_for_profile;
use super::dialect::{capabilities_for, database_label, StructureDialect};
use super::types::{ColumnIdentity, EditableStructureColumn, SingleColumnAlterSqlOptions, TableStructureSqlResult};
use super::util::{
    clean, format_default_for_sql, is_protected_manticore_id_column, normalize_default, original_comment,
    original_default, qualified_table_with, quote_ident, quote_ident_with, quote_string,
};
use super::validation::mysql_literal_default_error;
use crate::table_structure_sql::ColumnExtra;

const SINGLE_COLUMN_ADD_PREVIEW_ID_PREFIX: &str = "ddl-preview:";
const SINGLE_COLUMN_ALTER_PREVIEW_ID_PREFIX: &str = "ddl-alter-preview:";

fn single_column_literal_default_error(options: &SingleColumnAlterSqlOptions) -> Option<String> {
    mysql_literal_default_error(options.database_type, options.driver_profile.as_deref(), false, &options.column)
}

pub fn build_single_column_alter_sql(options: SingleColumnAlterSqlOptions) -> TableStructureSqlResult {
    let capabilities = capabilities_for(options.database_type, options.driver_profile.as_deref());
    let dialect = capabilities.dialect;
    let identifier_quote = options.identifier_quote.as_deref();
    let table = qualified_table_with(dialect, options.schema.as_deref(), &options.table_name, identifier_quote);
    let database_label = database_label(options.database_type);
    let mut warnings = Vec::new();
    let mut statements = Vec::new();

    if options.column.marked_for_drop {
        let Some(original) = &options.column.original else {
            warnings.push("No original column info available.".to_string());
            return TableStructureSqlResult { statements, warnings };
        };
        if !capabilities.drop_column {
            warnings.push(format!("Dropping columns is not supported for {database_label} from this editor."));
            return TableStructureSqlResult { statements, warnings };
        }
        if original.is_primary_key {
            warnings.push(format!("Primary key column \"{}\" cannot be dropped from this editor.", original.name));
            return TableStructureSqlResult { statements, warnings };
        }
        if is_protected_manticore_id_column(dialect, &original.name) {
            warnings.push("Manticore Search id column cannot be dropped from this editor.".to_string());
            return TableStructureSqlResult { statements, warnings };
        }
        statements.extend(build_drop_column_sql(dialect, &table, original, identifier_quote));
        return TableStructureSqlResult { statements, warnings };
    }

    let kingbase_mysql = super::column_format::kingbase_mysql(options.database_type, identifier_quote);
    if options.database_type == Some(crate::models::connection::DatabaseType::Kingbase) {
        if let Some(warning) = super::column_format::kingbase_column_error(
            identifier_quote,
            std::slice::from_ref(&options.column),
            Some(&options.column.id),
            options.column.is_primary_key
                != options.column.original.as_ref().is_some_and(|original| original.is_primary_key),
        ) {
            return TableStructureSqlResult { statements, warnings: vec![warning] };
        }
        if kingbase_mysql
            && kingbase_auto_increment_changed(&options.column)
            && options.column.extra.as_ref().is_some_and(|extra| extra.auto_increment == Some(true))
            && !options.column.original.as_ref().is_some_and(|c| c.is_primary_key)
        {
            warnings.push("Apply AUTO_INCREMENT together with the primary key in the table structure editor.".into());
            return TableStructureSqlResult { statements, warnings };
        }
    }

    // The sidebar marks field-DDL previews explicitly in the draft id. Keep
    // `original` in that request so generated-column expressions can be copied
    // into the ADD definition without changing the meaning of position data
    // for existing API callers.
    if options.column.id.starts_with(SINGLE_COLUMN_ADD_PREVIEW_ID_PREFIX) {
        if dialect == StructureDialect::Db2 {
            if let Some(error) = db2_add_column_error(&options.column) {
                return TableStructureSqlResult { statements, warnings: vec![error] };
            }
        }
        if !capabilities.add_column {
            warnings.push(format!("Adding columns is not supported for {database_label} from this editor."));
            return TableStructureSqlResult { statements, warnings };
        }
        if options.column.name.trim().is_empty() {
            warnings.push("Column name cannot be empty.".to_string());
            return TableStructureSqlResult { statements, warnings };
        }
        let sqlserver_computed =
            dialect == StructureDialect::SqlServer && is_sqlserver_computed_column_draft(&options.column);
        if options.column.data_type.trim().is_empty() && !sqlserver_computed {
            warnings.push("Column type cannot be empty.".to_string());
            return TableStructureSqlResult { statements, warnings };
        }
        if dialect == StructureDialect::SqlServer {
            if let Some(warning) = validate_sqlserver_computed_column(&options.column) {
                warnings.push(warning);
                return TableStructureSqlResult { statements, warnings };
            }
        }
        if dialect == StructureDialect::Sqlite && options.column.is_primary_key {
            warnings.push(format!("SQLite cannot add primary key column \"{}\" with ADD COLUMN.", options.column.name));
            return TableStructureSqlResult { statements, warnings };
        }
        if (dialect == StructureDialect::Mysql || kingbase_mysql)
            && options.column.extra.as_ref().is_some_and(|extra| extra.auto_increment == Some(true))
        {
            warnings.push(format!(
                "The ADD COLUMN preview for \"{}\" cannot include AUTO_INCREMENT without a key.",
                options.column.name
            ));
            return TableStructureSqlResult { statements, warnings };
        }
        if let Some(warning) = single_column_literal_default_error(&options) {
            warnings.push(warning);
            return TableStructureSqlResult { statements, warnings };
        }
        if !capabilities.comment && !clean(&options.column.comment).is_empty() {
            warnings.push(format!(
                "Column comments are not supported for {database_label} from this editor; the comment for \"{}\" was ignored.",
                options.column.name
            ));
        }
        statements.extend(build_add_column_sql(
            dialect,
            options.database_type,
            capabilities.comment,
            &table,
            &options.column,
            "",
            options.schema.as_deref(),
            &options.table_name,
            options.driver_profile.as_deref(),
            identifier_quote,
        ));
        return TableStructureSqlResult { statements, warnings };
    }

    let Some(original) = &options.column.original else {
        warnings.push(
            "This column has no original state — ALTER statements are only available for existing columns.".to_string(),
        );
        return TableStructureSqlResult { statements, warnings };
    };

    // A grid copy is a full definition of an existing key, not a request
    // to enable AUTO_INCREMENT. Keep real edits on the normal diff path.
    if kingbase_mysql
        && options.column.id.starts_with(SINGLE_COLUMN_ALTER_PREVIEW_ID_PREFIX)
        && original.extra.as_deref().is_some_and(|extra| extra.trim().eq_ignore_ascii_case("auto_increment"))
        && options.column.extra.as_ref().is_some_and(|extra| extra.auto_increment == Some(true))
    {
        statements.extend(build_mysql_existing_column_sql(&table, &options.column, ""));
        return TableStructureSqlResult { statements, warnings };
    }
    if !has_existing_column_attribute_change(&options.column) && !has_column_extra_change(dialect, &options.column) {
        warnings.push("No changes detected for this column.".to_string());
        return TableStructureSqlResult { statements, warnings };
    }
    if let Some(warning) = single_column_literal_default_error(&options) {
        warnings.push(warning);
        return TableStructureSqlResult { statements, warnings };
    }

    let has_rename = options.column.name != original.name;
    if dialect == StructureDialect::Spark && options.column.name.trim() != original.name {
        warnings.push("Rename Spark columns in the table structure editor so DBX can check partition rules.".into());
        return TableStructureSqlResult { statements, warnings };
    }
    let has_comment_change = clean(&options.column.comment) != original_comment(&options.column);
    let has_attribute_change = options.column.data_type.trim() != original.data_type.trim()
        || options.column.is_nullable != original.is_nullable
        || normalize_default(Some(&options.column.default_value)) != original_default(&options.column)
        || (has_comment_change && capabilities.comment)
        || (is_mysql_character_data_type(&options.column.data_type)
            && (options.column.character_set.trim() != original.character_set.as_deref().unwrap_or("")
                || options.column.collation.trim() != original.collation.as_deref().unwrap_or("")));

    if has_comment_change && !capabilities.comment {
        warnings.push(format!(
            "Column comments are not supported for {database_label} from this editor; the comment change for \"{}\" was ignored.",
            original.name
        ));
    }

    if has_rename && !capabilities.rename_column {
        warnings.push(format!("Renaming columns is not supported for {database_label} from this editor."));
    }
    if has_attribute_change && !capabilities.alter_existing_column && dialect != StructureDialect::Sqlite {
        warnings.push(format!("Editing existing columns is not supported for {database_label} yet."));
    }

    if (has_rename && !capabilities.rename_column)
        || (has_attribute_change && !capabilities.alter_existing_column && dialect != StructureDialect::Sqlite)
    {
        return TableStructureSqlResult { statements, warnings };
    }
    if dialect == StructureDialect::Mysql
        && original_is_mysql_generated_column(&options.column)
        && original_mysql_generated_clause(&options.column).is_none()
    {
        warnings.push(format!(
            "Column \"{}\" is generated, but its generation expression could not be loaded; no ALTER statement was generated to avoid removing the generated-column definition.",
            original.name
        ));
        return TableStructureSqlResult { statements, warnings };
    }
    if !has_rename && !has_attribute_change && !has_column_extra_change(dialect, &options.column) {
        return TableStructureSqlResult { statements, warnings };
    }

    match dialect {
        StructureDialect::Spark => statements.extend(build_spark_column_sql(&table, &options.column, &mut warnings)),
        StructureDialect::Mysql => statements.extend(build_mysql_existing_column_sql(&table, &options.column, "")),
        StructureDialect::Postgres if kingbase_mysql && kingbase_auto_increment_changed(&options.column) => {
            statements.extend(build_mysql_existing_column_sql(&table, &options.column, ""));
        }
        StructureDialect::Sundb => statements.extend(build_sundb_existing_column_sql(&table, &options.column)),
        StructureDialect::Doris => statements.extend(build_doris_existing_column_sql(&table, &options.column, "")),
        StructureDialect::Postgres => {
            statements.extend(build_postgres_existing_column_sql(&table, &options.column, identifier_quote))
        }
        StructureDialect::Oracle => {
            if options.database_type == Some(crate::models::connection::DatabaseType::Iris) {
                statements.extend(build_iris_existing_column_sql(&table, &options.column));
            } else if options.database_type == Some(crate::models::connection::DatabaseType::Xugu) {
                statements.extend(build_xugu_existing_column_sql(&table, &options.column));
            } else {
                statements.extend(build_oracle_like_existing_column_sql(
                    dialect,
                    &table,
                    &options.column,
                    options.database_type,
                ))
            }
        }
        StructureDialect::Db2 => {
            statements.extend(build_db2_existing_column_sql(&table, &options.column, &mut warnings))
        }
        StructureDialect::SapHana => {
            statements.extend(build_saphana_existing_column_sql(&table, &options.column, false))
        }
        StructureDialect::Dameng => {
            statements.extend(build_dameng_existing_column_sql(&table, &options.column, true, &mut warnings))
        }
        StructureDialect::Oscar => statements.extend(build_oscar_existing_column_sql(dialect, &table, &options.column)),
        StructureDialect::H2 => statements.extend(build_h2_existing_column_sql(&table, &options.column)),
        StructureDialect::ClickHouse => {
            statements.extend(build_clickhouse_existing_column_sql(&table, &options.column, ""))
        }
        StructureDialect::Informix => statements.extend(build_informix_existing_column_sql(&table, &options.column)),
        StructureDialect::SqlServer => statements.extend(build_sqlserver_existing_column_sql(
            &table,
            &options.column,
            options.schema.as_deref(),
            &options.table_name,
            options.driver_profile.as_deref(),
            &mut warnings,
        )),
        StructureDialect::Sqlite => {
            statements.extend(build_sqlite_existing_column_sql(&table, &options.column, &mut warnings))
        }
        _ => warnings.push(format!("Editing existing columns is not supported for {database_label} yet.")),
    }

    TableStructureSqlResult { statements, warnings }
}

fn is_column_identity_empty(identity: &Option<ColumnIdentity>) -> bool {
    let Some(id) = identity.as_ref() else { return true };
    let generation_empty =
        id.generation.as_deref().map(|g| g.trim().is_empty() || g.eq_ignore_ascii_case("none")).unwrap_or(true);
    let current_empty = id.current_value.as_deref().map(str::trim).is_none_or(str::is_empty);
    generation_empty && id.seed.is_none() && id.increment.is_none() && current_empty
}

fn postgres_identity_from_column(column: &EditableStructureColumn) -> Option<&ColumnIdentity> {
    let identity = column.extra.as_ref()?.identity.as_ref()?;
    if let Some(generation) = &identity.generation {
        let trimmed = generation.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        return Some(identity);
    }
    if identity.seed.is_some() || identity.increment.is_some() {
        return Some(identity);
    }
    None
}

fn is_column_extra_empty(extra: &ColumnExtra) -> bool {
    !extra.auto_increment.unwrap_or(false)
        && !extra.on_update_current_timestamp.unwrap_or(false)
        && is_column_identity_empty(&extra.identity)
        && extra.generated.as_ref().is_none_or(|generated| generated.expression.trim().is_empty())
        && !extra.manticore_indexed.unwrap_or(false)
        && !extra.manticore_stored.unwrap_or(false)
        && !extra.manticore_attribute.unwrap_or(false)
        && !extra.manticore_secondary_index.unwrap_or(false)
}

fn original_manticore_extra_flags(extra: &str) -> (bool, bool, bool, bool) {
    let lower = extra.to_lowercase();
    let mut tokens = lower.split_whitespace();
    let first = tokens.next();
    let is_generated_column = first.is_some_and(|token| token == "generated")
        || matches!(first, Some("virtual" | "stored" | "persistent"))
            && tokens.next().is_some_and(|token| token == "generated")
        || original_is_sqlserver_computed_column_extra(extra);
    if is_generated_column {
        return (false, false, false, false);
    }
    (
        lower.split_whitespace().any(|token| token == "indexed"),
        lower.split_whitespace().any(|token| token == "stored"),
        lower.split_whitespace().any(|token| token == "attribute"),
        lower.contains("secondary_index='1'")
            || lower.contains("secondary_index=\"1\"")
            || lower.contains("secondary_index=1"),
    )
}

fn original_has_auto_increment(extra: &str) -> bool {
    let lower = extra.to_lowercase();
    lower.contains("auto_increment") || lower.contains("autoincrement")
}

fn original_has_identity(extra: &str) -> bool {
    extra.to_lowercase().contains("identity")
}

fn sqlserver_identity_values(extra: &str) -> Option<(Option<&str>, Option<&str>)> {
    let lower = extra.to_lowercase();
    let identity_index = lower.find("identity")?;
    let after_identity = extra.get(identity_index + "identity".len()..)?.trim_start();
    if !after_identity.starts_with('(') {
        return Some((None, None));
    }
    let close_index = after_identity.find(')')?;
    let args = &after_identity[1..close_index];
    let mut parts = args.split(',').map(str::trim);
    Some((parts.next(), parts.next()))
}

fn sqlserver_identity_matches_original(identity: &super::types::ColumnIdentity, original_extra: &str) -> bool {
    let Some((original_seed, original_increment)) = sqlserver_identity_values(original_extra) else {
        return false;
    };
    identity.seed.unwrap_or(1) == original_seed.and_then(|s| s.parse().ok()).unwrap_or(1)
        && identity.increment.unwrap_or(1) == original_increment.and_then(|s| s.parse().ok()).unwrap_or(1)
}

fn parse_i64_after_phrase(value: &str, lower: &str, phrase: &str) -> Option<i64> {
    let start = lower.find(phrase)? + phrase.len();
    let rest = value.get(start..)?.trim_start();
    let token = rest.split(|ch: char| ch.is_whitespace() || ch == ')' || ch == ',').find(|part| !part.is_empty())?;
    token.parse::<i64>().ok()
}

fn postgres_identity_values(extra: &str) -> Option<(String, Option<i64>, Option<i64>)> {
    let lower = extra.to_lowercase();
    let generation = if lower.contains("generated always as identity") {
        "ALWAYS".to_string()
    } else if lower.contains("generated by default as identity") {
        "BY DEFAULT".to_string()
    } else {
        return None;
    };
    let seed = parse_i64_after_phrase(extra, &lower, "start with");
    let increment = parse_i64_after_phrase(extra, &lower, "increment by");
    Some((generation, seed, increment))
}

fn identity_matches_original(identity: &ColumnIdentity, original_extra: &str) -> bool {
    if let Some((generation, original_seed, original_increment)) = postgres_identity_values(original_extra) {
        if is_column_identity_empty(&Some(identity.clone())) {
            return false;
        }
        let curr_generation = match identity.generation.as_deref() {
            Some(g) if g.eq_ignore_ascii_case("always") => "ALWAYS",
            _ => "BY DEFAULT",
        };
        return curr_generation.eq_ignore_ascii_case(&generation)
            && identity.seed.unwrap_or(1) == original_seed.unwrap_or(1)
            && identity.increment.unwrap_or(1) == original_increment.unwrap_or(1);
    }
    sqlserver_identity_matches_original(identity, original_extra)
}

#[derive(Clone, Copy)]
enum DamengIdentityTransition {
    None,
    Add { seed: i64, increment: i64 },
    Drop,
    ParametersChanged,
}

fn dameng_identity_transition(column: &EditableStructureColumn) -> DamengIdentityTransition {
    let Some(original) = &column.original else {
        return DamengIdentityTransition::None;
    };
    let original_extra = original.extra.as_deref().unwrap_or("");
    let original_identity = original_has_identity(original_extra);
    let current_identity = has_dameng_identity(column);
    match (original_identity, current_identity) {
        (false, false) => DamengIdentityTransition::None,
        (false, true) => {
            let identity = column.extra.as_ref().and_then(|extra| extra.identity.as_ref());
            DamengIdentityTransition::Add {
                seed: identity.and_then(|identity| identity.seed).unwrap_or(1),
                increment: identity.and_then(|identity| identity.increment).unwrap_or(1),
            }
        }
        (true, false) => DamengIdentityTransition::Drop,
        (true, true) => match column.extra.as_ref().and_then(|extra| extra.identity.as_ref()) {
            Some(identity) if !identity_matches_original(identity, original_extra) => {
                DamengIdentityTransition::ParametersChanged
            }
            _ => DamengIdentityTransition::None,
        },
    }
}

pub(super) fn dameng_drops_identity(column: &EditableStructureColumn) -> bool {
    matches!(dameng_identity_transition(column), DamengIdentityTransition::Drop)
}

pub(super) fn validate_dameng_existing_identity_change(
    column: &EditableStructureColumn,
    warnings: &mut Vec<String>,
) -> bool {
    match dameng_identity_transition(column) {
        DamengIdentityTransition::Add { increment, .. } => {
            if !is_dameng_identity_compatible_type(&column.data_type) {
                warnings.push(format!(
                    "Dameng identity column \"{}\" must use tinyint, smallint, int, integer, bigint, number, numeric, or decimal/dec with scale 0.",
                    column.name
                ));
            } else if column.is_nullable {
                warnings.push(format!(
                    "Dameng identity column \"{}\" must be NOT NULL before identity can be enabled.",
                    column.name
                ));
            } else if increment == 0 {
                warnings.push(format!("Dameng identity column \"{}\" increment cannot be 0.", column.name));
            } else {
                return true;
            }
            false
        }
        DamengIdentityTransition::ParametersChanged => {
            warnings.push(format!(
                "Changing Dameng IDENTITY seed or increment for existing column \"{}\" is not supported from this editor.",
                column.name
            ));
            false
        }
        DamengIdentityTransition::None | DamengIdentityTransition::Drop => true,
    }
}

pub(super) fn has_column_extra_change(dialect: StructureDialect, column: &EditableStructureColumn) -> bool {
    let Some(original) = &column.original else { return false };
    let current_extra = column.extra.as_ref();
    if dialect == StructureDialect::SqlServer {
        return sqlserver_computed_changed(current_extra, original.extra.as_deref())
            || has_sqlserver_identity_change(column)
            || sqlserver_identity_reseed_change(column).is_some();
    }
    let is_mysql = dialect == StructureDialect::Mysql;
    match (current_extra, original.extra.as_deref()) {
        // Neither has extra → no change
        (None, None | Some("")) => false,
        // Current extra is empty (all None) → changed only if the original had effective extra
        (Some(curr), None | Some("")) if is_column_extra_empty(curr) => false,
        (Some(curr), Some(orig)) if is_column_extra_empty(curr) => {
            let (indexed, stored, attribute, secondary_index) = original_manticore_extra_flags(orig);
            let orig_lower = orig.to_lowercase();
            original_has_auto_increment(orig)
                || orig_lower.contains("on update")
                || original_has_identity(orig)
                // MySQL-only: PostgreSQL-family introspection reports generated
                // columns in the same `generated always as (...) stored` shape,
                // which the structure editor of those dialects never parses
                // into `extra.generated` — treating it as a change would flag
                // untouched PG generated columns on every save.
                || (is_mysql && original_mysql_generated_values(orig).is_some())
                || indexed
                || stored
                || attribute
                || secondary_index
        }
        // Extra added or removed
        (Some(_), None | Some("")) => true,
        (None, Some(_)) => true,
        // Both have extra → check auto_increment and on_update_current_timestamp flags
        (Some(curr), Some(orig)) => {
            let orig_lower = orig.to_lowercase();
            let curr_has_ai = curr.auto_increment.unwrap_or(false);
            let orig_has_identity = original_has_identity(orig);
            let orig_has_ai = original_has_auto_increment(orig) || (orig_has_identity && curr_has_ai);
            let curr_has_on_update = curr.on_update_current_timestamp.unwrap_or(false);
            let orig_has_on_update = orig_lower.contains("on update");
            let curr_identity_empty = is_column_identity_empty(&curr.identity);
            let identity_changed = match (&curr.identity, orig_has_identity) {
                (Some(identity), true) => {
                    if curr_identity_empty {
                        true
                    } else {
                        !identity_matches_original(identity, orig)
                    }
                }
                (Some(_), false) => !curr_identity_empty,
                (None, true) => !curr_has_ai,
                (None, false) => false,
            };
            let curr_manticore = (
                curr.manticore_indexed.unwrap_or(false),
                curr.manticore_stored.unwrap_or(false),
                curr.manticore_attribute.unwrap_or(false),
                curr.manticore_secondary_index.unwrap_or(false),
            );
            let orig_manticore = original_manticore_extra_flags(orig);
            curr_has_ai != orig_has_ai
                || curr_has_on_update != orig_has_on_update
                || identity_changed
                || (is_mysql && mysql_generated_changed(curr, orig))
                || curr_manticore != orig_manticore
        }
    }
}

/// Edit detection for SQL Server computed columns. `None` inherits the original
/// definition; an empty expression with `storage: None` removes the attribute;
/// an empty expression with `storage: Some(_)` flags a change so validation
/// surfaces the missing formula; otherwise expression and `PERSISTED` state
/// are compared against the introspected definition.
fn sqlserver_computed_changed(current_extra: Option<&ColumnExtra>, orig: Option<&str>) -> bool {
    let Some(generated) = current_extra.and_then(|extra| extra.generated.as_ref()) else {
        return false;
    };
    let orig_str = orig.unwrap_or("");
    let orig_is_computed = original_is_sqlserver_computed_column_extra(orig_str);
    let edited = strip_outer_parentheses(generated.expression.trim());
    if edited.is_empty() {
        return if generated.storage.is_none() { orig_is_computed } else { true };
    }
    let edited_normalized = normalize_generation_expression(StructureDialect::SqlServer, edited);
    let edited_persisted = normalize_sqlserver_computed_persisted(generated.storage.as_deref());
    match original_sqlserver_computed_values(orig_str) {
        Some((original_expression, original_persisted)) => {
            edited_normalized != original_expression || edited_persisted != original_persisted
        }
        None => true,
    }
}

/// Whether editing this existing SQL Server column requires dropping and
/// re-adding it (`ALTER TABLE ... DROP COLUMN ...; ALTER TABLE ... ADD ...;`)
/// because SQL Server forbids `ALTER COLUMN` on computed columns or
/// plain↔computed conversions.
pub(super) fn sqlserver_column_needs_computed_rebuild(column: &EditableStructureColumn) -> bool {
    let Some(original) = &column.original else {
        return false;
    };
    let orig_str = original.extra.as_deref().unwrap_or("");
    let orig_is_computed = original_is_sqlserver_computed_column_extra(orig_str);
    if is_sqlserver_computed_explicit_removal(column) {
        return orig_is_computed;
    }
    let curr_has_clause = sqlserver_computed_clause(column).is_some();
    if !orig_is_computed {
        return curr_has_clause;
    }
    if !curr_has_clause {
        return false;
    }
    if sqlserver_computed_changed(column.extra.as_ref(), original.extra.as_deref()) {
        return true;
    }
    column.is_nullable != original.is_nullable
}

/// Edit detection for MySQL generated columns. `None` inherits the original
/// definition (no change); an empty edited expression removes the attribute
/// (changed only when the original was generated); otherwise the expression is
/// compared whitespace- and case-insensitively and the storage normalized, so
/// an untouched column does not register a spurious `MODIFY`.
fn mysql_generated_changed(curr: &ColumnExtra, orig: &str) -> bool {
    match &curr.generated {
        Some(generated) => {
            // Same single-layer unwrapping the renderer applies, so wrapping
            // parentheses typed by hand do not produce a no-op MODIFY.
            let edited = strip_outer_parentheses(generated.expression.trim());
            match original_mysql_generated_values(orig) {
                Some((original_expression, original_storage)) if !edited.is_empty() => {
                    let edited_normalized = normalize_generation_expression(StructureDialect::Mysql, edited);
                    let edited_storage = normalize_mysql_generated_storage(generated.storage.as_deref());
                    edited_normalized != original_expression || edited_storage != original_storage
                }
                Some(_) => true,
                None => !edited.is_empty(),
            }
        }
        None => false,
    }
}

pub(super) fn kingbase_auto_increment_changed(column: &EditableStructureColumn) -> bool {
    let was_auto = column
        .original
        .as_ref()
        .and_then(|c| c.extra.as_deref())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("auto_increment"));
    column.extra.as_ref().and_then(|e| e.auto_increment).is_some_and(|enabled| enabled != was_auto)
}

pub(super) fn build_mysql_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    position_clause: &str,
) -> Vec<String> {
    let operation = build_mysql_existing_column_clause(column, position_clause);
    vec![format!("ALTER TABLE {table} {operation};")]
}

pub(super) fn build_mysql_existing_column_clause(column: &EditableStructureColumn, position_clause: &str) -> String {
    let original_name = column.original.as_ref().map(|original| original.name.as_str()).unwrap_or(&column.name);
    let operation = if column.name == original_name {
        format!("MODIFY COLUMN {}", column_definition(StructureDialect::Mysql, column, None))
    } else {
        format!(
            "CHANGE COLUMN {} {}",
            quote_ident(StructureDialect::Mysql, original_name),
            column_definition(StructureDialect::Mysql, column, None)
        )
    };
    format!("{operation}{position_clause}")
}

pub(super) fn db2_add_column_error(column: &EditableStructureColumn) -> Option<String> {
    if !column.is_nullable && normalize_default(Some(&column.default_value)).is_empty() {
        return Some(format!("Adding NOT NULL column {} on Db2 requires a default value.", column.name));
    }
    None
}

pub(super) fn build_db2_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    let Some(original) = &column.original else { return Vec::new() };
    let dialect = StructureDialect::Db2;
    // Type and nullability changes can leave the table in REORG-pending state.
    if column.data_type.trim() != original.data_type.trim()
        || column.is_nullable != original.is_nullable
        || normalize_default(Some(&column.default_value)) != original_default(column)
        || has_column_extra_change(dialect, column)
    {
        warnings.push(format!("Only renaming and commenting on existing Db2 column {} are supported.", original.name));
        return Vec::new();
    }
    let name = quote_ident(dialect, column.name.trim());
    let mut statements = Vec::new();
    if column.name.trim() != original.name {
        let old = quote_ident(dialect, &original.name);
        statements.push(format!("ALTER TABLE {table} RENAME COLUMN {old} TO {name};"));
    }
    if clean(&column.comment) != original_comment(column) {
        let comment = quote_string(&clean(&column.comment));
        statements.push(format!("COMMENT ON COLUMN {table}.{name} IS {comment};"));
    }
    statements
}

pub(super) fn build_spark_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    let Some(original) = &column.original else { return Vec::new() };
    if column.is_nullable != original.is_nullable
        || normalize_default(Some(&column.default_value)) != original_default(column)
    {
        warnings.push(format!(
            "Spark table editing cannot change nullability or the default for column {}.",
            original.name
        ));
        return Vec::new();
    }
    let dialect = StructureDialect::Spark;
    let name = quote_ident(dialect, column.name.trim());
    let mut statements = Vec::new();
    if column.name.trim() != original.name {
        let old = quote_ident(dialect, &original.name);
        statements.push(format!("ALTER TABLE {table} RENAME COLUMN {old} TO {name};"));
    }
    if column.data_type.trim() != original.data_type.trim() {
        let data_type = column_data_type(dialect, column, Some(crate::models::connection::DatabaseType::Spark));
        statements.push(format!("ALTER TABLE {table} ALTER COLUMN {name} TYPE {data_type};"));
    }
    if clean(&column.comment) != original_comment(column) {
        let comment = super::util::spark_string(&clean(&column.comment));
        statements.push(format!("ALTER TABLE {table} ALTER COLUMN {name} COMMENT {comment};"));
    }
    statements
}

pub(super) fn build_transwarp_existing_column_clause(column: &EditableStructureColumn) -> String {
    let original_name = column.original.as_ref().map(|original| original.name.as_str()).unwrap_or(&column.name);
    format!(
        "CHANGE {} {}",
        quote_ident(StructureDialect::Mysql, original_name),
        column_definition(StructureDialect::Mysql, column, None)
    )
}

pub(super) fn build_doris_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    position_clause: &str,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let mut current_column = column.clone();

    if column.name != original.name {
        // Doris follows its own lightweight schema-change grammar: no MySQL CHANGE and no TO keyword.
        statements.push(format!(
            "ALTER TABLE {table} RENAME COLUMN {} {};",
            quote_ident(StructureDialect::Doris, &original.name),
            quote_ident(StructureDialect::Doris, &column.name)
        ));
        current_column.name = column.name.clone();
    }

    let type_changed = column.data_type.trim() != original.data_type.trim();
    let nullable_changed = column.is_nullable != original.is_nullable;
    let default_changed = normalize_default(Some(&column.default_value)) != original_default(column);
    let comment_changed = clean(&column.comment) != original_comment(column);
    if type_changed || nullable_changed || default_changed || comment_changed || !position_clause.is_empty() {
        statements.push(format!(
            "ALTER TABLE {table} MODIFY COLUMN {}{position_clause};",
            column_definition(StructureDialect::Doris, &current_column, None)
        ));
    }

    statements
}

pub(super) fn build_postgres_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    identifier_quote: Option<&str>,
) -> Vec<String> {
    build_postgres_like_existing_column_sql(table, column, false, identifier_quote)
}

pub(super) fn build_xugu_existing_column_sql(table: &str, column: &EditableStructureColumn) -> Vec<String> {
    // Xugu shares PostgreSQL's per-attribute ALTER flow, but its type clause omits TYPE entirely.
    build_postgres_like_existing_column_sql(table, column, true, None)
}

fn build_postgres_like_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    use_xugu_type_syntax: bool,
    identifier_quote: Option<&str>,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let current_name = &column.name;
    let column_name = quote_ident_with(StructureDialect::Postgres, current_name, identifier_quote);
    if column.name != original.name {
        statements.push(format!(
            "ALTER TABLE {table} RENAME COLUMN {} TO {column_name};",
            quote_ident_with(StructureDialect::Postgres, &original.name, identifier_quote),
        ));
    }
    let type_changed = column.data_type.trim() != original.data_type.trim();
    if type_changed {
        let data_type = column_data_type(StructureDialect::Postgres, column, None);
        if use_xugu_type_syntax {
            statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} {data_type};"));
        } else {
            let current_default = normalize_default(Some(&column.default_value));
            let mut alterations = Vec::new();
            if !original_default(column).is_empty() {
                alterations.push(format!("ALTER COLUMN {column_name} DROP DEFAULT"));
            }
            // PostgreSQL assignment casts do not cover many valid explicit conversions. USING keeps
            // type changes generic for built-ins, arrays, and domains while still rejecting bad data.
            alterations.push(format!("ALTER COLUMN {column_name} TYPE {data_type} USING {column_name}::{data_type}"));
            if !current_default.is_empty() {
                alterations.push(format!(
                    "ALTER COLUMN {column_name} SET DEFAULT {}",
                    format_default_for_sql(StructureDialect::Postgres, &column.data_type, &current_default)
                ));
            }
            // USING is not applied to defaults. Keeping all three actions in one ALTER TABLE makes
            // an incompatible restored default fail atomically instead of leaving it dropped.
            statements.push(format!("ALTER TABLE {table} {};", alterations.join(", ")));
        }
    }
    let orig_identity =
        if !use_xugu_type_syntax { original.extra.as_deref().and_then(postgres_identity_values) } else { None };
    let curr_identity = if !use_xugu_type_syntax { postgres_identity_from_column(column) } else { None };
    if orig_identity.is_some() && curr_identity.is_none() {
        statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} DROP IDENTITY;"));
    }
    if column.is_nullable != original.is_nullable {
        let action = if column.is_nullable { "DROP NOT NULL" } else { "SET NOT NULL" };
        statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} {action};"));
    }
    if (!type_changed || use_xugu_type_syntax)
        && normalize_default(Some(&column.default_value)) != original_default(column)
    {
        let default_value = normalize_default(Some(&column.default_value));
        let action = if default_value.is_empty() {
            "DROP DEFAULT".to_string()
        } else {
            format!(
                "SET DEFAULT {}",
                format_default_for_sql(StructureDialect::Postgres, &column.data_type, &default_value)
            )
        };
        statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} {action};"));
    }
    if !use_xugu_type_syntax {
        match (orig_identity, curr_identity) {
            (None, Some(identity)) => {
                if column.is_nullable {
                    statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} SET NOT NULL;"));
                }
                if !original_default(column).is_empty()
                    && normalize_default(Some(&column.default_value)) == original_default(column)
                {
                    statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} DROP DEFAULT;"));
                }
                let generation = match identity.generation.as_deref() {
                    Some(g) if g.eq_ignore_ascii_case("always") => "ALWAYS",
                    _ => "BY DEFAULT",
                };
                let mut clause = format!("ADD GENERATED {generation} AS IDENTITY");
                if identity.seed.is_some() || identity.increment.is_some() {
                    let start = identity.seed.unwrap_or(1);
                    let inc = identity.increment.unwrap_or(1);
                    clause.push_str(&format!(" (START WITH {start} INCREMENT BY {inc})"));
                }
                statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} {clause};"));
            }
            (Some((orig_generation, orig_seed, orig_increment)), Some(identity)) => {
                let curr_generation = match identity.generation.as_deref() {
                    Some(g) if g.eq_ignore_ascii_case("always") => "ALWAYS",
                    _ => "BY DEFAULT",
                };
                if !curr_generation.eq_ignore_ascii_case(&orig_generation) {
                    statements.push(format!(
                        "ALTER TABLE {table} ALTER COLUMN {column_name} SET GENERATED {curr_generation};"
                    ));
                }
                if identity.seed.unwrap_or(1) != orig_seed.unwrap_or(1) {
                    let new_seed = identity.seed.unwrap_or(1);
                    statements.push(format!("ALTER TABLE {table} ALTER COLUMN {column_name} RESTART WITH {new_seed};"));
                }
                if identity.increment.unwrap_or(1) != orig_increment.unwrap_or(1) {
                    let new_increment = identity.increment.unwrap_or(1);
                    if new_increment != 0 {
                        statements.push(format!(
                            "ALTER TABLE {table} ALTER COLUMN {column_name} SET INCREMENT BY {new_increment};"
                        ));
                    }
                }
            }
            _ => {}
        }
    }
    if clean(&column.comment) != original_comment(column) {
        let comment_value =
            if clean(&column.comment).is_empty() { "NULL".to_string() } else { quote_string(&clean(&column.comment)) };
        statements.push(format!("COMMENT ON COLUMN {table}.{column_name} IS {comment_value};"));
    }
    statements
}

pub(super) fn build_sundb_existing_column_sql(table: &str, column: &EditableStructureColumn) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let dialect = StructureDialect::Sundb;
    let mut statements = Vec::new();
    let name = quote_ident(dialect, &column.name);
    if column.name != original.name {
        statements
            .push(format!("ALTER TABLE {table} RENAME COLUMN {} TO {name};", quote_ident(dialect, &original.name)));
    }
    let alter = format!("ALTER TABLE {table} ALTER COLUMN {name}");
    if column.data_type.trim() != original.data_type.trim() {
        let data_type = column_data_type(dialect, column, Some(crate::models::connection::DatabaseType::Sundb));
        statements.push(format!("{alter} SET DATA TYPE {data_type};"));
    }
    let default = normalize_default(Some(&column.default_value));
    if default != original_default(column) {
        if default.is_empty() {
            statements.push(format!("{alter} DROP DEFAULT;"));
        } else {
            let default = format_default_for_sql(dialect, &column.data_type, &default);
            statements.push(format!("{alter} SET DEFAULT {default};"));
        }
    }
    if column.is_nullable != original.is_nullable {
        let action = if column.is_nullable { "DROP" } else { "SET" };
        statements.push(format!("{alter} {action} NOT NULL;"));
    }
    let comment = clean(&column.comment);
    if comment != original_comment(column) {
        statements.push(format!("COMMENT ON COLUMN {table}.{name} IS {};", quote_string(&comment)));
    }
    statements
}

pub(super) fn build_informix_existing_column_sql(table: &str, column: &EditableStructureColumn) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let dialect = StructureDialect::Informix;
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    if column.name != original.name {
        statements.push(format!(
            "RENAME COLUMN {table}.{} TO {};",
            quote_ident(dialect, &original.name),
            quote_ident(dialect, &column.name)
        ));
        current_name = column.name.clone();
    }
    let type_changed = column.data_type.trim() != original.data_type.trim();
    let nullable_changed = column.is_nullable != original.is_nullable;
    let default_changed = normalize_default(Some(&column.default_value)) != original_default(column);
    if type_changed || nullable_changed || default_changed {
        let mut parts = vec![quote_ident(dialect, &current_name), column_data_type(dialect, column, None)];
        if column.is_nullable {
            parts.push("NULL".to_string());
        } else {
            parts.push("NOT NULL".to_string());
        }
        let default_value = normalize_default(Some(&column.default_value));
        if !default_value.is_empty() {
            parts.push(format!("DEFAULT {}", format_default_for_sql(dialect, &column.data_type, &default_value)));
        } else if default_changed {
            parts.push("DEFAULT NULL".to_string());
        }
        statements.push(format!("ALTER TABLE {table} MODIFY ({});", parts.join(" ")));
    }
    statements
}

pub(super) fn build_oracle_like_existing_column_sql(
    dialect: StructureDialect,
    table: &str,
    column: &EditableStructureColumn,
    database_type: Option<crate::models::connection::DatabaseType>,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    if column.name != original.name {
        // Dameng accepts the Oracle-style MODIFY (…) but not `RENAME COLUMN`:
        // the supported form is `ALTER COLUMN old RENAME TO new` (verified on
        // DM8 8.1.3.62). Oracle and the other Oracle-compatible dialects keep
        // the RENAME COLUMN form.
        let rename = if dialect == StructureDialect::Dameng {
            format!(
                "ALTER TABLE {table} ALTER COLUMN {} RENAME TO {};",
                quote_ident(dialect, &original.name),
                quote_ident(dialect, &column.name)
            )
        } else {
            format!(
                "ALTER TABLE {table} RENAME COLUMN {} TO {};",
                quote_ident(dialect, &original.name),
                quote_ident(dialect, &column.name)
            )
        };
        statements.push(rename);
        current_name = column.name.clone();
    }
    let type_changed = column.data_type.trim() != original.data_type.trim();
    let nullable_changed = column.is_nullable != original.is_nullable;
    let default_changed = normalize_default(Some(&column.default_value)) != original_default(column);
    if type_changed || nullable_changed || default_changed {
        let data_type = column_data_type(dialect, column, database_type);
        let mut parts = vec![quote_ident(dialect, &current_name), data_type];
        let default_value = normalize_default(Some(&column.default_value));
        if !default_value.is_empty() {
            parts.push(format!("DEFAULT {}", format_default_for_sql(dialect, &column.data_type, &default_value)));
        } else if default_changed {
            // User cleared the default — explicitly drop it.
            parts.push("DEFAULT NULL".to_string());
        }
        if nullable_changed {
            if column.is_nullable {
                parts.push("NULL".to_string());
            } else {
                parts.push("NOT NULL".to_string());
            }
        }
        statements.push(format!("ALTER TABLE {table} MODIFY ({});", parts.join(" ")));
    }
    let comment = clean(&column.comment);
    if comment != original_comment(column) {
        // Oracle's `COMMENT ON COLUMN ... IS` requires a string literal; `IS NULL` fails
        // with ORA-01780, so clearing a comment must emit an empty literal. Other Oracle-
        // compatible dialects keep the existing `IS NULL` form until verified on live servers.
        let comment_value =
            if comment.is_empty() && database_type != Some(crate::models::connection::DatabaseType::Oracle) {
                "NULL".to_string()
            } else {
                quote_string(&comment)
            };
        statements
            .push(format!("COMMENT ON COLUMN {table}.{} IS {comment_value};", quote_ident(dialect, &current_name)));
    }
    statements
}

pub(super) fn build_saphana_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    defer_primary_key_nullability: bool,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    if column.name != original.name {
        statements.push(format!(
            "RENAME COLUMN {table}.{} TO {};",
            quote_ident(StructureDialect::SapHana, &original.name),
            quote_ident(StructureDialect::SapHana, &column.name)
        ));
        current_name = column.name.clone();
    }

    let type_changed = column.data_type.trim() != original.data_type.trim();
    // ADD PRIMARY KEY enforces NOT NULL on success. A separate ALTER could
    // leave the column changed if the key fails validation on existing rows.
    let primary_key_sets_not_null =
        defer_primary_key_nullability && column.is_primary_key && !original.is_primary_key && !column.is_nullable;
    let nullable_changed = column.is_nullable != original.is_nullable && !primary_key_sets_not_null;
    let default_changed = normalize_default(Some(&column.default_value)) != original_default(column);
    let comment_changed = clean(&column.comment) != original_comment(column);
    if type_changed || nullable_changed || default_changed {
        let mut parts = vec![
            quote_ident(StructureDialect::SapHana, &current_name),
            column_data_type(StructureDialect::SapHana, column, None),
        ];
        let default_value = normalize_default(Some(&column.default_value));
        if !default_value.is_empty() {
            parts.push(format!(
                "DEFAULT {}",
                format_default_for_sql(StructureDialect::SapHana, &column.data_type, &default_value)
            ));
        } else if default_changed {
            parts.push("DEFAULT NULL".to_string());
        }
        if nullable_changed {
            parts.push(if column.is_nullable { "NULL" } else { "NOT NULL" }.to_string());
        }
        statements.push(format!("ALTER TABLE {table} ALTER ({});", parts.join(" ")));
    }
    if comment_changed {
        let comment_value =
            if clean(&column.comment).is_empty() { "NULL".to_string() } else { quote_string(&clean(&column.comment)) };
        statements.push(format!(
            "COMMENT ON COLUMN {table}.{} IS {comment_value};",
            quote_ident(StructureDialect::SapHana, &current_name)
        ));
    }
    statements
}

pub(super) fn build_dameng_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    emit_identity_drop: bool,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    let transition = dameng_identity_transition(column);
    if !validate_dameng_existing_identity_change(column, warnings) {
        return Vec::new();
    }
    let mut statements = Vec::new();
    if emit_identity_drop && matches!(transition, DamengIdentityTransition::Drop) {
        statements.push(format!("ALTER TABLE {table} DROP IDENTITY;"));
    }

    statements.extend(build_oracle_like_existing_column_sql(
        StructureDialect::Dameng,
        table,
        column,
        Some(crate::models::connection::DatabaseType::Dameng),
    ));

    if let DamengIdentityTransition::Add { seed, increment } = transition {
        statements.push(format!(
            "ALTER TABLE {table} ADD COLUMN {} IDENTITY({seed}, {increment});",
            quote_ident(StructureDialect::Dameng, &column.name)
        ));
    }
    statements
}

pub(super) fn build_iris_existing_column_sql(table: &str, column: &EditableStructureColumn) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let dialect = StructureDialect::Oracle;
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    if column.name != original.name {
        statements.push(format!(
            "ALTER TABLE {table} ALTER COLUMN {} RENAME {};",
            quote_ident(dialect, &original.name),
            quote_ident(dialect, &column.name)
        ));
        current_name = column.name.clone();
    }
    let type_changed = column.data_type.trim() != original.data_type.trim();
    let nullable_changed = column.is_nullable != original.is_nullable;
    let default_changed = normalize_default(Some(&column.default_value)) != original_default(column);
    if type_changed || nullable_changed || default_changed {
        let mut parts = vec![quote_ident(dialect, &current_name), column_data_type(dialect, column, None)];
        let default_value = normalize_default(Some(&column.default_value));
        if !default_value.is_empty() {
            parts.push(format!("DEFAULT {}", format_default_for_sql(dialect, &column.data_type, &default_value)));
        } else if default_changed {
            parts.push("DEFAULT NULL".to_string());
        }
        if nullable_changed {
            parts.push(if column.is_nullable { "NULL".to_string() } else { "NOT NULL".to_string() });
        }
        statements.push(format!("ALTER TABLE {table} MODIFY ({});", parts.join(" ")));
    }
    statements
}

/// 神通 Oscar 的 ALTER 已有列 SQL。
///
/// 神通的 `ALTER TABLE ... MODIFY` 语法与 Oracle 有重要差异（实测 v7.0.8）：
/// 带圆括号的 `MODIFY (col TYPE [DEFAULT ...])` 不允许出现 `NULL`/`NOT NULL`，否则
/// parser 报 `syntax error at or near "NULL"`。要改可空性必须用不带括号、不带类型的
/// `MODIFY col NOT NULL` / `MODIFY col NULL` 单独一条。因此类型/默认值变更与可空性
/// 变更需拆成两条语句，而不能像 Oracle/Dameng 那样合并进单个 `MODIFY (...)`。
pub(super) fn build_oscar_existing_column_sql(
    dialect: StructureDialect,
    table: &str,
    column: &EditableStructureColumn,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    if column.name != original.name {
        statements.push(format!(
            "ALTER TABLE {table} RENAME COLUMN {} TO {};",
            quote_ident(dialect, &original.name),
            quote_ident(dialect, &column.name)
        ));
        current_name = column.name.clone();
    }
    let type_changed = column.data_type.trim() != original.data_type.trim();
    let nullable_changed = column.is_nullable != original.is_nullable;
    let default_changed = normalize_default(Some(&column.default_value)) != original_default(column);

    // 类型或默认值变更：带括号的 MODIFY 只允许 "col TYPE [DEFAULT ...]"，不含 NULL/NOT NULL。
    if type_changed || default_changed {
        let data_type = column_data_type(dialect, column, None);
        let mut parts = vec![quote_ident(dialect, &current_name), data_type];
        let default_value = normalize_default(Some(&column.default_value));
        if !default_value.is_empty() {
            parts.push(format!("DEFAULT {}", format_default_for_sql(dialect, &column.data_type, &default_value)));
        } else if default_changed {
            // User cleared the default — explicitly drop it. MODIFY (col DEFAULT NULL) 合法。
            parts.push("DEFAULT NULL".to_string());
        }
        statements.push(format!("ALTER TABLE {table} MODIFY ({});", parts.join(" ")));
    }

    // 可空性变更：神通要求不带括号、不带类型的单独 MODIFY，否则 parser 报错。
    if nullable_changed {
        let nullability = if column.is_nullable { "NULL" } else { "NOT NULL" };
        statements.push(format!("ALTER TABLE {table} MODIFY {} {};", quote_ident(dialect, &current_name), nullability));
    }

    if clean(&column.comment) != original_comment(column) {
        let comment_value =
            if clean(&column.comment).is_empty() { "NULL".to_string() } else { quote_string(&clean(&column.comment)) };
        statements
            .push(format!("COMMENT ON COLUMN {table}.{} IS {comment_value};", quote_ident(dialect, &current_name)));
    }
    statements
}

pub(super) fn build_sqlserver_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    schema: Option<&str>,
    table_name: &str,
    driver_profile: Option<&str>,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let dialect = StructureDialect::SqlServer;
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    let default_value = normalize_default(Some(&column.default_value));
    let has_default_change = default_value != original_default(column);
    let has_old_default = original
        .column_default
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty() && !value.trim().eq_ignore_ascii_case("null"));

    if let Some(warning) = validate_sqlserver_computed_column(column) {
        if !warnings.contains(&warning) {
            warnings.push(warning);
        }
        return Vec::new();
    }

    let orig_is_computed = original_is_sqlserver_computed_column(column);
    if sqlserver_column_needs_computed_rebuild(column) {
        if original.is_primary_key {
            let warning = format!(
                "Primary key column \"{}\" cannot be rebuilt via DROP COLUMN and ADD from this editor; drop the primary key constraint first.",
                original.name
            );
            if !warnings.contains(&warning) {
                warnings.push(warning);
            }
            return Vec::new();
        }
        if is_sqlserver_computed_explicit_removal(column) && clean(&column.data_type).is_empty() {
            let warning = format!("Column \"{}\" type cannot be empty.", column.name);
            if !warnings.contains(&warning) {
                warnings.push(warning);
            }
            return Vec::new();
        }
        if !orig_is_computed && has_old_default {
            statements.push(build_sqlserver_drop_default_constraint_sql(table, &original.name));
        }
        statements.push(format!("ALTER TABLE {table} DROP COLUMN {};", quote_ident(dialect, &original.name)));
        statements.extend(build_add_column_sql(
            dialect,
            Some(crate::models::connection::DatabaseType::SqlServer),
            true,
            table,
            column,
            "",
            schema,
            table_name,
            driver_profile,
            None,
        ));
        return statements;
    }

    if orig_is_computed {
        // SQL Server forbids ALTER COLUMN and DEFAULT constraints on computed
        // columns. Only rename and extended-property comment updates are valid
        // without rebuilding the column.
        if original_sqlserver_computed_clause(column).is_none()
            && (column.is_nullable != original.is_nullable
                || (!clean(&column.data_type).is_empty() && column.data_type.trim() != original.data_type.trim())
                || has_default_change)
        {
            let warning = format!(
                "Column \"{}\" is a computed column, but its definition could not be loaded; enter a computed expression to rebuild it.",
                original.name
            );
            if !warnings.contains(&warning) {
                warnings.push(warning);
            }
            return Vec::new();
        }
        if column.name != original.name {
            let full_obj_path = format!("{table}.{}", quote_ident(dialect, &original.name));
            statements.push(format!(
                "EXEC sp_rename N'{full_obj_path}', N'{new_name}', 'COLUMN';",
                full_obj_path = full_obj_path.replace('\'', "''"),
                new_name = column.name.replace('\'', "''")
            ));
            current_name = column.name.clone();
        }
        if clean(&column.comment) != original_comment(column) {
            statements.extend(build_sqlserver_column_comment_sql_for_profile(
                table,
                schema,
                table_name,
                &current_name,
                &column.comment,
                driver_profile,
            ));
        }
        return statements;
    }

    let has_column_definition_change =
        column.data_type.trim() != original.data_type.trim() || column.is_nullable != original.is_nullable;

    if has_sqlserver_identity_change(column) {
        warnings.push(format!(
            "Changing SQL Server IDENTITY for existing column \"{}\" is not supported from this editor.",
            original.name
        ));
    }

    // Rename column via sp_rename
    if column.name != original.name {
        let full_obj_path = format!("{table}.{}", quote_ident(dialect, &original.name));
        statements.push(format!(
            "EXEC sp_rename N'{full_obj_path}', N'{new_name}', 'COLUMN';",
            full_obj_path = full_obj_path.replace('\'', "''"),
            new_name = column.name.replace('\'', "''")
        ));
        current_name = column.name.clone();
    }

    // SQL Server default constraints are separate objects that can block ALTER COLUMN.
    // Preserve the exact constraint name and expression when the default itself is unchanged.
    if has_column_definition_change && has_old_default && !has_default_change {
        statements.push(build_sqlserver_alter_column_preserving_default_sql(
            table,
            &current_name,
            &column_data_type(dialect, column, None),
            column.is_nullable,
        ));
    } else {
        if has_column_definition_change && has_old_default {
            statements.push(build_sqlserver_drop_default_constraint_sql(table, &current_name));
        }
        if has_column_definition_change {
            let null_clause = if column.is_nullable { "NULL" } else { "NOT NULL" };
            statements.push(format!(
                "ALTER TABLE {table} ALTER COLUMN {} {} {null_clause};",
                quote_ident(dialect, &current_name),
                column_data_type(dialect, column, None)
            ));
        }
    }

    // Default value changes via ADD/DROP CONSTRAINT.
    if has_default_change {
        if has_old_default && !has_column_definition_change {
            statements.push(build_sqlserver_drop_default_constraint_sql(table, &current_name));
        }
        if !default_value.is_empty() {
            let constraint_name = format!("DF_{}_{}", table_name.trim(), current_name.trim());
            statements.push(format!(
                "ALTER TABLE {table} ADD CONSTRAINT {} DEFAULT {} FOR {};",
                quote_ident(dialect, &constraint_name),
                format_default_for_sql(StructureDialect::SqlServer, &column.data_type, &default_value),
                quote_ident(dialect, &current_name)
            ));
        }
    }

    // Column comment changes via extended properties
    if clean(&column.comment) != original_comment(column) {
        statements.extend(build_sqlserver_column_comment_sql_for_profile(
            table,
            schema,
            table_name,
            &current_name,
            &column.comment,
            driver_profile,
        ));
    }

    if let Some(reseed) = sqlserver_identity_reseed_change(column) {
        match reseed {
            Ok(value) => statements.push(build_sqlserver_identity_reseed_sql(table, &value)),
            Err(warning) => warnings.push(warning),
        }
    }

    statements
}

pub fn build_sqlserver_alter_column_preserving_default_sql(
    table: &str,
    column_name: &str,
    data_type: &str,
    is_nullable: bool,
) -> String {
    let dialect = StructureDialect::SqlServer;
    let sql_var = sqlserver_default_constraint_sql_var(table, column_name);
    let name_var = format!("{sql_var}_name");
    let definition_var = format!("{sql_var}_definition");
    let table_literal = table.replace('\'', "''");
    let column_literal = column_name.replace('\'', "''");
    let quoted_column = quote_ident(dialect, column_name);
    let quoted_column_literal = quoted_column.replace('\'', "''");
    let null_clause = if is_nullable { "NULL" } else { "NOT NULL" };

    format!(
        "DECLARE {sql_var} NVARCHAR(MAX), {name_var} sysname, {definition_var} NVARCHAR(MAX); \
         SELECT TOP (1) {name_var} = dc.name, {definition_var} = dc.definition \
         FROM sys.default_constraints AS dc \
         WHERE dc.parent_object_id = OBJECT_ID(N'{table_literal}') AND dc.parent_column_id = COLUMNPROPERTY(OBJECT_ID(N'{table_literal}'), N'{column_literal}', 'ColumnId'); \
         IF {name_var} IS NOT NULL BEGIN SET {sql_var} = N'ALTER TABLE {table_literal} DROP CONSTRAINT ' + QUOTENAME({name_var}); EXEC sp_executesql {sql_var}; END; \
         ALTER TABLE {table} ALTER COLUMN {quoted_column} {data_type} {null_clause}; \
         IF {name_var} IS NOT NULL BEGIN SET {sql_var} = N'ALTER TABLE {table_literal} ADD CONSTRAINT ' + QUOTENAME({name_var}) + N' DEFAULT ' + {definition_var} + N' FOR {quoted_column_literal}'; EXEC sp_executesql {sql_var}; END;",
        data_type = data_type,
    )
}

pub fn build_sqlserver_drop_default_constraint_sql(table: &str, column_name: &str) -> String {
    let sql_var = sqlserver_default_constraint_sql_var(table, column_name);
    let table_literal = table.replace('\'', "''");
    let column_literal = column_name.replace('\'', "''");

    format!(
        "DECLARE {sql_var} NVARCHAR(MAX); \
         SELECT TOP (1) {sql_var} = N'ALTER TABLE {table_literal} DROP CONSTRAINT ' + QUOTENAME(dc.name) \
         FROM sys.default_constraints AS dc \
         WHERE dc.parent_object_id = OBJECT_ID(N'{table_literal}') AND dc.parent_column_id = COLUMNPROPERTY(OBJECT_ID(N'{table_literal}'), N'{column_literal}', 'ColumnId'); \
         IF {sql_var} IS NOT NULL EXEC sp_executesql {sql_var};"
    )
}

fn sqlserver_default_constraint_sql_var(table: &str, column_name: &str) -> String {
    let mut hash = 0x811c_9dc5u32;
    for byte in table.bytes().chain([0]).chain(column_name.bytes()) {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("@dbx_default_sql_{hash:08x}")
}

fn sqlserver_original_has_identity(original: &super::types::ColumnInfo) -> bool {
    original.identity_seed.is_some()
        || original.identity_increment.is_some()
        || original.identity_current.is_some()
        || (!original_is_sqlserver_computed_column_extra(original.extra.as_deref().unwrap_or_default())
            && original.extra.as_deref().is_some_and(original_has_identity))
}

fn sqlserver_identity_matches_original_column(
    identity: &super::types::ColumnIdentity,
    original: &super::types::ColumnInfo,
) -> bool {
    // The editor omits read-only parameters outside JavaScript's safe integer range.
    // Only an explicit draft value can change the definition of an existing column.
    let matches = |draft: Option<i64>, structured: Option<&str>, legacy: Option<&str>| {
        let Some(value) = draft else {
            return true;
        };
        let raw = structured.map(str::trim).filter(|s| !s.is_empty()).or(legacy);
        raw.unwrap_or("1").parse::<i64>() == Ok(value)
    };
    let (seed, increment) = original.extra.as_deref().and_then(sqlserver_identity_values).unwrap_or_default();
    matches(identity.seed, original.identity_seed.as_deref(), seed)
        && matches(identity.increment, original.identity_increment.as_deref(), increment)
}

fn normalize_sqlserver_identity_reseed_value(raw: &str) -> Result<String, ()> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(());
    }
    let (negative, digits) = match trimmed.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, trimmed),
    };
    if digits.is_empty() || digits.len() > 38 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(());
    }
    let stripped = digits.trim_start_matches('0');
    if stripped.is_empty() {
        return Ok("0".to_string());
    }
    if negative {
        Ok(format!("-{stripped}"))
    } else {
        Ok(stripped.to_string())
    }
}

fn sqlserver_identity_reseed_change(column: &EditableStructureColumn) -> Option<Result<String, String>> {
    let original = column.original.as_ref()?;
    if column.marked_for_drop || !sqlserver_original_has_identity(original) {
        return None;
    }
    let current_extra = column.extra.as_ref()?;
    if !(current_extra.auto_increment.unwrap_or(false) || current_extra.identity.is_some()) {
        return None;
    }
    let raw_current = current_extra.identity.as_ref()?.current_value.as_deref()?;
    let original_current =
        original.identity_current.as_deref().and_then(|value| normalize_sqlserver_identity_reseed_value(value).ok());
    let trimmed = raw_current.trim();
    if trimmed.is_empty() {
        original_current.as_ref()?;
        return Some(Err(format!("SQL Server identity column \"{}\" reseed value must be an integer.", original.name)));
    }
    match normalize_sqlserver_identity_reseed_value(trimmed) {
        Ok(normalized) => {
            if original_current.as_deref() == Some(normalized.as_str()) {
                None
            } else {
                Some(Ok(normalized))
            }
        }
        Err(()) => {
            Some(Err(format!("SQL Server identity column \"{}\" reseed value must be an integer.", original.name)))
        }
    }
}

fn build_sqlserver_identity_reseed_sql(table: &str, value: &str) -> String {
    let table_literal = table.replace('\'', "''");
    format!("DBCC CHECKIDENT (N'{table_literal}', RESEED, {value});")
}

fn has_sqlserver_identity_change(column: &EditableStructureColumn) -> bool {
    let Some(original) = &column.original else {
        return false;
    };
    let original_identity = sqlserver_original_has_identity(original);
    let current_extra = column.extra.as_ref();
    let current_identity =
        current_extra.is_some_and(|extra| extra.auto_increment.unwrap_or(false) || extra.identity.is_some());

    if current_identity != original_identity {
        return true;
    }
    if !current_identity {
        return false;
    }

    current_extra
        .and_then(|extra| extra.identity.as_ref())
        .is_some_and(|identity| !sqlserver_identity_matches_original_column(identity, original))
}

pub(super) fn build_h2_existing_column_sql(table: &str, column: &EditableStructureColumn) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    if column.name != original.name {
        statements.push(format!(
            "ALTER TABLE {table} ALTER COLUMN {} RENAME TO {};",
            quote_ident(StructureDialect::H2, &original.name),
            quote_ident(StructureDialect::H2, &column.name)
        ));
        current_name = column.name.clone();
    }
    if column.data_type.trim() != original.data_type.trim() {
        statements.push(format!(
            "ALTER TABLE {table} ALTER COLUMN {} SET DATA TYPE {};",
            quote_ident(StructureDialect::H2, &current_name),
            column_data_type(StructureDialect::H2, column, None)
        ));
    }
    if column.is_nullable != original.is_nullable {
        let action = if column.is_nullable { "DROP NOT NULL" } else { "SET NOT NULL" };
        statements.push(format!(
            "ALTER TABLE {table} ALTER COLUMN {} {action};",
            quote_ident(StructureDialect::H2, &current_name)
        ));
    }
    if normalize_default(Some(&column.default_value)) != original_default(column) {
        let default_value = normalize_default(Some(&column.default_value));
        let action = if default_value.is_empty() {
            "DROP DEFAULT".to_string()
        } else {
            format!("SET DEFAULT {}", format_default_for_sql(StructureDialect::H2, &column.data_type, &default_value))
        };
        statements.push(format!(
            "ALTER TABLE {table} ALTER COLUMN {} {action};",
            quote_ident(StructureDialect::H2, &current_name)
        ));
    }
    if clean(&column.comment) != original_comment(column) {
        let comment_value =
            if clean(&column.comment).is_empty() { "NULL".to_string() } else { quote_string(&clean(&column.comment)) };
        statements.push(format!(
            "COMMENT ON COLUMN {table}.{} IS {comment_value};",
            quote_ident(StructureDialect::H2, &current_name)
        ));
    }
    statements
}

pub(super) fn build_clickhouse_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    position_clause: &str,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let mut current_name = original.name.clone();
    if column.name != original.name {
        statements.push(format!(
            "ALTER TABLE {table} RENAME COLUMN {} TO {};",
            quote_ident(StructureDialect::ClickHouse, &original.name),
            quote_ident(StructureDialect::ClickHouse, &column.name)
        ));
        current_name = column.name.clone();
    }
    let next_type = clickhouse_column_type(column);
    if next_type != original.data_type.trim()
        || normalize_default(Some(&column.default_value)) != original_default(column)
    {
        let default_value = normalize_default(Some(&column.default_value));
        if !default_value.is_empty() {
            let default_sql = format_default_for_sql(StructureDialect::ClickHouse, &column.data_type, &default_value);
            statements.push(format!(
                "ALTER TABLE {table} MODIFY COLUMN {} {next_type} DEFAULT {default_sql}{position_clause};",
                quote_ident(StructureDialect::ClickHouse, &current_name)
            ));
        } else if !original_default(column).is_empty() {
            statements.push(format!(
                "ALTER TABLE {table} MODIFY COLUMN {} REMOVE DEFAULT;",
                quote_ident(StructureDialect::ClickHouse, &current_name)
            ));
            if next_type != original.data_type.trim() || !position_clause.is_empty() {
                statements.push(format!(
                    "ALTER TABLE {table} MODIFY COLUMN {} {next_type}{position_clause};",
                    quote_ident(StructureDialect::ClickHouse, &current_name)
                ));
            }
        } else {
            statements.push(format!(
                "ALTER TABLE {table} MODIFY COLUMN {} {next_type}{position_clause};",
                quote_ident(StructureDialect::ClickHouse, &current_name)
            ));
        }
    } else if !position_clause.is_empty() {
        statements.push(format!(
            "ALTER TABLE {table} MODIFY COLUMN {} {next_type}{position_clause};",
            quote_ident(StructureDialect::ClickHouse, &current_name)
        ));
    }
    if clean(&column.comment) != original_comment(column) {
        statements.push(format!(
            "ALTER TABLE {table} COMMENT COLUMN {} {};",
            quote_ident(StructureDialect::ClickHouse, &current_name),
            quote_string(&clean(&column.comment))
        ));
    }
    statements
}

pub(super) fn build_sqlite_existing_column_sql(
    table: &str,
    column: &EditableStructureColumn,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    // Tri-state: an unset auto_increment flag inherits the original value; only an
    // explicit toggle (SQLite cannot add or drop AUTOINCREMENT without a rebuild)
    // counts as an unsupported change.
    let original_auto_increment = original.extra.as_deref().is_some_and(|extra| {
        let lower = extra.to_ascii_lowercase();
        lower.contains("auto_increment")
            || lower.contains("autoincrement")
            || lower.contains("identity")
            || lower.contains("serial")
    });
    let auto_increment_changed =
        column.extra.as_ref().and_then(|e| e.auto_increment).is_some_and(|value| value != original_auto_increment);
    let unsupported_change = column.data_type.trim() != original.data_type.trim()
        || column.is_nullable != original.is_nullable
        || normalize_default(Some(&column.default_value)) != original_default(column)
        || clean(&column.comment) != original_comment(column)
        || auto_increment_changed;
    if column.name != original.name {
        statements.push(format!(
            "ALTER TABLE {table} RENAME COLUMN {} TO {};",
            quote_ident(StructureDialect::Sqlite, &original.name),
            quote_ident(StructureDialect::Sqlite, &column.name)
        ));
    }
    if unsupported_change {
        warnings.push(format!(
            "SQLite cannot safely alter existing column \"{}\" without rebuilding the table.",
            original.name
        ));
    }
    statements
}

#[cfg(feature = "duckdb-sidecar")]
pub(super) fn build_duckdb_existing_column_sql(table: &str, column: &EditableStructureColumn) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    if column.name == original.name {
        return Vec::new();
    }
    vec![format!(
        "ALTER TABLE {table} RENAME COLUMN {} TO {};",
        quote_ident(StructureDialect::DuckDb, &original.name),
        quote_ident(StructureDialect::DuckDb, &column.name)
    )]
}

pub(super) fn build_questdb_existing_column_sql(table: &str, column: &EditableStructureColumn) -> Vec<String> {
    let Some(original) = &column.original else {
        return Vec::new();
    };
    let mut statements = Vec::new();
    let current_name = &column.name;
    if column.name != original.name {
        statements.push(format!(
            "ALTER TABLE {table} RENAME COLUMN {} TO {};",
            quote_ident(StructureDialect::Questdb, &original.name),
            quote_ident(StructureDialect::Questdb, &column.name)
        ));
    }
    if column.data_type.trim() != original.data_type.trim() {
        statements.push(format!(
            "ALTER TABLE {table} ALTER COLUMN {} TYPE {};",
            quote_ident(StructureDialect::Questdb, current_name),
            column_data_type(StructureDialect::Questdb, column, None)
        ));
    }
    statements
}

pub(super) fn has_existing_column_attribute_change(column: &EditableStructureColumn) -> bool {
    let Some(original) = &column.original else {
        return false;
    };
    column.name != original.name
        || column.data_type.trim() != original.data_type.trim()
        || column.is_nullable != original.is_nullable
        || normalize_default(Some(&column.default_value)) != original_default(column)
        || clean(&column.comment) != original_comment(column)
        || (is_mysql_character_data_type(&column.data_type)
            && (column.character_set.trim() != original.character_set.as_deref().unwrap_or("")
                || column.collation.trim() != original.collation.as_deref().unwrap_or("")))
}
