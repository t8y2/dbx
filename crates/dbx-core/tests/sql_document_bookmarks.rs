#[tokio::test]
async fn sql_document_bookmarks_survive_workspace_clear_and_storage_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();
    let marks = serde_json::json!({ "version": 1, "bookmarks": [{ "line": 2, "text": "select 1", "before": "", "after": "" }] });
    let empty = serde_json::json!({ "version": 1, "bookmarks": [] });
    storage.save_sql_document_bookmarks("file:c:/a.sql", &marks).await.unwrap();
    storage.save_sql_document_bookmarks("saved:other", &marks).await.unwrap();
    storage.save_sql_document_bookmarks("saved:other", &empty).await.unwrap();
    storage.save_open_tabs_state(&serde_json::json!({ "tabs": [] })).await.unwrap();
    drop(storage);
    let reopened = dbx_core::persistence::test_storage::open(&path).await.unwrap();
    assert_eq!(reopened.load_sql_document_bookmarks("file:c:/a.sql").await.unwrap(), Some(marks));
    assert_eq!(reopened.load_sql_document_bookmarks("saved:other").await.unwrap(), Some(empty));
    assert_eq!(reopened.load_sql_document_bookmarks("file:c:/missing.sql").await.unwrap(), None);
}

#[tokio::test]
async fn stale_window_cannot_resurrect_cleared_bookmarks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dbx.db");
    let storage = dbx_core::persistence::test_storage::open(&path).await.unwrap();
    let stale = serde_json::json!({ "version": 1, "updatedAt": 10, "bookmarks": [{ "line": 2 }] });
    let cleared = serde_json::json!({ "version": 1, "updatedAt": 20, "bookmarks": [] });
    storage.save_sql_document_bookmarks("saved:document", &cleared).await.unwrap();
    let other_window = dbx_core::persistence::test_storage::open(&path).await.unwrap();
    other_window.save_sql_document_bookmarks("saved:document", &stale).await.unwrap();
    assert_eq!(storage.load_sql_document_bookmarks("saved:document").await.unwrap(), Some(cleared));
}
