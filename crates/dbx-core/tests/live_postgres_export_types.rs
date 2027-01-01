//! A PostgreSQL export must restore tables whose columns use a domain or a composite type.
//!
//! Run against a disposable/local endpoint:
//!   DBX_LIVE_POSTGRES_EXPORT_HOST=127.0.0.1 \
//!   DBX_LIVE_POSTGRES_EXPORT_PORT=5432 \
//!   DBX_LIVE_POSTGRES_EXPORT_USER=... \
//!   DBX_LIVE_POSTGRES_EXPORT_PASSWORD=... \
//!   cargo test -p dbx-core --no-default-features --features sqlite-bundled,duckdb-sidecar \
//!     --test live_postgres_export_types -- --include-ignored

use dbx_core::connection::AppState;
use dbx_core::database_export::{export_database_sql_core, DatabaseExportRequest};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_sql_statement;
use dbx_core::sql::SqlFileRequest;
use std::sync::Arc;

fn live_postgres_config(id: &str, database: &str) -> ConnectionConfig {
    let host = std::env::var("DBX_LIVE_POSTGRES_EXPORT_HOST").expect("DBX_LIVE_POSTGRES_EXPORT_HOST");
    let port =
        std::env::var("DBX_LIVE_POSTGRES_EXPORT_PORT").ok().and_then(|value| value.parse::<u16>().ok()).unwrap_or(5432);
    let username = std::env::var("DBX_LIVE_POSTGRES_EXPORT_USER").expect("DBX_LIVE_POSTGRES_EXPORT_USER");
    let password = std::env::var("DBX_LIVE_POSTGRES_EXPORT_PASSWORD").unwrap_or_default();

    serde_json::from_value(serde_json::json!({
        "id": id,
        "name": id,
        "db_type": DatabaseType::Postgres,
        "host": host,
        "port": port,
        "username": username,
        "password": password,
        "database": database,
        "ssl": false,
        "connect_timeout_secs": 10,
        "query_timeout_secs": 30,
        "idle_timeout_secs": 60,
        "keepalive_interval_secs": 0
    }))
    .expect("live PostgreSQL export config should deserialize")
}

const FIXTURE: &[&str] = &[
    "CREATE TYPE public.mood AS ENUM ('sad', 'ok')",
    "CREATE SEQUENCE public.ticket_seq START 100",
    // `place` is older than the domain it ends up using.
    "CREATE TYPE public.place AS (street varchar(40), \"zip code\" text COLLATE \"C\")",
    "CREATE DOMAIN public.floor AS integer DEFAULT 1 CHECK (VALUE > -10) CONSTRAINT low CHECK (VALUE < 200)",
    "ALTER TYPE public.place ADD ATTRIBUTE level public.floor",
    "CREATE DOMAIN public.ticket AS bigint DEFAULT nextval('public.ticket_seq') \
     CONSTRAINT ticket_not_null CHECK (VALUE > 0) NOT NULL",
    "CREATE DOMAIN public.feelings AS public.mood[]",
    "CREATE TYPE public.\"Visit\" AS (at public.place, moods public.feelings, stops public.place[])",
    "CREATE TABLE public.visits (id public.ticket PRIMARY KEY, visit public.\"Visit\", places public.place[], level public.floor)",
    "INSERT INTO public.visits (visit, places, level) VALUES \
     (ROW(ROW('a \"b\", c', '0042', 3), '{sad,ok}', ARRAY[ROW('x', NULL, 7)::public.place]), \
      ARRAY[ROW('it''s (1)', '', NULL)::public.place, NULL], 9), (NULL, '{}', DEFAULT)",
    "ALTER DOMAIN public.floor ADD CONSTRAINT not_nine CHECK (VALUE <> 9) NOT VALID",
    "ALTER DOMAIN public.floor ADD CONSTRAINT not_seven CHECK (VALUE <> 7) NOT VALID",
    "CREATE FUNCTION public.is_even(n integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT n % 2 = 0'",
    "CREATE DOMAIN public.even AS integer DEFAULT 4 CHECK (public.is_even(VALUE))",
    // Takes another domain, and its body names a table that the script creates later.
    "CREATE FUNCTION public.fits(n integer, step public.even) RETURNS boolean LANGUAGE plpgsql STABLE AS \
     $$ BEGIN IF n > 100 THEN RETURN EXISTS (SELECT FROM public.visits); END IF; RETURN n % step = 0; END $$",
    "CREATE DOMAIN public.fourth AS integer CHECK (public.fits(VALUE, 4))",
    "CREATE TABLE public.numbers (e public.even, f public.fourth[])",
    "INSERT INTO public.numbers VALUES (2, '{4,8}'), (DEFAULT, NULL)",
    // Needs a table, which the script creates later. No table uses it, so the restore goes on.
    "CREATE TYPE public.visit_pair AS (first public.visits, second public.visits)",
];

const CATALOG: &[&str] = &[
    "SELECT id::text, visit::text, places::text, level::text FROM public.visits ORDER BY id",
    "SELECT a.attrelid::regclass::text, a.attname::text, format_type(a.atttypid, a.atttypmod), a.attcollation::regcollation::text \
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid \
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('c', 'r') AND c.relname <> 'visit_pair' AND a.attnum > 0 \
     ORDER BY a.attrelid::regclass::text, a.attnum",
    "SELECT t.typname::text, format_type(t.typbasetype, t.typtypmod), t.typdefault, t.typnotnull::text \
     FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace AND t.typtype = 'd' ORDER BY t.typname",
    "SELECT conname::text, contypid::regtype::text, pg_get_constraintdef(oid) FROM pg_constraint \
     WHERE contypid <> 0 AND contype = 'c' ORDER BY conname",
];

/// `app` comes first, and needs something of every later schema.
const SCHEMAS_FIXTURE: &[&str] = &[
    "CREATE SCHEMA app",
    "CREATE SCHEMA lib",
    "CREATE SCHEMA types",
    "CREATE TYPE types.size AS ENUM ('s', 'm')",
    "CREATE SEQUENCE types.\"Code\" START 50",
    "SELECT nextval('types.\"Code\"')",
    "CREATE FUNCTION lib.is_code(n bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT n >= 50'",
    "CREATE DOMAIN types.code AS bigint DEFAULT nextval('types.\"Code\"') CHECK (lib.is_code(VALUE))",
    "CREATE TYPE app.label AS (code types.code, size types.size)",
    "CREATE TABLE app.items (id types.code, label app.label)",
    "CREATE TABLE types.items (id types.code)",
    "INSERT INTO app.items (label) VALUES (ROW(60, 's')), (NULL)",
    "INSERT INTO types.items VALUES (70)",
    // Breaks a row of the last schema.
    "ALTER DOMAIN types.code ADD CONSTRAINT not_seventy CHECK (VALUE <> 70) NOT VALID",
];

const SCHEMAS_CATALOG: &[&str] = &[
    "SELECT id::text, label::text FROM app.items UNION ALL SELECT id::text, NULL FROM types.items ORDER BY id",
    "SELECT last_value::text, is_called::text FROM types.\"Code\"",
    "SELECT conname::text, contypid::regtype::text, pg_get_constraintdef(oid) FROM pg_constraint \
     WHERE contypid <> 0 AND contype = 'c' ORDER BY conname",
];

#[tokio::test]
#[ignore = "requires a live PostgreSQL endpoint"]
async fn live_postgres_export_restores_domains_and_composite_types() {
    round_trip(FIXTURE, CATALOG, "public", true, 12).await;
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL endpoint"]
async fn live_postgres_export_restores_types_without_other_objects() {
    round_trip(FIXTURE, CATALOG, "public", false, 13).await;
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL endpoint"]
async fn live_postgres_export_restores_types_that_use_a_later_schema() {
    round_trip(SCHEMAS_FIXTURE, SCHEMAS_CATALOG, "", true, 5).await;
    round_trip(SCHEMAS_FIXTURE, SCHEMAS_CATALOG, "", false, 5).await;
}

/// Exports `schema`, or all schemas if it is empty, into a script with `guarded` blocks for types and what they need.
async fn round_trip(fixture: &[&str], catalog: &[&str], schema: &str, include_objects: bool, guarded: usize) {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let source = format!("dbx_eval_types_src_{}", &suffix[..10]);
    let target = format!("dbx_eval_types_dst_{}", &suffix[..10]);
    let dir = std::env::temp_dir().join(format!("dbx-types-export-{suffix}"));
    std::fs::create_dir_all(&dir).unwrap();
    let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
    let state = Arc::new(AppState::new(storage));
    // Each connection is named after its database.
    for database in ["postgres", &source, &target] {
        state.configs.write().await.insert(database.to_string(), live_postgres_config(database, database));
    }
    let state = &state;
    let run = |database: &str, sql: &str| {
        let (database, sql) = (database.to_string(), sql.to_string());
        async move {
            execute_sql_statement(state, &database, &database, &sql, None, None)
                .await
                .map(|result| result.rows)
                .map_err(|error| format!("{sql}: {error}"))
        }
    };
    for database in [&source, &target] {
        run("postgres", &format!("CREATE DATABASE \"{database}\"")).await.unwrap();
    }

    let result = async {
        for sql in fixture {
            run(&source, sql).await?;
        }
        let mut before = Vec::new();
        for sql in catalog {
            before.push(run(&source, sql).await?);
        }
        let path = dir.join("backup.sql");
        let request: DatabaseExportRequest = serde_json::from_value(serde_json::json!({
            "exportId": format!("types-export-{suffix}"), "connectionId": source, "database": source,
            "schema": schema, "filePath": path, "includeStructure": true, "includeData": true,
            "includeObjects": include_objects, "failOnError": true, "batchSize": 1000
        }))
        .unwrap();
        export_database_sql_core(state, &request, |_| {}).await?;
        let request = SqlFileRequest {
            txn_session_id: None,
            execution_id: format!("types-restore-{suffix}"),
            connection_id: target.clone(),
            database: target.clone(),
            schema: Some("public".to_string()),
            file_path: path.display().to_string(),
            encoding: Default::default(),
            continue_on_error: false,
            selected_tables: None,
            part_cooldown_ms: 0,
            skip_relational_constraints: false,
            failure_log_enabled: true,
            resolve_includes: false,
            mysql_disable_autocommit: false,
        };
        dbx_core::sql_file_import::execute_sql_file_path(
            state,
            &request,
            &path,
            tokio_util::sync::CancellationToken::new(),
            std::time::Instant::now(),
            |_| {},
        )
        .await?;

        // A database that has the types already keeps them.
        let script = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
        let types = script.split("DO $dbx$").skip(1).collect::<Vec<_>>();
        assert_eq!(types.len(), guarded, "{script}");
        if !schema.is_empty() {
            run(&target, "ALTER DOMAIN public.floor DROP CONSTRAINT not_seven").await?;
        }
        for block in types {
            let (body, _) = block.split_once("$dbx$;").unwrap();
            run(&target, &format!("DO $dbx${body}$dbx$;")).await?;
        }

        let mut after = Vec::new();
        for sql in catalog {
            after.push(run(&target, sql).await?);
        }
        assert_eq!(after, before);
        assert!(!after[0].is_empty());
        Ok::<_, String>(())
    }
    .await;
    for database in [&source, &target] {
        let _ = run("postgres", &format!("DROP DATABASE \"{database}\" WITH (FORCE)")).await;
    }
    let _ = std::fs::remove_dir_all(&dir);
    result.unwrap();
}
