use std::time::Duration;

use dbx_core::db::mongo_driver;

#[tokio::test]
#[ignore = "requires DBX_LIVE_MONGODB_URL pointing at a writable MongoDB database"]
async fn create_collection_lists_and_rejects_duplicates() {
    let url = std::env::var("DBX_LIVE_MONGODB_URL").expect("DBX_LIVE_MONGODB_URL");
    let client = mongo_driver::connect(&url, Duration::from_secs(10), Duration::from_secs(60)).await.unwrap();
    let database = "dbx_live_create_collection";
    let collection = format!("created_{}", std::process::id());

    mongo_driver::create_collection(&client, database, &collection).await.unwrap();
    let names = mongo_driver::list_collections(&client, database).await.unwrap();
    assert!(names.contains(&collection), "{names:?}");

    let duplicate = mongo_driver::create_collection(&client, database, &collection).await.unwrap_err();
    assert!(duplicate.to_lowercase().contains("already exists"), "{duplicate}");

    mongo_driver::drop_collection(&client, database, &collection).await.unwrap();
    mongo_driver::drop_database(&client, database).await.unwrap();
}
