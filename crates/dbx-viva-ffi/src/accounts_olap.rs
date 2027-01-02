//! What Doris and StarRocks do differently with accounts, which are named as those of MySQL.
//! It follows the `doris` and `starrocks` parts of `databaseUserAdmin.ts` and
//! `databaseAuthorizationPlan.ts`. Change both sides together.

use dbx_core::types::QueryResult;
use serde::Serialize;
use serde_json::Value;

use crate::accounts::identifier;
use crate::roles::{Access, AccessTable, Level, Step};

pub(crate) const DORIS: [&str; 6] =
    ["SELECT_PRIV", "LOAD_PRIV", "ALTER_PRIV", "CREATE_PRIV", "DROP_PRIV", "SHOW_VIEW_PRIV"];
pub(crate) const STARROCKS: [&str; 8] = ["SELECT", "INSERT", "UPDATE", "DELETE", "ALTER", "DROP", "EXPORT", "ALL"];
pub(crate) const STARROCKS_VIEW: [&str; 4] = ["SELECT", "ALTER", "DROP", "ALL"];
pub(crate) const STARROCKS_MATERIALIZED_VIEW: [&str; 5] = ["SELECT", "ALTER", "REFRESH", "DROP", "ALL"];

const DEFAULT_CATALOG: &str = "default_catalog";

pub(crate) fn doris_level(level: Level) -> &'static [&'static str] {
    match level {
        Level::ReadOnly => &["SELECT_PRIV"],
        Level::Dml => &["SELECT_PRIV", "LOAD_PRIV"],
        Level::Ddl => &["ALTER_PRIV", "CREATE_PRIV", "DROP_PRIV"],
        Level::ReadWrite => &DORIS,
        Level::Custom => &[],
    }
}

fn starrocks_level(level: Level) -> &'static [&'static str] {
    match level {
        Level::ReadOnly => &["SELECT"],
        Level::Dml => &["SELECT", "INSERT", "UPDATE", "DELETE"],
        Level::Ddl => &["ALTER", "DROP"],
        Level::ReadWrite => &["SELECT", "INSERT", "UPDATE", "DELETE", "ALTER", "DROP", "EXPORT"],
        Level::Custom => &[],
    }
}

/// What can be granted on a table of StarRocks, or on a view of one of its two kinds.
fn object_privileges(object_type: &str) -> &'static [&'static str] {
    match object_type {
        "VIEW" => &STARROCKS_VIEW,
        "MATERIALIZED_VIEW" => &STARROCKS_MATERIALIZED_VIEW,
        _ => &STARROCKS,
    }
}

/// A catalog by the name it has in grants; none when it is not told.
fn catalog_name(value: &str) -> Option<String> {
    let name = unquoted(value.trim());
    match name.to_uppercase().as_str() {
        "" | "NULL" => None,
        "DEFAULT" => Some(DEFAULT_CATALOG.into()),
        _ => Some(name),
    }
}

fn unquoted(value: &str) -> String {
    let value = value.trim();
    match value.strip_prefix('`').and_then(|rest| rest.strip_suffix('`')) {
        Some(inner) => inner.replace("``", "`"),
        None => value.into(),
    }
}

pub(crate) fn doris_target(database: &str, table: &str) -> String {
    match database.trim() {
        "" | "*" => "*.*.*".into(),
        database => {
            let table = match table.trim() {
                "" | "*" => "*".into(),
                table => identifier(table),
            };
            format!("`internal`.{}.{table}", identifier(database))
        }
    }
}

fn starrocks_target(database: &str, table: &str, object_type: &str) -> String {
    let kind = match object_type {
        "" => "TABLE",
        "MATERIALIZED_VIEW" => "MATERIALIZED VIEW",
        kind => kind,
    };
    let database = database.trim();
    let everywhere = database.is_empty() || database == "*";
    match table.trim() {
        "" | "*" if everywhere => format!("ALL {kind}S IN ALL DATABASES"),
        "" | "*" => format!("ALL {kind}S IN DATABASE {}", identifier(database)),
        table if everywhere => format!("{kind} {}", identifier(table)),
        table => format!("{kind} {}.{}", identifier(database), identifier(table)),
    }
}

/// Where access is for in a statement of StarRocks.
pub(crate) struct Place<'a> {
    pub(crate) catalog: &'a str,
    pub(crate) database: &'a str,
    pub(crate) table: &'a str,
    pub(crate) object_type: &'a str,
}

pub(crate) fn starrocks_statement(
    revoke: bool,
    privileges: &[String],
    place: Place,
    account: &str,
    grantable: bool,
) -> String {
    let catalog = match place.catalog.trim() {
        "" => String::new(),
        catalog => format!("SET CATALOG {};\n", identifier(catalog)),
    };
    let (verb, to) = if revoke { ("REVOKE", "FROM") } else { ("GRANT", "TO") };
    let option = if grantable && !revoke { " WITH GRANT OPTION" } else { "" };
    let target = starrocks_target(place.database, place.table, place.object_type);
    format!("{catalog}{verb} {} ON {target} {to} USER {account}{option};", privileges.join(", "))
}

fn column(result: &QueryResult, name: &str) -> Option<usize> {
    result.columns.iter().position(|column| column.eq_ignore_ascii_case(name))
}

fn cell(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        None | Some(Value::Null) => String::new(),
        Some(other) => other.to_string(),
    }
}

/// The `'name'@'host'` of `SHOW ALL GRANTS` of Doris, or of `SHOW USERS` of StarRocks.
pub(crate) fn identities(result: &QueryResult) -> Vec<String> {
    match column(result, "UserIdentity").or_else(|| column(result, "user")) {
        Some(at) => result.rows.iter().map(|row| cell(row.get(at))).collect(),
        None => vec![],
    }
}

/// Doris tells in a column for each kind of thing what an account may use.
pub(crate) fn doris_grants(result: &QueryResult) -> Vec<String> {
    let mut lines = Vec::new();
    for row in &result.rows {
        for (name, value) in result.columns.iter().zip(row) {
            let value = cell(Some(value));
            let value = value.trim();
            let skipped =
                ["useridentity", "comment", "password"].iter().any(|skipped| name.eq_ignore_ascii_case(skipped));
            if !skipped && !value.is_empty() && !value.eq_ignore_ascii_case("NULL") {
                lines.push(format!("{name}: {value}"));
            }
        }
    }
    lines
}

pub(crate) fn starrocks_grants(result: &QueryResult) -> Vec<String> {
    let at = column(result, "grants").unwrap_or(0);
    result.rows.iter().map(|row| cell(row.get(at))).filter(|line| !line.is_empty()).collect()
}

/// A privilege an account has on a table, or on all of a database.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TableGrant {
    catalog: Option<String>,
    database: String,
    table: String,
    object_type: &'static str,
    privilege: String,
    grantable: bool,
}

/// The parts of `catalog`.`database`.`table`, of which some or all are quoted.
fn path(value: &str) -> Option<Vec<String>> {
    let mut parts = vec![String::new()];
    let mut quoted = false;
    let mut chars = value.trim().trim_end_matches(';').chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '`' if quoted && chars.peek() == Some(&'`') => {
                chars.next();
                parts.last_mut()?.push('`');
            }
            '`' => quoted = !quoted,
            '.' if !quoted => parts.push(String::new()),
            c => parts.last_mut()?.push(c),
        }
    }
    let parts: Vec<String> = parts.into_iter().map(|part| part.trim().to_string()).collect();
    (!quoted && parts.iter().all(|part| !part.is_empty())).then_some(parts)
}

/// What a line of `SHOW GRANTS` gives on tables.
fn table_grants(sql: &str, catalog: Option<&str>) -> Vec<TableGrant> {
    let sql = sql.trim();
    let upper = sql.to_ascii_uppercase();
    let Some(rest) = upper.strip_prefix("GRANT ") else { return vec![] };
    let start = sql.len() - rest.len();
    let Some(on) = upper[start..].find(" ON ").map(|at| start + at) else { return vec![] };
    let Some(to) = upper[on + 4..].find(" TO ").map(|at| on + 4 + at) else { return vec![] };
    let privileges: Vec<String> = upper[start..on]
        .split(',')
        .map(|name| name.split_whitespace().collect::<Vec<_>>().join(" "))
        .map(|name| if name == "ALL PRIVILEGES" { "ALL".into() } else { name })
        .filter(|name| !name.is_empty())
        .collect();
    let target = sql[on + 4..to].trim();
    let named = upper[on + 4..to].trim();
    let mut catalog = catalog.map(str::to_string);
    let (database, table, object_type) = if named == "ALL TABLES IN ALL DATABASES" {
        ("*".to_string(), "*".to_string(), "")
    } else if named.starts_with("ALL TABLES IN DATABASE ") {
        (unquoted(&target["ALL TABLES IN DATABASE ".len()..]), "*".to_string(), "")
    } else {
        let (object_type, skipped) = [("VIEW", "VIEW "), ("MATERIALIZED_VIEW", "MATERIALIZED VIEW "), ("", "TABLE ")]
            .into_iter()
            .find(|(_, word)| named.starts_with(word))
            .map_or(("", 0), |(object_type, word)| (object_type, word.len()));
        let others = ["DATABASE ", "CATALOG ", "FUNCTION ", "RESOURCE ", "USER ", "ALL "];
        if skipped == 0 && others.iter().any(|word| named.starts_with(word)) {
            return vec![];
        }
        let Some(mut parts) = path(&target[skipped..]) else { return vec![] };
        if parts.len() == 3 {
            catalog = catalog_name(&parts.remove(0)).or(catalog);
        }
        let Ok([database, table]) = <[String; 2]>::try_from(parts) else { return vec![] };
        (database, table, object_type)
    };
    let grantable = upper.trim_end().trim_end_matches(';').ends_with(" WITH GRANT OPTION");
    privileges
        .into_iter()
        .map(|privilege| TableGrant {
            catalog: catalog.clone(),
            database: database.clone(),
            table: table.clone(),
            object_type,
            privilege,
            grantable,
        })
        .collect()
}

/// What `SHOW GRANTS` of StarRocks gives on tables.
pub(crate) fn grants_on_tables(result: &QueryResult) -> Vec<TableGrant> {
    let (catalog, grants) = (column(result, "catalog"), column(result, "grants"));
    let Some(grants) = grants else { return vec![] };
    let grants_of = |row: &Vec<Value>| {
        let catalog = catalog.and_then(|at| catalog_name(&cell(row.get(at))));
        table_grants(&cell(row.get(grants)), catalog.as_deref())
    };
    result.rows.iter().flat_map(grants_of).collect()
}

/// Access to a database as it was granted, to show it for editing.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Granted {
    catalog: String,
    database: String,
    privileges: Vec<&'static str>,
    /// Only these tables, or none for all of them.
    tables: Option<Vec<AccessTable>>,
}

#[derive(Serialize)]
pub(crate) struct GrantedAccess {
    access: Vec<Granted>,
    /// All of it can be passed on.
    grantable: bool,
}

/// `databaseAuthorizationsFromTableGrants`: for each database the privileges that all of what
/// was granted there has.
pub(crate) fn granted_access(grants: &[TableGrant]) -> GrantedAccess {
    let mut available: Vec<&'static str> = Vec::new();
    for grant in grants {
        for name in object_privileges(grant.object_type) {
            if !available.contains(name) {
                available.push(name);
            }
        }
    }
    let usable = |grant: &&TableGrant| {
        !grant.database.is_empty() && grant.database != "*" && available.contains(&grant.privilege.as_str())
    };
    let mut places: Vec<(Option<&String>, &String)> = Vec::new();
    for grant in grants.iter().filter(usable) {
        if !places.contains(&(grant.catalog.as_ref(), &grant.database)) {
            places.push((grant.catalog.as_ref(), &grant.database));
        }
    }
    let (mut access, mut grantable) = (Vec::new(), true);
    for (catalog, database) in places {
        let entries: Vec<&TableGrant> = grants
            .iter()
            .filter(usable)
            .filter(|grant| grant.catalog.as_ref() == catalog && &grant.database == database)
            .collect();
        let whole = entries.iter().any(|grant| grant.table == "*");
        let mut tables: Vec<(&String, &'static str)> = Vec::new();
        for grant in entries.iter().filter(|grant| !whole || grant.table == "*") {
            if !tables.contains(&(&grant.table, grant.object_type)) {
                tables.push((&grant.table, grant.object_type));
            }
        }
        let has = |table: &(&String, &str), privilege: &str| {
            let of = |grant: &&&TableGrant| grant.table == *table.0 && grant.object_type == table.1;
            entries.iter().filter(of).any(|grant| grant.privilege == privilege || grant.privilege == "ALL")
        };
        let all = tables.iter().all(|table| {
            entries.iter().any(|g| g.table == *table.0 && g.object_type == table.1 && g.privilege == "ALL")
        });
        let privileges: Vec<&'static str> = match all {
            true => vec!["ALL"],
            false => available
                .iter()
                .copied()
                .filter(|name| *name != "ALL" && tables.iter().all(|table| has(table, name)))
                .collect(),
        };
        if privileges.is_empty() {
            continue;
        }
        grantable &= tables.iter().all(|table| {
            privileges.iter().all(|name| {
                entries.iter().any(|g| {
                    g.table == *table.0
                        && g.object_type == table.1
                        && (g.privilege == *name || g.privilege == "ALL")
                        && g.grantable
                })
            })
        });
        let tables = (!whole).then(|| {
            let table = |(name, object_type): &(&String, &str)| AccessTable {
                schema: String::new(),
                name: name.to_string(),
                object_type: object_type.to_string(),
            };
            tables.iter().map(table).collect()
        });
        let catalog = catalog.cloned().unwrap_or_default();
        access.push(Granted { catalog, database: database.clone(), privileges, tables });
    }
    GrantedAccess { grantable: grantable && !access.is_empty(), access }
}

/// Whether a grant is one on a place, or on more that has it.
fn is_on(grant: &TableGrant, place: &Place, broader: bool) -> bool {
    let normal = |catalog: &str| catalog_name(catalog).unwrap_or_else(|| DEFAULT_CATALOG.into());
    let catalog = grant.catalog.as_deref().unwrap_or_default();
    grant.object_type == place.object_type
        && (place.catalog.is_empty() && catalog.is_empty() || normal(place.catalog) == normal(catalog))
        && (grant.database == place.database || broader && grant.database == "*")
        && (grant.table == place.table || broader && grant.table == "*")
}

/// Those of the wanted privileges that a grant or a revoke changes.
fn changed(current: &[TableGrant], place: &Place, wanted: Vec<String>, revoke: bool, grantable: bool) -> Vec<String> {
    let has = |grant: &&TableGrant, name: &str| grant.privilege == name || grant.privilege == "ALL";
    if revoke {
        let exact: Vec<_> = current.iter().filter(|grant| is_on(grant, place, false)).collect();
        if wanted.iter().any(|name| name == "ALL") {
            return if exact.is_empty() { vec![] } else { vec!["ALL".into()] };
        }
        return wanted.into_iter().filter(|name| exact.iter().any(|grant| has(grant, name))).collect();
    }
    let effective: Vec<_> = current.iter().filter(|grant| is_on(grant, place, true)).collect();
    wanted
        .into_iter()
        .filter(|name| {
            let mut held = effective.iter().filter(|grant| has(grant, name)).peekable();
            held.peek().is_none() || grantable && held.all(|grant| !grant.grantable)
        })
        .collect()
}

/// The privileges of a level or those chosen, as far as the tables can have them.
fn wanted(access: &Access, tables: &[&AccessTable]) -> Vec<String> {
    let chosen = access.privileges(starrocks_level);
    if chosen.iter().any(|name| name == "ALL") {
        return vec!["ALL".into()];
    }
    let allowed = |name: &str| match tables {
        [] => STARROCKS.contains(&name),
        tables => tables.iter().any(|table| object_privileges(&table.object_type).contains(&name)),
    };
    chosen.into_iter().filter(|name| allowed(name)).collect()
}

/// What a plan for StarRocks is made from.
pub(crate) struct Change<'a> {
    pub(crate) label: String,
    pub(crate) account: String,
    pub(crate) access: &'a [Access],
    pub(crate) revoke: bool,
    pub(crate) grantable: bool,
    /// What the account has, so that only what differs is written; none for a new account,
    /// which the first step makes.
    pub(crate) current: Option<&'a [TableGrant]>,
}

/// A statement for each database, or for each of its tables that were chosen.
pub(crate) fn steps(change: &Change) -> Vec<Step> {
    let mut steps = Vec::new();
    let every = AccessTable { schema: String::new(), name: "*".into(), object_type: String::new() };
    for access in change.access.iter().filter(|access| !access.database.trim().is_empty()) {
        let tables: Vec<&AccessTable> = match &access.tables {
            Some(tables) => tables.iter().collect(),
            None => vec![&every],
        };
        let chosen: Vec<&AccessTable> = access.tables.iter().flatten().collect();
        for table in tables {
            let place = Place {
                catalog: &access.catalog,
                database: access.database.trim(),
                table: &table.name,
                object_type: &table.object_type,
            };
            let privileges = match change.current {
                None => wanted(access, std::slice::from_ref(&table)),
                Some(current) => {
                    let mut names = wanted(access, &chosen);
                    names.retain(|name| object_privileges(&table.object_type).contains(&name.as_str()));
                    changed(current, &place, names, change.revoke, change.grantable)
                }
            };
            if privileges.is_empty() {
                continue;
            }
            let verb = if change.revoke { "revoke" } else { "grant" };
            let whole = table.name == "*";
            let mut values = vec![change.label.clone(), access.database.clone()];
            let mut named: Vec<&str> = vec![&access.catalog, &access.database];
            if !whole {
                values.push(table.name.clone());
                named.push(&table.name);
            }
            named.retain(|part| !part.is_empty());
            let named = named.join(".");
            steps.push(Step {
                does: match (change.revoke, whole) {
                    (false, true) => "grantDatabase",
                    (true, true) => "revokeDatabase",
                    (false, false) => "grantTable",
                    (true, false) => "revokeTable",
                },
                values,
                comment: match change.current {
                    None => format!("{verb} {} access to {named}", change.label),
                    Some(_) => format!("{verb} {} {named}", change.label),
                },
                database: access.database.clone(),
                sql: starrocks_statement(change.revoke, &privileges, place, &change.account, change.grantable),
                depends_on: if change.current.is_none() { vec![0] } else { vec![] },
            });
        }
    }
    steps
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn result(columns: &[&str], rows: Value) -> QueryResult {
        serde_json::from_value(json!({ "columns": columns, "rows": rows, "affected_rows": 0, "execution_time_ms": 0 }))
            .unwrap()
    }

    #[test]
    fn grants_are_read_as_the_server_tells_them() {
        let doris = result(
            &["UserIdentity", "Comment", "Password", "Roles", "GlobalPrivs"],
            json!([["'a'@'%'", "c", "Yes", "NULL", "Admin_priv"]]),
        );
        assert_eq!(identities(&doris), ["'a'@'%'"]);
        assert_eq!(doris_grants(&doris), ["GlobalPrivs: Admin_priv"]);
        let grants = grants_on_tables(&result(
            &["UserIdentity", "Catalog", "Grants"],
            json!([
                ["'a'@'%'", "default_catalog", "GRANT SELECT, INSERT ON TABLE db.t TO USER 'a'@'%' WITH GRANT OPTION"],
                ["'a'@'%'", null, "GRANT SELECT ON ALL TABLES IN DATABASE `d.b` TO USER 'a'@'%'"],
                ["'a'@'%'", null, "GRANT 'public' TO 'a'@'%'"],
                ["'a'@'%'", null, "GRANT CREATE TABLE ON DATABASE db TO USER 'a'@'%'"],
            ]),
        ));
        assert_eq!(grants.len(), 3);
        assert_eq!((grants[0].database.as_str(), grants[0].table.as_str(), grants[0].grantable), ("db", "t", true));
        assert_eq!(
            (grants[2].database.as_str(), grants[2].table.as_str(), grants[2].catalog.clone()),
            ("d.b", "*", None)
        );
        let access = granted_access(&grants);
        assert_eq!(access.access.len(), 2);
        assert_eq!(access.access[0].privileges, ["SELECT", "INSERT"]);
        assert_eq!(access.access[0].tables.as_ref().unwrap()[0].name, "t");
        assert!(access.access[1].tables.is_none() && !access.grantable);
    }

    #[test]
    fn only_what_differs_is_granted_and_revoked() {
        let current = table_grants("GRANT SELECT ON TABLE db.t TO USER 'a'@'%'", Some("default_catalog"));
        let access: Vec<Access> = serde_json::from_value(json!([{
            "catalog": "default_catalog", "database": "db", "level": "dml", "tables": [{ "name": "t" }]
        }]))
        .unwrap();
        let sql = |revoke| {
            let change = Change {
                label: "a@%".into(),
                account: "'a'@'%'".into(),
                access: &access,
                revoke,
                grantable: false,
                current: Some(&current),
            };
            steps(&change).into_iter().map(|step| step.sql).collect::<Vec<_>>()
        };
        assert_eq!(
            sql(false),
            ["SET CATALOG `default_catalog`;\nGRANT INSERT, UPDATE, DELETE ON TABLE `db`.`t` TO USER 'a'@'%';"]
        );
        assert_eq!(sql(true), ["SET CATALOG `default_catalog`;\nREVOKE SELECT ON TABLE `db`.`t` FROM USER 'a'@'%';"]);
    }

    #[test]
    fn targets_are_written_for_each_server() {
        assert_eq!(doris_target("*", "t"), "*.*.*");
        assert_eq!(doris_target("d", "*"), "`internal`.`d`.*");
        assert_eq!(starrocks_target("", "*", ""), "ALL TABLES IN ALL DATABASES");
        assert_eq!(starrocks_target("d", "v", "MATERIALIZED_VIEW"), "MATERIALIZED VIEW `d`.`v`");
    }
}
