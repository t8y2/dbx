use std::time::Duration;

use dbx_core::data_grid_sql::{
    build_data_grid_copy_insert_statement, DataGridColumnInfo, DataGridCopyInsertMode,
    DataGridCopyInsertStatementOptions, DataGridTableMeta,
};
use dbx_core::database_export::{build_export_insert_statements, BuildExportInsertStatementsOptions};
use dbx_core::db::postgres;
use dbx_core::models::connection::DatabaseType;

fn grid_column(column: &dbx_core::types::ColumnInfo) -> DataGridColumnInfo {
    DataGridColumnInfo {
        name: column.name.clone(),
        data_type: column.data_type.clone(),
        is_nullable: column.is_nullable,
        is_primary_key: column.is_primary_key,
        column_default: column.column_default.clone(),
        extra: column.extra.clone(),
        collation: None,
    }
}

#[tokio::test]
#[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
async fn postgres_tsvector_generated_columns_are_readable_and_omitted_from_inserts() {
    let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
    let pool = postgres::connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
    let schema = format!("dbx_tsvector_{}", std::process::id());
    let schema_ident = format!("\"{}\"", schema.replace('"', "\"\""));
    let table = format!("{schema_ident}.articles");

    let _ = postgres::execute_query(&pool, &format!("DROP SCHEMA IF EXISTS {schema_ident} CASCADE")).await;
    postgres::execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");
    postgres::execute_query(
        &pool,
        &format!(
            "CREATE TABLE {table} (\
             id integer PRIMARY KEY,\
             title text NOT NULL,\
             body text NOT NULL,\
             search_vector tsvector GENERATED ALWAYS AS \
             (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(body, ''))) STORED\
             )"
        ),
    )
    .await
    .expect("create table");
    postgres::execute_query(&pool, &format!("INSERT INTO {table} (id, title, body) VALUES (1, 'Hello', 'World')"))
        .await
        .expect("insert row");

    let result =
        postgres::execute_query(&pool, &format!("SELECT id, title, body, search_vector FROM {table} ORDER BY id"))
            .await
            .expect("select row");
    assert_eq!(result.column_types, vec!["int4", "text", "text", "tsvector"]);
    assert_eq!(result.rows[0][3].as_str(), Some("'hello':1 'world':2"));

    let columns = postgres::get_columns(&pool, &schema, "articles").await.expect("get columns");
    let search_vector = columns.iter().find(|column| column.name == "search_vector").expect("search_vector column");
    assert_eq!(search_vector.column_default, None);
    assert!(search_vector.extra.as_deref().unwrap_or_default().contains("generated always as"));

    let table_meta = DataGridTableMeta {
        catalog: None,
        database: None,
        schema: Some(schema.clone()),
        table_name: "articles".to_string(),
        primary_keys: vec!["id".to_string()],
        columns: Some(columns.iter().map(grid_column).collect()),
    };
    let copy_insert = build_data_grid_copy_insert_statement(DataGridCopyInsertStatementOptions {
        database_type: Some(DatabaseType::Postgres),
        identifier_quote: None,
        compatibility_mode: None,
        table_meta: Some(table_meta),
        columns: result.columns.clone(),
        column_types: None,
        source_columns: None,
        rows: result.rows.clone(),
        primary_key_mode: dbx_core::data_grid_sql::DataGridPrimaryKeyMode::Include,
        include_computed_columns: false,
        include_database_name: true,
        insert_mode: DataGridCopyInsertMode::Merged,
        spatial_columns: None,
        spatial_values: None,
    })
    .expect("copy insert");
    assert!(copy_insert.contains("\"id\", \"title\", \"body\""));
    assert!(!copy_insert.contains("search_vector"));

    let export_insert = build_export_insert_statements(BuildExportInsertStatementsOptions {
        database_type: Some(DatabaseType::Postgres),
        identifier_quote: None,
        schema: Some(schema.clone()),
        table_name: Some("articles".to_string()),
        qualified_table_name: None,
        columns: result.columns.clone(),
        column_types: result.column_types.iter().map(|value| Some(value.clone())).collect(),
        column_extras: columns.iter().map(|column| column.extra.clone()).collect(),
        spatial_columns: Vec::new(),
        spatial_values: Vec::new(),
        rows: result.rows.clone(),
        batch_size: Some(10),
        preserve_original_language: false,
    })
    .expect("export insert")
    .join("\n");
    assert!(export_insert.contains("\"id\", \"title\", \"body\""));
    assert!(!export_insert.contains("search_vector"));

    postgres::execute_query(&pool, &format!("DROP SCHEMA IF EXISTS {schema_ident} CASCADE"))
        .await
        .expect("drop schema");
}

#[tokio::test]
#[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
async fn postgres_regular_tsvector_columns_round_trip_through_insert_export() {
    let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
    let pool = postgres::connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
    let schema = format!("dbx_tsvector_regular_{}", std::process::id());
    let schema_ident = format!("\"{}\"", schema.replace('"', "\"\""));
    let table = format!("{schema_ident}.articles_regular");

    let _ = postgres::execute_query(&pool, &format!("DROP SCHEMA IF EXISTS {schema_ident} CASCADE")).await;
    postgres::execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");
    postgres::execute_query(
        &pool,
        &format!(
            "CREATE TABLE {table} (\
             id integer PRIMARY KEY,\
             search_vector tsvector NOT NULL\
             )"
        ),
    )
    .await
    .expect("create table");
    postgres::execute_query(
        &pool,
        &format!(
            "INSERT INTO {table} (id, search_vector) VALUES \
             (1, ''::tsvector),\
             (2, E'''back\\\\\\\\slash'':3B ''o''''clock'':1,2A'::tsvector)"
        ),
    )
    .await
    .expect("seed rows");

    let result = postgres::execute_query(&pool, &format!("SELECT id, search_vector FROM {table} ORDER BY id"))
        .await
        .expect("select rows");
    let columns = postgres::get_columns(&pool, &schema, "articles_regular").await.expect("get columns");
    let table_meta = DataGridTableMeta {
        catalog: None,
        database: None,
        schema: Some(schema.clone()),
        table_name: "articles_regular".to_string(),
        primary_keys: vec!["id".to_string()],
        columns: Some(columns.iter().map(grid_column).collect()),
    };

    let copy_insert = build_data_grid_copy_insert_statement(DataGridCopyInsertStatementOptions {
        database_type: Some(DatabaseType::Postgres),
        identifier_quote: None,
        compatibility_mode: None,
        table_meta: Some(table_meta),
        columns: result.columns.clone(),
        column_types: None,
        source_columns: None,
        rows: result.rows.clone(),
        primary_key_mode: dbx_core::data_grid_sql::DataGridPrimaryKeyMode::Include,
        include_computed_columns: false,
        include_database_name: true,
        insert_mode: DataGridCopyInsertMode::Merged,
        spatial_columns: None,
        spatial_values: None,
    })
    .expect("copy insert");
    assert!(copy_insert.contains("\"id\", \"search_vector\""));

    let export_inserts = build_export_insert_statements(BuildExportInsertStatementsOptions {
        database_type: Some(DatabaseType::Postgres),
        identifier_quote: None,
        schema: Some(schema.clone()),
        table_name: Some("articles_regular".to_string()),
        qualified_table_name: None,
        columns: result.columns.clone(),
        column_types: result.column_types.iter().map(|value| Some(value.clone())).collect(),
        column_extras: columns.iter().map(|column| column.extra.clone()).collect(),
        spatial_columns: Vec::new(),
        spatial_values: Vec::new(),
        rows: result.rows.clone(),
        batch_size: Some(10),
        preserve_original_language: false,
    })
    .expect("export insert");
    assert_eq!(export_inserts.len(), 1);
    assert!(export_inserts[0].contains("\"id\", \"search_vector\""));

    postgres::execute_query(&pool, &format!("TRUNCATE TABLE {table}")).await.expect("truncate table");
    postgres::execute_query(&pool, &export_inserts[0]).await.expect("re-insert exported sql");

    let reloaded = postgres::execute_query(&pool, &format!("SELECT id, search_vector FROM {table} ORDER BY id"))
        .await
        .expect("re-select rows");
    assert_eq!(reloaded.rows, result.rows);

    postgres::execute_query(&pool, &format!("DROP SCHEMA IF EXISTS {schema_ident} CASCADE"))
        .await
        .expect("drop schema");
}
