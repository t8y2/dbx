//! The conditions of the filter builder of a table as text for WHERE.
//!
//! dbx-core writes each condition. What was typed becomes a value as in
//! `dataGridColumnFilter.ts`, and the rules are joined as `buildGroupedWhere` of
//! `DataGrid.vue` does; change both sides together.

use dbx_core::data_grid_sql::{
    DataGridColumnDistinctValuesSqlOptions, DataGridContextFilterConditionOptions, DataGridContextFilterMode as Mode,
    build_data_grid_column_distinct_values_sql, build_data_grid_context_filter_condition,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::QueryExecutionOptions;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::{Session, Target, configured};
use crate::table::{Table, column_details, run};

/// How many values of a column are offered.
const DISTINCT_VALUES: usize = 1000;

#[derive(Deserialize)]
pub(crate) struct FilterRequest {
    #[serde(flatten)]
    target: Target,
    table: Table,
    /// The condition the rules are added to.
    typed: String,
    rules: Vec<Rule>,
}

#[derive(Deserialize)]
struct Rule {
    column: String,
    mode: Mode,
    value: String,
    /// The other end of a range.
    end: String,
    /// It is joined to the rules before it with OR, not AND.
    or: bool,
}

#[derive(Serialize)]
pub(crate) struct Filter {
    #[serde(rename = "where")]
    condition: String,
    /// How many of the rules are complete, and in the condition.
    count: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DistinctRequest {
    #[serde(flatten)]
    target: Target,
    table: Table,
    column: String,
    /// Only the values with this in them.
    search: String,
    /// The list the values are for, as it was typed.
    typed: String,
    /// The values are those on screen, and only what is chosen is asked for.
    on_page: bool,
}

#[derive(Serialize)]
pub(crate) struct Distinct {
    /// Each value and how many rows have it.
    values: Vec<Vec<Value>>,
    /// There may be more.
    limited: bool,
    /// What is in the list already.
    chosen: Vec<Value>,
}

impl Session {
    /// The values a column has, those of the most rows first.
    pub(crate) fn distinct_values(&self, request: DistinctRequest) -> Result<Distinct, String> {
        self.run(move |state| async move {
            let DistinctRequest { target, table, column, search, typed, on_page } = request;
            let config = configured(&state, &target.connection_id).await?;
            let details = column_details(&table, &column);
            let data_type = details.as_ref().map(|column| column.data_type.to_lowercase()).unwrap_or_default();
            let chosen = list(&typed, &data_type, config.db_type);
            if on_page {
                return Ok(Distinct { values: Vec::new(), limited: false, chosen });
            }
            let sql = build_data_grid_column_distinct_values_sql(DataGridColumnDistinctValuesSqlOptions {
                database_type: Some(config.db_type),
                driver_profile: config.driver_profile.clone(),
                identifier_quote: None,
                catalog: None,
                database: Some(table.database),
                schema: table.schema,
                table_name: table.table_name,
                column_name: column,
                column_info: details,
                where_input: None,
                search_value: Some(search.trim().to_string()).filter(|search| !search.is_empty()),
                limit: Some(DISTINCT_VALUES),
                include_counts: true,
                exclude_nulls: false,
            });
            let options = QueryExecutionOptions {
                max_rows: Some(DISTINCT_VALUES),
                fetch_size: Some(DISTINCT_VALUES),
                ..Default::default()
            };
            let values = run(&state, &target, &sql, options).await?.rows;
            Ok(Distinct { limited: values.len() >= DISTINCT_VALUES, values, chosen })
        })
    }

    pub(crate) fn table_filter(&self, request: FilterRequest) -> Result<Filter, String> {
        self.run(move |state| async move {
            let database_type = configured(&state, &request.target.connection_id).await?.db_type;
            let mut conditions = Vec::new();
            for rule in &request.rules {
                if let Some(condition) = condition(database_type, &request.table, rule) {
                    conditions.push((condition, rule.or));
                }
            }
            let count = conditions.len();
            let typed = request.typed.trim();
            let condition = match (typed, joined(conditions)) {
                (typed, rules) if rules.is_empty() => typed.into(),
                ("", rules) => rules,
                (typed, rules) => format!("({typed}) AND ({rules})"),
            };
            Ok(Filter { condition, count })
        })
    }
}

/// The ways to compare that a database knows, in the order of the web client.
pub(crate) fn filter_modes(database_type: DatabaseType) -> Vec<Mode> {
    let common = [
        Mode::Equals,
        Mode::NotEquals,
        Mode::Like,
        Mode::NotLike,
        Mode::LikePattern,
        Mode::NotLikePattern,
        Mode::Ilike,
        Mode::NotIlike,
        Mode::BeginsWith,
        Mode::EndsWith,
        Mode::NotBeginsWith,
        Mode::NotEndsWith,
        Mode::GreaterThan,
        Mode::GreaterThanOrEqual,
        Mode::LessThan,
        Mode::LessThanOrEqual,
        Mode::In,
        Mode::NotIn,
        Mode::Between,
        Mode::NotBetween,
        Mode::IsNull,
        Mode::IsNotNull,
        Mode::IsBlank,
        Mode::IsNotBlank,
    ];
    let rule = |mode| Rule { column: "a".into(), mode, value: "1".into(), end: "2".into(), or: false };
    // The builder has nothing to say in a way its database does not know.
    common.into_iter().filter(|mode| condition(database_type, &Table::default(), &rule(*mode)).is_some()).collect()
}

/// The condition of a rule, or `None` while something is missing from it.
fn condition(database_type: DatabaseType, table: &Table, rule: &Rule) -> Option<String> {
    let details = column_details(table, &rule.column);
    let data_type = details.as_ref().map(|column| column.data_type.to_lowercase()).unwrap_or_default();
    let mut values = Vec::new();
    let mut end_value = None;
    let value = match rule.mode {
        Mode::IsNull | Mode::IsNotNull | Mode::IsBlank | Mode::IsNotBlank => Value::Null,
        Mode::In | Mode::NotIn => {
            values = list(&rule.value, &data_type, database_type);
            if values.is_empty() {
                return None;
            }
            Value::Null
        }
        _ if rule.column.is_empty() || rule.value.trim().is_empty() => return None,
        Mode::LikePattern | Mode::NotLikePattern => rule.value.clone().into(),
        Mode::Between | Mode::NotBetween => {
            if rule.end.trim().is_empty() {
                return None;
            }
            end_value = Some(typed_value(&rule.end, &data_type, database_type));
            typed_value(&rule.value, &data_type, database_type)
        }
        Mode::Equals
        | Mode::NotEquals
        | Mode::LessThan
        | Mode::LessThanOrEqual
        | Mode::GreaterThan
        | Mode::GreaterThanOrEqual => typed_value(&rule.value, &data_type, database_type),
        // These compare the text of a value, whatever its type is.
        _ => unquoted(rule.value.trim()).into(),
    };
    if rule.column.is_empty() {
        return None;
    }
    build_data_grid_context_filter_condition(DataGridContextFilterConditionOptions {
        database_type: Some(database_type),
        identifier_quote: None,
        compatibility_mode: None,
        column_name: rule.column.clone(),
        mode: rule.mode,
        value,
        values,
        end_value,
        column_info: details,
    })
}

/// Neighbours joined by the same word are one group, and the groups are joined in turn.
fn joined(conditions: Vec<(String, bool)>) -> String {
    let mut groups: Vec<(Vec<String>, bool)> = Vec::new();
    for (index, (condition, or)) in conditions.into_iter().enumerate() {
        let or = or && index > 0;
        match groups.last_mut() {
            Some((group, word)) if *word == or => group.push(condition),
            _ => groups.push((vec![condition], or)),
        }
    }
    let word = |or: bool| if or { " OR " } else { " AND " };
    let mut clauses = groups.into_iter().map(|(group, or)| {
        let several = group.len() > 1;
        let text = group.join(word(or));
        (if several { format!("({text})") } else { text }, or)
    });
    let Some((first, _)) = clauses.next() else { return String::new() };
    clauses.fold(first, |before, (clause, or)| format!("({before}){}({clause})", word(or)))
}

fn typed_value(text: &str, data_type: &str, database_type: DatabaseType) -> Value {
    let text = unquoted(text.trim());
    let mut words = data_type.split(|c: char| !c.is_ascii_alphanumeric());
    let boolean = words
        .any(|word| matches!(word, "bool" | "boolean") || word == "bit" && database_type != DatabaseType::Postgres);
    match text.to_lowercase().as_str() {
        "true" if boolean => true.into(),
        "false" if boolean => false.into(),
        // A number stays as it was typed; dbx-core writes it without quotes by the type.
        _ => text.into(),
    }
}

/// The values of a list, between commas or on lines of their own.
fn list(text: &str, data_type: &str, database_type: DatabaseType) -> Vec<Value> {
    let mut items = vec![String::new()];
    let mut quote = None;
    for c in text.chars() {
        let current = items.last_mut().expect("there is always one");
        match quote {
            Some(mark) => {
                current.push(c);
                if c == mark {
                    quote = None; // a doubled one opens it again
                }
            }
            None if matches!(c, ',' | '\n' | '\r') => items.push(String::new()),
            None => {
                let continues = current.chars().last().is_some_and(|last| last == c) && current.trim().len() > 1;
                if matches!(c, '\'' | '"') && (current.trim().is_empty() || continues) {
                    quote = Some(c);
                }
                current.push(c);
            }
        }
    }
    let values = items.iter().map(|item| item.trim()).filter(|item| !item.is_empty());
    values
        .map(
            |item| {
                if item.eq_ignore_ascii_case("null") {
                    Value::Null
                } else {
                    typed_value(item, data_type, database_type)
                }
            },
        )
        .collect()
}

/// Text without the quotes around it.
fn unquoted(text: &str) -> String {
    for quote in ["'", "\""] {
        if let Some(inner) = text.strip_prefix(quote).and_then(|text| text.strip_suffix(quote)) {
            return inner.replace(&quote.repeat(2), quote);
        }
    }
    text.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_are_joined_in_groups() {
        let join = |rules: &[(&str, bool)]| joined(rules.iter().map(|(text, or)| (text.to_string(), *or)).collect());
        assert_eq!(join(&[]), "");
        assert_eq!(join(&[("a", true)]), "a");
        assert_eq!(join(&[("a", false), ("b", false)]), "(a AND b)");
        assert_eq!(join(&[("a", false), ("b", true)]), "(a) OR (b)");
        assert_eq!(join(&[("a", false), ("b", false), ("c", true), ("d", true)]), "((a AND b)) OR ((c OR d))");
    }

    #[test]
    fn a_list_is_split_outside_quotes() {
        let list = |text| list(text, "text", DatabaseType::Postgres);
        assert_eq!(list("a, 'b,c'\nnull,, \"d\""), [Value::from("a"), "b,c".into(), Value::Null, "d".into()]);
        assert_eq!(list("'it''s', 'b'"), [Value::from("it's"), "b".into()]);
        assert_eq!(list(" , "), Vec::<Value>::new());
    }

    #[test]
    fn a_rule_waits_until_it_is_complete() {
        let rule = |mode, value: &str, end: &str| Rule {
            column: "n".into(),
            mode,
            value: value.into(),
            end: end.into(),
            or: false,
        };
        let text = |rule| condition(DatabaseType::Postgres, &Table::default(), &rule);
        assert_eq!(text(rule(Mode::Equals, " ", "")), None);
        assert_eq!(text(rule(Mode::Between, "1", "")), None);
        assert_eq!(text(rule(Mode::In, ",", "")), None);
        assert_eq!(text(rule(Mode::IsNull, "", "")).as_deref(), Some("\"n\" IS NULL"));
        assert!(text(Rule { column: String::new(), ..rule(Mode::IsNull, "", "") }).is_none());
        let modes = |database| serde_json::to_string(&filter_modes(database)).unwrap();
        assert!(
            modes(DatabaseType::Postgres).contains("\"ilike\"") && !modes(DatabaseType::Mysql).contains("\"ilike\"")
        );
        assert!(modes(DatabaseType::Mysql).contains("like-pattern"));
    }

    /// What the web client puts into WHERE for the same rules.
    #[test]
    fn a_rule_reads_as_in_the_web_client() {
        let column = |name: &str, data_type: &str| {
            serde_json::json!({ "name": name, "data_type": data_type, "is_nullable": true, "column_default": null,
                "is_primary_key": false, "extra": null })
        };
        let table: Table = serde_json::from_value(serde_json::json!({ "database": "d", "tableName": "t", "primaryKeys": [],
            "columns": [column("n", "integer"), column("label", "character varying(40)"), column("at", "timestamp with time zone")] }))
        .unwrap();
        for (column, mode, value, end, text) in [
            ("label", Mode::Equals, "row 5", "", r#""label" = 'row 5'"#),
            ("n", Mode::Equals, "655", "", r#""n" = 655"#),
            ("n", Mode::Between, "500", "600", r#""n" BETWEEN 500 AND 600"#),
            ("n", Mode::In, "5, 6", "", r#""n" IN (5, 6)"#),
            ("n", Mode::BeginsWith, "65", "", r#""n"::text LIKE '65%' ESCAPE '~'"#),
            ("label", Mode::Like, "o'w", "", r#""label" LIKE '%o''w%' ESCAPE '~'"#),
            ("at", Mode::GreaterThan, "2026-01-01", "", r#""at" > '2026-01-01'"#),
        ] {
            let rule = Rule { column: column.into(), mode, value: value.into(), end: end.into(), or: false };
            assert_eq!(condition(DatabaseType::Postgres, &table, &rule).as_deref(), Some(text));
        }
        let table: Table =
            serde_json::from_value(serde_json::json!({ "database": "d", "tableName": "t", "primaryKeys": [],
            "columns": [column("note", "text"), column("total", "decimal(10,2)"), column("gift", "tinyint(1)"),
                column("status", "enum('new','paid')"), column("raw", "varbinary(40)")] }))
            .unwrap();
        for (column, mode, value, text) in [
            ("note", Mode::Like, r"o'w\x", r"`note` LIKE '%o''w\\x%' ESCAPE '~'"),
            ("note", Mode::LikePattern, "no%_", "`note` LIKE 'no%_'"),
            ("total", Mode::BeginsWith, "6", "`total` LIKE '6%' ESCAPE '~'"),
            ("gift", Mode::Equals, "1", "`gift` = 1"),
            ("gift", Mode::Equals, "true", "`gift` = 'true'"),
            ("status", Mode::In, "new, paid", "`status` IN ('new', 'paid')"),
            ("raw", Mode::Equals, "0x00ff10", "`raw` = 0x00ff10"),
        ] {
            let rule = Rule { column: column.into(), mode, value: value.into(), end: String::new(), or: false };
            assert_eq!(condition(DatabaseType::Mysql, &table, &rule).as_deref(), Some(text));
        }
    }
}
