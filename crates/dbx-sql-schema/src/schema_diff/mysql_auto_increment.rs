use super::{
    column_is_auto_increment, ColumnDiff, DatabaseType, MissingRollbackObject, SchemaDiffPreparationOptions, TableDiff,
    TableSchemaDetail,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Counters cross the JS boundary as canonical decimal text. Check both the
/// metadata and a later, possibly edited plan before interpolating into SQL.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(try_from = "String")]
pub struct MysqlCounter(String);

impl TryFrom<String> for MysqlCounter {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.starts_with('0') || !value.bytes().all(|b| b.is_ascii_digit()) || value.parse::<u64>().is_err() {
            return Err("Invalid AUTO_INCREMENT counter");
        }
        Ok(Self(value))
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MysqlAutoIncrementMode {
    Keep,
    Reset,
    Sync,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MysqlAutoIncrementOptions {
    pub mode: MysqlAutoIncrementMode,
    pub source: HashMap<String, MysqlCounter>,
    pub target: HashMap<String, MysqlCounter>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MysqlAutoIncrementChange {
    pub next: MysqlCounter,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<MysqlCounter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_column: Option<String>,
}

impl MysqlAutoIncrementChange {
    pub(super) fn inverted(&self) -> Option<Self> {
        // Adding a table or its first counter column is undone by the DDL
        // itself. There was no previous counter to restore in those cases.
        Some(Self { next: self.previous.clone()?, previous: Some(self.next.clone()), requires_column: None })
    }
}

fn installs_counter(column: &ColumnDiff) -> bool {
    matches!(column.diff_type.as_str(), "added" | "modified")
        && column.source.as_ref().is_some_and(column_is_auto_increment)
        && !column.target.as_ref().is_some_and(column_is_auto_increment)
}

const NEW_PRIMARY_KEY: &str = "primary key: NO → YES";

pub(super) fn adds_primary_key(column: &ColumnDiff) -> bool {
    installs_counter(column)
        && column.source.as_ref().is_some_and(|c| c.is_primary_key)
        && column.changes.iter().any(|change| change == NEW_PRIMARY_KEY)
}

/// MySQL requires a key in the very ALTER that installs AUTO_INCREMENT.
/// Primary keys are normally excluded from the separate index diff. Keep
/// this dependency on the column so deselecting the numeric change is safe.
pub(super) fn prepare_counter_column(
    options: &SchemaDiffPreparationOptions,
    source: &TableSchemaDetail,
    target: &TableSchemaDetail,
    columns: &mut Vec<ColumnDiff>,
) {
    let Some(counters) = &options.auto_increment else { return };
    if options.database_type != DatabaseType::Mysql
        || matches!(counters.mode, MysqlAutoIncrementMode::Keep)
        || !counters.source.contains_key(&source.name)
        || counters.target.contains_key(&target.name)
    {
        return;
    }
    let Some(id) = source.columns.iter().find(|c| c.is_primary_key && column_is_auto_increment(c)) else { return };
    if let Some(added) = columns.iter_mut().find(|c| c.name == id.name && c.diff_type == "added") {
        if source.columns.iter().filter(|c| c.is_primary_key).count() == 1
            && !target.columns.iter().any(|c| c.is_primary_key)
        {
            added.changes.push(NEW_PRIMARY_KEY.into());
        }
        return;
    }
    // The generic type comparison ignores EXTRA. A matching, already keyed
    // column still needs MODIFY even if AUTO_INCREMENT is the only change.
    let Some(existing) =
        target.columns.iter().find(|c| c.name == id.name && c.is_primary_key && !column_is_auto_increment(c))
    else {
        return;
    };
    let change = "auto_increment: NO → YES".to_string();
    if let Some(column) = columns.iter_mut().find(|c| c.name == id.name) {
        if column.diff_type == "modified" {
            column.changes.push(change);
        }
    } else {
        columns.push(ColumnDiff {
            diff_type: "modified".into(),
            name: id.name.clone(),
            source: Some(id.clone()),
            target: Some(existing.clone()),
            changes: vec![change],
            add_position: None,
        });
    }
}

pub(super) fn compare(
    options: &SchemaDiffPreparationOptions,
    source: &str,
    target: Option<&str>,
    columns: &[ColumnDiff],
) -> Option<MysqlAutoIncrementChange> {
    if options.database_type != DatabaseType::Mysql {
        return None;
    }
    let counters = options.auto_increment.as_ref()?;
    let value = counters.source.get(source)?;
    let next = match counters.mode {
        MysqlAutoIncrementMode::Keep => return None,
        MysqlAutoIncrementMode::Reset => MysqlCounter("1".into()),
        MysqlAutoIncrementMode::Sync => value.clone(),
    };
    let previous = target.and_then(|name| counters.target.get(name)).cloned();
    if previous.as_ref() == Some(&next) {
        return None;
    }
    let requires_column = if target.is_some() && previous.is_none() {
        Some(columns.iter().find(|c| installs_counter(c))?.name.clone())
    } else {
        None
    };
    Some(MysqlAutoIncrementChange { next, previous, requires_column })
}

pub(super) fn append_sql(
    diff: &TableDiff,
    db_type: DatabaseType,
    table: &str,
    lines: &mut Vec<String>,
    missing: &mut Vec<MissingRollbackObject>,
) {
    let Some(change) = &diff.auto_increment_change else { return };
    if db_type != DatabaseType::Mysql || diff.object_type.as_deref() == Some("view") {
        return;
    }
    // A client may send a subset of the original structured diff. Never
    // issue an ALTER if the target lacks a counter and its column was omitted.
    if diff.diff_type == "modified" && change.previous.is_none() {
        let installs = diff
            .columns
            .iter()
            .flatten()
            .any(|c| change.requires_column.as_deref() == Some(c.name.as_str()) && installs_counter(c));
        if !installs {
            missing.push(MissingRollbackObject {
                kind: "tableOption".into(),
                name: "AUTO_INCREMENT".into(),
                table: Some(super::target_table_name(diff).into()),
                reason: "AUTO_INCREMENT requires the column change or a known previous counter".into(),
            });
            return;
        }
    }
    lines.push(format!("ALTER TABLE {table} AUTO_INCREMENT = {};", change.next.0));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema_diff::{
        generate_schema_sync_sql_plan, prepare_schema_diff, RollbackCompleteness, SchemaSyncSqlPlan,
    };
    use serde_json::json;

    fn options(mode: &str) -> SchemaDiffPreparationOptions {
        serde_json::from_value(json!({
            "databaseType": "mysql",
            "targetSchema": "db",
            "sourceDialect": "mysql",
            "enableRollback": true,
            "sourceTables": [{"name":"source", "table_type":"TABLE"}],
            "targetTables": [{"name":"t`2", "table_type":"TABLE"}],
            "sourceDetails": [{"name":"source"}],
            "targetDetails": [{"name":"t`2"}],
            "tableMappings": [{"sourceTable":"source", "targetTable":"t`2"}],
            "autoIncrement": {"mode":mode, "source":{"source":"18446744073709551615"}, "target":{"t`2":"42"}}
        }))
        .unwrap()
    }

    fn plan(diffs: &[TableDiff]) -> SchemaSyncSqlPlan {
        generate_schema_sync_sql_plan(
            diffs,
            &[],
            &[],
            &[],
            &[],
            DatabaseType::Mysql,
            Some("db"),
            false,
            None,
            &[],
            true,
            false,
        )
    }

    #[test]
    fn counter_only_changes_survive_selection_and_round_trip_through_both_plans() {
        for (mode, value) in [("sync", "18446744073709551615"), ("reset", "1")] {
            let result = prepare_schema_diff(options(mode));
            let sql = format!("ALTER TABLE `db`.`t``2` AUTO_INCREMENT = {value};");
            let rollback = "ALTER TABLE `db`.`t``2` AUTO_INCREMENT = 42;";
            assert_eq!(result.sync_sql, sql);
            assert_eq!(result.rollback_sync_sql.as_deref(), Some(rollback));
            assert_eq!(result.diffs[0].sync_sql.as_deref(), Some(sql.as_str()));
            let wire = serde_json::to_value(&result.diffs).unwrap();
            assert_eq!(wire[0]["autoIncrementChange"]["next"], value);
            let mut selected: Vec<TableDiff> = serde_json::from_value(wire).unwrap();
            selected[0].sync_sql = None;
            let generated = plan(&selected);
            assert_eq!(generated.sync_sql, sql);
            assert_eq!(generated.rollback_sync_sql.as_deref(), Some(rollback));
            assert_eq!(generated.rollback_completeness, RollbackCompleteness::Complete);
            selected[0].auto_increment_change = None;
            assert!(plan(&selected).sync_sql.is_empty());
        }
    }

    #[test]
    fn counter_follows_the_selected_column_plan_and_its_inverse() {
        for (old_type, rename) in [("text", false), ("int", true)] {
            let mut input = options("sync");
            input.detect_renames = true;
            input.rename_threshold = 0.75;
            input.source_details[0].columns.push(crate::types::ColumnInfo {
                name: "order_key".into(),
                data_type: "int".into(),
                ..Default::default()
            });
            input.target_details[0].columns.push(crate::types::ColumnInfo {
                name: "order_keys".into(),
                data_type: old_type.into(),
                ..Default::default()
            });
            let mut selected = prepare_schema_diff(input).diffs;
            selected[0].sync_sql = None;
            let generated = plan(&selected);
            for (sql, old, new, counter) in [
                (generated.sync_sql.as_str(), "order_keys", "order_key", "18446744073709551615"),
                (generated.rollback_sync_sql.as_deref().unwrap(), "order_key", "order_keys", "42"),
            ] {
                let suffix = format!("ALTER TABLE `db`.`t``2` AUTO_INCREMENT = {counter};");
                assert!(sql.ends_with(&suffix), "{sql}");
                assert_eq!(sql.matches("AUTO_INCREMENT = ").count(), 1, "{sql}");
                if rename {
                    assert!(sql.contains(&format!("CHANGE COLUMN `{old}` `{new}`")), "{sql}");
                    assert!(!sql.contains("DROP COLUMN"), "{sql}");
                } else {
                    assert!(sql.contains(&format!("ADD COLUMN `{new}`")), "{sql}");
                    assert!(sql.contains(&format!("DROP COLUMN `{old}`")), "{sql}");
                    assert!(!sql.contains("CHANGE COLUMN"), "{sql}");
                }
            }
        }
    }

    #[test]
    fn keep_equal_non_mysql_and_missing_source_counters_are_noops() {
        let mut same = options("sync");
        let counters = same.auto_increment.as_mut().unwrap();
        counters.source.insert("source".into(), counters.target["t`2"].clone());
        let mut unrelated = options("sync");
        unrelated.database_type = DatabaseType::Postgres;
        let mut absent = options("reset");
        absent.auto_increment.as_mut().unwrap().source.clear();
        for input in [same, unrelated, absent, options("keep")] {
            assert!(prepare_schema_diff(input).diffs.is_empty());
        }
    }

    #[test]
    fn a_new_counter_requires_its_selected_column_and_does_not_reset_on_rollback() {
        let mut input = options("sync");
        input.auto_increment.as_mut().unwrap().target.clear();
        assert!(prepare_schema_diff(input.clone()).diffs.is_empty());
        input.source_details[0].columns.push(crate::types::ColumnInfo {
            name: "id".into(),
            data_type: "bigint".into(),
            extra: Some("auto_increment".into()),
            is_primary_key: true,
            ..Default::default()
        });
        let mut result = prepare_schema_diff(input);
        let column_alter = result.sync_sql.split(';').next().unwrap();
        assert!(column_alter.contains("ADD PRIMARY KEY (`id`)"));
        assert!(column_alter.contains("AUTO_INCREMENT"));
        assert!(result.sync_sql.find("ADD COLUMN").unwrap() < result.sync_sql.find("AUTO_INCREMENT = ").unwrap());
        assert_eq!(result.diffs[0].auto_increment_change.as_ref().unwrap().requires_column.as_deref(), Some("id"));
        let rollback = result.rollback_sync_sql.unwrap();
        assert!(rollback.contains("DROP COLUMN"));
        assert!(!rollback.contains("AUTO_INCREMENT = "));
        result.diffs[0].columns = None;
        let partial = plan(&result.diffs);
        assert!(!partial.sync_sql.contains("AUTO_INCREMENT"));
        assert_eq!(partial.forward_completeness, RollbackCompleteness::Incomplete);
        assert_eq!(partial.generation_issues[0].name, "AUTO_INCREMENT");
    }

    #[test]
    fn installing_auto_increment_on_an_existing_key_generates_a_reversible_modify() {
        let mut input = options("sync");
        input.auto_increment.as_mut().unwrap().target.clear();
        let key = crate::types::ColumnInfo {
            name: "id".into(),
            data_type: "bigint".into(),
            is_primary_key: true,
            ..Default::default()
        };
        input.source_details[0]
            .columns
            .push(crate::types::ColumnInfo { extra: Some("auto_increment".into()), ..key.clone() });
        input.target_details[0].columns.push(key);
        let result = prepare_schema_diff(input.clone());
        assert!(result.sync_sql.contains("MODIFY"));
        assert!(!result.sync_sql.contains("ADD PRIMARY KEY"));
        assert!(result.sync_sql.contains("AUTO_INCREMENT = 18446744073709551615"));
        let rollback = result.rollback_sync_sql.unwrap();
        assert!(rollback.contains("MODIFY"));
        assert!(!rollback.contains("AUTO_INCREMENT"));
        input.auto_increment = None;
        assert!(prepare_schema_diff(input).diffs.is_empty());
    }

    #[test]
    fn added_table_gets_a_counter_only_after_creation_and_renames_get_none() {
        let mut input = options("reset");
        input.table_mappings.clear();
        input.source_details[0].ddl = Some("CREATE TABLE `source` (id bigint AUTO_INCREMENT PRIMARY KEY)".into());
        input.detect_renames = true;
        input.detect_table_renames = true;
        input.rename_threshold = 0.5;
        let renamed = prepare_schema_diff(input.clone());
        assert_eq!(renamed.diffs[0].diff_type, "renamed");
        assert!(renamed.diffs[0].auto_increment_change.is_none());
        assert!(!renamed.sync_sql.contains("AUTO_INCREMENT = "));
        input.target_tables.clear();
        input.target_details.clear();
        let created = prepare_schema_diff(input);
        assert!(created.sync_sql.find("CREATE TABLE").unwrap() < created.sync_sql.find("AUTO_INCREMENT = 1").unwrap());
        let rollback = created.rollback_sync_sql.unwrap();
        assert!(rollback.contains("DROP TABLE"));
        assert!(!rollback.contains("AUTO_INCREMENT"));
    }

    #[test]
    fn invalid_or_lossy_counter_input_is_rejected_by_the_plan_boundary() {
        for value in [json!("1; DROP TABLE x"), json!("0"), json!("+1"), json!("18446744073709551616"), json!(42)] {
            assert!(serde_json::from_value::<TableDiff>(json!({
                "name":"t", "type":"modified", "autoIncrementChange":{"next":value, "previous":"1"}
            }))
            .is_err());
        }
    }
}
