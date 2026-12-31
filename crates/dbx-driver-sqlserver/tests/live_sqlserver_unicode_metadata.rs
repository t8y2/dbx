//! To reproduce the original lookup failure, use a database whose code page cannot
//! represent Chinese (e.g. SQL_Latin1_General_CP1_CI_AS). Set DBX_LIVE_SQLSERVER_DATABASE
//! if tempdb uses a different collation.
use dbx_driver_sqlserver as native;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires DBX_LIVE_SQLSERVER_HOST/PORT/USER/PASSWORD pointing at a writable SQL Server"]
async fn live_sqlserver_reads_metadata_for_unicode_table_names() -> Result<(), String> {
    let database = std::env::var("DBX_LIVE_SQLSERVER_DATABASE").unwrap_or_else(|_| "tempdb".to_string());
    let host = std::env::var("DBX_LIVE_SQLSERVER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = std::env::var("DBX_LIVE_SQLSERVER_PORT").ok().and_then(|value| value.parse().ok()).unwrap_or(1433);
    let user = std::env::var("DBX_LIVE_SQLSERVER_USER").unwrap_or_else(|_| "sa".to_string());
    let password = std::env::var("DBX_LIVE_SQLSERVER_PASSWORD").expect("DBX_LIVE_SQLSERVER_PASSWORD");
    let mut client =
        native::connect(&host, port, &user, &password, Some(&database), None, Duration::from_secs(15)).await?;

    let suffix = uuid::Uuid::new_v4().simple();
    let table = format!("dbx_检验数据_{suffix}");
    let setup = format!(
        "BEGIN TRANSACTION; \
         CREATE TABLE dbo.[{table}] (id int PRIMARY KEY, parent_id int REFERENCES dbo.[{table}](id), \
             latin varchar(10) COLLATE Latin1_General_CI_AS, chinese varchar(10) COLLATE Chinese_PRC_CI_AS, inherited varchar(10)); \
         EXEC sys.sp_addextendedproperty N'MS_Description', N'备注', N'SCHEMA', N'dbo', N'TABLE', N'{table}';"
    );
    native::execute_simple_batch_with_max_rows(&mut client, &setup, None).await?;
    let trigger =
        format!("CREATE TRIGGER dbo.[tr_{suffix}] ON dbo.[{table}] AFTER UPDATE AS BEGIN SET NOCOUNT ON; END");
    native::execute_simple_batch_with_max_rows(&mut client, &trigger, None).await?;

    let detailed = native::get_column_metadata(&mut client, "dbo", &table).await?;
    let columns = native::get_columns(&mut client, "dbo", &table).await?;
    let batch = native::get_columns_for_tables(&mut client, "dbo", std::slice::from_ref(&table)).await?;
    let foreign_keys = native::list_foreign_keys(&mut client, "dbo", &table).await?;
    let triggers = native::list_triggers(&mut client, "dbo", &table).await?;
    let comment = native::get_table_comment(&mut client, "dbo", &table).await?;
    native::execute_simple_batch_with_max_rows(&mut client, "ROLLBACK TRANSACTION", None).await?;

    assert_eq!(detailed[0].code_page, None);
    assert_eq!(detailed[2].code_page, Some(1252));
    assert_eq!(detailed[3].code_page, Some(936));
    for metadata in [&columns, &batch[&table]] {
        assert_eq!(metadata.len(), 5);
        assert_eq!(metadata[0].collation, None);
        assert_eq!(metadata[2].collation.as_deref(), Some("Latin1_General_CI_AS"));
        assert_eq!(metadata[3].collation.as_deref(), Some("Chinese_PRC_CI_AS"));
        assert_eq!(metadata[3].character_maximum_length, Some(10));
        assert!(metadata[4].collation.as_ref().is_some_and(|value| !value.is_empty()));
    }
    assert_eq!(columns[0].name, "id");
    assert!(columns[0].is_primary_key);
    assert_eq!(foreign_keys.len(), 1);
    assert_eq!(foreign_keys[0].ref_table, table);
    assert_eq!(triggers.len(), 1);
    assert_eq!(comment.as_deref(), Some("备注"));
    Ok(())
}
