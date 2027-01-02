//! The accounts of a MySQL server, and the statements that make them and what they may use.
//! Doris and StarRocks name theirs alike; `accounts_olap.rs` has what they do differently.
//!
//! It follows the MySQL side of `databaseUserAdmin.ts` and `databaseAuthorizationPlan.ts`.
//! Change both sides together.

use dbx_core::models::connection::ConnectionConfig;
use dbx_core::types::QueryResult;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::accounts_olap::{self as olap, GrantedAccess};
use crate::roles::{Access, Change, Level, NewRole, Plan, Privileges, Role, RoleChange, RoleRequest, Step};
use crate::session::{Session, Target};
use crate::tree::database_type;

/// The servers with accounts of this kind, by what they tell of them.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Accounts {
    MySql,
    OceanBase,
    /// MariaDB, TiDB, GoldenDB: as little as all have.
    Other,
    Doris,
    StarRocks,
}

impl Accounts {
    pub(crate) fn of(config: &ConnectionConfig) -> Option<Self> {
        match database_type(config).as_str() {
            "goldendb" => Some(Self::Other),
            "doris" => Some(Self::Doris),
            "starrocks" => Some(Self::StarRocks),
            "mysql" => {
                let profile = config.driver_profile.as_deref().unwrap_or_default().trim().to_lowercase();
                Some(match profile.as_str() {
                    "" | "mysql" => Self::MySql,
                    "oceanbase" => Self::OceanBase,
                    _ => Self::Other,
                })
            }
            _ => None,
        }
    }

    /// Whether they can be locked; Doris and StarRocks have no statement for it.
    pub(crate) fn locks(self) -> bool {
        !matches!(self, Self::Doris | Self::StarRocks)
    }

    /// What a level of access is here.
    pub(crate) fn privileges_of(self) -> fn(Level) -> &'static [&'static str] {
        match self {
            Self::Doris => olap::doris_level,
            _ => privileges_of,
        }
    }

    /// The accounts with whether they are locked, where the server knows.
    pub(crate) fn status_sql(self) -> Option<&'static str> {
        match self {
            Self::MySql => Some(
                "SELECT User, Host, plugin, account_locked, password_expired, password_last_changed \
                 FROM mysql.user ORDER BY User, Host",
            ),
            Self::OceanBase => Some("SELECT User, Host, plugin, account_locked FROM mysql.user ORDER BY User, Host"),
            Self::Other | Self::Doris | Self::StarRocks => None,
        }
    }
}

const LIST: &str = "SELECT User, Host, plugin FROM mysql.user ORDER BY User, Host";

/// What an account sees that may not read `mysql.user`.
const GRANTEES: &str = "SELECT DISTINCT GRANTEE FROM information_schema.USER_PRIVILEGES ORDER BY GRANTEE";

#[derive(Deserialize)]
pub(crate) struct Account {
    name: String,
    host: String,
}

impl Account {
    fn written(&self) -> String {
        account(&self.name, &self.host)
    }

    fn label(&self) -> String {
        format!("{}@{}", self.name, self.host)
    }
}

/// How much an account may use; zero for as much as the server lets everyone.
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Serialize)]
pub(crate) struct Limits {
    connections: u32,
    connects: u32,
    queries: u32,
    updates: u32,
}

impl Limits {
    fn named(&self) -> [(&'static str, u32); 4] {
        [
            ("MAX_USER_CONNECTIONS", self.connections),
            ("MAX_CONNECTIONS_PER_HOUR", self.connects),
            ("MAX_QUERIES_PER_HOUR", self.queries),
            ("MAX_UPDATES_PER_HOUR", self.updates),
        ]
    }

    /// The end of a statement that sets those that are not as before.
    fn clause(&self, before: &Self) -> String {
        let (now, before) = (self.named(), before.named());
        let changed = now.iter().zip(before).filter(|(now, before)| now.1 != before.1);
        let changed: Vec<_> = changed.map(|((name, value), _)| format!("{name} {value}")).collect();
        if changed.is_empty() { String::new() } else { format!(" WITH {}", changed.join(" ")) }
    }
}

/// Access to databases an account gets, or loses.
#[derive(Deserialize)]
pub(crate) struct AccessChange {
    #[serde(flatten)]
    account: RoleRequest,
    access: Vec<Access>,
    revoke: bool,
    /// The account can pass it on.
    grantable: bool,
}

pub(crate) fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\\', "\\\\").replace('\'', "''"))
}

pub(crate) fn identifier(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

fn account(name: &str, host: &str) -> String {
    format!("{}@{}", literal(name), literal(host))
}

/// The database and the table after `ON`; `*` or nothing is all of them.
fn place(database: &str, table: &str) -> String {
    let part = |name: &str| match name.trim() {
        "" | "*" => "*".to_string(),
        name => identifier(name),
    };
    format!("{}.{}", part(database), part(table))
}

pub(crate) fn privileges_of(level: Level) -> &'static [&'static str] {
    match level {
        Level::ReadOnly => &["SELECT", "SHOW VIEW"],
        Level::Dml => &["SELECT", "INSERT", "UPDATE", "DELETE"],
        Level::Ddl => &[
            "CREATE",
            "DROP",
            "ALTER",
            "INDEX",
            "REFERENCES",
            "SHOW VIEW",
            "CREATE VIEW",
            "CREATE ROUTINE",
            "ALTER ROUTINE",
            "TRIGGER",
            "EVENT",
            "CREATE TEMPORARY TABLES",
        ],
        Level::ReadWrite => &[
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "CREATE",
            "DROP",
            "ALTER",
            "INDEX",
            "REFERENCES",
            "EXECUTE",
            "SHOW VIEW",
            "CREATE VIEW",
            "CREATE ROUTINE",
            "ALTER ROUTINE",
            "TRIGGER",
            "EVENT",
            "CREATE TEMPORARY TABLES",
            "LOCK TABLES",
        ],
        Level::Custom => &[],
    }
}

/// What can be granted on a table. The rest is for whole databases.
pub(crate) const OF_A_TABLE: [&str; 12] = [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "CREATE",
    "DROP",
    "ALTER",
    "INDEX",
    "REFERENCES",
    "SHOW VIEW",
    "CREATE VIEW",
    "TRIGGER",
];

/// A statement for each database, or for each of its tables that were chosen.
fn access_steps(kind: Accounts, account: &Account, change: &AccessSteps<'_>) -> Vec<Step> {
    let mut steps = Vec::new();
    for access in change.access {
        let mut privileges = access.privileges(kind.privileges_of());
        if kind == Accounts::Doris {
            privileges.retain(|name| olap::DORIS.contains(&name.as_str()));
        }
        let tables = match &access.tables {
            Some(tables) => {
                privileges.retain(|name| kind == Accounts::Doris || OF_A_TABLE.contains(&name.as_str()));
                tables.iter().map(|table| table.name.as_str()).collect()
            }
            None => vec!["*"],
        };
        if privileges.is_empty() || access.database.trim().is_empty() {
            continue;
        }
        for table in tables {
            let (verb, to, mut end) = match (change.revoke, change.grantable) {
                (true, _) => ("REVOKE", "FROM", ""),
                (false, true) => ("GRANT", "TO", " WITH GRANT OPTION"),
                (false, false) => ("GRANT", "TO", ""),
            };
            let (does, mut values) = match (change.revoke, table) {
                (false, "*") => ("grantDatabase", vec![account.label(), access.database.clone()]),
                (true, "*") => ("revokeDatabase", vec![account.label(), access.database.clone()]),
                (false, _) => ("grantTable", vec![account.label(), access.database.clone()]),
                (true, _) => ("revokeTable", vec![account.label(), access.database.clone()]),
            };
            let mut named = access.database.clone();
            if table != "*" {
                values.push(table.into());
                named = format!("{named}.{table}");
            }
            let (verb_named, label) = (if change.revoke { "revoke" } else { "grant" }, account.label());
            let on = match kind {
                Accounts::Doris => {
                    end = ""; // it has no such clause
                    olap::doris_target(&access.database, table)
                }
                _ => place(&access.database, table),
            };
            steps.push(Step {
                does,
                values,
                comment: match change.creating {
                    true => format!("{verb_named} {label} access to {named}"),
                    false => format!("{verb_named} {label} {named}"),
                },
                database: String::new(),
                sql: format!("{verb} {} ON {on} {to} {}{end};", privileges.join(", "), account.written()),
                depends_on: if change.creating { vec![0] } else { vec![] },
            });
        }
    }
    steps
}

struct AccessSteps<'a> {
    access: &'a [Access],
    revoke: bool,
    grantable: bool,
    /// The first step makes the account.
    creating: bool,
}

/// Make an account with what it may use.
pub(crate) fn account_steps(kind: Accounts, new: &NewRole) -> Result<Vec<Step>, String> {
    let host = if new.host.trim().is_empty() { "%" } else { new.host.trim() };
    let account = Account { name: new.name.clone(), host: host.into() };
    let limits = new.limits.unwrap_or_default().clause(&Limits::default());
    let mut steps = vec![Step {
        does: "createUser",
        values: vec![],
        comment: "create user".into(),
        database: String::new(),
        sql: format!("CREATE USER {} IDENTIFIED BY {}{limits};", account.written(), literal(&new.password)),
        depends_on: vec![],
    }];
    if new.admin {
        steps.push(Step {
            does: "grantAdmin",
            values: vec![account.label()],
            comment: format!("grant admin privileges to {}", account.label()),
            database: String::new(),
            sql: match kind {
                Accounts::Doris => format!("GRANT ADMIN_PRIV ON *.*.* TO {};", account.written()),
                _ => format!("GRANT ALL PRIVILEGES ON *.* TO {} WITH GRANT OPTION;", account.written()),
            },
            depends_on: vec![0],
        });
        return Ok(steps);
    }
    if kind == Accounts::StarRocks {
        let (label, account) = (account.label(), account.written());
        let change =
            olap::Change { label, account, access: &new.access, revoke: false, grantable: false, current: None };
        steps.extend(olap::steps(&change));
        return Ok(steps);
    }
    steps.extend(access_steps(
        kind,
        &account,
        &AccessSteps { access: &new.access, revoke: false, grantable: false, creating: true },
    ));
    Ok(steps)
}

/// Make a database and give accounts all of it.
pub(crate) fn database_steps(database: &str, sql: String, accounts: &[Account]) -> Vec<Step> {
    let mut steps = vec![Step {
        does: "createDatabase",
        values: vec![database.into()],
        comment: format!("create database {database}"),
        database: String::new(),
        sql,
        depends_on: vec![],
    }];
    steps.extend(accounts.iter().map(|account| Step {
        does: "grantDatabase",
        values: vec![account.label(), database.into()],
        comment: format!("grant {} access to {database}", account.label()),
        database: String::new(),
        sql: format!("GRANT ALL PRIVILEGES ON {}.* TO {};", identifier(database), account.written()),
        depends_on: vec![0],
    }));
    steps
}

pub(crate) fn account_statement(kind: Accounts, change: RoleChange) -> Result<String, String> {
    let user = account(&change.name, &change.host);
    let listed = |privileges: &Privileges| match privileges.privileges.is_empty() {
        true if kind == Accounts::Doris => "SELECT_PRIV".to_string(),
        true => "SELECT".to_string(),
        false => privileges.privileges.join(", "),
    };
    let on = |privileges: &Privileges| match kind {
        Accounts::Doris => olap::doris_target(&privileges.on, &privileges.table),
        _ => place(&privileges.on, &privileges.table),
    };
    Ok(match change.change {
        Change::Password { password, .. } if kind == Accounts::Doris => {
            format!("SET PASSWORD FOR {user} = PASSWORD({});", literal(&password))
        }
        Change::Password { password, .. } => format!("ALTER USER {user} IDENTIFIED BY {};", literal(&password)),
        Change::Login { .. } if !kind.locks() => return Err("This server cannot lock accounts.".into()),
        Change::Login { allowed } => format!("ALTER USER {user} ACCOUNT {};", if allowed { "UNLOCK" } else { "LOCK" }),
        Change::Drop => format!("DROP USER {user};"),
        Change::Move { to } => format!("RENAME USER {user} TO {};", account(&change.name, to.trim())),
        Change::Limits { limits, before } => match limits.clause(&before) {
            clause if clause.is_empty() => return Err("No limit is changed.".into()),
            clause => format!("ALTER USER {user}{clause};"),
        },
        Change::Grant(privileges) => {
            let option = privileges.grantable && kind != Accounts::Doris;
            let end = if option { " WITH GRANT OPTION" } else { "" };
            format!("GRANT {} ON {} TO {user}{end};", listed(&privileges), on(&privileges))
        }
        Change::Revoke(privileges) => format!("REVOKE {} ON {} FROM {user};", listed(&privileges), on(&privileges)),
    })
}

/// The name and the host in `'name'@'host'`.
fn grantee(text: &str) -> Option<(String, String)> {
    let inner = text.trim().strip_prefix('\'')?.strip_suffix('\'')?;
    // A quote in a name is doubled, so the quotes around the at sign are not in one.
    let (name, host) = inner.split_once("'@'")?;
    Some((name.replace("''", "'"), host.replace("''", "'")))
}

fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        None | Some(Value::Null) => String::new(),
        Some(other) => other.to_string(),
    }
}

fn flag(value: Option<&Value>) -> Option<bool> {
    match text(value).trim().to_uppercase().as_str() {
        "Y" | "YES" => Some(true),
        "N" | "NO" => Some(false),
        _ => None,
    }
}

/// Older servers do not have all columns, and a grant can be for some of them only.
fn lacks_a_column(error: &str) -> bool {
    let error = error.to_lowercase();
    ["1054", "1142", "1143", "42s22", "unknown column", "select command denied"].iter().any(|sign| error.contains(sign))
        || error.contains("column") && error.contains("access denied")
}

impl Session {
    pub(crate) fn accounts(&self, target: Target, accounts: Accounts) -> Result<Vec<Role>, String> {
        let target = Target { database: String::new(), schema: None, ..target };
        if !accounts.locks() {
            let all = match accounts {
                // Without the privilege to see all, what an account has itself still names it.
                Accounts::Doris => self
                    .rows(target.clone(), "SHOW ALL GRANTS".into())
                    .or_else(|_| self.rows(target, "SHOW GRANTS".into())),
                _ => self.rows(target, "SHOW USERS".into()),
            }?;
            let named = olap::identities(&all).into_iter().filter_map(|identity| grantee(&identity));
            return Ok(named.map(|(name, host)| Role { name, host, ..Default::default() }).collect());
        }
        let list = || self.rows(target.clone(), LIST.into());
        let result = match accounts.status_sql() {
            Some(sql) => match self.rows(target.clone(), sql.into()) {
                Err(error) if lacks_a_column(&error) => list(),
                result => result,
            },
            None => list(),
        };
        let Ok(result) = result else {
            // What the user may not read is still told if this fails too.
            let seen = self.rows(target.clone(), GRANTEES.into()).map_err(|_| result.unwrap_err())?;
            let named = seen.rows.iter().filter_map(|row| grantee(&text(row.first())));
            return Ok(named.map(|(name, host)| Role { name, host, ..Default::default() }).collect());
        };
        let role = |row: &Vec<Value>| Role {
            name: text(row.first()),
            host: text(row.get(1)),
            detail: text(row.get(2)),
            locked: flag(row.get(3)),
            expired: flag(row.get(4)),
            changed: text(row.get(5)),
        };
        Ok(result.rows.iter().map(role).filter(|role| !role.name.is_empty() || !role.host.is_empty()).collect())
    }

    pub(crate) fn account_grants(&self, kind: Accounts, request: RoleRequest) -> Result<Vec<String>, String> {
        let result = self.shown_grants(request)?;
        Ok(match kind {
            Accounts::Doris => olap::doris_grants(&result),
            Accounts::StarRocks => olap::starrocks_grants(&result),
            _ => result.rows.iter().map(|row| text(row.first())).filter(|line| !line.is_empty()).collect(),
        })
    }

    fn shown_grants(&self, request: RoleRequest) -> Result<QueryResult, String> {
        let sql = format!("SHOW GRANTS FOR {}", account(&request.name, &request.host));
        self.rows(Target { database: String::new(), schema: None, ..request.target }, sql)
    }

    /// What an account of StarRocks was granted on tables, to start editing from.
    pub(crate) fn granted_access(&self, request: RoleRequest) -> Result<GrantedAccess, String> {
        Ok(olap::granted_access(&olap::grants_on_tables(&self.shown_grants(request)?)))
    }

    pub(crate) fn account_limits(&self, request: RoleRequest) -> Result<Limits, String> {
        let sql = format!(
            "SELECT max_user_connections, max_connections, max_questions, max_updates FROM mysql.user \
             WHERE User = {} AND Host = {}",
            literal(&request.name),
            literal(&request.host)
        );
        let rows = self.rows(Target { database: String::new(), schema: None, ..request.target }, sql)?;
        let number = |row: &Vec<Value>, at: usize| text(row.get(at)).parse::<u32>().ok();
        let limits = rows.rows.first().and_then(|row| {
            Some(Limits {
                connections: number(row, 0)?,
                connects: number(row, 1)?,
                queries: number(row, 2)?,
                updates: number(row, 3)?,
            })
        });
        limits.ok_or_else(|| "Could not read resource limits for this account.".into())
    }

    /// Give an account access to databases and tables, or take it away.
    pub(crate) fn plan_access(&self, change: AccessChange) -> Result<Plan, String> {
        let Some(kind) = Accounts::of(&self.connection(&change.account.target.connection_id)?) else {
            return Err("This server has no accounts of MySQL.".into());
        };
        let account = Account { name: change.account.name.clone(), host: change.account.host.clone() };
        let AccessChange { account: request, access, revoke, grantable } = change;
        if kind == Accounts::StarRocks {
            let current = olap::grants_on_tables(&self.shown_grants(request)?);
            let (label, account) = (account.label(), account.written());
            let change = olap::Change { label, account, access: &access, revoke, grantable, current: Some(&current) };
            return Ok(Plan::new(olap::steps(&change)));
        }
        let change = AccessSteps { access: &access, revoke, grantable, creating: false };
        Ok(Plan::new(access_steps(kind, &account, &change)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn statement(change: Value) -> String {
        let mut request = json!({ "connectionId": "c", "name": "o'x", "host": "10.%" });
        request.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        account_statement(Accounts::MySql, serde_json::from_value(request).unwrap()).unwrap()
    }

    #[test]
    fn an_account_is_changed_with_its_host() {
        assert_eq!(
            statement(json!({ "change": "password", "password": "a\\b'c" })),
            r"ALTER USER 'o''x'@'10.%' IDENTIFIED BY 'a\\b''c';"
        );
        assert_eq!(statement(json!({ "change": "login", "allowed": false })), "ALTER USER 'o''x'@'10.%' ACCOUNT LOCK;");
        assert_eq!(statement(json!({ "change": "drop" })), "DROP USER 'o''x'@'10.%';");
        assert_eq!(statement(json!({ "change": "move", "to": "%" })), "RENAME USER 'o''x'@'10.%' TO 'o''x'@'%';");
        let limits = |connections, updates| json!({ "connections": connections, "connects": 5, "queries": 0, "updates": updates });
        assert_eq!(
            statement(json!({ "change": "limits", "limits": limits(3, 0), "before": limits(3, 9) })),
            "ALTER USER 'o''x'@'10.%' WITH MAX_UPDATES_PER_HOUR 0;"
        );
    }

    #[test]
    fn a_new_account_gets_what_was_chosen() {
        let new = |admin: bool, access: Value| {
            let new = serde_json::from_value(json!({
                "connectionId": "c", "name": "u", "host": " ", "password": "p", "login": true, "admin": admin,
                "access": access, "limits": { "connections": 2, "connects": 0, "queries": 0, "updates": 0 }
            }));
            account_steps(Accounts::MySql, &new.unwrap()).unwrap().into_iter().map(|step| step.sql).collect::<Vec<_>>()
        };
        let access = json!([
            { "database": "a`b", "level": "readOnly" },
            { "database": "shop", "level": "ddl", "tables": [{ "name": "t" }, { "name": "u" }] },
            { "database": "shop", "level": "custom", "privileges": ["EVENT"], "tables": [{ "name": "t" }] }
        ]);
        assert_eq!(
            new(false, access),
            [
                "CREATE USER 'u'@'%' IDENTIFIED BY 'p' WITH MAX_USER_CONNECTIONS 2;",
                "GRANT SELECT, SHOW VIEW ON `a``b`.* TO 'u'@'%';",
                "GRANT CREATE, DROP, ALTER, INDEX, REFERENCES, SHOW VIEW, CREATE VIEW, TRIGGER ON `shop`.`t` TO 'u'@'%';",
                "GRANT CREATE, DROP, ALTER, INDEX, REFERENCES, SHOW VIEW, CREATE VIEW, TRIGGER ON `shop`.`u` TO 'u'@'%';",
            ]
        );
        assert_eq!(new(true, json!([]))[1], "GRANT ALL PRIVILEGES ON *.* TO 'u'@'%' WITH GRANT OPTION;");
    }

    #[test]
    fn access_is_taken_away_as_it_was_given() {
        let account = Account { name: "u".into(), host: "%".into() };
        let access: Vec<Access> =
            serde_json::from_value(json!([{ "database": "*", "level": "custom", "privileges": ["select", "EVENT"] }]))
                .unwrap();
        let sql = |revoke, grantable| {
            let change = AccessSteps { access: &access, revoke, grantable, creating: false };
            let steps = access_steps(Accounts::MySql, &account, &change);
            (steps[0].sql.clone(), steps[0].comment.clone())
        };
        assert_eq!(sql(true, true).0, "REVOKE SELECT, EVENT ON *.* FROM 'u'@'%';");
        let given = sql(false, true);
        assert_eq!(given.0, "GRANT SELECT, EVENT ON *.* TO 'u'@'%' WITH GRANT OPTION;");
        assert_eq!(given.1, "grant u@% *");
    }

    #[test]
    fn a_grantee_is_read() {
        assert_eq!(grantee("'o''x'@'10.%'"), Some(("o'x".into(), "10.%".into())));
        assert_eq!(grantee("''@'localhost'"), Some((String::new(), "localhost".into())));
        assert_eq!(grantee("root"), None);
    }

    #[test]
    fn a_column_the_server_lacks_is_no_failure() {
        assert!(lacks_a_column("ERROR 42S22 (1054): Unknown column 'account_locked' in 'field list'"));
        assert!(lacks_a_column("SELECT command denied to user 'u'@'h' for table 'user'"));
        assert!(!lacks_a_column("Lost connection to MySQL server"));
    }
}
