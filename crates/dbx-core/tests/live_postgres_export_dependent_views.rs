use dbx_core::connection::AppState;
use dbx_core::database_export::{export_database_sql_core, DatabaseExportOutputCompression, DatabaseExportRequest};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_sql_statement;
use dbx_core::sql::SqlFileRequest;
use dbx_core::sql_file_import::{execute_sql_file_path, execute_sql_file_zip_package_paths};
use dbx_core::sql_file_zip_package::{extract_sql_file_zip_package, extracted_sql_zip_paths};
use dbx_core::storage::Storage;
use std::path::Path;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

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

fn export_request(export_id: String, connection_id: &str, database: &str, file_path: String) -> DatabaseExportRequest {
    DatabaseExportRequest {
        export_id,
        connection_id: connection_id.to_string(),
        database: database.to_string(),
        schema: "public".to_string(),
        file_path,
        selected_tables: Vec::new(),
        selected_objects: None,
        exact_object_selection: false,
        sql_options: None,
        object_output: None,
        excluded_tables: Vec::new(),
        include_structure: true,
        include_data: true,
        include_objects: true,
        include_create_database: false,
        drop_table_if_exists: true,
        omit_auto_increment: false,
        omit_database_qualifier: false,
        preserve_original_language: false,
        fail_on_error: true,
        prevent_overwrite: false,
        output_compression: Default::default(),
        insert_dialect: Default::default(),
        insert_mode: Default::default(),
        snapshot_session_id: None,
        batch_size: 1000,
        split_max_mb: None,
        row_limit_per_table: None,
        row_limit_sort_column: None,
        row_limit_sort_descending: false,
    }
}

struct Fixture {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    source: String,
    target: String,
}

impl Fixture {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new(Storage::open(&dir.path().join("storage.db")).await.unwrap()));
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let fixture = Self {
            dir,
            state,
            source: format!("dbx_pgclean_src_{}", &suffix[..12]),
            target: format!("dbx_pgclean_dst_{}", &suffix[..12]),
        };
        for (id, database) in [("admin", "postgres"), ("source", &fixture.source), ("target", &fixture.target)] {
            fixture.state.configs.write().await.insert(id.to_string(), live_postgres_config(id, database));
            if id != "admin" {
                Box::pin(execute_sql_statement(
                    &fixture.state,
                    "admin",
                    "postgres",
                    &format!("CREATE DATABASE {database}"),
                    None,
                    None,
                ))
                .await
                .unwrap();
            }
        }
        fixture
    }

    async fn run(&self, id: &str, sql: &str) -> Vec<Vec<serde_json::Value>> {
        let database = if id == "source" { &self.source } else { &self.target };
        Box::pin(execute_sql_statement(&self.state, id, database, sql, None, None))
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"))
            .rows
    }

    async fn setup(&self, id: &str, statements: &[&str]) {
        for sql in statements {
            self.run(id, sql).await;
        }
    }

    async fn restore(&self, update_request: impl FnOnce(&mut DatabaseExportRequest)) -> (String, Result<(), String>) {
        let path = self.dir.path().join("restore.sql");
        let mut request =
            export_request(uuid::Uuid::new_v4().to_string(), "source", &self.source, path.display().to_string());
        update_request(&mut request);
        Box::pin(export_database_sql_core(&self.state, &request, |_| {})).await.unwrap();
        let sql = std::fs::read_to_string(&path).unwrap();
        let result = Box::pin(execute_sql_file_path(
            &self.state,
            &self.import_request(&path),
            &path,
            CancellationToken::new(),
            std::time::Instant::now(),
            |_| {},
        ))
        .await;
        (sql, result)
    }

    fn import_request(&self, path: &Path) -> SqlFileRequest {
        SqlFileRequest {
            txn_session_id: None,
            execution_id: uuid::Uuid::new_v4().to_string(),
            connection_id: "target".to_string(),
            database: self.target.clone(),
            schema: None,
            file_path: path.display().to_string(),
            continue_on_error: false,
            selected_tables: None,
            part_cooldown_ms: 0,
            skip_relational_constraints: false,
            mysql_disable_autocommit: false,
            failure_log_enabled: true,
            resolve_includes: false,
            encoding: Default::default(),
        }
    }

    async fn cleanup(&self) {
        for database in [&self.source, &self.target] {
            Box::pin(execute_sql_statement(
                &self.state,
                "admin",
                "postgres",
                &format!("DROP DATABASE {database} WITH (FORCE)"),
                None,
                None,
            ))
            .await
            .unwrap();
        }
    }
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL account with CREATE DATABASE privilege"]
async fn restores_circular_foreign_keys_and_views_across_schemas() {
    let fixture = Fixture::new().await;
    let tables = [
        "CREATE SCHEMA reporting",
        "CREATE TABLE public.items (id int PRIMARY KEY, detail_id int)",
        "CREATE TABLE reporting.details (id int PRIMARY KEY, item_id int REFERENCES public.items(id))",
        "ALTER TABLE public.items ADD FOREIGN KEY (detail_id) REFERENCES reporting.details(id)",
    ];
    fixture.setup("source", &tables).await;
    fixture.setup("target", &tables).await;
    fixture
        .setup(
            "source",
            &[
                "INSERT INTO public.items VALUES (1, NULL)",
                "INSERT INTO reporting.details VALUES (2, 1)",
                "UPDATE public.items SET detail_id = 2",
                "CREATE VIEW public.item_view AS SELECT id FROM public.items",
                "CREATE MATERIALIZED VIEW reporting.item_copy AS SELECT id FROM public.item_view",
                "CREATE VIEW public.item_top AS SELECT id FROM reporting.item_copy",
            ],
        )
        .await;
    fixture
        .setup(
            "target",
            &[
                "CREATE VIEW public.item_view AS SELECT id, detail_id FROM public.items",
                "CREATE MATERIALIZED VIEW reporting.item_copy AS SELECT id, detail_id FROM public.item_view",
                "CREATE VIEW public.item_top AS SELECT id, detail_id FROM reporting.item_copy",
            ],
        )
        .await;

    let (sql, result) = fixture.restore(|request| request.schema.clear()).await;
    let rows = fixture.run("target", "SELECT (SELECT id FROM public.item_top), (SELECT detail_id FROM public.items), (SELECT item_id FROM reporting.details), (SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND conrelid IN ('public.items'::regclass, 'reporting.details'::regclass))").await;
    fixture.cleanup().await;
    result.unwrap_or_else(|error| panic!("{error}:\n{sql}"));
    assert_eq!(sql.matches("DROP TABLE IF EXISTS").count(), 1, "{sql}");
    assert!(!sql.contains(" CASCADE"), "{sql}");
    assert_eq!(
        rows,
        vec![vec![serde_json::json!(1), serde_json::json!(2), serde_json::json!(1), serde_json::json!(2)]]
    );
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL account with CREATE DATABASE privilege"]
async fn restores_views_whose_target_dependencies_differ_from_the_source() {
    let fixture = Fixture::new().await;
    for id in ["source", "target"] {
        fixture.setup(id, &["CREATE TABLE public.items (id int PRIMARY KEY)"]).await;
    }
    fixture
        .setup(
            "source",
            &[
                "INSERT INTO public.items VALUES (2)",
                "CREATE VIEW public.item_view AS SELECT 2 AS id",
                "CREATE VIEW public.item_top AS SELECT 3 AS id",
                "CREATE VIEW public.independent AS SELECT 4 AS id",
            ],
        )
        .await;
    fixture
        .setup(
            "target",
            &[
                "INSERT INTO public.items VALUES (42)",
                "CREATE VIEW public.item_view AS SELECT id FROM public.items",
                "CREATE VIEW public.item_top AS SELECT id FROM public.item_view",
                "CREATE VIEW public.independent AS SELECT 1 AS id",
                "CREATE VIEW public.target_only AS SELECT id FROM public.independent",
            ],
        )
        .await;

    let (sql, result) = fixture.restore(|_| {}).await;
    let rows = fixture.run("target", "SELECT (SELECT id FROM public.items), (SELECT id FROM public.item_view), (SELECT id FROM public.item_top), (SELECT id FROM public.target_only)").await;
    fixture.cleanup().await;
    result.unwrap_or_else(|error| panic!("{error}:\n{sql}"));
    assert_eq!(
        rows,
        vec![vec![serde_json::json!(2), serde_json::json!(2), serde_json::json!(3), serde_json::json!(4)]]
    );
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL account with CREATE DATABASE privilege"]
async fn target_only_dependency_rolls_back_the_entire_cleanup() {
    let fixture = Fixture::new().await;
    for id in ["source", "target"] {
        fixture
            .setup(
                id,
                &[
                    "CREATE TABLE public.items (id int PRIMARY KEY)",
                    "CREATE VIEW public.item_view AS SELECT id FROM public.items",
                    "CREATE MATERIALIZED VIEW public.item_copy AS SELECT id FROM public.items",
                ],
            )
            .await;
    }
    fixture
        .setup(
            "target",
            &[
                "CREATE SCHEMA reporting",
                "CREATE VIEW reporting.target_only AS SELECT id FROM public.item_copy",
                "INSERT INTO public.items VALUES (42)",
            ],
        )
        .await;
    let (sql, result) = fixture.restore(|_| {}).await;
    let rows = fixture.run("target", "SELECT (SELECT id FROM public.items), to_regclass('public.item_view') IS NOT NULL, to_regclass('public.item_copy') IS NOT NULL, to_regclass('reporting.target_only') IS NOT NULL").await;
    fixture.cleanup().await;
    assert!(result.is_err(), "{sql}");
    assert_eq!(
        rows,
        vec![vec![serde_json::json!(42), serde_json::json!(true), serde_json::json!(true), serde_json::json!(true)]]
    );
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL account with CREATE DATABASE privilege"]
async fn excluded_view_blocks_table_drop_and_preserves_existing_objects() {
    for include_objects in [false, true] {
        let fixture = Fixture::new().await;
        for id in ["source", "target"] {
            fixture
                .setup(
                    id,
                    &[
                        "CREATE TABLE public.items (id int PRIMARY KEY)",
                        "CREATE VIEW public.item_view AS SELECT id FROM public.items",
                        "CREATE VIEW public.excluded AS SELECT id FROM public.item_view",
                    ],
                )
                .await;
        }
        let (sql, result) = fixture
            .restore(|request| {
                request.include_objects = include_objects;
                request.excluded_tables = vec!["excluded".to_string()];
            })
            .await;
        let rows = fixture.run("target", "SELECT to_regclass('public.items') IS NOT NULL, to_regclass('public.item_view') IS NOT NULL, to_regclass('public.excluded') IS NOT NULL").await;
        fixture.cleanup().await;
        assert!(result.is_err(), "{sql}");
        assert!(!sql.contains("DROP VIEW IF EXISTS \"public\".\"excluded\""), "{sql}");
        assert_eq!(rows, vec![vec![serde_json::json!(true), serde_json::json!(true), serde_json::json!(true)]]);
    }
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL account with CREATE DATABASE privilege"]
async fn drop_option_off_never_drops_materialized_views() {
    let fixture = Fixture::new().await;
    for id in ["source", "target"] {
        fixture.setup(id, &["CREATE MATERIALIZED VIEW public.item_copy AS SELECT 1 AS id"]).await;
    }
    fixture.setup("target", &["CREATE VIEW public.target_only AS SELECT id FROM public.item_copy"]).await;
    let (sql, result) = fixture.restore(|request| request.drop_table_if_exists = false).await;
    let rows = fixture.run("target", "SELECT id FROM public.target_only").await;
    fixture.cleanup().await;
    assert!(result.is_err(), "{sql}");
    assert!(sql.contains("CREATE MATERIALIZED VIEW"), "{sql}");
    assert!(!sql.contains("DROP MATERIALIZED VIEW"), "{sql}");
    assert_eq!(rows, vec![vec![serde_json::json!(1)]]);
}

#[tokio::test]
#[ignore = "requires a live PostgreSQL account with CREATE DATABASE privilege"]
async fn table_split_zip_restores_cleanup_tables_and_views_in_order() {
    let fixture = Fixture::new().await;
    for id in ["source", "target"] {
        fixture
            .setup(
                id,
                &[
                    "CREATE TABLE public.parents (id int PRIMARY KEY)",
                    "CREATE TABLE public.children (id int PRIMARY KEY, parent_id int REFERENCES public.parents(id))",
                    "CREATE VIEW public.child_view AS SELECT id FROM public.children",
                ],
            )
            .await;
    }
    fixture
        .setup("source", &["INSERT INTO public.parents VALUES (1)", "INSERT INTO public.children VALUES (2, 1)"])
        .await;

    let path = fixture.dir.path().join("restore.zip");
    let mut request =
        export_request(uuid::Uuid::new_v4().to_string(), "source", &fixture.source, path.display().to_string());
    request.output_compression = DatabaseExportOutputCompression::ZipByTable;
    Box::pin(export_database_sql_core(&fixture.state, &request, |_| {})).await.unwrap();

    let destination = fixture.dir.path().join("sql-parts");
    let archive = extract_sql_file_zip_package(&path, &destination).unwrap();
    let paths = extracted_sql_zip_paths(&destination, &archive);
    let path_refs = paths.iter().map(|path| path.as_path()).collect::<Vec<_>>();
    let parts = paths.iter().map(|path| std::fs::read_to_string(path).unwrap()).collect::<Vec<_>>();
    let result = Box::pin(execute_sql_file_zip_package_paths(
        &fixture.state,
        &fixture.import_request(&path),
        &path_refs,
        CancellationToken::new(),
        std::time::Instant::now(),
        |_| {},
    ))
    .await;
    let rows = fixture.run("target", "SELECT id FROM public.child_view").await;
    fixture.cleanup().await;
    result.unwrap();
    assert_eq!(
        archive.part_names,
        ["000001-setup.sql", "000002-parents.sql", "000003-children.sql", "000004-postamble.sql",]
    );
    assert!(parts[0].contains("DROP TABLE IF EXISTS"));
    assert!(parts[1].contains("CREATE TABLE"));
    assert!(parts[2].contains("CREATE TABLE"));
    assert!(parts[3].contains("CREATE OR REPLACE VIEW"));
    assert_eq!(rows, vec![vec![serde_json::json!(2)]]);
}
