//! What a relationship diagram shows: the tables of a schema with their columns and foreign
//! keys, as `dbx_core::docs` collects them, and the relations that names suggest.
//!
//! The suggestions follow `match-engine.ts` of the web client. Change both sides together.

use std::sync::LazyLock;
use std::sync::atomic::AtomicBool;

use dbx_core::docs::{
    Cardinality, CollectOptions, CollectProgress, DocTable, FieldRef, Relationship, SchemaSnapshot, SnapshotWarning,
    TableKind, collect_snapshot, to_dbml,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::sql_dialect::quote_table_data_identifier;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::session::{Session, Target, configured};
use crate::tree::lists_schemas;

#[derive(Default, Serialize)]
struct DiagramUpdate {
    loaded: usize,
    total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    diagram: Option<Diagram>,
}

#[derive(Serialize)]
struct Diagram {
    /// The application gives it back for an export.
    snapshot: SchemaSnapshot,
    suggested: Vec<Suggestion>,
    /// How many tables could not be read.
    skipped: usize,
}

/// A column that is named after another table.
#[derive(Debug, PartialEq, Serialize)]
struct Suggestion {
    from: FieldRef,
    to: FieldRef,
    /// The name is that of the table, and not only part of it.
    exact: bool,
}

#[derive(Deserialize)]
pub(crate) struct ExportRequest {
    snapshot: SchemaSnapshot,
    /// The tables that are shown.
    tables: Vec<(Option<String>, String)>,
    relations: Vec<Relation>,
}

/// A relation that is shown.
#[derive(Deserialize)]
struct Relation {
    from: FieldRef,
    to: FieldRef,
    /// One row, not many.
    from_one: bool,
    to_one: bool,
}

#[derive(Deserialize)]
pub(crate) struct ReadRequest {
    #[serde(flatten)]
    target: Target,
    /// All of them when empty.
    #[serde(default)]
    schemas: Vec<String>,
}

impl Session {
    /// Read the tables of some schemas as a task. Its last update has the diagram.
    pub(crate) fn read_diagram(&self, request: ReadRequest) -> Result<String, String> {
        self.start(move |state, task| async move {
            let ReadRequest { target, schemas } = request;
            let config = configured(&state, &target.connection_id).await?;
            let schemas = if lists_schemas(&config) { schemas } else { vec![target.database.clone()] };
            let options = CollectOptions {
                database: target.database,
                schemas,
                tables: Vec::new(),
                project_name: config.name.clone(),
            };
            let progress = |progress: CollectProgress| {
                task.report(&DiagramUpdate { loaded: progress.completed, total: progress.total, diagram: None });
            };
            let never = AtomicBool::new(false); // a cancelled read is dropped
            let mut snapshot = tokio::select! {
                _ = task.cancellation.cancelled() => return Err("Cancelled".into()),
                snapshot = collect_snapshot(&state, &config, &options, &progress, &never) => snapshot?,
            };
            snapshot.tables.retain(|table| table.kind == TableKind::Table);
            let skipped = snapshot
                .warnings
                .iter()
                .filter(|warning| matches!(warning, SnapshotWarning::TableSkipped { .. }))
                .count();
            let suggested = suggest(&snapshot.tables);
            let count = snapshot.tables.len();
            task.tell(&DiagramUpdate {
                loaded: count,
                total: count,
                diagram: Some(Diagram { snapshot, suggested, skipped }),
            });
            Ok(())
        })
    }
}

/// The tables and relations that are shown, in the language of dbdiagram.io.
pub(crate) fn dbml(request: ExportRequest) -> Result<String, String> {
    let ExportRequest { mut snapshot, tables, relations } = request;
    snapshot.tables.retain(|table| tables.iter().any(|(schema, name)| *schema == table.schema && *name == table.name));
    let mut rest = String::new();
    snapshot.relationships = relations
        .into_iter()
        .filter_map(|relation| {
            let Relation { mut from, mut to, from_one, to_one } = relation;
            if !from_one && !to_one {
                // The core has no word for this one.
                rest.push_str(&format!("Ref: {} <> {}\n", quoted(&from), quoted(&to)));
                return None;
            }
            if from_one && !to_one {
                std::mem::swap(&mut from, &mut to);
            }
            let cardinality = if from_one && to_one { Cardinality::OneToOne } else { Cardinality::ManyToOne };
            Some(Relationship {
                id: String::new(),
                name: None,
                from,
                to,
                cardinality,
                on_update: None,
                on_delete: None,
            })
        })
        .collect();
    let mut text = to_dbml(&snapshot).text;
    if !rest.is_empty() {
        text = format!("{}\n\n{rest}", text.trim_end());
    }
    Ok(text)
}

#[derive(Deserialize)]
pub(crate) struct JoinRequest {
    #[serde(flatten)]
    target: Target,
    relations: Vec<Relation>,
}

type Place = (Option<String>, String);

fn place(field: &FieldRef) -> Place {
    (field.schema.clone(), field.table.clone())
}

impl Session {
    /// A query that joins the tables of the relations: `buildDiagramJoinSql` of the web
    /// client, with the quotes of the database.
    pub(crate) fn diagram_joins(&self, request: JoinRequest) -> Result<String, String> {
        Ok(joins(&request.relations, self.database_type(&request.target.connection_id)?))
    }
}

fn joins(relations: &[Relation], database_type: DatabaseType) -> String {
    let Some(first) = relations.first() else { return String::new() };
    let quote = |name: &str| match name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
        true if !name.starts_with(|c: char| c.is_ascii_digit()) => name.to_string(),
        _ => quote_table_data_identifier(Some(database_type), name, None),
    };
    let table = |(schema, name): &Place| match schema {
        Some(schema) => format!("{}.{}", quote(schema), quote(name)),
        None => quote(name),
    };
    let mut joined = vec![place(&first.from)];
    let mut rest: Vec<&Relation> = relations.iter().collect();
    let mut lines = Vec::new();
    let mut conditions = Vec::new();
    let equal = |joined: &[Place], relation: &Relation| {
        let side = |field: &FieldRef| {
            let alias = joined.iter().position(|table| *table == place(field)).unwrap_or_default() + 1;
            format!("t{alias}.{}", quote(&field.column))
        };
        format!("{} = {}", side(&relation.from), side(&relation.to))
    };
    // A relation joins the table on its other side once one of them is in the query. All
    // that relate that table to the ones before it belong to the same join.
    while let Some(at) = rest
        .iter()
        .position(|relation| joined.contains(&place(&relation.from)) != joined.contains(&place(&relation.to)))
    {
        let (from, to) = (place(&rest[at].from), place(&rest[at].to));
        let next = if joined.contains(&from) { to } else { from };
        joined.push(next.clone());
        let (now, later): (Vec<_>, Vec<_>) = rest.into_iter().partition(|relation| {
            (place(&relation.from) == next) != (place(&relation.to) == next)
                && joined.contains(&place(&relation.from))
                && joined.contains(&place(&relation.to))
        });
        rest = later;
        let on: Vec<_> = now.into_iter().map(|relation| equal(&joined, relation)).collect();
        lines.push(format!("LEFT JOIN {} t{} ON {}", table(&next), joined.len(), on.join(" AND ")));
    }
    let mut left_out = Vec::new();
    for relation in rest {
        if joined.contains(&place(&relation.from)) {
            conditions.push(equal(&joined, relation));
        } else {
            let field = |field: &FieldRef| format!("{}.{}", table(&place(field)), quote(&field.column));
            left_out.push(format!(
                "-- Disconnected relationship skipped: {} = {}",
                field(&relation.from),
                field(&relation.to)
            ));
        }
    }
    let columns: Vec<_> = (1..=joined.len()).map(|number| format!("  t{number}.*")).collect();
    let mut sql = vec!["SELECT".to_string(), columns.join(",\n"), format!("FROM {} t1", table(&joined[0]))];
    sql.extend(lines);
    if !conditions.is_empty() {
        sql.push(format!("WHERE {}", conditions.join(" AND ")));
    }
    sql.extend(left_out);
    sql.join("\n")
}

fn quoted(field: &FieldRef) -> String {
    let parts = field.schema.iter().chain([&field.table, &field.column]);
    parts.map(|part| format!("\"{}\"", part.replace('"', "\\\""))).collect::<Vec<_>>().join(".")
}

/// The part of a column's name that may name a table: `user` of `userID`, `user_id` and
/// `userid`.
fn named_table(column: &str) -> Option<&str> {
    static NAMES: LazyLock<[Regex; 3]> = LazyLock::new(|| {
        ["^(.+?)(?:ID|UID)$", "(?i)^(.+?)_(?:id|uuid|pk)$", "(?i)^(.+?)(?:id|uid)$"]
            .map(|pattern| Regex::new(pattern).expect("a valid pattern"))
    });
    NAMES.iter().find_map(|name| name.captures(column)).and_then(|parts| parts.get(1)).map(|part| part.as_str())
}

fn snake_case(name: &str) -> String {
    static WORDS: LazyLock<[Regex; 2]> = LazyLock::new(|| {
        ["([a-z0-9])([A-Z])", "([A-Z]+)([A-Z][a-z])"].map(|pattern| Regex::new(pattern).expect("a valid pattern"))
    });
    WORDS.iter().fold(name.to_string(), |name, words| words.replace_all(&name, "${1}_${2}").into_owned()).to_lowercase()
}

fn suggest(tables: &[DocTable]) -> Vec<Suggestion> {
    let mut found = Vec::new();
    for table in tables {
        // Tables of the same schema come before those of others.
        let beside = || {
            let (own, others): (Vec<_>, Vec<_>) = tables.iter().partition(|other| other.schema == table.schema);
            own.into_iter().chain(others)
        };
        for column in table.columns.iter().filter(|column| !column.is_primary_key) {
            let Some(name) = named_table(&column.name) else { continue };
            let (exact_name, part) = (snake_case(name), name.to_lowercase());
            let exact = beside().find(|other| other.name == exact_name);
            let Some(target) = exact.or_else(|| beside().find(|other| other.name.to_lowercase().contains(&part)))
            else {
                continue;
            };
            let Some(key) = target.columns.iter().find(|column| column.is_primary_key) else { continue };
            let field = |table: &DocTable, column: &str| FieldRef {
                schema: table.schema.clone(),
                table: table.name.clone(),
                column: column.to_string(),
            };
            found.push(Suggestion {
                from: field(table, &column.name),
                to: field(target, &key.name),
                exact: exact.is_some(),
            });
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn table(name: &str, columns: &[(&str, bool)]) -> DocTable {
        let columns: Vec<_> = columns
            .iter()
            .map(|(name, key)| {
                json!({"name": name, "data_type": "int", "is_nullable": !key, "column_default": null, "is_primary_key": key, "extra": null})
            })
            .collect();
        serde_json::from_value(json!({
            "schema": "shop", "name": name, "kind": "TABLE", "columns": columns, "indexes": [], "foreignKeys": [],
            "groupId": null, "note": null, "noteSource": "NONE", "shadowedNote": null, "estimatedRows": null, "viewDefinition": null
        }))
        .unwrap()
    }

    #[test]
    fn columns_are_related_to_the_table_they_name() {
        let tables = [
            table("user_group", &[("id", true)]),
            table("customers", &[("id", true), ("userGroupID", false)]),
            table(
                "orders",
                &[("id", true), ("customer_id", false), ("orders_id", false), ("paid", false), ("note", false)],
            ),
        ];
        let found: Vec<_> =
            suggest(&tables).into_iter().map(|one| (one.from.column, one.to.table, one.exact)).collect();
        assert_eq!(
            found,
            [
                ("userGroupID".into(), "user_group".to_string(), true),
                ("customer_id".to_string(), "customers".into(), false),
                ("orders_id".into(), "orders".into(), true),
            ]
        );
    }

    #[test]
    fn relations_become_joins() {
        let relation = |from: (&str, &str), to: (&str, &str)| Relation {
            from: FieldRef { schema: None, table: from.0.into(), column: from.1.into() },
            to: FieldRef { schema: None, table: to.0.into(), column: to.1.into() },
            from_one: false,
            to_one: true,
        };
        let relations = [
            relation(("lines", "order"), ("orders", "id")),
            relation(("orders", "Buyer"), ("people", "id")),
            relation(("lines", "buyer"), ("people", "id")),
            relation(("staff", "boss"), ("staff", "id")),
        ];
        assert_eq!(
            joins(&relations, DatabaseType::Mysql),
            "SELECT\n  t1.*,\n  t2.*,\n  t3.*\nFROM lines t1\nLEFT JOIN orders t2 ON t1.order = t2.id\n\
             LEFT JOIN people t3 ON t2.`Buyer` = t3.id AND t1.buyer = t3.id\n\
             -- Disconnected relationship skipped: staff.boss = staff.id"
        );
    }

    #[test]
    fn an_export_has_what_is_shown() {
        let field = |table: &str, column: &str| json!({"schema": "shop", "table": table, "column": column});
        let request = json!({
            "snapshot": {
                "formatVersion": 1, "tables": [table("a", &[("id", true)]), table("b", &[("a_id", false)]), table("c", &[])], "relationships": [],
                "project": {"name": "Shop", "databaseType": "MySQL", "database": "shop", "schemas": ["shop"], "generatedAt": "", "note": null}
            },
            "tables": [["shop", "a"], ["shop", "b"]],
            "relations": [
                {"from": field("a", "id"), "to": field("b", "a_id"), "from_one": true, "to_one": false},
                {"from": field("a", "id"), "to": field("b", "a_id"), "from_one": false, "to_one": false},
            ]
        });
        let text = dbml(serde_json::from_value(request).unwrap()).unwrap();
        assert!(!text.contains("Table c") && !text.contains("Table \"c\""), "{text}");
        assert!(text.contains(" > ") && text.contains("\"b\".\"a_id\" ") | text.contains("b.a_id > "), "{text}");
        assert!(text.trim_end().ends_with("Ref: \"shop\".\"a\".\"id\" <> \"shop\".\"b\".\"a_id\""), "{text}");
    }
}
