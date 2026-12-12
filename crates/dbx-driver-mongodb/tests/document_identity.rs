use dbx_driver_mongodb::mongo_driver::{delete_document, update_document};
use mongodb::bson::{doc, oid::ObjectId, Bson, Document};
use mongodb::Client;

#[tokio::test]
#[ignore = "requires DBX_MONGO_ID_TEST_URI for an isolated writable MongoDB database"]
async fn writes_only_the_selected_bson_identity() {
    let uri = std::env::var("DBX_MONGO_ID_TEST_URI").expect("set DBX_MONGO_ID_TEST_URI");
    let client = Client::with_uri_str(uri).await.expect("test client");
    let db = client.default_database().expect("specify an isolated test database in URI");
    let name = format!("identity_{}", ObjectId::new().to_hex());
    let col = db.collection::<Document>(&name);
    let oid = "507f1f77bcf86cd799439011";
    let rows = [
        (Bson::Int32(1), r#"{"$numberLong":"1"}"#),
        (Bson::String("1".into()), r#"__dbx_mongo_string_id__"1""#),
        (Bson::ObjectId(ObjectId::parse_str(oid).unwrap()), r#"{"$oid":"507f1f77bcf86cd799439011"}"#),
        (Bson::String(oid.into()), r#"__dbx_mongo_string_id__"507f1f77bcf86cd799439011""#),
    ];
    col.insert_many(rows.iter().map(|(id, _)| doc! {"_id": id, "mark": 0})).await.unwrap();
    for (id, wire) in &rows {
        assert_eq!(update_document(&client, db.name(), &name, wire, r#"{"$set":{"mark":1}}"#).await.unwrap(), 1);
        assert!(col.find_one(doc! {"_id": id, "mark": 1}).await.unwrap().is_some());
        assert_eq!(col.count_documents(doc! {"mark": 1}).await.unwrap(), 1);
        assert_eq!(delete_document(&client, db.name(), &name, wire).await.unwrap(), 1);
        assert!(col.find_one(doc! {"_id": id}).await.unwrap().is_none());
        assert_eq!(delete_document(&client, db.name(), &name, wire).await.unwrap(), 0);
        assert!(update_document(&client, db.name(), &name, wire, r#"{"$set":{"mark":2}}"#).await.is_err());
    }
    assert_eq!(col.count_documents(doc! {}).await.unwrap(), 0);
    col.drop().await.unwrap();
}
