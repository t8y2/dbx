//! A SQLite table is more than its CREATE TABLE: indexes and triggers are statements of their own, and a virtual
//! table keeps what it holds in shadow tables, which creating it makes again.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::models::connection::DatabaseType;

static FULL_TEXT_TABLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)^\s*CREATE\s+VIRTUAL\s+TABLE\b.*?\bUSING\s+fts[345]\b").unwrap());
// `content=''`: the index keeps no copy of the text it was given.
static CONTENTLESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\bcontent\s*=\s*(''|"")"#).unwrap());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FullTextTable {
    /// Its rows can be read and inserted again, under the same rowid.
    Stored,
    Contentless,
}

#[derive(Debug, Default)]
pub(crate) struct SqliteExportSchema {
    shadow_tables: HashSet<String>,
    full_text_tables: HashMap<String, FullTextTable>,
    /// Table or view and statement, in the order they were created: triggers of one event run in that order.
    indexes: Vec<(String, String)>,
    triggers: Vec<(String, String)>,
}

pub(crate) fn applies_to(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1
    )
}

fn schema_name(schema: &str) -> &str {
    if schema.trim().is_empty() {
        "main"
    } else {
        schema
    }
}

/// Rows of `PRAGMA table_list`, which SQLite older than 3.37 answers with none.
pub(crate) const TABLE_LIST_SQL: &str = "PRAGMA table_list";

pub(crate) fn statements_sql(schema: &str) -> String {
    format!(
        "SELECT type, name, tbl_name, sql FROM \"{}\".sqlite_master WHERE sql IS NOT NULL ORDER BY rowid",
        schema_name(schema).replace('"', "\"\"")
    )
}

// SQLite compares names without regard to ASCII case.
fn key(name: &str) -> String {
    name.to_ascii_lowercase()
}

impl SqliteExportSchema {
    pub(crate) fn new(schema: &str, table_list: &[Vec<Value>], statements: &[Vec<Value>]) -> Self {
        let text = |row: &[Value], index: usize| row.get(index).and_then(Value::as_str).unwrap_or_default().to_string();
        let mut result = Self {
            // schema, name, type, ...
            shadow_tables: table_list
                .iter()
                .filter(|row| {
                    text(row, 0).eq_ignore_ascii_case(schema_name(schema))
                        && text(row, 2).eq_ignore_ascii_case("shadow")
                })
                .map(|row| key(&text(row, 1)))
                .collect(),
            ..Default::default()
        };
        for row in statements {
            let (kind, name, relation, sql) = (text(row, 0), text(row, 1), text(row, 2), text(row, 3));
            match kind.as_str() {
                "table" if FULL_TEXT_TABLE.is_match(&sql) => {
                    let table =
                        if CONTENTLESS.is_match(&sql) { FullTextTable::Contentless } else { FullTextTable::Stored };
                    result.full_text_tables.insert(key(&name), table);
                }
                "index" => result.indexes.push((key(&relation), sql)),
                "trigger" => result.triggers.push((key(&relation), sql)),
                _ => {}
            }
        }
        result
    }

    pub(crate) fn is_shadow_table(&self, table: &str) -> bool {
        self.shadow_tables.contains(&key(table))
    }

    pub(crate) fn full_text_table(&self, table: &str) -> Option<FullTextTable> {
        self.full_text_tables.get(&key(table)).copied()
    }

    pub(crate) fn indexes_of<'a>(&'a self, table: &str) -> impl Iterator<Item = String> + 'a {
        statements_of(&self.indexes, table)
    }

    pub(crate) fn triggers_of<'a>(&'a self, relation: &str) -> impl Iterator<Item = String> + 'a {
        statements_of(&self.triggers, relation)
    }
}

fn statements_of<'a>(statements: &'a [(String, String)], relation: &str) -> impl Iterator<Item = String> + 'a {
    let relation = key(relation);
    statements.iter().filter(move |(owner, _)| *owner == relation).map(|(_, sql)| format!("{sql};"))
}
