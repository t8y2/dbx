use std::{env, time::Duration};

use dbx_core::{
    db::redis_driver::{classify_command, RedisCommandSafety},
    mcp_access::McpAccessLevel,
    models::connection::{ConnectionConfig, DatabaseType},
    production_safety::is_production_redis_database,
    redis_ops::is_redis_cli_write,
};
use dbx_mcp::{DbxBackend, McpScope};
use serde_json::{json, Value};

use crate::{open_backend, CliError};

const HELP: &str =
    "Usage: dbx redis <connection> [--db index] [--format json|text] [--allow-writes] <command> [args...]
Use --json as shorthand for --format json. The default format is text.
Options must precede the command. All following arguments are Redis data.
DB defaults to the session scope, then the saved database, then 0. Use --db, not SELECT.
Read-only by default. Only SET, HSET, INCR, DECR, LPUSH, RPUSH, SADD and ZADD can opt in;
DBX permissions, read-only and production protections still apply. No dangerous commands.
Replies use DBX Redis display values, not raw bytes (e.g. backslashes are escaped).
Previews include up to 100 items and 2048 bytes of string data across nested values.
Examples:
  dbx redis cache --db 1 --json SCAN 0 MATCH 'cart:*' COUNT 20
  dbx redis cache --db 1 TYPE cart:42
  dbx redis cache --db 1 TTL cart:42
  dbx redis cache --db 1 --format json LRANGE cart:42 0 9
";

struct Request<'a> {
    connection: &'a str,
    db: Option<u32>,
    json: bool,
    allow_writes: bool,
    command: &'a str,
    args: &'a [String],
}

fn db_index(value: &str) -> Result<u32, CliError> {
    value.parse().map_err(|_| CliError::new("INVALID_DATABASE", "Redis database must be a non-negative integer."))
}

fn parse(argv: &[String]) -> Result<Request<'_>, (CliError, bool)> {
    let mut args = argv.iter();
    let connection = args.next().filter(|name| !name.is_empty() && !name.starts_with('-')).ok_or_else(|| {
        (CliError::new("INVALID_ARGUMENT", "Specify a Redis connection. See dbx redis --help."), false)
    })?;
    let mut db = None;
    let mut json = false;
    let mut allow_writes = false;
    // Never consume a key or value named --allow-writes as authorization.
    let command = loop {
        match args.next().map(String::as_str) {
            // Defer validation so a following format option also governs DB errors.
            Some("--db") if db.is_none() => db = Some(args.next().map(String::as_str).unwrap_or_default()),
            Some("--json") => json = true,
            Some("--format") => match args.next().map(String::as_str) {
                Some("json") => json = true,
                Some("text") => json = false,
                _ => return Err((CliError::new("INVALID_OPTION", "Redis --format must be json or text."), json)),
            },
            Some("--allow-writes") => allow_writes = true,
            Some(name) if name.starts_with('-') => {
                return Err((
                    CliError::new("INVALID_OPTION", "Unsupported or duplicate Redis option. See dbx redis --help."),
                    json,
                ));
            }
            Some(name) if !name.is_empty() => break name,
            _ => {
                return Err((
                    CliError::new("INVALID_ARGUMENT", "Specify one Redis command. See dbx redis --help."),
                    json,
                ))
            }
        }
    };
    let db = db.map(db_index).transpose().map_err(|error| (error, json))?;
    Ok(Request { connection, db, json, allow_writes, command, args: args.as_slice() })
}

pub(super) async fn run(argv: &[String]) -> Result<String, (CliError, bool)> {
    if matches!(argv, [help] | [_, help] if help == "--help" || help == "-h") {
        return Ok(HELP.into());
    }
    let request = parse(argv)?;
    let backend = open_backend().await.map_err(|_| (store_error(), request.json))?;
    execute(backend.as_ref(), &request, &McpScope::from_env()).await.map_err(|error| (error, request.json))
}

fn store_error() -> CliError {
    CliError::new("CONNECTION_STORE_ERROR", "Cannot load DBX connections. Check dbx doctor.")
}

fn policy_error(_: String) -> CliError {
    CliError::new("CONNECTION_STORE_ERROR", "Cannot load DBX permissions or connection groups.")
}

fn command_error(error: String) -> CliError {
    // Both driver details and Web error envelopes can contain keys, arguments or credentials.
    // Only use known error tags to select a fixed message; never echo the source text.
    let web = error
        .strip_prefix("API request ")
        .and_then(|error| error.split_once(" failed: 500 Internal Server Error "))
        .filter(|(path, _)| matches!(*path, "/api/connection/connect" | "/api/redis/execute-command"))
        .and_then(|(_, body)| serde_json::from_str::<Value>(body).ok());
    let message = web.as_ref().and_then(|body| body.get("detail")).and_then(Value::as_str).unwrap_or(&error);
    let cause = message.strip_prefix("Redis connection failed: ").unwrap_or(message);
    let tag = cause.split_once(':').map_or(cause, |(tag, _)| tag);
    let hint = match tag.trim_matches('"') {
        "WRONGTYPE" => "WRONGTYPE: check the key type with TYPE before reading it.",
        "NOPERM" | "NoPerm" => "NOPERM: check Redis ACL permissions for this command and key.",
        "NOAUTH" | "WRONGPASS" => "Redis authentication failed. Check the saved credentials.",
        "CROSSSLOT" | "CrossSlot" => "CROSSSLOT: the keys must be in the same Redis cluster slot.",
        _ if message.starts_with("Redis connection failed:") => {
            "Redis connection failed. Check connectivity and credentials."
        }
        _ => "Redis command failed. Check the database, key type, arguments and permissions.",
    };
    CliError::new("REDIS_COMMAND_ERROR", hint)
}

fn database(connection: &ConnectionConfig, scope: &McpScope, requested: Option<u32>) -> Result<u32, CliError> {
    if let Some(scoped) = scope.database.as_deref() {
        let index = db_index(scoped)?;
        if requested.is_some_and(|db| db != index) {
            return Err(CliError::new("DATABASE_OUT_OF_SCOPE", "Redis database is outside the session scope."));
        }
        return Ok(index);
    }
    if let Some(db) = requested {
        return Ok(db);
    }
    Ok(connection.effective_database().map(str::trim).and_then(|value| value.parse().ok()).unwrap_or_default())
}

fn command_level(name: &str, allow_writes: bool) -> Result<McpAccessLevel, CliError> {
    // Do not forward blocking or server-wide diagnostics, cross-DB writes like COPY,
    // or commands needing interactive confirmation. A SQL approval isn't Redis consent.
    match (name, classify_command(name)) {
        ("SELECT", _) => Err(CliError::new("REDIS_DATABASE_SELECTION_REQUIRED", "Use --db instead of SELECT.")),
        ("WAIT" | "WAITAOF" | "XREAD" | "INFO" | "ROLE" | "PUBSUB", _) => Err(blocked()),
        (_, RedisCommandSafety::Allowed) => Ok(McpAccessLevel::Read),
        (name, RedisCommandSafety::Write) if is_redis_cli_write(name) => {
            if !allow_writes {
                return Err(CliError::new(
                    "REDIS_COMMAND_BLOCKED",
                    "Redis writes require explicit --allow-writes before the command.",
                ));
            }
            if env::var_os("DBX_MCP_CONFIRMED_WRITE_SQL").is_some() {
                return Err(blocked());
            }
            Ok(McpAccessLevel::Write)
        }
        _ => Err(blocked()),
    }
}

fn blocked() -> CliError {
    CliError::new("REDIS_COMMAND_BLOCKED", "Redis command is not permitted. See dbx redis --help.")
}

// DbxBackend accepts console text. Quote each argument separately for parse_command_argv,
// including empty values, whitespace, literal escape sequences and trailing semicolons.
fn console_command(name: &str, args: &[String]) -> String {
    let mut command = name.to_string();
    for arg in args {
        command.push_str(" \"");
        command.push_str(&arg.replace('\\', "\\\\").replace('"', "\\\""));
        command.push('"');
    }
    command
}

async fn execute(backend: &dyn DbxBackend, request: &Request<'_>, scope: &McpScope) -> Result<String, CliError> {
    let name = request.command.to_ascii_uppercase();
    let required = command_level(&name, request.allow_writes)?;
    let connections = backend.load_connections().await.map_err(|_| store_error())?;
    let mut matches = connections.iter().filter(|c| c.name.eq_ignore_ascii_case(request.connection));
    let connection =
        matches.next().ok_or_else(|| CliError::new("CONNECTION_NOT_FOUND", "DBX connection not found."))?;
    if matches.next().is_some() {
        return Err(CliError::new("AMBIGUOUS_CONNECTION", "Redis requires a unique connection name."));
    }
    if connection.db_type != DatabaseType::Redis {
        return Err(CliError::new("INVALID_CONNECTION_TYPE", "Select a Redis connection."));
    }
    let db = database(connection, scope, request.db)?;
    // The backend maps legacy policies to v2 losslessly. Projecting v2 back to
    // v1 would deny native dbIndex rules before Redis can resolve both aliases.
    let access = backend.load_mcp_access_policy().await.map_err(policy_error)?;
    let layout = backend.load_connection_group_layout().await.map_err(policy_error)?;
    let path = layout.connections.get(&connection.id);
    let groups = path.map(|p| p.ids.as_slice()).unwrap_or_default();
    if scope.schema.is_some()
        || !scope.allows_connection(&layout, connection)
        || access.resolve(groups, &connection.id, None).level < McpAccessLevel::Read
        || access
            .allowed_tool_names
            .as_ref()
            .is_some_and(|names| !names.iter().any(|name| name == "dbx_execute_redis_command"))
    {
        return Err(blocked());
    }
    let resolved = access.resolve_redis_database(groups, &connection.id, db);
    if !resolved.visible {
        return Err(CliError::new("DATABASE_OUT_OF_SCOPE", "Redis database is outside the connection scope."));
    }
    if resolved.level < required {
        return Err(blocked());
    }
    if required == McpAccessLevel::Write {
        if connection.read_only {
            return Err(CliError::new("REDIS_COMMAND_BLOCKED", "Connection or execution policy is read-only."));
        }
        if is_production_redis_database(connection, db) {
            return Err(CliError::new("PRODUCTION_WRITE_BLOCKED", "Cannot write to a production Redis database."));
        }
    }
    let command = console_command(&name, request.args);
    let timeout = Duration::from_secs(access.query_timeout_secs.unwrap_or(10).clamp(1, 10));
    let result = tokio::time::timeout(timeout, backend.execute_redis_command(connection, db, &command, false))
        .await
        .map_err(|_| CliError::new("REDIS_TIMEOUT", "Redis timed out. Verify any write before retrying."))?
        .map_err(command_error)?;
    Ok(format_reply(&name, db, result.value, request.json))
}

// Budget the whole tree, not every cell independently. Redis values may themselves
// be parsed JSON objects. Drop oversized field names rather than aliasing two keys.
struct Budget {
    items: usize,
    bytes: usize,
    truncated: bool,
}

impl Budget {
    // False means the parent must omit this item, not invent an empty string.
    fn bound(&mut self, value: &mut Value) -> bool {
        match value {
            Value::String(s) => {
                let end = s.floor_char_boundary(self.bytes.min(s.len()));
                self.truncated |= end < s.len();
                if end == 0 && !s.is_empty() {
                    return false;
                }
                s.truncate(end);
                self.bytes -= end;
            }
            Value::Array(values) => {
                let mut count = 0;
                for element in values.iter_mut() {
                    if self.items == 0 || self.truncated {
                        break;
                    }
                    self.items -= 1;
                    if !self.bound(element) {
                        break;
                    }
                    count += 1;
                }
                self.truncated |= count < values.len();
                values.truncate(count);
            }
            Value::Object(fields) => fields.retain(|key, entry| {
                if self.items == 0 || self.truncated || key.len() > self.bytes {
                    self.truncated = true;
                    return false;
                }
                self.items -= 1;
                self.bytes -= key.len();
                self.bound(entry)
            }),
            _ => {}
        }
        true
    }
}

fn format_reply(name: &str, db: u32, mut value: Value, json_output: bool) -> String {
    let mut budget = Budget { items: 100, bytes: 2048, truncated: false };
    budget.bound(&mut value);
    if json_output {
        let output = json!({"command": name, "db": db, "value": value, "truncated": budget.truncated});
        format!("{output}\n")
    } else {
        let marker = if budget.truncated { " [truncated]" } else { "" };
        format!("{name} (db {db}){marker}\n{value}\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dbx_core::db::redis_driver::parse_command_argv_strings;

    #[test]
    fn arguments_round_trip_without_becoming_options_or_commands() {
        let argv = [
            "cache",
            "--db",
            "2",
            "--format",
            "json",
            "SET",
            "a b",
            "",
            "--allow-writes",
            "--db",
            "-1",
            "\"'\\x41\n雪;",
        ]
        .map(String::from);
        let request = parse(&argv).unwrap();
        assert!(request.json && !request.allow_writes);
        assert_eq!(request.db, Some(2));
        let command = console_command(request.command, request.args);
        assert_eq!(parse_command_argv_strings(&command).unwrap(), &argv[5..]);
        assert!(command_level(request.command, request.allow_writes).is_err());
    }

    #[test]
    fn saved_redis_database_uses_the_same_default_as_mcp() {
        let mut connection: ConnectionConfig = serde_json::from_value(json!({
            "id": "redis", "name": "redis", "db_type": "redis", "host": "localhost",
            "port": 6379, "username": "", "password": "", "database": "legacy placeholder"
        }))
        .unwrap();
        assert_eq!(database(&connection, &McpScope::default(), None).unwrap(), 0);
        connection.database = Some(" 02 ".into());
        assert_eq!(database(&connection, &McpScope::default(), None).unwrap(), 2);
        assert_eq!(database(&connection, &McpScope::default(), Some(4)).unwrap(), 4);
    }

    #[test]
    fn only_options_before_the_command_select_the_error_format() {
        for (format, json) in [("text", false), ("json", true)] {
            let argv = ["cache", "--db", "-1", "--format", format, "ECHO", "--json"].map(String::from);
            let (error, is_json) = parse(&argv).err().unwrap();
            assert_eq!(error.code, "INVALID_DATABASE");
            assert_eq!(is_json, json);
        }
    }

    #[test]
    fn opt_in_never_authorizes_cross_database_dangerous_or_blocking_commands() {
        for name in ["COPY", "MOVE", "SELECT", "KEYS", "EVAL", "DEL", "FLUSHALL", "WAIT", "XREAD", "AUTH", "NEW.CMD"] {
            assert!(command_level(name, true).is_err(), "{name}");
        }
        assert_eq!(command_level("GET", false).unwrap(), McpAccessLevel::Read);
    }

    #[test]
    fn backend_diagnostics_only_expose_fixed_hints() {
        for (tag, expected) in [
            ("\"WRONGTYPE\"", "WRONGTYPE"),
            ("NoPerm", "NOPERM"),
            ("CrossSlot", "CROSSSLOT"),
            ("\"NOAUTH\"", "authentication"),
            ("Redis connection failed", "connectivity"),
            ("unknown", "Redis command failed"),
        ] {
            let detail = format!("{tag}: private-value");
            let body = json!({"detail": detail});
            for error in
                [detail, format!("API request /api/redis/execute-command failed: 500 Internal Server Error {body}")]
            {
                let result = command_error(error);
                assert_eq!(result.code, "REDIS_COMMAND_ERROR");
                assert!(result.message.contains(expected));
                assert!(!result.message.contains("private-value"));
            }
        }
    }

    #[test]
    fn backend_diagnostics_cover_the_initial_web_redis_connection() {
        use dbx_core::backend_error::BackendError;

        for (detail, expected) in [
            (
                r#"Redis connection failed: "WRONGPASS": private-value"#,
                "Redis authentication failed. Check the saved credentials.",
            ),
            (
                "Redis connection failed: Connection refused at private-address",
                "Redis connection failed. Check connectivity and credentials.",
            ),
        ] {
            let envelope = serde_json::to_string(&BackendError::from_legacy_string(detail)).unwrap();
            let error = format!("API request /api/connection/connect failed: 500 Internal Server Error {envelope}");
            let result = command_error(error);
            assert_eq!(result.code, "REDIS_COMMAND_ERROR");
            assert_eq!(result.message, expected);
        }
    }

    #[test]
    fn previews_preserve_types_and_bound_the_entire_tree() {
        let reply = |value| serde_json::from_str::<Value>(&format_reply("GET", 1, value, true)).unwrap();
        let small = json!([null, 42, true, {"a": "雪"}]);
        assert_eq!(reply(small.clone()), json!({"db":1,"command":"GET","truncated":false,"value":small}));
        let large = reply(json!(["7", vec![123; 300]]));
        assert_eq!(large["value"][0], "7");
        assert_eq!(large["value"][1].as_array().unwrap().len(), 98);
        assert_eq!(large["truncated"], true);
        let huge = reply(json!({"a": ["雪".repeat(1000), "not a fabricated empty string"]}));
        assert_eq!(huge["value"]["a"], json!(["雪".repeat(682)]));
        assert_eq!(huge["truncated"], true);
        let prefix = "a".repeat(2047);
        let partial = reply(json!([prefix, "", "雪"]));
        assert_eq!(partial["value"], json!([prefix, ""]));
        assert_eq!(partial["truncated"], true);
        let object = reply(json!({"a": "a".repeat(2045), "b": "雪"}));
        assert!(object["value"].get("b").is_none());
        assert_eq!(object["truncated"], true);
        assert!(format_reply("GET", 0, json!("a".repeat(2049)), false).contains("[truncated]"));
    }
}
