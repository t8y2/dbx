//! The users of a server, and the statements that make them and what they may use. Here are
//! the roles of PostgreSQL and what both kinds share; `accounts.rs` has the accounts of MySQL.
//!
//! It follows `databaseUserAdmin.ts` and `databaseAuthorizationPlan.ts`. Change both sides
//! together.

use dbx_core::db_admin_sql::{CreateDatabaseSqlOptions, build_create_database_sql};
use dbx_core::models::connection::DatabaseType;
use dbx_core::schema::list_schemas_core_with_visible_filter;
use serde::{Deserialize, Serialize};

use crate::accounts::{self, Accounts};
use crate::session::{Session, Target};
use crate::tree::natural_order;

/// A statement of a plan. It is left out when one it depends on failed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Step {
    /// What it does. The client has the words for it, and puts the values in them.
    pub(crate) does: &'static str,
    pub(crate) values: Vec<String>,
    /// The database to run it in, or none for that of the connection.
    pub(crate) database: String,
    pub(crate) sql: String,
    pub(crate) depends_on: Vec<usize>,
    #[serde(skip)]
    pub(crate) comment: String,
}

#[derive(Serialize)]
pub(crate) struct Plan {
    steps: Vec<Step>,
    /// All statements, for the user to check.
    sql: String,
}

#[derive(Default, Serialize)]
pub(crate) struct Role {
    pub(crate) name: String,
    /// From where an account of MySQL logs in. It is a part of its name.
    pub(crate) host: String,
    /// LOGIN or ROLE, and the attributes of the role, or how the account logs in.
    pub(crate) detail: String,
    /// What MySQL tells of an account; not every server does.
    pub(crate) locked: Option<bool>,
    pub(crate) expired: Option<bool>,
    /// When its password was changed.
    pub(crate) changed: String,
}

/// What the page can do with the users of a server.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoleAbilities {
    /// They are accounts of MySQL: with a host, and locked instead of kept from logging in.
    accounts: bool,
    /// The server tells whether an account is locked.
    status: bool,
    /// An account can have another host, and limits on what it uses.
    limits: bool,
    /// What can be chosen for a database, and for single tables of it.
    privileges: Vec<&'static str>,
    table_privileges: Vec<&'static str>,
}

const OF_A_DATABASE: [&str; 12] = [
    "CONNECT",
    "CREATE",
    "TEMPORARY",
    "USAGE",
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
    "EXECUTE",
];
const OF_A_TABLE: [&str; 7] = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

#[derive(Deserialize)]
pub(crate) struct NewDatabase {
    #[serde(flatten)]
    target: Target,
    name: String,
    /// The default of the server when empty.
    encoding: String,
    #[serde(default)]
    collation: Option<String>,
    /// The roles that get all privileges on it.
    #[serde(default)]
    roles: Vec<String>,
    /// The accounts of MySQL that do.
    #[serde(default)]
    accounts: Vec<accounts::Account>,
}

#[derive(Deserialize)]
pub(crate) struct RoleRequest {
    #[serde(flatten)]
    pub(crate) target: Target,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) host: String,
}

/// The privileges of a role on a table.
#[derive(Deserialize)]
pub(crate) struct TableGrants {
    #[serde(flatten)]
    target: Target,
    table: String,
    role: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoleChange {
    connection_id: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) host: String,
    #[serde(flatten)]
    pub(crate) change: Change,
}

#[derive(Deserialize)]
#[serde(tag = "change", rename_all = "camelCase")]
pub(crate) enum Change {
    Password {
        password: String,
    },
    Login {
        allowed: bool,
    },
    Drop,
    Grant(Privileges),
    Revoke(Privileges),
    /// Let an account of MySQL log in from elsewhere.
    Move {
        to: String,
    },
    /// Only what is not as before is written.
    Limits {
        limits: accounts::Limits,
        before: accounts::Limits,
    },
}

/// Privileges on a database, on a schema or on tables of one, or a role to be a member of.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Privileges {
    scope: Scope,
    /// The database, the schema or the role.
    pub(crate) on: String,
    /// All tables when empty or `*`.
    #[serde(default)]
    pub(crate) table: String,
    pub(crate) privileges: Vec<String>,
    /// The role can pass them on.
    #[serde(default)]
    pub(crate) grantable: bool,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Scope {
    Database,
    Schema,
    Table,
    Role,
}

#[derive(Deserialize)]
pub(crate) struct NewRole {
    #[serde(flatten)]
    pub(crate) target: Target,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) host: String,
    pub(crate) password: String,
    /// It can log in. An account of MySQL always can.
    login: bool,
    /// An administrator can do everything, so that it needs no access.
    pub(crate) admin: bool,
    pub(crate) access: Vec<Access>,
    #[serde(default)]
    pub(crate) limits: Option<accounts::Limits>,
}

/// What a user gets in a database.
#[derive(Deserialize)]
pub(crate) struct Access {
    /// `*` for all of them, which only MySQL has.
    pub(crate) database: String,
    pub(crate) level: Level,
    /// Those of `Level::Custom`.
    #[serde(default)]
    pub(crate) privileges: Vec<String>,
    /// Only these tables, or all there are and will be.
    #[serde(default)]
    pub(crate) tables: Option<Vec<AccessTable>>,
    #[serde(skip)]
    schemas: Vec<String>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct AccessTable {
    #[serde(default)]
    pub(crate) schema: String,
    pub(crate) name: String,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Level {
    ReadWrite,
    ReadOnly,
    Ddl,
    Dml,
    Custom,
}

impl Access {
    /// The privileges by their names, of a level those in `of`.
    pub(crate) fn privileges(&self, of: fn(Level) -> &'static [&'static str]) -> Vec<String> {
        let mut names: Vec<String> = match self.level {
            Level::Custom => self.privileges.iter().map(|name| name.trim().to_uppercase()).collect(),
            level => of(level).iter().map(|name| name.to_string()).collect(),
        };
        // They are written as they are, so nothing else gets into the statement.
        names.retain(|name| !name.is_empty() && name.chars().all(|c| c.is_ascii_uppercase() || c == ' ' || c == '_'));
        let mut seen = Vec::new();
        names.retain(|name| {
            !seen.contains(name) && {
                seen.push(name.clone());
                true
            }
        });
        names
    }
}

impl Level {
    fn privileges(self) -> &'static [&'static str] {
        match self {
            Self::Custom => &[],
            Self::ReadOnly => &["SELECT"],
            Self::Dml => &["SELECT", "INSERT", "UPDATE", "DELETE"],
            Self::Ddl => &["CREATE"],
            Self::ReadWrite => &[
                "SELECT",
                "INSERT",
                "UPDATE",
                "DELETE",
                "TRUNCATE",
                "REFERENCES",
                "TRIGGER",
                "EXECUTE",
                "CREATE",
                "TEMPORARY",
            ],
        }
    }
}

const OBJECTS: [&str; 4] = ["schemas", "tables", "sequences", "functions"];

pub(crate) fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Whether the PostgreSQL statements for roles are right for a server.
pub(crate) fn has_roles(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Postgres
            | DatabaseType::Gaussdb
            | DatabaseType::Highgo
            | DatabaseType::Kwdb
            | DatabaseType::OpenGauss
            | DatabaseType::Questdb
            | DatabaseType::Vastbase
    )
}

impl Plan {
    pub(crate) fn new(steps: Vec<Step>) -> Self {
        let sql = steps
            .iter()
            .map(|step| {
                let place = match step.database.as_str() {
                    "" => "connection scope".to_string(),
                    database => format!("database: {database}"),
                };
                format!("-- {} ({place})\n{}", step.comment, step.sql)
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        Self { steps, sql }
    }
}

impl Session {
    pub(crate) fn role_abilities(&self, target: Target) -> Result<RoleAbilities, String> {
        let accounts = Accounts::of(&self.connection(&target.connection_id)?);
        let (privileges, table_privileges) = match accounts {
            Some(_) => (accounts::privileges_of(Level::ReadWrite).to_vec(), accounts::OF_A_TABLE.to_vec()),
            None => (OF_A_DATABASE.to_vec(), OF_A_TABLE.to_vec()),
        };
        Ok(RoleAbilities {
            accounts: accounts.is_some(),
            status: accounts.is_some_and(|accounts| accounts.status_sql().is_some()),
            limits: accounts == Some(Accounts::MySql),
            privileges,
            table_privileges,
        })
    }

    /// All databases, also those of the server that the sidebar leaves out.
    pub(crate) fn role_databases(&self, target: Target) -> Result<Vec<String>, String> {
        let databases = self.run(move |state| async move {
            dbx_core::schema::list_databases_core(&state, &target.connection_id).await
        })?;
        let mut names: Vec<String> = databases.into_iter().map(|database| database.name).collect();
        names.retain(|name| !name.trim().is_empty());
        names.sort_by(|a, b| natural_order(a, b));
        Ok(names)
    }

    /// The tables of a database that users can be let to.
    pub(crate) fn role_tables(&self, target: Target) -> Result<Vec<AccessTable>, String> {
        let sql = match Accounts::of(&self.connection(&target.connection_id)?) {
            Some(_) => format!(
                "SELECT '', TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} ORDER BY TABLE_NAME",
                accounts::literal(&target.database)
            ),
            None => "SELECT n.nspname, c.relname FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT LIKE 'pg~_%' ESCAPE '~' AND n.nspname <> 'information_schema'
ORDER BY 1, 2"
                .into(),
        };
        let rows = self.rows(Target { schema: None, ..target }, sql)?;
        let text =
            |value: Option<&serde_json::Value>| value.and_then(|value| value.as_str()).unwrap_or_default().into();
        Ok(rows.rows.iter().map(|row| AccessTable { schema: text(row.first()), name: text(row.get(1)) }).collect())
    }

    pub(crate) fn roles(&self, target: Target) -> Result<Vec<Role>, String> {
        let config = self.connection(&target.connection_id)?;
        if let Some(accounts) = Accounts::of(&config) {
            return self.accounts(target, accounts);
        }
        if !has_roles(config.db_type) {
            return Ok(Vec::new());
        }
        let target = Target { database: String::new(), schema: None, ..target };
        // Not every server has rolbypassrls, so it is looked for in the row.
        let rows = self.rows(
            target,
            "SELECT r.rolname, concat_ws(' · ',
  CASE WHEN r.rolcanlogin THEN 'LOGIN' ELSE 'ROLE' END,
  NULLIF(concat_ws(', ',
    CASE WHEN r.rolsuper THEN 'SUPERUSER' END,
    CASE WHEN r.rolcreatedb THEN 'CREATEDB' END,
    CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,
    CASE WHEN r.rolreplication THEN 'REPLICATION' END,
    CASE WHEN row_to_json(r)::text LIKE '%\"rolbypassrls\":true%' THEN 'BYPASSRLS' END), ''))
FROM pg_catalog.pg_roles r
ORDER BY r.rolname"
                .into(),
        )?;
        let text =
            |value: Option<&serde_json::Value>| value.and_then(|value| value.as_str()).unwrap_or_default().into();
        Ok(rows
            .rows
            .iter()
            .map(|row| Role { name: text(row.first()), detail: text(row.get(1)), ..Default::default() })
            .collect())
    }

    /// What a role is and may use, a line for each thing.
    pub(crate) fn role_grants(&self, request: RoleRequest) -> Result<Vec<String>, String> {
        if Accounts::of(&self.connection(&request.target.connection_id)?).is_some() {
            return self.account_grants(request);
        }
        let target = Target { database: String::new(), schema: None, ..request.target };
        let rows = self.rows(target, GRANTS.replace("$role", &literal(&request.name)))?;
        Ok(rows.rows.iter().filter_map(|row| row.first()?.as_str().map(str::to_string)).collect())
    }

    /// The privileges a role was given on a table itself, and not through another role.
    pub(crate) fn table_grants(&self, request: TableGrants) -> Result<Vec<String>, String> {
        // An E string does not depend on `standard_conforming_strings`.
        let text = |name: &str| format!("E{}", literal(&name.replace('\\', "\\\\")));
        let sql = format!(
            "SELECT DISTINCT privilege_type::text FROM information_schema.table_privileges
WHERE table_schema = {} AND table_name = {} AND grantee = {} ORDER BY 1",
            text(request.target.schema.as_deref().unwrap_or("public")),
            text(&request.table),
            text(&request.role)
        );
        let rows = self.rows(Target { schema: None, ..request.target }, sql)?;
        Ok(rows.rows.iter().filter_map(|row| row.first()?.as_str().map(str::to_string)).collect())
    }

    /// Create a role with what it may use.
    pub(crate) fn plan_role(&self, mut new: NewRole) -> Result<Plan, String> {
        if Accounts::of(&self.connection(&new.target.connection_id)?).is_some() {
            return Ok(Plan::new(accounts::account_steps(&new)?));
        }
        for access in new.access.iter_mut().filter(|access| access.tables.is_none()) {
            let (id, database) = (new.target.connection_id.clone(), access.database.clone());
            access.schemas = self.run(move |state| async move {
                list_schemas_core_with_visible_filter(&state, &id, &database, false).await
            })?;
        }
        Ok(Plan::new(role_steps(&new)))
    }

    /// Create a database and give roles all of it.
    pub(crate) fn plan_database(&self, new: NewDatabase) -> Result<Plan, String> {
        let config = self.connection(&new.target.connection_id)?;
        let sql = build_create_database_sql(CreateDatabaseSqlOptions {
            database_type: Some(config.db_type),
            driver_profile: config.driver_profile.clone(),
            target: None,
            parent: None,
            name: new.name.clone(),
            charset: Some(new.encoding),
            collation: new.collation,
            identifier_quote: None,
        })?;
        if Accounts::of(&config).is_some() {
            return Ok(Plan::new(accounts::database_steps(&new.name, sql, &new.accounts)));
        }
        Ok(Plan::new(database_steps(&new.name, sql, &new.roles)))
    }

    /// The statement that changes a user.
    pub(crate) fn role_statement(&self, change: RoleChange) -> Result<String, String> {
        if Accounts::of(&self.connection(&change.connection_id)?).is_some() {
            return accounts::account_statement(change);
        }
        role_statement(change)
    }
}

fn role_statement(RoleChange { name, change, .. }: RoleChange) -> Result<String, String> {
    let role = quote(&name);
    Ok(match change {
        Change::Password { password } => format!("ALTER ROLE {role} PASSWORD {};", literal(&password)),
        Change::Login { allowed } => format!("ALTER ROLE {role} {};", if allowed { "LOGIN" } else { "NOLOGIN" }),
        Change::Drop => format!("DROP ROLE {role};"),
        Change::Move { .. } | Change::Limits { .. } => return Err("PostgreSQL has no such change.".into()),
        Change::Grant(Privileges { scope: Scope::Role, on, grantable, .. }) => {
            format!("GRANT {} TO {role}{};", quote(&on), if grantable { " WITH ADMIN OPTION" } else { "" })
        }
        Change::Revoke(Privileges { scope: Scope::Role, on, .. }) => format!("REVOKE {} FROM {role};", quote(&on)),
        Change::Grant(privileges) => {
            let option = if privileges.grantable { " WITH GRANT OPTION" } else { "" };
            format!("GRANT {} ON {} TO {role}{option};", privileges.list(), privileges.place())
        }
        Change::Revoke(privileges) => {
            format!("REVOKE {} ON {} FROM {role};", privileges.list(), privileges.place())
        }
    })
}

impl Privileges {
    fn list(&self) -> String {
        match (self.privileges.is_empty(), self.scope) {
            (false, _) => self.privileges.join(", "),
            (true, Scope::Database) => "CONNECT".into(),
            (true, Scope::Schema) => "USAGE".into(),
            (true, _) => "SELECT".into(),
        }
    }

    fn place(&self) -> String {
        let on = |default: &str| quote(if self.on.trim().is_empty() { default } else { self.on.trim() });
        match (self.scope, self.table.trim()) {
            (Scope::Database, _) => format!("DATABASE {}", on("postgres")),
            (Scope::Table, "" | "*") => format!("ALL TABLES IN SCHEMA {}", on("public")),
            (Scope::Table, table) => format!("TABLE {}.{}", on("public"), quote(table)),
            _ => format!("SCHEMA {}", on("public")),
        }
    }
}

const GRANTS: &str = include_str!("roles.sql");

fn role_steps(new: &NewRole) -> Vec<Step> {
    let role = quote(&new.name);
    let mut steps = vec![Step {
        does: "createUser",
        values: vec![],
        comment: "create user".into(),
        database: String::new(),
        sql: format!(
            "CREATE ROLE {role} {} PASSWORD {};",
            if new.login { "LOGIN" } else { "NOLOGIN" },
            literal(&new.password)
        ),
        depends_on: vec![],
    }];
    if new.admin {
        steps.push(Step {
            does: "grantAdmin",
            values: vec![new.name.clone()],
            comment: format!("grant admin privileges to {}", new.name),
            database: String::new(),
            sql: format!("ALTER ROLE {role} SUPERUSER CREATEDB CREATEROLE;"),
            depends_on: vec![0],
        });
        return steps;
    }
    for access in &new.access {
        access_steps(&new.name, access, &mut steps);
    }
    steps
}

/// Give a role access to some tables, or to what is in the schemas of a database now and to
/// what is created there later.
fn access_steps(name: &str, access: &Access, steps: &mut Vec<Step>) {
    let (role, database) = (quote(name), access.database.as_str());
    let all = access.privileges(Level::privileges);
    let has = |privilege: &str| all.iter().any(|name| name == privilege);
    let connect: Vec<&str> =
        ["CONNECT", "CREATE", "TEMPORARY"].into_iter().filter(|name| *name == "CONNECT" || has(name)).collect();
    let depends_on = [0, steps.len()];
    steps.push(Step {
        does: "grantDatabase",
        values: vec![name.into(), database.into()],
        comment: format!("grant {name} access to {database}"),
        database: String::new(),
        sql: format!("GRANT {} ON DATABASE {} TO {role};", connect.join(", "), quote(database)),
        depends_on: vec![0],
    });
    let tables = OF_A_TABLE.into_iter().filter(|name| has(name)).collect::<Vec<_>>().join(", ");
    if let Some(chosen) = &access.tables {
        let mut schemas: Vec<&str> = chosen.iter().map(|table| table.schema.as_str()).collect();
        schemas.sort_unstable();
        schemas.dedup();
        for schema in schemas {
            let sql = format!("GRANT USAGE ON SCHEMA {} TO {role};", quote(schema));
            steps.push(current_objects("schemas", name, database, schema, sql, &depends_on));
        }
        for table in chosen.iter().filter(|_| !tables.is_empty()) {
            steps.push(Step {
                does: "grantTable",
                values: vec![name.into(), database.into(), format!("{}.{}", table.schema, table.name)],
                comment: format!("grant current tables to {name} in {database}"),
                database: database.into(),
                sql: format!("GRANT {tables} ON TABLE {}.{} TO {role};", quote(&table.schema), quote(&table.name)),
                depends_on: depends_on.to_vec(),
            });
        }
        return;
    }
    if access.schemas.is_empty() {
        return;
    }
    let sequences = match () {
        _ if has("UPDATE") => "USAGE, SELECT, UPDATE",
        _ if has("INSERT") => "USAGE, SELECT",
        _ if has("SELECT") => "SELECT",
        _ => "",
    };
    let objects = [
        ("schemas", if has("CREATE") { "USAGE, CREATE".to_string() } else { "USAGE".into() }),
        ("tables", tables),
        ("sequences", sequences.into()),
        ("functions", if has("EXECUTE") { "EXECUTE".into() } else { String::new() }),
    ];
    let granted = || objects.iter().filter(|(_, privileges)| !privileges.is_empty());
    for schema in &access.schemas {
        for (scope, privileges) in granted() {
            let on = match *scope {
                "schemas" => "SCHEMA".to_string(),
                _ => format!("ALL {} IN SCHEMA", scope.to_uppercase()),
            };
            let sql = format!("GRANT {privileges} ON {on} {} TO {role};", quote(schema));
            steps.push(current_objects(scope, name, database, schema, sql, &depends_on));
        }
    }
    for (scope, privileges) in granted() {
        steps.push(future_objects(scope, name, database, None, privileges, &depends_on));
    }
}

fn database_steps(database: &str, sql: String, roles: &[String]) -> Vec<Step> {
    let mut steps = vec![Step {
        does: "createDatabase",
        values: vec![database.into()],
        comment: format!("create database {database}"),
        database: String::new(),
        sql,
        depends_on: vec![],
    }];
    let mut granted = Vec::new();
    for role in roles {
        granted.push(steps.len());
        let depends_on = vec![0, steps.len()];
        steps.push(Step {
            does: "grantDatabase",
            values: vec![role.clone(), database.into()],
            comment: format!("grant {role} access to {database}"),
            database: String::new(),
            sql: format!("GRANT ALL PRIVILEGES ON DATABASE {} TO {};", quote(database), quote(role)),
            depends_on: vec![0],
        });
        for scope in OBJECTS {
            let on = match scope {
                "schemas" => "SCHEMA".to_string(),
                _ => format!("ALL {} IN SCHEMA", scope.to_uppercase()),
            };
            let sql = format!("GRANT ALL PRIVILEGES ON {on} \"public\" TO {};", quote(role));
            steps.push(current_objects(scope, role, database, "public", sql, &depends_on));
        }
        for scope in OBJECTS {
            steps.push(future_objects(scope, role, database, None, "ALL PRIVILEGES", &depends_on));
        }
    }
    // What one of the roles creates later is for the others too.
    for owner in roles {
        for (role, granted) in roles.iter().zip(&granted) {
            if owner == role {
                continue;
            }
            for scope in OBJECTS {
                steps.push(future_objects(scope, role, database, Some(owner), "ALL PRIVILEGES", &[0, *granted]));
            }
        }
    }
    steps
}

fn current_objects(scope: &str, role: &str, database: &str, schema: &str, sql: String, depends_on: &[usize]) -> Step {
    Step {
        does: "grantCurrent",
        values: vec![scope.into(), schema.into(), role.into(), database.into()],
        comment: format!("grant current {scope} to {role} in {database}"),
        database: database.into(),
        sql,
        depends_on: depends_on.to_vec(),
    }
}

fn future_objects(
    scope: &str,
    role: &str,
    database: &str,
    owner: Option<&str>,
    privileges: &str,
    depends_on: &[usize],
) -> Step {
    let for_role = owner.map(|owner| format!(" FOR ROLE {}", quote(owner))).unwrap_or_default();
    let (does, values) = match owner {
        Some(owner) => ("grantFutureOf", vec![scope, owner, role, database]),
        None => ("grantFuture", vec![scope, role, database]),
    };
    Step {
        does,
        values: values.into_iter().map(String::from).collect(),
        comment: format!("grant future {scope} from {} to {role} in {database}", owner.unwrap_or("current role")),
        database: database.into(),
        sql: format!(
            "ALTER DEFAULT PRIVILEGES{for_role} GRANT {privileges} ON {} TO {};",
            scope.to_uppercase(),
            quote(role)
        ),
        depends_on: depends_on.to_vec(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn statement(change: serde_json::Value) -> String {
        role_statement(serde_json::from_value(change).unwrap()).unwrap()
    }

    #[test]
    fn a_role_is_changed_with_quoted_names() {
        let role = |change: serde_json::Value| {
            let mut request = serde_json::json!({ "connectionId": "c", "name": "o\"x" });
            request.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
            statement(request)
        };
        assert_eq!(
            role(serde_json::json!({ "change": "password", "password": "it's" })),
            r#"ALTER ROLE "o""x" PASSWORD 'it''s';"#
        );
        assert_eq!(role(serde_json::json!({ "change": "drop" })), r#"DROP ROLE "o""x";"#);
        let privileges = |change: &str, scope: &str, on: &str, table: &str, list: &[&str]| {
            role(serde_json::json!({
                "change": change, "scope": scope, "on": on, "table": table, "privileges": list, "grantable": true
            }))
        };
        assert_eq!(
            privileges("grant", "table", "app", "*", &["SELECT", "INSERT"]),
            r#"GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA "app" TO "o""x" WITH GRANT OPTION;"#
        );
        assert_eq!(privileges("revoke", "table", "", "t", &[]), r#"REVOKE SELECT ON TABLE "public"."t" FROM "o""x";"#);
        assert_eq!(privileges("grant", "role", "boss", "", &[]), r#"GRANT "boss" TO "o""x" WITH ADMIN OPTION;"#);
        assert_eq!(privileges("revoke", "schema", "app", "", &[]), r#"REVOKE USAGE ON SCHEMA "app" FROM "o""x";"#);
    }

    #[test]
    fn a_new_role_gets_what_its_level_needs() {
        let new = |level: Level| {
            let mut new: NewRole = serde_json::from_value(serde_json::json!({
                "connectionId": "c", "name": "u", "password": "p", "login": true, "admin": false,
                "access": [{"database": "shop", "level": "readOnly"}]
            }))
            .unwrap();
            (new.access[0].level, new.access[0].schemas) = (level, vec!["app".into()]);
            role_steps(&new).into_iter().map(|step| step.sql).collect::<Vec<_>>()
        };
        assert_eq!(
            new(Level::ReadOnly),
            [
                r#"CREATE ROLE "u" LOGIN PASSWORD 'p';"#,
                r#"GRANT CONNECT ON DATABASE "shop" TO "u";"#,
                r#"GRANT USAGE ON SCHEMA "app" TO "u";"#,
                r#"GRANT SELECT ON ALL TABLES IN SCHEMA "app" TO "u";"#,
                r#"GRANT SELECT ON ALL SEQUENCES IN SCHEMA "app" TO "u";"#,
                r#"ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO "u";"#,
                r#"ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO "u";"#,
                r#"ALTER DEFAULT PRIVILEGES GRANT SELECT ON SEQUENCES TO "u";"#,
            ]
        );
        assert_eq!(new(Level::Ddl)[1], r#"GRANT CONNECT, CREATE ON DATABASE "shop" TO "u";"#);
        assert_eq!(new(Level::Ddl).len(), 4);
        assert_eq!(new(Level::ReadWrite).len(), 10);
    }

    #[test]
    fn a_role_can_be_let_to_some_tables_only() {
        let new = serde_json::from_value(serde_json::json!({
            "connectionId": "c", "name": "u", "password": "p", "login": false, "admin": false,
            "access": [{"database": "shop", "level": "custom", "privileges": ["select", "CREATE", "x; DROP"],
                "tables": [{"schema": "app", "name": "t"}, {"schema": "app", "name": "u"}]}]
        }))
        .unwrap();
        let steps = role_steps(&new);
        let sql: Vec<_> = steps.iter().map(|step| step.sql.as_str()).collect();
        assert_eq!(
            sql[1..],
            [
                r#"GRANT CONNECT, CREATE ON DATABASE "shop" TO "u";"#,
                r#"GRANT USAGE ON SCHEMA "app" TO "u";"#,
                r#"GRANT SELECT ON TABLE "app"."t" TO "u";"#,
                r#"GRANT SELECT ON TABLE "app"."u" TO "u";"#,
            ]
        );
    }

    #[test]
    fn roles_get_all_of_a_new_database_and_of_what_the_others_create() {
        let steps = database_steps("my\"db", "CREATE".into(), &["a".into(), "b".into()]);
        assert_eq!(steps.len(), 1 + 2 * 9 + 2 * 4);
        assert_eq!(steps[1].sql, r#"GRANT ALL PRIVILEGES ON DATABASE "my""db" TO "a";"#);
        assert_eq!(steps[3].sql, r#"GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA "public" TO "a";"#);
        assert_eq!(steps[12].depends_on, [0, 10]);
        assert_eq!(steps[19].sql, r#"ALTER DEFAULT PRIVILEGES FOR ROLE "a" GRANT ALL PRIVILEGES ON SCHEMAS TO "b";"#);
        assert_eq!(steps[19].depends_on, [0, 10]);
        let plan = Plan::new(steps);
        assert!(plan.sql.starts_with("-- create database my\"db (connection scope)\nCREATE\n\n-- grant a access"));
    }
}
