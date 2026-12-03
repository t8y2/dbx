//! PostgreSQL refuses `CREATE OR REPLACE VIEW` when the new query drops, reorders
//! or renames an existing column, or changes its type ("cannot change data type
//! of view column"). The fix is to rebuild the view, but that silently discards
//! everything attached to it, so the rebuild statements have to be planned with
//! what will be lost in hand and only issued once the user agreed to it.
//!
//! This module owns the pure parts of that plan: reading the current columns,
//! deriving the columns the edited source will produce, deciding whether
//! `CREATE OR REPLACE` is enough, and emitting the rebuild statement sequence.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::object_source_sql::{ensure_semicolon, postgres_qualified_name};

/// A column of an existing PostgreSQL view, as reported by the catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewColumn {
    pub name: String,
    /// `pg_catalog.format_type(atttypid, atttypmod)`, e.g. `timestamp(3) without time zone`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_type: Option<String>,
    /// `pg_get_expr(adbin, adrelid)`: the stored expression behind a column, available
    /// for plain relations only. `None` for views because `pg_get_expr` cannot read
    /// the rewritten view query stored in `pg_rewrite`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    /// Bare column name when the view column is a plain reference to a parent
    /// relation column, which is what lets a rename follow the underlying rename.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_column: Option<String>,
}

/// A column the edited view source will produce, read back from PostgreSQL itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewCandidateColumn {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_type: Option<String>,
}

/// A comment attached to a view or to one of its columns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewComment {
    /// `None` for the view itself, `Some(column)` for one of its columns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<String>,
    pub text: String,
}

/// A view that selects from the view being rebuilt. Dropping the target without
/// dropping these first fails, so the rebuild removes them and recreates them from
/// `pg_get_viewdef` once the target is back.
///
/// Everything else attached to the view is captured too: the rebuild is collateral damage the
/// user did not ask for, so it must not cost them the dependent's owner, grants, comments or
/// storage options. (The target itself is different — the user is editing it, and the
/// confirmation dialog lists what its own rebuild resets.)
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewDependent {
    /// Fully qualified and quoted name, e.g. `"public"."downstream"`.
    pub name: String,
    /// Definition from `pg_get_viewdef`, i.e. the `SELECT ...` body.
    pub definition: String,
    /// `pg_get_userbyid(relowner)`, restored with `ALTER VIEW ... OWNER TO`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// `role=privileges` entries, restored with `GRANT`.
    #[serde(default)]
    pub grants: Vec<String>,
    /// `COMMENT ON VIEW` / `COMMENT ON COLUMN` values, view first.
    #[serde(default)]
    pub comments: Vec<PostgresViewComment>,
    /// `pg_class.reloptions` entries such as `security_barrier=true`, restored with
    /// `ALTER VIEW ... SET (...)`.
    #[serde(default)]
    pub options: Vec<String>,
}

/// Orders dependents so every view is created after the views it selects from.
///
/// `edges` pairs a view with a view that selects from it (`parent`, `child`) using the same
/// fully qualified names as [`PostgresViewDependent::name`]. Pairs naming a view outside
/// `dependents` are ignored, so the graph may describe more views than the rebuild touches.
///
/// A view that reads from two others cannot be ordered by its distance from the rebuilt view,
/// so this is a real topological sort rather than a depth sort. Ties are broken by name, which
/// keeps the generated SQL stable across runs. A dependency cycle — PostgreSQL refuses to
/// create one, but a catalog restored from a damaged dump could describe it — leaves the
/// remaining views in name order: the rebuild then fails on PostgreSQL's own error instead of
/// quietly dropping views it never recreated.
pub fn order_postgres_view_dependents(
    dependents: Vec<PostgresViewDependent>,
    edges: &[(String, String)],
) -> Vec<PostgresViewDependent> {
    let positions: BTreeMap<&str, usize> =
        dependents.iter().enumerate().map(|(position, dependent)| (dependent.name.as_str(), position)).collect();
    let mut successors = vec![BTreeSet::new(); dependents.len()];
    let mut pending = vec![0usize; dependents.len()];
    for (parent, child) in edges {
        let (Some(&parent), Some(&child)) = (positions.get(parent.as_str()), positions.get(child.as_str())) else {
            continue;
        };
        // A self-edge can never be satisfied; skip it instead of deadlocking the sort.
        if parent != child && successors[parent].insert(child) {
            pending[child] += 1;
        }
    }

    let mut ready: Vec<usize> = (0..dependents.len()).filter(|&position| pending[position] == 0).collect();
    ready.sort_by(|left, right| dependents[*left].name.cmp(&dependents[*right].name));
    let mut order = Vec::with_capacity(dependents.len());
    while !ready.is_empty() {
        let position = ready.remove(0);
        order.push(position);
        let mut unlocked = Vec::new();
        for &successor in &successors[position] {
            pending[successor] -= 1;
            if pending[successor] == 0 {
                unlocked.push(successor);
            }
        }
        if !unlocked.is_empty() {
            ready.extend(unlocked);
            ready.sort_by(|left, right| dependents[*left].name.cmp(&dependents[*right].name));
        }
    }

    // Whatever is left sits on a cycle; keep it (rather than dropping it) so the rebuild fails
    // loudly instead of leaving those views deleted.
    let mut placed = vec![false; dependents.len()];
    for position in &order {
        placed[*position] = true;
    }
    let mut cyclic: Vec<usize> = (0..dependents.len()).filter(|position| !placed[*position]).collect();
    cyclic.sort_by(|left, right| dependents[*left].name.cmp(&dependents[*right].name));
    order.extend(cyclic);

    let mut slots: Vec<Option<PostgresViewDependent>> = dependents.into_iter().map(Some).collect();
    order.into_iter().filter_map(|position| slots[position].take()).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PostgresViewColumnChangeKind {
    Added,
    Removed,
    Renamed,
    Retyped,
    Reordered,
}

/// One difference between the current and the edited column list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewColumnChange {
    pub kind: PostgresViewColumnChangeKind,
    /// Column name in the existing view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// Column name the edited source produces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_data_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_data_type: Option<String>,
}

/// Catalog facts a rebuild would throw away.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewRebuildImpact {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// Object-level grants, formatted as `role=privileges` (`PUBLIC=SELECT`), excluding those
    /// the owner holds implicitly.
    #[serde(default)]
    pub grants: Vec<String>,
    /// `schema.view.column` entries that carry a comment.
    #[serde(default)]
    pub column_comments: Vec<String>,
    /// Rules with `ev_enabled = 'D'`, i.e. `CREATE RULE ... INSTEAD OF` on legacy PostgreSQL
    /// versions where views do not support `INSTEAD OF` triggers.
    #[serde(default)]
    pub rules: Vec<String>,
    /// `pg_class.reloptions` entries such as `security_barrier=true`. Unlike the fields above
    /// these are restored by the rebuild, so losing them is not reported to the user.
    #[serde(default)]
    pub options: Vec<String>,
}

/// What the save has to do for one edited view.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostgresViewRebuildPlan {
    /// `CREATE OR REPLACE VIEW` when no existing column changes shape; empty when nothing
    /// has to be rebuilt and the caller can execute the source as written.
    pub replace_sql: String,
    /// Statements that rebuild the view, in order. Empty when `CREATE OR REPLACE` suffices.
    #[serde(default)]
    pub rebuild_sql: Vec<String>,
    #[serde(default)]
    pub changes: Vec<PostgresViewColumnChange>,
    #[serde(default)]
    pub impact: PostgresViewRebuildImpact,
    /// Objects that reference the view and would be invalidated by a rebuild.
    #[serde(default)]
    pub dependents: Vec<String>,
}

/// `CREATE OR REPLACE VIEW` keeps a view's rows, so it is only legal when the edited source
/// reproduces the existing columns as a prefix. Appending a trailing column is allowed;
/// anything that touches an existing column needs a rebuild.
pub fn postgres_view_column_changes(
    current: &[PostgresViewColumn],
    candidate: &[PostgresViewCandidateColumn],
) -> Vec<PostgresViewColumnChange> {
    let mut changes = Vec::new();
    for column in candidate.iter().skip(current.len()) {
        changes.push(PostgresViewColumnChange {
            kind: PostgresViewColumnChangeKind::Added,
            from: None,
            to: Some(column.name.clone()),
            from_data_type: None,
            to_data_type: column.data_type.clone(),
        });
    }

    let comparable = current.len().min(candidate.len());
    for index in 0..comparable {
        let (from, to) = (&current[index], &candidate[index]);
        if from.name != to.name {
            changes.push(PostgresViewColumnChange {
                kind: if candidate.iter().any(|column| column.name == from.name) {
                    PostgresViewColumnChangeKind::Reordered
                } else {
                    PostgresViewColumnChangeKind::Renamed
                },
                from: Some(from.name.clone()),
                to: Some(to.name.clone()),
                from_data_type: from.data_type.clone(),
                to_data_type: to.data_type.clone(),
            });
            continue;
        }
        match (&from.data_type, &to.data_type) {
            (Some(current_type), Some(candidate_type)) if !same_postgres_type(current_type, candidate_type) => {
                changes.push(PostgresViewColumnChange {
                    kind: PostgresViewColumnChangeKind::Retyped,
                    from: Some(from.name.clone()),
                    to: Some(to.name.clone()),
                    from_data_type: Some(current_type.clone()),
                    to_data_type: Some(candidate_type.clone()),
                });
            }
            _ => {}
        }
    }

    if current.len() > candidate.len() {
        for column in &current[candidate.len()..] {
            changes.push(PostgresViewColumnChange {
                kind: PostgresViewColumnChangeKind::Removed,
                from: Some(column.name.clone()),
                to: None,
                from_data_type: column.data_type.clone(),
                to_data_type: None,
            });
        }
    }

    changes
}

/// `format_type` already spells out typmods (`numeric(10,2)`), but a type the readback
/// derived from a `CAST` can carry different whitespace or case, e.g. `numeric(10, 2)`
/// against `numeric(10,2)`; neither difference changes the column's type.
fn same_postgres_type(left: &str, right: &str) -> bool {
    let normalize = |value: &str| {
        value.chars().filter(|character| !character.is_whitespace()).collect::<String>().to_ascii_lowercase()
    };
    normalize(left) == normalize(right)
}

/// Only column-shape changes force a rebuild; everything else is a legal replace.
pub fn postgres_view_needs_rebuild(changes: &[PostgresViewColumnChange]) -> bool {
    changes.iter().any(|change| change.kind != PostgresViewColumnChangeKind::Added)
}

/// Emits the statements that replace the view under a temporary name, then swaps it in.
///
/// The replacement is built first so a broken definition leaves the original untouched, and
/// every statement runs inside one transaction so a failure at any point restores the old
/// view instead of leaving the schema without it.
///
/// `dependents` must be in creation order, i.e. every view after the views it selects from;
/// [`order_postgres_view_dependents`] produces that order. They are dropped in reverse, so a
/// view is always removed before the view it reads from.
pub fn build_postgres_view_rebuild_statements(
    schema: Option<&str>,
    name: &str,
    source: &str,
    identifier_quote: Option<&str>,
    impact: &PostgresViewRebuildImpact,
    dependents: &[PostgresViewDependent],
) -> Vec<String> {
    let qualified_name = postgres_qualified_name(schema, name, identifier_quote);
    // Suffix the bare identifier first, then quote it as one part. Adding the suffix to
    // `"schema"."name"` would produce `"schema"."name"__dbx_rebuild`, a syntax error.
    let temporary_name = postgres_qualified_name(schema, &rebuild_view_name(name), identifier_quote);
    let owner = impact.owner.as_deref().filter(|owner| !owner.is_empty());

    let mut statements = Vec::new();
    // `DROP VIEW` refuses while another view selects from it. Drop every dependent first, in
    // reverse creation order so the outermost view goes first, then recreate each one from its
    // catalog definition once the target is back, so the rebuild does not silently leave the
    // schema without those views.
    for dependent in dependents.iter().rev() {
        statements.push(format!("DROP VIEW IF EXISTS {};", dependent.name));
    }
    statements.push(format!("CREATE OR REPLACE VIEW {temporary_name} AS\n{}", postgres_view_body_sql(source)));
    statements.push(format!("DROP VIEW {qualified_name};"));
    statements.push(format!("ALTER VIEW {temporary_name} RENAME TO {};", quote_part(name, identifier_quote)));
    for grant in &impact.grants {
        statements.push(restore_grant(&qualified_name, grant));
    }
    if !impact.options.is_empty() {
        statements.push(format!("ALTER VIEW {qualified_name} SET ({});", impact.options.join(", ")));
    }

    // Two passes over the dependents. Every view is created while the rebuild still owns the
    // views it reads from, and only then is ownership handed back. Transferring a view's owner
    // rewrites its ACL, so interleaving the two would drop the privilege the next `CREATE VIEW`
    // needs and fail the whole transaction.
    for dependent in dependents {
        statements.push(format!("CREATE VIEW {} AS\n{}", dependent.name, ensure_semicolon(&dependent.definition)));
    }
    for dependent in dependents {
        statements.extend(restore_dependent(dependent, identifier_quote));
    }

    // The target's ownership moves last for the same reason: it is the view every dependent
    // reads from.
    if let Some(owner) = owner {
        statements.push(format!("ALTER VIEW {qualified_name} OWNER TO {};", quote_part(owner, identifier_quote)));
    }
    statements
}

/// Re-creates everything the dependent view carried besides its query.
///
/// Order matters: comments, grants and storage options all require the creating role to own the
/// view, so `ALTER VIEW ... OWNER TO` comes last.
fn restore_dependent(dependent: &PostgresViewDependent, identifier_quote: Option<&str>) -> Vec<String> {
    let mut statements = Vec::new();
    for comment in &dependent.comments {
        statements.push(match &comment.column {
            Some(column) => format!(
                "COMMENT ON COLUMN {}.{} IS {};",
                dependent.name,
                quote_part(column, identifier_quote),
                sql_literal(&comment.text)
            ),
            None => format!("COMMENT ON VIEW {} IS {};", dependent.name, sql_literal(&comment.text)),
        });
    }
    for grant in &dependent.grants {
        statements.push(restore_grant(&dependent.name, grant));
    }
    if !dependent.options.is_empty() {
        statements.push(format!("ALTER VIEW {} SET ({});", dependent.name, dependent.options.join(", ")));
    }
    if let Some(owner) = dependent.owner.as_deref().filter(|owner| !owner.is_empty()) {
        statements.push(format!("ALTER VIEW {} OWNER TO {};", dependent.name, quote_part(owner, identifier_quote)));
    }
    statements
}

/// The bare query behind a view source: a full `CREATE ... VIEW` header is stripped so the
/// statement can be re-issued against another name, and a plain query is passed through.
pub fn postgres_view_body_sql(source: &str) -> String {
    ensure_semicolon(view_body(source))
}

fn view_body(source: &str) -> &str {
    // The editor holds either a bare query or a full CREATE statement; strip the latter so
    // the rebuild always targets the temporary name.
    strip_view_create_header(source).unwrap_or_else(|| source.trim())
}

/// Returns the query following a `CREATE [OR REPLACE] [TEMP] [RECURSIVE] [FORCE] VIEW <name>` header.
fn strip_view_create_header(source: &str) -> Option<&str> {
    static VIEW_HEADER: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let header = VIEW_HEADER.get_or_init(|| {
        regex::Regex::new(
            r#"(?is)^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:RECURSIVE\s+)?(?:FORCE\s+)?VIEW\s+(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*))*\s+AS\b"#,
        )
        .unwrap()
    });
    let trimmed = source.trim_start();
    // Keep leading `-- comment` lines with the view: they belong to the definition and are
    // legal anywhere, so the body is taken from the header match onwards.
    let start = leading_comment_end(trimmed);
    header.find(&trimmed[start..]).map(|matched| trimmed[start + matched.end()..].trim())
}

/// Offset of the first non-comment token, staying at 0 when the source has no leading comments.
fn leading_comment_end(source: &str) -> usize {
    let bytes = source.as_bytes();
    let mut position = 0;
    loop {
        while position < bytes.len() && bytes[position].is_ascii_whitespace() {
            position += 1;
        }
        if position + 1 < bytes.len() && bytes[position] == b'-' && bytes[position + 1] == b'-' {
            while position < bytes.len() && bytes[position] != b'\n' {
                position += 1;
            }
            continue;
        }
        break;
    }
    position
}

fn rebuild_view_name(name: &str) -> String {
    format!("{name}__dbx_rebuild")
}

fn quote_part(value: &str, identifier_quote: Option<&str>) -> String {
    let quote = identifier_quote.filter(|quote| !quote.is_empty()).unwrap_or("\"");
    format!("{quote}{}{quote}", value.replace(quote, &format!("{quote}{quote}")))
}

fn restore_grant(qualified_name: &str, grant: &str) -> String {
    match grant.split_once('=') {
        Some((grantee, privileges)) if !privileges.is_empty() => {
            let target = if grantee == "PUBLIC" { "PUBLIC".to_string() } else { quote_part(grantee, None) };
            format!("GRANT {privileges} ON {qualified_name} TO {target};")
        }
        _ => format!("-- Unrecognised view grant: {grant}"),
    }
}

/// A single-quoted SQL literal. Comment text is free-form, so the only character that needs
/// escaping is the quote itself (a backslash is literal in a standard-conforming string).
fn sql_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(name: &str, data_type: &str) -> PostgresViewColumn {
        PostgresViewColumn {
            name: name.into(),
            data_type: Some(data_type.into()),
            expression: None,
            source_column: None,
        }
    }

    fn candidate(name: &str, data_type: &str) -> PostgresViewCandidateColumn {
        PostgresViewCandidateColumn { name: name.into(), data_type: Some(data_type.into()) }
    }

    #[test]
    fn identical_columns_need_no_rebuild() {
        let current = vec![column("tbsj", "timestamp(3) without time zone")];
        let next = vec![candidate("tbsj", "timestamp(3) without time zone")];
        assert!(postgres_view_column_changes(&current, &next).is_empty());
    }

    #[test]
    fn appended_columns_stay_replaceable() {
        let current = vec![column("id", "integer")];
        let next = vec![candidate("id", "integer"), candidate("label", "text")];
        let changes = postgres_view_column_changes(&current, &next);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].kind, PostgresViewColumnChangeKind::Added);
        assert!(!postgres_view_needs_rebuild(&changes));
    }

    #[test]
    fn type_change_is_reported_with_both_types() {
        let current = vec![column("tbsj", "timestamp(3) without time zone")];
        let next = vec![candidate("tbsj", "text")];
        let changes = postgres_view_column_changes(&current, &next);
        assert_eq!(
            changes,
            vec![PostgresViewColumnChange {
                kind: PostgresViewColumnChangeKind::Retyped,
                from: Some("tbsj".into()),
                to: Some("tbsj".into()),
                from_data_type: Some("timestamp(3) without time zone".into()),
                to_data_type: Some("text".into()),
            }]
        );
        assert!(postgres_view_needs_rebuild(&changes));
    }

    #[test]
    fn type_comparison_ignores_typmod_spacing() {
        let current = vec![column("amount", "numeric(10, 2)")];
        let next = vec![candidate("amount", "numeric(10,2)")];
        assert!(postgres_view_column_changes(&current, &next).is_empty());
    }

    #[test]
    fn removed_and_reordered_columns_are_distinguished() {
        let current = vec![column("a", "integer"), column("b", "integer"), column("c", "integer")];
        let next = vec![candidate("b", "integer"), candidate("a", "integer"), candidate("c", "integer")];
        let changes = postgres_view_column_changes(&current, &next);
        assert_eq!(changes[0].kind, PostgresViewColumnChangeKind::Reordered);
        assert_eq!(changes[1].kind, PostgresViewColumnChangeKind::Reordered);

        let removed = postgres_view_column_changes(&current, &[candidate("a", "integer")]);
        assert_eq!(removed.len(), 2);
        assert_eq!(removed[0].kind, PostgresViewColumnChangeKind::Removed);
        assert_eq!(removed[0].from.as_deref(), Some("b"));
        assert_eq!(removed[1].from.as_deref(), Some("c"));
    }

    #[test]
    fn rename_is_reported_separately_from_reorder() {
        let current = vec![column("old_name", "text")];
        let next = vec![candidate("new_name", "text")];
        let changes = postgres_view_column_changes(&current, &next);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].kind, PostgresViewColumnChangeKind::Renamed);
    }

    #[test]
    fn rebuild_statements_recreate_under_a_temporary_name() {
        let impact = PostgresViewRebuildImpact {
            owner: Some("app".into()),
            grants: vec!["reporting=SELECT".into(), "PUBLIC=SELECT".into()],
            ..Default::default()
        };
        let statements = build_postgres_view_rebuild_statements(
            Some("public"),
            "daily",
            "SELECT to_char(now(), 'YYYY-MM-DD') AS tbsj",
            None,
            &impact,
            &[],
        );
        assert_eq!(statements.len(), 6, "{statements:#?}");
        assert!(statements[0].starts_with("CREATE OR REPLACE VIEW \"public\".\"daily__dbx_rebuild\" AS"));
        assert!(statements[0].contains("to_char(now(), 'YYYY-MM-DD') AS tbsj;"));
        assert_eq!(statements[1], "DROP VIEW \"public\".\"daily\";");
        assert_eq!(statements[2], "ALTER VIEW \"public\".\"daily__dbx_rebuild\" RENAME TO \"daily\";");
        assert_eq!(statements[3], "GRANT SELECT ON \"public\".\"daily\" TO \"reporting\";");
        assert_eq!(statements[4], "GRANT SELECT ON \"public\".\"daily\" TO PUBLIC;");
        assert_eq!(statements[5], "ALTER VIEW \"public\".\"daily\" OWNER TO \"app\";");
    }

    #[test]
    fn rebuild_replaces_a_full_create_statement_with_the_temporary_view() {
        let statements = build_postgres_view_rebuild_statements(
            Some("s"),
            "v",
            "-- keep this comment\nCREATE OR REPLACE VIEW s.v AS SELECT 1 AS id",
            None,
            &PostgresViewRebuildImpact::default(),
            &[],
        );
        assert!(statements[0].contains("SELECT 1 AS id;"), "{statements:#?}");
        assert_eq!(statements[0].matches("CREATE").count(), 1);
    }

    #[test]
    fn rebuild_drops_and_recreates_dependents_first() {
        let statements = build_postgres_view_rebuild_statements(
            Some("s"),
            "v",
            "SELECT 1 AS id",
            None,
            &PostgresViewRebuildImpact::default(),
            &[PostgresViewDependent {
                name: "\"s\".\"downstream\"".into(),
                definition: "SELECT id FROM s.v".into(),
                ..Default::default()
            }],
        );
        assert_eq!(statements[0], "DROP VIEW IF EXISTS \"s\".\"downstream\";");
        assert_eq!(statements[1], "CREATE OR REPLACE VIEW \"s\".\"v__dbx_rebuild\" AS\nSELECT 1 AS id;");
        assert_eq!(statements[2], "DROP VIEW \"s\".\"v\";");
        assert_eq!(statements[3], "ALTER VIEW \"s\".\"v__dbx_rebuild\" RENAME TO \"v\";");
        assert_eq!(statements[4], "CREATE VIEW \"s\".\"downstream\" AS\nSELECT id FROM s.v;");
        assert_eq!(statements.len(), 5);
    }

    #[test]
    fn rebuild_quotes_identifiers_with_the_reported_quote() {
        let statements = build_postgres_view_rebuild_statements(
            Some("s"),
            "v",
            "SELECT 1 AS id",
            Some("`"),
            &PostgresViewRebuildImpact::default(),
            &[],
        );
        assert!(statements[0].starts_with("CREATE OR REPLACE VIEW `s`.`v__dbx_rebuild` AS"));
        assert!(statements.contains(&"ALTER VIEW `s`.`v__dbx_rebuild` RENAME TO `v`;".to_string()));
    }

    fn dependent(name: &str) -> PostgresViewDependent {
        PostgresViewDependent {
            name: name.into(),
            definition: format!("SELECT 1 AS id -- {name}"),
            ..Default::default()
        }
    }

    fn names(dependents: &[PostgresViewDependent]) -> Vec<&str> {
        dependents.iter().map(|dependent| dependent.name.as_str()).collect()
    }

    #[test]
    fn dependents_are_ordered_parents_before_children() {
        let ordered = order_postgres_view_dependents(
            vec![dependent("\"s\".\"c\""), dependent("\"s\".\"a\""), dependent("\"s\".\"b\"")],
            &[("\"s\".\"a\"".into(), "\"s\".\"b\"".into()), ("\"s\".\"b\"".into(), "\"s\".\"c\"".into())],
        );
        assert_eq!(names(&ordered), vec!["\"s\".\"a\"", "\"s\".\"b\"", "\"s\".\"c\""]);
    }

    #[test]
    fn ordering_handles_a_view_that_reads_two_others() {
        // `diamond` reads the target directly *and* through `deep`, so ordering by distance
        // from the target would create it before `deep`. Only a real topological sort works.
        let ordered = order_postgres_view_dependents(
            vec![dependent("\"s\".\"diamond\""), dependent("\"s\".\"deep\""), dependent("\"s\".\"middle\"")],
            &[
                ("\"s\".\"middle\"".into(), "\"s\".\"deep\"".into()),
                ("\"s\".\"deep\"".into(), "\"s\".\"diamond\"".into()),
            ],
        );
        let positions: Vec<&str> = names(&ordered);
        let index = |name: &str| positions.iter().position(|candidate| *candidate == name).unwrap();
        assert!(index("\"s\".\"middle\"") < index("\"s\".\"deep\""), "{positions:?}");
        assert!(index("\"s\".\"deep\"") < index("\"s\".\"diamond\""), "{positions:?}");
    }

    #[test]
    fn ordering_is_stable_and_ignores_edges_to_other_views() {
        let ordered = order_postgres_view_dependents(
            vec![dependent("\"s\".\"b\""), dependent("\"s\".\"a\"")],
            &[("\"s\".\"outside\"".into(), "\"s\".\"a\"".into())],
        );
        // The edge names a view that is not a dependent, so both stay at the same level and
        // fall back to name order.
        assert_eq!(names(&ordered), vec!["\"s\".\"a\"", "\"s\".\"b\""]);
    }

    #[test]
    fn a_dependency_cycle_keeps_every_view_instead_of_dropping_it() {
        let ordered = order_postgres_view_dependents(
            vec![dependent("\"s\".\"a\""), dependent("\"s\".\"b\"")],
            &[("\"s\".\"a\"".into(), "\"s\".\"b\"".into()), ("\"s\".\"b\"".into(), "\"s\".\"a\"".into())],
        );
        // Both survive: the rebuild fails on PostgreSQL's error rather than leaving a hole.
        assert_eq!(names(&ordered), vec!["\"s\".\"a\"", "\"s\".\"b\""]);
    }

    #[test]
    fn rebuild_drops_dependents_in_reverse_creation_order() {
        let statements = build_postgres_view_rebuild_statements(
            Some("s"),
            "v",
            "SELECT 1 AS id",
            None,
            &PostgresViewRebuildImpact::default(),
            &[dependent("\"s\".\"middle\""), dependent("\"s\".\"deep\"")],
        );
        assert_eq!(statements[0], "DROP VIEW IF EXISTS \"s\".\"deep\";");
        assert_eq!(statements[1], "DROP VIEW IF EXISTS \"s\".\"middle\";");
        assert_eq!(statements[2], "CREATE OR REPLACE VIEW \"s\".\"v__dbx_rebuild\" AS\nSELECT 1 AS id;");
        assert!(statements[5].starts_with("CREATE VIEW \"s\".\"middle\" AS\n"), "{statements:#?}");
        assert!(statements[6].starts_with("CREATE VIEW \"s\".\"deep\" AS\n"), "{statements:#?}");
    }

    #[test]
    fn dependents_get_their_metadata_back() {
        let mut downstream = dependent("\"s\".\"downstream\"");
        downstream.owner = Some("app".into());
        downstream.grants = vec!["reporting=SELECT".into(), "PUBLIC=SELECT".into()];
        downstream.options = vec!["security_barrier=true".into()];
        downstream.comments = vec![
            PostgresViewComment { column: None, text: "it's a view".into() },
            PostgresViewComment { column: Some("id".into()), text: "the id".into() },
        ];
        let statements = build_postgres_view_rebuild_statements(
            Some("s"),
            "v",
            "SELECT 1 AS id",
            None,
            &PostgresViewRebuildImpact::default(),
            &[downstream],
        );
        let create = statements.iter().position(|sql| sql.starts_with("CREATE VIEW \"s\".\"downstream\"")).unwrap();
        assert_eq!(
            &statements[create + 1..],
            &[
                "COMMENT ON VIEW \"s\".\"downstream\" IS 'it''s a view';".to_string(),
                "COMMENT ON COLUMN \"s\".\"downstream\".\"id\" IS 'the id';".to_string(),
                "GRANT SELECT ON \"s\".\"downstream\" TO \"reporting\";".to_string(),
                "GRANT SELECT ON \"s\".\"downstream\" TO PUBLIC;".to_string(),
                "ALTER VIEW \"s\".\"downstream\" SET (security_barrier=true);".to_string(),
                // Ownership moves last: the statements above need the creating role to own it.
                "ALTER VIEW \"s\".\"downstream\" OWNER TO \"app\";".to_string(),
            ]
        );
    }

    #[test]
    fn ownership_moves_only_after_every_view_is_created() {
        let impact = PostgresViewRebuildImpact { owner: Some("app".into()), ..Default::default() };
        let mut downstream = dependent("\"s\".\"downstream\"");
        downstream.owner = Some("reporting_owner".into());
        let statements =
            build_postgres_view_rebuild_statements(Some("s"), "v", "SELECT 1 AS id", None, &impact, &[downstream]);

        let created = statements.iter().position(|sql| sql.starts_with("CREATE VIEW")).expect("dependent created");
        let transfers: Vec<usize> =
            statements.iter().enumerate().filter(|(_, sql)| sql.contains("OWNER TO")).map(|(index, _)| index).collect();
        assert_eq!(transfers.len(), 2, "the target and the dependent both get their owner back: {statements:#?}");
        // `ALTER ... OWNER TO` rewrites the ACL, so doing it between the CREATEs would take away
        // the privilege the next CREATE VIEW needs.
        assert!(transfers.iter().all(|index| *index > created), "{statements:#?}");
    }

    #[test]
    fn rebuild_restores_the_view_storage_options() {
        let impact = PostgresViewRebuildImpact {
            owner: Some("app".into()),
            grants: vec!["reporting=SELECT".into()],
            options: vec!["security_barrier=true".into(), "check_option=cascaded".into()],
            ..Default::default()
        };
        let statements = build_postgres_view_rebuild_statements(Some("s"), "v", "SELECT 1 AS id", None, &impact, &[]);
        assert!(statements.contains(&"GRANT SELECT ON \"s\".\"v\" TO \"reporting\";".to_string()), "{statements:#?}");
        let options = statements.iter().position(|sql| sql.contains("SET (security_barrier=true")).unwrap();
        let owner = statements.iter().position(|sql| sql.contains("OWNER TO \"app\"")).unwrap();
        assert_eq!(statements[options], "ALTER VIEW \"s\".\"v\" SET (security_barrier=true, check_option=cascaded);");
        assert!(options < owner, "options are set before the owner changes: {statements:#?}");
    }
}
