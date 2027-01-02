//! The statements that create, change and drop databases, schemas and extensions, and
//! what the forms for them show.
//!
//! Most come from the core. The others follow `extensionSql.ts`,
//! `sidebarObjectTemplates.ts` and `renamePostgresSchema` in SidebarTreeRuntimeHost.vue.

use dbx_core::db::{EventTriggerInfo, ExtensionInfo};
use dbx_core::db_admin_sql::{
    DatabaseNameSqlOptions, DatabasePropertyEditSqlOptions, DatabasePropertyTarget, SchemaNameSqlOptions,
    build_create_schema_sql, build_drop_database_sql, build_drop_schema_sql, build_rename_database_preflight_sql,
    build_rename_database_sql, build_update_database_properties_sql,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::schema;
use dbx_core::sql_dialect::quote_table_identifier;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::{Session, Target};
use crate::table_structure_mysql::Choices;
use crate::tree::ObjectRequest;

#[derive(Deserialize)]
pub(crate) struct AdminRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    change: Change,
}

#[derive(Deserialize)]
#[serde(tag = "change", rename_all = "camelCase")]
enum Change {
    CreateSchema {
        name: String,
    },
    RenameSchema {
        name: String,
        value: String,
    },
    DropSchema {
        name: String,
    },
    /// `value` is "close" to end what else uses the database first, as only SQL Server can.
    DropDatabase {
        name: String,
        #[serde(default)]
        value: String,
    },
    CommentDatabase {
        name: String,
        value: String,
    },
    CommentSchema {
        name: String,
        value: String,
    },
    InstallExtension {
        name: String,
        value: String,
    },
    DropExtension {
        name: String,
    },
    /// The character set and the collation of a database.
    EncodeDatabase {
        name: String,
        value: String,
        collation: String,
    },
    /// What a tab starts with that creates one.
    NewView,
    NewSequence,
    NewProcedure,
    NewFunction,
    /// `name` is the table it is for, if that is known.
    NewTrigger {
        name: String,
    },
}

#[derive(Serialize)]
pub(crate) struct DatabaseEncoding {
    charset: String,
    collation: String,
}

/// What a tab starts with that makes a routine or a trigger of MySQL, as in
/// `mysqlObjectTemplates.ts`.
/// What the web client offers when a server does not tell its character sets, each with its
/// collations, the default one first.
const CHARSETS: [(&str, &str); 9] = [
    ("utf8mb4", "utf8mb4_unicode_ci utf8mb4_general_ci utf8mb4_bin"),
    ("utf8", "utf8mb3_general_ci utf8mb3_unicode_ci utf8mb3_bin"),
    ("gbk", "gbk_chinese_ci gbk_bin"),
    ("latin1", "latin1_swedish_ci latin1_general_ci latin1_bin"),
    ("ascii", "ascii_general_ci ascii_bin"),
    ("big5", "big5_chinese_ci big5_bin"),
    ("gb2312", "gb2312_chinese_ci gb2312_bin"),
    ("utf16", "utf16_general_ci utf16_unicode_ci utf16_bin"),
    ("utf32", "utf32_general_ci utf32_unicode_ci utf32_bin"),
];

fn mysql_template(what: &str, database: &str, after: &str) -> String {
    let name = quote_table_identifier(Some(DatabaseType::Mysql), &format!("new_{}", what.to_lowercase()));
    let database = quote_table_identifier(Some(DatabaseType::Mysql), database);
    format!("DELIMITER $$\n\nCREATE {what} {database}.{name}{after}\nEND$$\n\nDELIMITER ;")
}

#[derive(Deserialize)]
pub(crate) struct TriggerState {
    #[serde(flatten)]
    trigger: ObjectRequest,
    enabled: bool,
}

/// The statement that turns a trigger on or off, as in `triggerToggleSql.ts`.
fn trigger_statement(
    database_type: DatabaseType,
    schema: Option<&str>,
    table: Option<&str>,
    name: &str,
    enabled: bool,
) -> Result<String, String> {
    let quoted = |name: &str| quote_table_identifier(Some(database_type), name);
    let qualified = |name: &str| match schema.filter(|schema| !schema.is_empty()) {
        Some(schema) => format!("{}.{}", quoted(schema), quoted(name)),
        None => quoted(name),
    };
    let table = table.filter(|table| !table.is_empty());
    let state = if enabled { "ENABLE" } else { "DISABLE" };
    use DatabaseType::*;
    Ok(match database_type {
        SqlServer => {
            let on = table.map_or("DATABASE".into(), qualified);
            format!("{state} TRIGGER {} ON {on};", qualified(name))
        }
        Oracle | OceanbaseOracle | Dameng | Xugu => format!("ALTER TRIGGER {} {state};", qualified(name)),
        Firebird => format!("ALTER TRIGGER {} {};", quoted(name), if enabled { "ACTIVE" } else { "INACTIVE" }),
        Postgres | Kingbase | OpenGauss | Vastbase | Highgo | Uxdb | Gaussdb | Kwdb => {
            let table = table.ok_or("The table of the trigger is not known.")?;
            format!("ALTER TABLE {} {state} TRIGGER {};", qualified(table), quoted(name))
        }
        _ => return Err("This server cannot turn a trigger off.".into()),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatabaseRename {
    #[serde(flatten)]
    target: Target,
    new_name: String,
}

/// A database cannot be renamed from a connection to it, so `database` is another.
#[derive(Serialize)]
pub(crate) struct RenameStatement {
    database: String,
    sql: String,
}

#[derive(Deserialize)]
pub(crate) struct NamedRequest {
    #[serde(flatten)]
    target: Target,
    name: String,
}

#[derive(Serialize)]
pub(crate) struct Extensions {
    available: Vec<ExtensionInfo>,
    installed: Vec<ExtensionInfo>,
}

impl Session {
    pub(crate) fn admin_statement(&self, request: AdminRequest) -> Result<String, String> {
        let config = self.connection(&request.target.connection_id)?;
        let database_type = Some(config.db_type);
        let quote = |name: &str| quote_table_identifier(database_type, name);
        let schema = |name| SchemaNameSqlOptions { database_type, name, identifier_quote: None };
        let comment = |target, name, comment| {
            build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
                database_type,
                driver_profile: config.driver_profile.clone(),
                target,
                name,
                charset: None,
                collation: None,
                comment: Some(comment),
                identifier_quote: None,
            })
        };
        match request.change {
            Change::CreateSchema { name } => build_create_schema_sql(schema(name)),
            Change::DropSchema { name } => Ok(build_drop_schema_sql(schema(name))),
            Change::RenameSchema { name, value } => {
                if value.starts_with("pg_") || value.contains('\0') || value.len() > 63 {
                    return Err(
                        "Use up to 63 bytes. A schema name cannot start with pg_ or contain a null character.".into()
                    );
                }
                Ok(format!("ALTER SCHEMA {} RENAME TO {};", quote(&name), quote(&value)))
            }
            Change::DropDatabase { name, value } => Ok(build_drop_database_sql(DatabaseNameSqlOptions {
                database_type,
                name,
                identifier_quote: None,
                close_existing_connections: value == "close",
            })),
            Change::CommentDatabase { name, value } => comment(DatabasePropertyTarget::Database, name, value),
            Change::CommentSchema { name, value } => comment(DatabasePropertyTarget::Schema, name, value),
            Change::InstallExtension { name, value } if value.is_empty() => {
                Ok(format!("CREATE EXTENSION {};", quote(&name)))
            }
            Change::InstallExtension { name, value } => {
                Ok(format!("CREATE EXTENSION {} WITH SCHEMA {};", quote(&name), quote(&value)))
            }
            Change::DropExtension { name } => Ok(format!("DROP EXTENSION {};", quote(&name))),
            Change::EncodeDatabase { name, value, collation } => {
                build_update_database_properties_sql(DatabasePropertyEditSqlOptions {
                    database_type,
                    driver_profile: config.driver_profile.clone(),
                    target: DatabasePropertyTarget::Database,
                    name,
                    charset: Some(value),
                    collation: Some(collation),
                    comment: None,
                    identifier_quote: None,
                })
            }
            Change::NewProcedure | Change::NewFunction | Change::NewTrigger { .. }
                if config.db_type != DatabaseType::Mysql =>
            {
                Err("There is a template for MySQL only.".into())
            }
            Change::NewProcedure => Ok(mysql_template("PROCEDURE", &request.target.database, "()\nBEGIN\n  SELECT 1;")),
            Change::NewFunction => Ok(mysql_template(
                "FUNCTION",
                &request.target.database,
                "()\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN 0;",
            )),
            Change::NewTrigger { name } => {
                let table = if name.is_empty() { "table_name" } else { name.as_str() };
                let after = format!(
                    "\nBEFORE INSERT ON {}.{}\nFOR EACH ROW\nBEGIN\n  SET @dbx_trigger_placeholder = 1;",
                    quote(&request.target.database),
                    quote(table)
                );
                Ok(mysql_template("TRIGGER", &request.target.database, &after))
            }
            Change::NewView => {
                let schema = request.target.schema.as_deref().filter(|schema| !schema.is_empty());
                let name =
                    schema.map_or("new_view".into(), |schema| format!("{}.{}", quote(schema), quote("new_view")));
                Ok(format!("CREATE VIEW {name} AS\nSELECT\n  *\nFROM table_name;\n"))
            }
            Change::NewSequence => {
                let name = match request.target.schema.filter(|schema| !schema.is_empty()) {
                    Some(schema) => format!("{}.new_sequence", quote(&schema)),
                    None => "new_sequence".into(),
                };
                Ok(format!(
                    "CREATE SEQUENCE {name}\n    INCREMENT BY 1\n    NO MINVALUE\n    NO MAXVALUE\n    START WITH 1\n    \
                     CACHE 1\n    NO CYCLE;"
                ))
            }
        }
    }

    /// The character sets a new database of the MySQL family can have.
    pub(crate) fn database_charsets(&self, target: Target) -> Result<Value, String> {
        let choices = self.run(move |state| async move { Ok(Choices::read(&state, &target).await) })?;
        let mut choices = serde_json::to_value(choices).map_err(|error| error.to_string())?;
        if choices["charsets"].as_array().is_none_or(Vec::is_empty) {
            let charset = |(name, collations): (&str, &str)| serde_json::json!({ "name": name, "collations": collations.split(' ').collect::<Vec<_>>() });
            choices["charsets"] = CHARSETS.into_iter().map(charset).collect();
        }
        Ok(choices)
    }

    pub(crate) fn trigger_state(&self, request: TriggerState) -> Result<String, String> {
        let TriggerState { trigger, enabled } = request;
        let database_type = self.database_type(&trigger.target.connection_id)?;
        let schema = trigger.target.schema.as_deref();
        trigger_statement(database_type, schema, trigger.table.as_deref(), &trigger.name, enabled)
    }

    /// How MySQL writes text in a database unless a table says otherwise.
    pub(crate) fn database_encoding(&self, target: Target) -> Result<DatabaseEncoding, String> {
        let sql = format!(
            "SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA \
             WHERE SCHEMA_NAME = {}",
            crate::accounts::literal(&target.database)
        );
        let rows = self.rows(target, sql)?;
        let row = rows.rows.first().ok_or("The database was not found.")?;
        let text = |at: usize| row.get(at).and_then(Value::as_str).unwrap_or_default().to_string();
        Ok(DatabaseEncoding { charset: text(0), collation: text(1) })
    }

    /// The statements that rename a database, or why it cannot be renamed now. They end
    /// the other sessions in it when there are any.
    pub(crate) fn rename_database(&self, request: DatabaseRename) -> Result<RenameStatement, String> {
        let config = self.connection(&request.target.connection_id)?;
        let database_type = Some(config.db_type);
        let name = request.target.database.clone();
        let database = maintenance_database(config.database.as_deref(), &name);
        let target = Target { database: database.clone(), schema: None, ..request.target };
        let state = self.rows(target, build_rename_database_preflight_sql(database_type, &name)?)?;
        let row = state.rows.first();
        let count = |index: usize| {
            let value = row.and_then(|row| row.get(index));
            value.and_then(|value| value.as_i64().or_else(|| value.as_str()?.parse().ok())).unwrap_or_default()
        };
        let owned = match row.and_then(|row| row.get(2)) {
            Some(Value::Bool(owned)) => *owned,
            Some(Value::String(owned)) => owned == "t" || owned == "true",
            _ => false,
        };
        if !owned {
            return Err(format!("Only the database owner can rename \"{name}\"."));
        }
        if count(1) > 0 {
            return Err(format!(
                "Database \"{name}\" has {} pending prepared transaction(s). Please COMMIT or ROLLBACK them first.",
                count(1)
            ));
        }
        let sql = build_rename_database_sql(database_type, &name, &request.new_name, count(0) > 0, None)?;
        Ok(RenameStatement { database, sql })
    }

    /// Close what is open to a database, which has to be before it can be renamed.
    pub(crate) fn close_database(&self, target: Target) -> Result<(), String> {
        self.run(move |state| async move {
            state.close_database_pool(&target.connection_id, Some(&target.database)).await.map(|_| ())
        })
    }

    pub(crate) fn extensions(&self, target: Target) -> Result<Extensions, String> {
        self.run(move |state| async move {
            let (id, database) = (&target.connection_id, &target.database);
            Ok(Extensions {
                available: schema::list_available_extensions_core(&state, id, database).await?,
                installed: schema::list_extensions_core(&state, id, database, None).await?,
            })
        })
    }
}

impl Session {
    /// An event trigger with the statements that would create it.
    pub(crate) fn event_trigger(&self, request: NamedRequest) -> Result<EventTriggerInfo, String> {
        let triggers = self.tree_event_triggers(request.target)?;
        let mut trigger = triggers
            .into_iter()
            .find(|trigger| trigger.name == request.name)
            .ok_or("The event trigger no longer exists or is not visible.")?;
        // Few servers have a function that writes them.
        if trigger.source.is_none() {
            trigger.source = Some(event_trigger_source(&trigger));
        }
        Ok(trigger)
    }
}

/// Follows `ddlSource` in EventTriggerDetailsDialog.vue.
fn event_trigger_source(trigger: &EventTriggerInfo) -> String {
    let name = crate::roles::quote(&trigger.name);
    let mut sql = format!("CREATE EVENT TRIGGER {name} ON {}", trigger.event);
    if let Some(tags) = trigger.tags.as_ref().filter(|tags| !tags.is_empty()) {
        let tags: Vec<String> = tags.iter().map(|tag| format!("'{}'", tag.replace('\'', "''"))).collect();
        sql += &format!("\n  WHEN TAG IN ({})", tags.join(", "));
    }
    if let Some(function) = &trigger.function {
        sql += &format!("\n  EXECUTE FUNCTION {function}");
    }
    sql.push(';');
    let state = match trigger.enabled.as_deref() {
        Some("D") => "DISABLE",
        Some("A") => "ENABLE ALWAYS",
        Some("R") => "ENABLE REPLICA",
        _ => return sql,
    };
    format!("{sql}\n\nALTER EVENT TRIGGER {name} {state};")
}

fn maintenance_database(configured: Option<&str>, renamed: &str) -> String {
    match configured {
        Some(database) if !database.is_empty() && database != renamed => database.into(),
        _ if renamed == "postgres" => "template1".into(),
        _ => "postgres".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_trigger_is_written_with_its_tags_and_state() {
        let mut trigger: EventTriggerInfo = serde_json::from_value(serde_json::json!({
            "name": "audit", "event": "ddl_command_end", "function": "public.audit()",
            "tags": ["DROP TABLE", "ALTER TABLE"], "enabled": "D"
        }))
        .unwrap();
        assert_eq!(
            event_trigger_source(&trigger),
            "CREATE EVENT TRIGGER \"audit\" ON ddl_command_end\n  WHEN TAG IN ('DROP TABLE', 'ALTER TABLE')\n  \
             EXECUTE FUNCTION public.audit();\n\nALTER EVENT TRIGGER \"audit\" DISABLE;"
        );
        (trigger.tags, trigger.enabled) = (None, Some("O".into()));
        assert!(event_trigger_source(&trigger).ends_with("ON ddl_command_end\n  EXECUTE FUNCTION public.audit();"));
    }

    #[test]
    fn a_routine_of_mysql_starts_from_a_script() {
        assert_eq!(
            mysql_template("PROCEDURE", "my`shop", "()\nBEGIN\n  SELECT 1;"),
            "DELIMITER $$\n\nCREATE PROCEDURE `my``shop`.`new_procedure`()\nBEGIN\n  SELECT 1;\nEND$$\n\nDELIMITER ;"
        );
    }

    #[test]
    fn a_trigger_is_turned_off_where_it_is() {
        let off = |database_type, table| trigger_statement(database_type, Some("s"), table, "t", false);
        assert_eq!(off(DatabaseType::SqlServer, Some("o")).unwrap(), "DISABLE TRIGGER [s].[t] ON [s].[o];");
        assert_eq!(off(DatabaseType::SqlServer, None).unwrap(), "DISABLE TRIGGER [s].[t] ON DATABASE;");
        assert_eq!(off(DatabaseType::Postgres, Some("o")).unwrap(), "ALTER TABLE \"s\".\"o\" DISABLE TRIGGER \"t\";");
        assert_eq!(off(DatabaseType::Oracle, None).unwrap(), "ALTER TRIGGER \"s\".\"t\" DISABLE;");
        assert!(off(DatabaseType::Postgres, None).is_err() && off(DatabaseType::Mysql, Some("o")).is_err());
    }

    #[test]
    fn a_database_is_renamed_from_another() {
        assert_eq!(maintenance_database(Some("app"), "sales"), "app");
        assert_eq!(maintenance_database(Some("sales"), "sales"), "postgres");
        assert_eq!(maintenance_database(Some(""), "postgres"), "template1");
    }
}
