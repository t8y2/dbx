//! The roles of a PostgreSQL server, and the statements that make them and what they may
//! use.
//!
//! It follows the PostgreSQL side of `databaseUserAdmin.ts` and
//! `databaseAuthorizationPlan.ts`. Change both sides together.

use dbx_core::db_admin_sql::{CreateDatabaseSqlOptions, build_create_database_sql};
use dbx_core::models::connection::DatabaseType;
use dbx_core::schema::list_schemas_core_with_visible_filter;
use serde::{Deserialize, Serialize};

use crate::session::{Session, Target};

/// A statement of a plan. It is left out when one it depends on failed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Step {
    /// What it does, for the user.
    title: String,
    /// The database to run it in, or none for that of the connection.
    database: String,
    sql: String,
    depends_on: Vec<usize>,
    #[serde(skip)]
    comment: String,
}

#[derive(Serialize)]
pub(crate) struct Plan {
    steps: Vec<Step>,
    /// All statements, for the user to check.
    sql: String,
}

#[derive(Serialize)]
pub(crate) struct Role {
    name: String,
    /// LOGIN or ROLE, and the attributes of the role.
    detail: String,
}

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
    roles: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct RoleRequest {
    #[serde(flatten)]
    target: Target,
    name: String,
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
pub(crate) struct RoleChange {
    name: String,
    #[serde(flatten)]
    change: Change,
}

#[derive(Deserialize)]
#[serde(tag = "change", rename_all = "camelCase")]
enum Change {
    Password { password: String },
    Login { allowed: bool },
    Drop,
    Grant(Privileges),
    Revoke(Privileges),
}

/// Privileges on a database, on a schema or on tables of one, or a role to be a member of.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Privileges {
    scope: Scope,
    /// The database, the schema or the role.
    on: String,
    /// All tables when empty or `*`.
    #[serde(default)]
    table: String,
    privileges: Vec<String>,
    /// The role can pass them on.
    #[serde(default)]
    grantable: bool,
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
    target: Target,
    name: String,
    password: String,
    login: bool,
    /// An administrator can do everything, so that it needs no access.
    admin: bool,
    access: Vec<Access>,
}

#[derive(Deserialize)]
struct Access {
    database: String,
    level: Level,
    #[serde(skip)]
    schemas: Vec<String>,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Level {
    ReadWrite,
    ReadOnly,
    Ddl,
    Dml,
}

impl Level {
    fn privileges(self) -> &'static [&'static str] {
        match self {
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
    fn new(steps: Vec<Step>) -> Self {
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
    pub(crate) fn roles(&self, target: Target) -> Result<Vec<Role>, String> {
        if !has_roles(self.connection(&target.connection_id)?.db_type) {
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
        Ok(rows.rows.iter().map(|row| Role { name: text(row.first()), detail: text(row.get(1)) }).collect())
    }

    /// What a role is and may use, a line for each thing.
    pub(crate) fn role_grants(&self, request: RoleRequest) -> Result<Vec<String>, String> {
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
        for access in &mut new.access {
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
        Ok(Plan::new(database_steps(&new.name, sql, &new.roles)))
    }
}

/// The statement that changes a role.
pub(crate) fn role_statement(RoleChange { name, change }: RoleChange) -> Result<String, String> {
    let role = quote(&name);
    Ok(match change {
        Change::Password { password } => format!("ALTER ROLE {role} PASSWORD {};", literal(&password)),
        Change::Login { allowed } => format!("ALTER ROLE {role} {};", if allowed { "LOGIN" } else { "NOLOGIN" }),
        Change::Drop => format!("DROP ROLE {role};"),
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
        title: "Create user or role".into(),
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
            title: format!("Grant administrative privileges to {}", new.name),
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

/// Give a role access to what is in the schemas of a database now and to what is created
/// there later.
fn access_steps(name: &str, access: &Access, steps: &mut Vec<Step>) {
    let (role, database, all) = (quote(name), access.database.as_str(), access.level.privileges());
    let has = |privilege: &str| all.contains(&privilege);
    let connect: Vec<&str> =
        ["CONNECT", "CREATE", "TEMPORARY"].into_iter().filter(|name| *name == "CONNECT" || has(name)).collect();
    let depends_on = [0, steps.len()];
    steps.push(Step {
        title: format!("Grant {name} access to database \"{database}\""),
        comment: format!("grant {name} access to {database}"),
        database: String::new(),
        sql: format!("GRANT {} ON DATABASE {} TO {role};", connect.join(", "), quote(database)),
        depends_on: vec![0],
    });
    if access.schemas.is_empty() {
        return;
    }
    let tables: Vec<&str> =
        all.iter().copied().filter(|name| !matches!(*name, "EXECUTE" | "CREATE" | "TEMPORARY")).collect();
    let sequences = match () {
        _ if has("UPDATE") => "USAGE, SELECT, UPDATE",
        _ if has("SELECT") => "SELECT",
        _ => "",
    };
    let objects = [
        ("schemas", if has("CREATE") { "USAGE, CREATE".to_string() } else { "USAGE".into() }),
        ("tables", tables.join(", ")),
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
        title: format!("Create database \"{database}\""),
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
            title: format!("Grant database access to {role} on \"{database}\""),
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
        title: format!("Grant current {scope} in schema \"{schema}\" to {role} in \"{database}\""),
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
    Step {
        title: format!(
            "Grant future {scope} created by {} to {role} in \"{database}\"",
            owner.unwrap_or("the current role")
        ),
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
            let mut request = serde_json::json!({ "name": "o\"x" });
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
            let access = vec![Access { database: "shop".into(), level, schemas: vec!["app".into()] }];
            let target = serde_json::from_str(r#"{"connectionId":"c"}"#).unwrap();
            let new = NewRole { target, name: "u".into(), password: "p".into(), login: true, admin: false, access };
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
